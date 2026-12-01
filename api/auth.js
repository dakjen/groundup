import crypto from 'crypto';
import { neon } from '@neondatabase/serverless';
import { signToken, getSession, hashPassword, verifyPassword, benefitGate } from './_utils.js';
import { sendEmail, addContact, addLnlContact, welcomeEmail, resetEmail, siteUrl, captureReminderEmail } from './_email.js';
import { verifyToken } from './_utils.js';

const PUBLIC_FIELDS = 'id, name, email, tier, role, membership_status, created_at';

export default async function handler(req, res) {
  const sql = neon(process.env.DATABASE_URL);
  const action = req.query.action || (req.body && req.body.action);

  try {
    // GET /api/auth?unsubscribe=<email>&t=<token> — the link in every email
    // footer. Signed per-address, no login needed; lands in email_optouts and
    // marketing sends skip that address from then on.
    // Gmail and Yahoo also POST here (RFC 8058 one-click, from the
    // List-Unsubscribe header) — same link, no page needed, just the opt-out.
    if ((req.method === 'GET' || req.method === 'POST') && req.query.unsubscribe) {
      const { unsubToken } = await import('./_email.js');
      const email = String(req.query.unsubscribe).trim().toLowerCase();
      if (req.method === 'POST') {
        if (!email || req.query.t !== unsubToken(email)) return res.status(400).json({ error: 'bad link' });
        await sql`INSERT INTO email_optouts (email, created_at) VALUES (${email}, NOW()) ON CONFLICT (email) DO NOTHING`;
        return res.status(200).json({ success: true });
      }
      const page = (title, body) => {
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        return res.send(`<!DOCTYPE html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title} — GroundUp</title></head><body style="background:#000;color:#e8d8d8;font-family:Arial,Helvetica,sans-serif;margin:0;padding:60px 20px;text-align:center;"><div style="max-width:480px;margin:0 auto;background:#0d0404;border:1px solid #2a0000;border-radius:16px;padding:40px 32px;"><div style="font-size:20px;font-weight:bold;color:#fff;letter-spacing:1px;">GROUNDUP</div><div style="margin-bottom:24px;"></div><h1 style="font-size:22px;color:#161616;margin:0 0 12px;">${title}</h1><p style="color:#444444;font-size:14px;line-height:1.8;">${body}</p><a href="/" style="color:#b80101;font-weight:bold;font-size:13px;">← Back to GroundUp</a></div></body></html>`);
      };
      if (!email || req.query.t !== unsubToken(email)) return page('That link didn’t work', 'The unsubscribe link looks incomplete — try the link from a newer email, or write to admin@nreuv.com and we’ll take you off by hand.');
      await sql`INSERT INTO email_optouts (email, created_at) VALUES (${email}, NOW()) ON CONFLICT (email) DO NOTHING`;
      return page('You’re unsubscribed', `${email} won’t receive marketing email from GroundUp anymore. Account emails like password resets and receipts still arrive. Unsubscribed by mistake? Email admin@nreuv.com.`);
    }

    // GET /api/auth  → current session's user
    if (req.method === 'GET') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      // This query runs on every page load, so a column that exists in the code
      // but not yet in the database doesn't degrade anything — it signs everyone
      // out. That happened: a new column was selected here before its migration
      // had run, and every member was logged out on refresh. Run the migrations
      // and retry once rather than dropping the session on the floor.
      const loadUser = () => sql`SELECT id, name, email, tier, role, membership_status, free_lesson_key, lnl_discount_until, comped, badges, referral_code, referred_by, referred_code, tier_since, ip_agreed_at, avatar_url, headline, bio, company, title, location, linkedin_url, years_in_re, background, current_project, project_stage, groundup_win, partner_slug, onboarded_at, created_at, deal_profile, notify_mode FROM users WHERE id = ${session.uid}`;
      let user;
      try {
        [user] = await loadUser();
      } catch (e) {
        if (!/does not exist/i.test(e.message || '')) throw e;
        console.error('/me failed on a missing column — running migrations and retrying', e.message);
        try { const { ensureSchema } = await import('./_migrate.js'); await ensureSchema(); } catch (m) { console.error('migration failed', m); }
        [user] = await loadUser();
      }
      if (!user) return res.status(401).json({ error: 'Account not found' });
      // Activity log: came back while still signed in (team accounts skipped)
      if ((user.role || 'member') !== 'admin' && session.role !== 'admin') {
        try { const { logVisit } = await import('./_activity.js'); await logVisit(sql, user.id); } catch {}
      }
      // Active one-time passes: course_id 'all' or 'mc1'..'mc7', unexpired
      user.entitlements = await sql`SELECT course_id, expires_at, source FROM entitlements WHERE user_id = ${user.id} AND (expires_at IS NULL OR expires_at > NOW())`;
      // 14-day one-course trial: earned by being first-10 on the waitlist or by
      // arriving through a member's referral link. One per account, ever.
      const badgeList = Array.isArray(user.badges) ? user.badges : [];
      const trialEligible = badgeList.includes('first10') || !!user.referred_by || !!user.referred_code;
      const [usedTrial] = await sql`SELECT course_id, expires_at FROM entitlements WHERE user_id = ${user.id} AND source = 'referral_trial' LIMIT 1`;
      user.trial = usedTrial ? { course_id: usedTrial.course_id, expires_at: usedTrial.expires_at } : null;
      user.benefit_gate = await benefitGate(sql, user);
      // Founding members: how their referral link is doing
      if (user.referral_code) {
        try { const { referralStats } = await import('./_referral.js'); user.referrals = await referralStats(sql, user.id); } catch (e) { console.error('referral stats failed', e.message); }
      }
      user.trial_available = trialEligible && !usedTrial && user.membership_status === 'active';
      const allowance = user.tier === 'Elite' ? 3 : user.tier === 'Premium' ? 1 : 0;
      const [{ used }] = await sql`SELECT COUNT(*)::int AS used FROM session_requests WHERE user_id = ${user.id} AND status != 'declined'`;
      user.sessions = { total: allowance, used, remaining: Math.max(0, allowance - used) };
      try { const [rt] = await sql`SELECT id FROM retainers WHERE user_id = ${user.id} AND status = 'active' LIMIT 1`; user.retainer = !!rt; } catch { user.retainer = false; }
      // Paid sessions still needing a calendar slot
      user.bookings = await sql`SELECT id, item, label, status, booked_at, created_at FROM bookings
        WHERE user_id = ${user.id} AND status IN ('awaiting_booking','booked') ORDER BY created_at DESC LIMIT 10`;
      const [bl] = await sql`SELECT value FROM settings WHERE key = 'advisor_call_link'`;
      user.booking_link = bl?.value || null;
      // Suspended accounts keep the login but lose entitlements until payment clears
      if (user.membership_status !== 'active') {
        user.suspended = true;
        user.entitlements = [];
      }
      return res.json({ user });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

    // ── Rate limiting (DB-backed — survives serverless cold starts) ──
    // Failed attempts are recorded per key; too many inside the window → 429.
    const clientIp = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
    const tooMany = async (key, max, windowMin) => {
      try {
        const [row] = await sql`SELECT COUNT(*)::int AS n FROM auth_attempts WHERE key = ${key} AND created_at > NOW() - (${windowMin} * interval '1 minute')`;
        return (row?.n || 0) >= max;
      } catch { return false; } // never lock everyone out if the table is missing
    };
    const recordFail = async (key) => {
      try {
        await sql`INSERT INTO auth_attempts (key, created_at) VALUES (${key}, NOW())`;
        if (Math.floor(Date.now() / 1000) % 20 === 0) await sql`DELETE FROM auth_attempts WHERE created_at < NOW() - interval '1 day'`;
      } catch { /* best effort */ }
    };
    const clearFails = async (key) => { try { await sql`DELETE FROM auth_attempts WHERE key = ${key}`; } catch { /* best effort */ } };
    const LIMITED = (mins) => res.status(429).json({ error: `Too many attempts — please wait ${mins} minutes and try again.` });

    // Admin env login (folded in from /api/login)
    // ── Email-code 2FA for admin sign-ins ─────────────────────────────────
    // After a correct password, a 6-digit code goes to the admin's inbox and
    // the session token is only issued once it's entered. Codes live 10
    // minutes, allow 5 attempts, and are stored hashed.
    const codeHash = (c) => crypto.createHash('sha256').update(String(c)).digest('hex');
    // The code is keyed to the login email, but DELIVERED to every inbox in
    // `sendTo` — the env ADMIN_EMAIL can be an unmonitored alias, so portal
    // codes also go to the team's real account emails.
    const issueLoginCode = async (email, sendTo) => {
      const code = String(Math.floor(100000 + Math.random() * 900000));
      await sql`INSERT INTO login_codes (email, code_hash, expires_at, tries)
        VALUES (${email}, ${codeHash(code)}, NOW() + INTERVAL '10 minutes', 0)
        ON CONFLICT (email) DO UPDATE SET code_hash = ${codeHash(code)}, expires_at = NOW() + INTERVAL '10 minutes', tries = 0`;
      const { sendEmail } = await import('./_email.js');
      const recipients = [...new Set((sendTo && sendTo.length ? sendTo : [email]).map(e => String(e).trim().toLowerCase()).filter(Boolean))];
      const results = await Promise.all(recipients.map(to => sendEmail(to, `Your GroundUp verification code is ${code}`,
        `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Your sign-in code</h2>
         <p style="color:#5a5a5a;font-size:14px;line-height:1.8;">Your verification code for GroundUp (community.drginamerritt.net) is ${code}. Enter it to finish signing in:</p>
         <div style="font-size:36px;font-weight:bold;letter-spacing:10px;color:#b80101;background:#faf6f0;border:1px solid #e5dccf;border-radius:12px;padding:20px 0;text-align:center;margin:18px 0;">${code}</div>
         <p style="color:#8a8a8a;font-size:12px;line-height:1.7;">It expires in 10 minutes. If this wasn't you, change your password now.</p>`, { light: true })));
      return results.some(Boolean);
    };
    const checkLoginCode = async (email, code) => {
      const [row] = await sql`SELECT * FROM login_codes WHERE email = ${email}`;
      if (!row || new Date(row.expires_at).getTime() < Date.now()) return 'expired';
      if (row.tries >= 5) return 'expired';
      if (row.code_hash !== codeHash(String(code).trim())) {
        await sql`UPDATE login_codes SET tries = tries + 1 WHERE email = ${email}`;
        return 'wrong';
      }
      await sql`DELETE FROM login_codes WHERE email = ${email}`;
      return 'ok';
    };

    if (action === 'admin_login') {
      if (await tooMany(`admin:${clientIp}`, 5, 15)) return LIMITED(15);
      const { email, password } = req.body;
      if (process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD && email === process.env.ADMIN_EMAIL && password === process.env.ADMIN_PASSWORD) {
        try { const { ensureSchema } = await import('./_migrate.js'); await ensureSchema(); } catch (e) { console.error('migration failed', e); }
        const code = req.body.code;
        if (!code) {
          // Portal codes go to the env inbox AND every team account's real email
          let team = [];
          try { team = (await sql`SELECT email FROM users WHERE role = 'admin'`).map(r => r.email); } catch {}
          const ok = await issueLoginCode(email, [email, ...team]);
          if (!ok) return res.status(500).json({ error: 'The sign-in code email could not be sent — email service is down. Try again in a minute.' });
          return res.json({ mfa: true });
        }
        const v = await checkLoginCode(email, code);
        if (v === 'expired') return res.status(401).json({ error: 'That code expired — sign in again for a fresh one.' });
        if (v === 'wrong') return res.status(401).json({ error: 'Wrong code — check the email and try again.' });
        return res.json({ success: true, token: signToken({ role: 'admin' }) });
      }
      await recordFail(`admin:${clientIp}`);
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    // Admin: which settings are configured on the server (presence only, never values)
    if (action === 'config_check') {
      const { getAdmin } = await import('./_utils.js');
      if (!getAdmin(req)) return res.status(401).json({ error: 'Unauthorized' });
      const has = (k) => !!(process.env[k] && String(process.env[k]).trim());
      return res.json({
        config: [
          { key: 'DATABASE_URL', label: 'Database', ok: has('DATABASE_URL'), why: 'Everything depends on this' },
          { key: 'SESSION_SECRET', label: 'Session secret', ok: has('SESSION_SECRET'), why: 'Secure logins' },
          { key: 'SITE_URL', label: 'Site URL', ok: has('SITE_URL'), why: 'Email links & share image' },
          { key: 'STRIPE_SECRET_KEY', label: 'Stripe key', ok: has('STRIPE_SECRET_KEY'), why: 'Taking payments' },
          { key: 'STRIPE_WEBHOOK_SECRET', label: 'Stripe webhook', ok: has('STRIPE_WEBHOOK_SECRET'), why: 'Unlocking access after payment' },
          { key: 'NREUV_CONNECT_ACCOUNT', label: 'NREUV split account', ok: has('NREUV_CONNECT_ACCOUNT'), why: 'Auto-paying NREUV its share' },
          { key: 'BREVO_API_KEY', label: 'Email sending', ok: has('BREVO_API_KEY'), why: 'All outgoing email' },
          { key: 'BREVO_SENDER_EMAIL', label: 'Verified sender', ok: has('BREVO_SENDER_EMAIL'), why: 'Email deliverability' },
          { key: 'ADMIN_EMAIL', label: 'Team alert inbox', ok: has('ADMIN_EMAIL'), why: 'Where team alerts go' },
          { key: 'BLOB_READ_WRITE_TOKEN', label: 'File uploads', ok: has('BLOB_READ_WRITE_TOKEN'), why: 'Lesson PDF uploads' },
        ],
        // Which Stripe accounts money actually moves through — business names
        // and modes only, never keys.
        stripe: await (async () => {
          if (!has('STRIPE_SECRET_KEY')) return null;
          try {
            const { default: Stripe } = await import('stripe');
            const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
            const acct = await stripe.accounts.retrieve();
            const out = {
              mode: process.env.STRIPE_SECRET_KEY.startsWith('sk_live') ? 'LIVE' : 'TEST',
              platform: { id: acct.id, name: acct.settings?.dashboard?.display_name || acct.business_profile?.name || null, email: acct.email || null },
              nreuv: null,
            };
            if (has('NREUV_CONNECT_ACCOUNT')) {
              try {
                const c = await stripe.accounts.retrieve(process.env.NREUV_CONNECT_ACCOUNT);
                out.nreuv = { id: c.id, name: c.settings?.dashboard?.display_name || c.business_profile?.name || null, email: c.email || null, payouts_enabled: c.payouts_enabled };
              } catch { out.nreuv = { id: process.env.NREUV_CONNECT_ACCOUNT, error: 'not reachable from this platform account' }; }
            }
            return out;
          } catch (e) { return { error: e.message }; }
        })(),
      });
    }

    // Site password gate (folded in from /api/site-auth)
    if (action === 'site_gate') {
      if (await tooMany(`gate:${clientIp}`, 10, 15)) return LIMITED(15);
      if (req.body.password === process.env.SITE_PASSWORD) return res.json({ success: true });
      await recordFail(`gate:${clientIp}`);
      return res.status(401).json({ error: 'Wrong password' });
    }

    // Onboarding runs before an account exists, so these two are deliberately
    // unauthenticated. Neither writes anything.
    if (action === 'recommend') {
      const clip = (v) => { const s = String(v ?? '').trim().slice(0, 160); return s || null; };
      const { recommendPlan } = await import('./waitlist.js');
      return res.json({ recommendation: recommendPlan({ learn: clip(req.body.learn), reason: clip(req.body.pain) }) });
    }
    // Checked before the questions, so nobody fills in three screens only to be
    // told at the end that the email is taken.
    if (action === 'check_email') {
      const e = String(req.body.email || '').trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return res.status(400).json({ error: 'That email doesn\'t look right.' });
      const [row] = await sql`SELECT 1 AS x FROM users WHERE email = ${e}`;
      if (row) return res.status(409).json({ error: 'An account with that email already exists' });
      // Only people on the waitlist get past the Create Account form before
      // the public launch (Dakotah, Nov 17, 2026). The same rule runs again at
      // signup below; this stops everyone else at the first screen instead of
      // after the questions and the plans.
      {
        const rows = await sql`SELECT key, value FROM settings WHERE key IN ('launch_at', 'launch_insider_at', 'insider_window_days', 'waitlist_freeze_at', 'waitlist_freeze_exempt', 'prelaunch_open_refs')`;
        const v = (k) => rows.find(r => r.key === k)?.value;
        const passed = (x) => !!x && new Date(x).getTime() <= Date.now();
        if (!passed(v('launch_at'))) {
          let ok = false;
          const refTry = String(req.body.ref || '').trim().toLowerCase();
          if (refTry && String(v('prelaunch_open_refs') || '').toLowerCase().split(/[\s,]+/).includes(refTry)) {
            const [owner] = await sql`SELECT id FROM users WHERE LOWER(referral_code) = ${refTry}`;
            ok = !!owner;
          }
          const insiderOpen = passed(v('launch_insider_at'));
          if (!ok && insiderOpen) {
            const windowOver = Date.now() >= new Date(v('launch_insider_at')).getTime() + Math.max(1, parseInt(v('insider_window_days'), 10) || 5) * 86400000;
            const freeze = v('waitlist_freeze_at') && !isNaN(Date.parse(v('waitlist_freeze_at'))) ? new Date(v('waitlist_freeze_at')) : new Date('2026-11-07T05:00:00.000Z');
            const [wl] = windowOver
              ? await sql`SELECT id FROM waitlist WHERE LOWER(email) = ${e} AND created_at < ${freeze.toISOString()} LIMIT 1`
              : await sql`SELECT id FROM waitlist WHERE LOWER(email) = ${e} AND COALESCE(list, 'insider') = 'insider' LIMIT 1`;
            ok = !!wl;
            if (!ok && windowOver && String(v('waitlist_freeze_exempt') || '').toLowerCase().split(/[\s,]+/).includes(e)) {
              const [w2] = await sql`SELECT id FROM waitlist WHERE LOWER(email) = ${e} LIMIT 1`;
              ok = !!w2;
            }
          }
          if (!ok) return res.status(403).json({ error: insiderOpen
            ? "This email is not on the GroundUp waitlist, so it cannot join yet. Use the email address you joined the waitlist with. GroundUp opens to everyone on December 1."
            : "We haven't launched yet — join the waitlist to be first in." });
        }
      }
      return res.json({ available: true });
    }

    if (action === 'signup') {
      // Two doors. Insiders walk in at the insider launch (Nov 1) — a month
      // before anyone else — and that early month is how founding seats get
      // claimed. Everyone else waits for the public launch (Dec 1).
      {
        const rows = await sql`SELECT key, value FROM settings WHERE key IN ('launch_at', 'launch_insider_at')`;
        const at = (k) => rows.find(r => r.key === k)?.value;
        const passed = (v) => !!v && new Date(v).getTime() <= Date.now();
        const publicOpen = passed(at('launch_at'));
        const insiderOpen = passed(at('launch_insider_at'));
        // Guests of an invite link the team opened early (Dakotah, Nov 13, 2026:
        // Dr. Merritt's link) may make a FREE account before the public launch,
        // so their 14-day one-course trial can start now.
        let refOpen = false;
        const refTry = String(req.body.ref || '').trim().toLowerCase();
        if (!publicOpen && refTry) {
          const [o] = await sql`SELECT value FROM settings WHERE key = 'prelaunch_open_refs'`;
          if (String(o?.value || '').toLowerCase().split(/[\s,]+/).includes(refTry)) {
            const [owner] = await sql`SELECT id FROM users WHERE LOWER(referral_code) = ${refTry}`;
            refOpen = !!owner;
          }
        }
        if (!publicOpen && !refOpen) {
          const tryEmail = String(req.body.email || '').trim().toLowerCase();
          let isInsider = false;
          if (insiderOpen && tryEmail) {
            // Once the insider window has run its course, the whole waitlist
            // may join early for whatever founding seats remain.
            const [wd] = await sql`SELECT value FROM settings WHERE key = 'insider_window_days'`;
            const windowOver = Date.now() >= new Date(at('launch_insider_at')).getTime() + Math.max(1, parseInt(wd?.value, 10) || 5) * 86400000;
            // The waitlist froze at midnight ET, Nov 7, 2026 (Dakotah): only
            // people who were on it by then may join before the public launch.
            // Later waitlist signups still get the Dec 1 email; they wait.
            const [fr] = await sql`SELECT value FROM settings WHERE key = 'waitlist_freeze_at'`;
            const freeze = fr?.value && !isNaN(Date.parse(fr.value)) ? new Date(fr.value) : new Date('2026-11-07T05:00:00.000Z');
            const [wl] = windowOver
              ? await sql`SELECT id FROM waitlist WHERE LOWER(email) = LOWER(${tryEmail}) AND created_at < ${freeze.toISOString()} LIMIT 1`
              : await sql`SELECT id FROM waitlist WHERE LOWER(email) = LOWER(${tryEmail}) AND COALESCE(list, 'insider') = 'insider' LIMIT 1`;
            isInsider = !!wl;
            // People Dakotah let through the Nov 7 freeze by name (settings
            // waitlist_freeze_exempt, comma-separated emails). First: Premise
            // D Martin, Nov 13, 2026. They must still be on the waitlist.
            if (!isInsider && windowOver) {
              const [ex] = await sql`SELECT value FROM settings WHERE key = 'waitlist_freeze_exempt'`;
              if (String(ex?.value || '').toLowerCase().split(/[\s,]+/).includes(tryEmail)) {
                const [w2] = await sql`SELECT id FROM waitlist WHERE LOWER(email) = ${tryEmail} LIMIT 1`;
                isInsider = !!w2;
              }
            }
          }
          if (!isInsider) {
            return res.status(403).json({
              error: insiderOpen
                ? "Doors are open to insiders first. GroundUp opens to everyone December 1 — join the waitlist and we'll email you the moment it does."
                : "We haven't launched yet — join the waitlist to be first in.",
            });
          }
          // Before the public launch, early access is for paying founding
          // members only (Dakotah, Nov 1). An account is created only with a
          // paid plan chosen — it goes straight to checkout — and only while a
          // founding seat is still open. Free accounts wait for December 1.
          // The tier here is intent only; the account is still written Free and
          // paid tiers still come solely from Stripe.
          const intent = String(req.body.tier || '');
          if (!['Basic', 'Builder', 'Premium', 'Elite'].includes(intent)) {
            return res.status(403).json({ error: 'Before December 1, an account comes with a paid plan. Choose your plan to join.' });
          }
          const { foundingSeats } = await import('./stripe.js');
          const seats = await foundingSeats(sql);
          if (seats.remaining <= 0) {
            return res.status(403).json({ error: "Sorry, the founding member seats are all taken. You can make an account at the launch on December 1." });
          }
        }
      }
      const { name, email, password } = req.body;
      if (!name || !email || !password) return res.status(400).json({ error: 'Name, email, and password are required' });
      if (password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      const cleanEmail = String(email).trim().toLowerCase();
      // Everyone signs up Free. A paid tier is granted in exactly two places:
      // Stripe fulfillment after a real payment (api/stripe.js), or an admin
      // manually via the team panel (api/users.js). Never from this request —
      // the client used to send a tier here, which let anyone claim Elite free.
      const [user] = await sql`
        INSERT INTO users (name, email, tier, password_hash, role, ip_agreed_at, created_at)
        VALUES (${String(name).trim()}, ${cleanEmail}, 'Free', ${hashPassword(password)}, 'member', NOW(), NOW())
        ON CONFLICT (email) DO NOTHING
        RETURNING id, name, email, tier, role, membership_status, free_lesson_key, created_at
      `;
      if (!user) return res.status(409).json({ error: 'An account with that email already exists' });
      // Onboarding runs BEFORE the account exists, so its answers arrive with the
      // signup and are written in the same breath. Anyone who abandons the flow
      // leaves nothing behind — there is no half-made account to clean up.
      if (req.body.onboarding && typeof req.body.onboarding === 'object') {
        const o = req.body.onboarding;
        const clip = (v, n = 160) => { const s = String(v ?? '').trim().slice(0, n); return s || null; };
        try {
          await sql`UPDATE users SET
            onb_learn = ${clip(o.learn)}, onb_pain = ${clip(o.pain)}, onb_source = ${clip(o.source)},
            onb_role = ${clip(o.role)}, onb_phase = ${clip(o.phase)}, onb_experience = ${clip(o.experience)},
            onb_focus = ${clip(o.focus)}, onb_goal = ${clip(o.goal, 400)},
            company = ${clip(o.company, 120)}, location = ${clip(o.location, 120)},
            onboarded_at = NOW() WHERE id = ${user.id}`;
        } catch (e) { console.error('onboarding save failed', e.message); }
      }
      const token = signToken({ uid: user.id, role: 'member' });
      // Founding 25 (first 25 on the Elite Insider waitlist): a free first YEAR of
      // Lunch & Learns attaches to the account the moment it's created — any plan,
      // including Free. The founding25 badge is NOT granted here — see below.
      let founding = false;
      try {
        const [wl] = await sql`SELECT id, founding_lnl, first10, source FROM waitlist WHERE email = ${cleanEmail} LIMIT 1`;
        // Partner referral: their waitlist signup carried ?source=ref:<code> —
        // stamp the account so their checkout earns the referred-member 10%
        // and the partner's ladder counts them. Server-validated: the code
        // must exist in partner_codes.
        if (wl && /^ref:/.test(wl.source || '')) {
          const [pc] = await sql`SELECT code FROM partner_codes WHERE code = ${wl.source.slice(4)}`;
          if (pc) await sql`UPDATE users SET referred_code = ${pc.code} WHERE id = ${user.id}`;
        }
        // Came in through the interest form on drginamerritt.net (links arrive
        // as ?source=popup:… or site:…) → the Day One badge follows them in.
        if (wl && /^(popup|site|gina)[:\-]/i.test(wl.source || '')) {
          await sql`UPDATE users SET badges = COALESCE(badges, '[]'::jsonb) || '["interest"]'::jsonb WHERE id = ${user.id}`;
        }
        // Being flagged on the waitlist makes someone ELIGIBLE for founding
        // pricing. It does not make them a founding member — that is earned by
        // being one of the first 25 to PAY after the insider launch, and the
        // badge is granted in the Stripe webhook at that moment.
        //
        // Granting it here also broke the race: checkout treats the badge as
        // proof of a seat and applies founding pricing even when no seats are
        // open, so every flagged signup was guaranteed the rate whether they
        // paid first or last.
        if (wl?.founding_lnl) founding = true;
        // First 10 on the waitlist: their own 14-day one-course trial (claimed on
        // the course of their choice). The personal referral link used to come
        // with this; it now belongs to founding members (granted at their first
        // payment, see _referral.js).
        if (wl?.first10) {
          await sql`UPDATE users SET badges = COALESCE(badges, '[]'::jsonb) || '["first10"]'::jsonb WHERE id = ${user.id}`;
        }
      } catch (e) { console.error('waitlist perk grant failed', e.message); }
      // Came through a member's referral link → eligible for the same 14-day trial
      try {
        const ref = (req.body.ref || '').trim().toLowerCase();
        if (ref) {
          const [referrer] = await sql`SELECT id FROM users WHERE LOWER(referral_code) = ${ref}`;
          if (referrer && referrer.id !== user.id) {
            await sql`UPDATE users SET referred_by = ${referrer.id} WHERE id = ${user.id}`;
          }
        }
      } catch (e) { console.error('referral link failed', e.message); }
      // Welcome email + Brevo contact — never block signup on email delivery
      const mail = welcomeEmail(user.name, user.tier);
      await Promise.allSettled([
        sendEmail(user.email, mail.subject, mail.html),
        addContact(user.email, user.name, { TIER: user.tier }),
        ...(founding ? [addLnlContact(user.email, user.name)] : []),
      ]);
      return res.status(201).json({ user, token });
    }

    if (action === 'login') {
      const { email, password } = req.body;
      if (!email || !password) return res.status(400).json({ error: 'Email and password are required' });
      const cleanEmail = String(email).trim().toLowerCase();
      // 5 failed tries per account / 15 min; 20 per IP catches spray attacks
      if (await tooMany(`login:${cleanEmail}`, 5, 15)) return LIMITED(15);
      if (await tooMany(`loginip:${clientIp}`, 20, 15)) return LIMITED(15);
      const [user] = await sql`SELECT * FROM users WHERE email = ${cleanEmail}`;
      if (!user || !user.password_hash || !verifyPassword(password, user.password_hash)) {
        await recordFail(`login:${cleanEmail}`);
        await recordFail(`loginip:${clientIp}`);
        return res.status(401).json({ error: 'Invalid email or password' });
      }
      await clearFails(`login:${cleanEmail}`); // a good login resets the account's counter
      // Every account signs in with an emailed code, not just the team. A member
      // account holds their deal briefs, the documents they sent Dr. Merritt and
      // a payment method — a stolen password should not be enough to reach any
      // of it. Set two_factor = 'admin' in settings to narrow it back to the
      // team, or 'off' to disable it, without a deploy.
      let scope = 'all';
      try {
        const [row] = await sql`SELECT value FROM settings WHERE key = 'two_factor'`;
        if (row?.value && ['all', 'admin', 'off'].includes(row.value)) scope = row.value;
      } catch { /* default to all */ }
      let needsCode = scope === 'all' || (scope === 'admin' && user.role === 'admin');
      // A code on every single sign-in is punishing, and people cope with that
      // by never signing out — which is worse. Once a device has passed the
      // code it's trusted for 12 hours, the way a bank app does it.
      if (needsCode && req.body.mfa_token) {
        const t = verifyToken(req.body.mfa_token);
        if (t?.mfa === cleanEmail) needsCode = false;
      }
      if (needsCode) {
        const code = req.body.code;
        if (!code) {
          const ok = await issueLoginCode(cleanEmail);
          if (!ok) return res.status(500).json({ error: 'The sign-in code email could not be sent — try again in a minute.' });
          return res.json({ mfa: true });
        }
        const v = await checkLoginCode(cleanEmail, code);
        if (v === 'expired') return res.status(401).json({ error: 'That code expired — sign in again for a fresh one.' });
        if (v === 'wrong') return res.status(401).json({ error: 'Wrong code — check the email and try again.' });
      }
      const token = signToken({ uid: user.id, role: user.role === 'admin' ? 'admin' : 'member', viewer: user.role === 'admin' && user.badge === 'drmerritt' ? true : undefined });
      const { password_hash, ...safe } = user;
      safe.entitlements = await sql`SELECT course_id, expires_at, source FROM entitlements WHERE user_id = ${user.id} AND (expires_at IS NULL OR expires_at > NOW())`;
      // Signed, tied to this address, and good for 12 hours — so the next
      // sign-in on this device goes straight through.
      const mfaToken = signToken({ mfa: cleanEmail }, 12 * 60 * 60 * 1000);
      if ((user.role || 'member') !== 'admin') {
        try { const { logActivity } = await import('./_activity.js'); await logActivity(sql, user.id, 'sign_in', { skipTeamCheck: true }); } catch {}
      }
      return res.json({ user: safe, token, mfa_token: mfaToken });
    }

    // Forgot password: always succeed (no account enumeration); email a 1-hour reset link
    if (action === 'forgot_password') {
      const { email } = req.body;
      if (!email) return res.status(400).json({ error: 'Email required' });
      const cleanEmail = String(email).trim().toLowerCase();
      // Every request counts here (prevents reset-email spam): 3/hr per address, 10/hr per IP
      if (await tooMany(`forgot:${cleanEmail}`, 3, 60)) return LIMITED(60);
      if (await tooMany(`forgotip:${clientIp}`, 10, 60)) return LIMITED(60);
      await recordFail(`forgot:${cleanEmail}`);
      await recordFail(`forgotip:${clientIp}`);
      const [user] = await sql`SELECT id, name, email FROM users WHERE email = ${cleanEmail}`;
      if (user) {
        const token = signToken({ uid: user.id, purpose: 'reset' }, 1000 * 60 * 60);
        const mail = resetEmail(user.name, `${siteUrl()}/?reset=${encodeURIComponent(token)}`);
        await sendEmail(user.email, mail.subject, mail.html);
      }
      return res.json({ success: true });
    }

    // Complete a reset from the emailed link
    if (action === 'reset_password') {
      if (await tooMany(`reset:${clientIp}`, 10, 60)) return LIMITED(60);
      const { token, new_password } = req.body;
      if (!new_password || new_password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      const payload = verifyToken(token);
      if (!payload || payload.purpose !== 'reset' || !payload.uid) {
        await recordFail(`reset:${clientIp}`);
        return res.status(400).json({ error: 'That reset link is invalid or expired — request a new one' });
      }
      await sql`UPDATE users SET password_hash = ${hashPassword(new_password)} WHERE id = ${payload.uid}`;
      return res.json({ success: true });
    }

    // Request one of your included 1-on-1 sessions (Premium/Elite benefit)
    if (action === 'request_session') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      const [u] = await sql`SELECT id, name, email, tier, role, comped, tier_since FROM users WHERE id = ${session.uid}`;
      if (!u) return res.status(401).json({ error: 'Account not found' });
      const gate = await benefitGate(sql, u);
      if (gate.active) return res.status(403).json({ error: `Advisory calls unlock after your first ${gate.months} months of membership — yours open on ` + new Date(gate.until).toLocaleDateString('en-US', { month: 'long', day: 'numeric' }) + '.' });
      const allowance = u.tier === 'Elite' ? 3 : u.tier === 'Premium' ? 1 : 0;
      const [{ used }] = await sql`SELECT COUNT(*)::int AS used FROM session_requests WHERE user_id = ${u.id} AND status != 'declined'`;
      if (used >= allowance) return res.status(400).json({ error: 'No sessions remaining on your plan' });
      const note = (req.body.note || '').trim().slice(0, 2000);
      await sql`INSERT INTO session_requests (user_id, note, created_at) VALUES (${u.id}, ${note}, NOW())`;
      // Alert the team by email — they reply to schedule
      await sendEmail(
        process.env.ADMIN_EMAIL || 'info@nreuv.com',
        `Session request from ${u.name} (${u.tier})`,
        `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">1-on-1 session request</h2>
         <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}, ${u.tier}) requested one of their included sessions.</p>
         ${note ? `<p style="color:#444444;font-size:14px;line-height:1.8;">What they want to cover: ${note}</p>` : ''}
         <p style="color:#444444;font-size:14px;line-height:1.8;">Reply to them directly or send a meeting email from the back office.</p>`
      );
      return res.status(201).json({ success: true });
    }

    // Member marks a paid session as booked
    if (action === 'mark_booked') {
      const session = getSession(req);
      if (!session?.uid) return res.status(401).json({ error: 'Not signed in' });
      await sql`UPDATE bookings SET status = 'booked', booked_at = NOW() WHERE id = ${Number(req.body.id)} AND user_id = ${session.uid}`;
      return res.json({ success: true });
    }

    // Content-capture signals from lesson pages (PrintScreen key, blocked
    // copy/print attempts). Logged per user; the team is emailed at most once
    // per user per day. NOTE: macOS/iOS screenshots are invisible to web pages —
    // this catches what a browser CAN see.
    // Public: support ticket — emailed straight to the DakJen support inbox.
    // Rate limited per IP so the form can't be scripted into a spam cannon.
    if (action === 'support_ticket') {
      const name = String(req.body.name || '').trim().slice(0, 120);
      const from = String(req.body.email || '').trim().toLowerCase().slice(0, 200);
      const topic = String(req.body.topic || 'Support').slice(0, 80);
      const message = String(req.body.message || '').trim().slice(0, 4000);
      if (!name || !from || !message) return res.status(400).json({ error: 'Name, email, and a description are required' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(from)) return res.status(400).json({ error: "That email doesn't look right" });
      try {
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        const [row] = await sql`SELECT COUNT(*)::int AS n FROM auth_attempts WHERE key = ${'ticket:' + ip} AND created_at > NOW() - interval '1 hour'`;
        if ((row?.n || 0) >= 5) return res.status(429).json({ error: 'Too many tickets from this connection — try again in an hour.' });
        await sql`INSERT INTO auth_attempts (key, created_at) VALUES (${'ticket:' + ip}, NOW())`;
      } catch (e) { console.error('ticket rate limit failed', e.message); }
      const [u] = await sql`SELECT id, tier, membership_status FROM users WHERE email = ${from}`;
      const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const ok = await sendEmail('groundup@dakjencreative.com',
        `🎫 TICKET [${topic}] — ${name}`,
        `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Support ticket</h2>
         <p style="color:#444444;font-size:14px;line-height:1.9;">
           <strong style="color:#161616;">${esc(name)}</strong> — ${esc(from)}${u ? ` · ${u.tier} member (${u.membership_status})` : ' · no account found'}<br/>
           Topic: <strong style="color:#161616;">${esc(topic)}</strong>
         </p>
         <div style="background:#faf7f7;border:1px solid #e5dccf;border-radius:10px;padding:16px 20px;color:#444444;font-size:14px;line-height:1.8;white-space:pre-wrap;">${esc(message)}</div>
         <p style="color:#7a5050;font-size:12px;margin-top:14px;">Reply directly to this email's sender address? No — reply to ${esc(from)}.</p>`);
      return ok ? res.json({ success: true }) : res.status(502).json({ error: 'Ticket failed to send — email the team at groundup@dakjencreative.com' });
    }

    // Activity log from the member's browser: pages opened, lessons opened,
    // and how long a lesson stayed on screen. Team accounts are skipped.
    if (action === 'track') {
      const session = getSession(req);
      if (!session || !session.uid || session.role === 'admin') return res.json({ ok: true });
      try { const { trackFromClient } = await import('./_activity.js'); return res.json(await trackFromClient(sql, session.uid, req.body || {})); }
      catch (e) { console.error('track failed', e.message); return res.json({ ok: false }); }
    }

    if (action === 'capture_event') {
      const session = getSession(req);
      if (!session || !session.uid) return res.json({ success: true });
      // Team accounts are never logged, alerted on or reminded.
      if (session.role === 'admin') return res.json({ success: true });
      { const [who] = await sql`SELECT role FROM users WHERE id = ${session.uid}`; if ((who?.role || 'member') === 'admin') return res.json({ success: true }); }
      const kind = String(req.body.kind || 'unknown').slice(0, 40);
      const where = String(req.body.where || '').slice(0, 120);
      // What they were looking at: "Course › Lesson", sent by the lesson page.
      const what = String(req.body.what || '').replace(/[<>]/g, '').slice(0, 240);
      const did = { printscreen_key: 'pressed the PrintScreen key', copy_attempt: 'tried to copy or save (Ctrl/Cmd + C, X or S)', print_attempt: 'tried to print' }[kind] || kind;
      // Every signal alerts the team and reminds the member (Dakotah, Nov 10, 2026).
      // The only guard is one minute, so a burst of key presses is one email, not five.
      const [recent] = await sql`SELECT id FROM capture_log WHERE user_id = ${session.uid} AND created_at > NOW() - interval '1 minute' LIMIT 1`;
      await sql`INSERT INTO capture_log (user_id, kind, place, created_at) VALUES (${session.uid}, ${kind}, ${what ? `${what} (${where})` : where}, NOW())`;
      if (!recent) {
        try {
          const [u] = await sql`SELECT name, email, tier FROM users WHERE id = ${session.uid}`;
          if (u) await sendEmail(process.env.ADMIN_EMAIL || 'admin@nreuv.com',
            `CONTENT CAPTURE SIGNAL: ${u.name}${what ? ' — ' + what : ''} (${kind})`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Possible content capture</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;"><strong style="color:#161616;">${u.name}</strong> (${u.email}, ${u.tier}) ${did}${what ? ` while viewing <strong style="color:#161616;">${what}</strong>` : ''}${where ? ` (page ${where})` : ''}. They were sent the automatic content reminder. Their lesson view carries their email watermarked across the content, so any leaked screenshot traces back to this account. </p>
             <p style="color:#7a5050;font-size:12px;line-height:1.7;">Caveat: browsers can only see PrintScreen keys and blocked copy/print attempts — macOS and phone screenshots are invisible to any website, which is why the watermark is the real protection.</p>`);
        } catch (e) { console.error('capture alert failed', e.message); }
        // The member gets a light reminder too, automatically, every time.
        // Team accounts are skipped.
        try {
          const [m] = await sql`SELECT name, email, role FROM users WHERE id = ${session.uid}`;
          if (m?.email && (m.role || 'member') !== 'admin') {
            const mail = captureReminderEmail(m.name);
            await sendEmail(m.email, mail.subject, mail.html);
          }
        } catch (e) { console.error('capture reminder failed', e.message); }
      }
      return res.json({ success: true });
    }

    // Member profile: headline ("what you do") and bio, shown on hover in the
    // community. The avatar itself uploads through /api/lesson-pdfs?kind=avatar.
    // Owner deal profile: the deal they are actually working on, in enough
    // detail that Dr. Merritt can refer to it before an advisory call or a DM.
    // Documents are uploaded to /api/lesson-pdfs?kind=deal and listed here;
    // links are kept as rows too.
    // Projects: an advisory client (or Owner) can have more than one. Each has
    // its own details and its own documents — uploaded, or a link. The first
    // project is mirrored into users.deal_profile so the team's quick views
    // (DM header, Users tab) keep working.
    const QUOTA = 50 * 1024 * 1024 * 1024; // 50GB of uploaded documents per client
    const clipDeal = (d) => {
      const clip = (v, n = 300) => { const t = String(v ?? '').trim().slice(0, n); return t || null; };
      return {
        name: clip(d.name, 160), location: clip(d.location, 160), phase: clip(d.phase, 60), product: clip(d.product, 120),
        units: clip(d.units, 40), tdc: clip(d.tdc, 60), site_control: clip(d.site_control, 160), financing_path: clip(d.financing_path, 120),
        sources_committed: clip(d.sources_committed, 600), sources_missing: clip(d.sources_missing, 600), gap: clip(d.gap, 60),
        timeline: clip(d.timeline, 200), team: clip(d.team, 400), blocker: clip(d.blocker, 600), wants: clip(d.wants, 600),
        notes: clip(d.notes, 8000), shared_notes: clip(d.shared_notes, 8000), archived: d.archived === true || d.archived === 'true' ? true : null,
        updated_at: new Date().toISOString(),
      };
    };
    const mirrorPrimary = async (uid) => {
      const [p] = await sql`SELECT details FROM projects WHERE user_id = ${uid} ORDER BY created_at ASC LIMIT 1`;
      await sql`UPDATE users SET deal_profile = ${p ? JSON.stringify(p.details) : null}::jsonb WHERE id = ${uid}`;
    };
    const listProjects = async (uid) => {
      let projects = await sql`SELECT id, name, details, created_at, updated_at FROM projects WHERE user_id = ${uid} ORDER BY created_at ASC`;
      if (projects.length === 0) {
        // Older accounts kept one deal on the user row — carry it over as the first project
        const [u] = await sql`SELECT deal_profile FROM users WHERE id = ${uid}`;
        if (u?.deal_profile) {
          await sql`INSERT INTO projects (user_id, name, details) VALUES (${uid}, ${u.deal_profile.name || 'My project'}, ${JSON.stringify(u.deal_profile)}::jsonb)`;
          projects = await sql`SELECT id, name, details, created_at, updated_at FROM projects WHERE user_id = ${uid} ORDER BY created_at ASC`;
          await sql`UPDATE deal_files SET project_id = ${projects[0].id} WHERE user_id = ${uid} AND project_id IS NULL`;
        }
      }
      const files = await sql`SELECT id, project_id, folder, title, url, kind, size, created_at FROM deal_files WHERE user_id = ${uid} ORDER BY created_at DESC`;
      const used = files.reduce((a, f) => a + Number(f.size || 0), 0);
      return { projects, files, used_bytes: used, quota_bytes: QUOTA };
    };
    if (action === 'projects' || action === 'deal_files') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      return res.json(await listProjects(session.uid));
    }
    if (action === 'project_save' || action === 'deal_profile') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      const details = clipDeal(req.body.deal || {});
      const name = String(req.body.name || details.name || '').trim().slice(0, 160) || 'My project';
      details.name = details.name || name;
      const id = Number(req.body.id) || 0;
      let row;
      if (id) {
        [row] = await sql`UPDATE projects SET name = ${name}, details = ${JSON.stringify(details)}::jsonb, updated_at = NOW() WHERE id = ${id} AND user_id = ${session.uid} RETURNING id, name, details, created_at, updated_at`;
        if (!row) return res.status(404).json({ error: 'Project not found' });
      } else {
        const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM projects WHERE user_id = ${session.uid}`;
        if (n >= 25) return res.status(400).json({ error: 'That is a lot of projects — 25 is the limit.' });
        [row] = await sql`INSERT INTO projects (user_id, name, details) VALUES (${session.uid}, ${name}, ${JSON.stringify(details)}::jsonb) RETURNING id, name, details, created_at, updated_at`;
      }
      await mirrorPrimary(session.uid);
      return res.json({ success: true, project: row, deal_profile: details });
    }
    if (action === 'project_remove') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      const id = Number(req.body.id) || 0;
      await sql`DELETE FROM deal_files WHERE project_id = ${id} AND user_id = ${session.uid}`;
      await sql`DELETE FROM projects WHERE id = ${id} AND user_id = ${session.uid}`;
      await mirrorPrimary(session.uid);
      return res.json({ success: true });
    }
    if (action === 'deal_file_add') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      const url = String(req.body.url || '').trim().slice(0, 600);
      const kind = req.body.kind === 'link' ? 'link' : 'file';
      const size = kind === 'file' ? Math.max(0, Number(req.body.size) || 0) : 0;
      const projectId = Number(req.body.project_id) || null;
      const folder = String(req.body.folder || '').trim().slice(0, 60) || null;
      if (!url) return res.status(400).json({ error: 'url required' });
      if (kind === 'link' && !/^https?:\/\//i.test(url)) return res.status(400).json({ error: 'Links must start with http' });
      if (kind === 'file' && !url.startsWith('/api/file?p=deal-docs')) return res.status(400).json({ error: 'Not an uploaded deal document' });
      if (projectId) { const [p] = await sql`SELECT id FROM projects WHERE id = ${projectId} AND user_id = ${session.uid}`; if (!p) return res.status(404).json({ error: 'Project not found' }); }
      if (size) {
        const [{ used }] = await sql`SELECT COALESCE(SUM(size), 0)::bigint AS used FROM deal_files WHERE user_id = ${session.uid}`;
        if (Number(used) + size > QUOTA) return res.status(400).json({ error: 'That would go past your 50GB of document storage. Remove something, or share this one as a link.' });
      }
      const [f] = await sql`INSERT INTO deal_files (user_id, project_id, folder, title, url, kind, size) VALUES (${session.uid}, ${projectId}, ${folder}, ${String(req.body.title || '').trim().slice(0, 160) || null}, ${url}, ${kind}, ${size}) RETURNING id, project_id, folder, title, url, kind, size, created_at`;
      return res.json({ file: f });
    }
    if (action === 'deal_file_remove') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      await sql`DELETE FROM deal_files WHERE id = ${Number(req.body.id)} AND user_id = ${session.uid}`;
      return res.json({ success: true });
    }

    if (action === 'update_profile') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Sign in required' });
      const headline = String(req.body.headline ?? '').trim().slice(0, 120) || null;
      const bio = String(req.body.bio ?? '').trim().slice(0, 500) || null;
      const company = String(req.body.company ?? '').trim().slice(0, 120) || null;
      const title = String(req.body.title ?? '').trim().slice(0, 120) || null;
      const location = String(req.body.location ?? '').trim().slice(0, 120) || null;
      // Name is optional here; an empty one keeps what is on file.
      const name = String(req.body.name ?? '').trim().slice(0, 120) || null;
      // The before-we-meet profile (see _migrate.js). LinkedIn must be a link.
      const str = (k, n) => String(req.body[k] ?? '').trim().slice(0, n) || null;
      let linkedin_url = str('linkedin_url', 200);
      if (linkedin_url && !/^https?:\/\//i.test(linkedin_url)) linkedin_url = 'https://' + linkedin_url;
      if (linkedin_url && !/^https?:\/\/([a-z]+\.)?linkedin\.com\//i.test(linkedin_url)) return res.status(400).json({ error: 'The LinkedIn link should start with linkedin.com/in/…' });
      const years_in_re = str('years_in_re', 60), background = str('background', 500), current_project = str('current_project', 500), project_stage = str('project_stage', 80), groundup_win = str('groundup_win', 500);
      const [row] = await sql`UPDATE users SET name = COALESCE(${name}, name), headline = ${headline}, bio = ${bio}, company = ${company}, title = ${title}, location = ${location},
          linkedin_url = ${linkedin_url}, years_in_re = ${years_in_re}, background = ${background}, current_project = ${current_project}, project_stage = ${project_stage}, groundup_win = ${groundup_win}
        WHERE id = ${session.uid} RETURNING name, headline, bio, company, title, location, linkedin_url, years_in_re, background, current_project, project_stage, groundup_win`;
      if (!row) return res.status(404).json({ error: 'Account not found' });
      return res.json({ success: true, ...row });
    }

    // First-run onboarding. Saves whatever they chose to answer and hands back
    // the recommendation, so a member who never joined the waitlist still gets
    // one. Every answer is optional — an empty run still returns a plan (Member,
    // the floor), because the plan step is the only required part of the flow.
    if (action === 'onboarding') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      const clip = (v, n = 160) => { const s = String(v ?? '').trim().slice(0, n); return s || null; };
      const learn = clip(req.body.learn), pain = clip(req.body.pain);
      const budget = clip(req.body.budget), source = clip(req.body.source);
      const role = clip(req.body.role);
      const phase = clip(req.body.phase), experience = clip(req.body.experience);
      const focus = clip(req.body.focus), goal = clip(req.body.goal, 400);
      // Profile fields double as onboarding answers — write them where the
      // profile already lives so the member page shows them without a second save.
      const company = clip(req.body.company, 120), title = clip(req.body.title, 120);
      const location = clip(req.body.location, 120);
      await sql`UPDATE users SET onb_learn = ${learn}, onb_pain = ${pain},
        onb_budget = ${budget}, onb_source = ${source}, onb_role = ${role}, onb_phase = ${phase},
        onb_experience = ${experience}, onb_focus = ${focus}, onb_goal = ${goal},
        company = COALESCE(${company}, company), title = COALESCE(${title}, title),
        location = COALESCE(${location}, location),
        onboarded_at = COALESCE(onboarded_at, NOW()) WHERE id = ${session.uid}`;
      // Founding pricing widens the budget bands, so tell the engine whether
      // this person is actually holding a seat before it recommends.
      const [u] = await sql`SELECT badges FROM users WHERE id = ${session.uid}`;
      const founding = Array.isArray(u?.badges) && u.badges.includes('founding25');
      const { recommendPlan } = await import('./waitlist.js');
      return res.json({ success: true, recommendation: recommendPlan({ learn, reason: pain, budget, founding_lnl: founding }) });
    }

    // A deal-specific ask is a qualified lead — log who raised their hand, where
    if (action === 'deal_lead') {
      const session = getSession(req);
      if (!session || !session.uid) return res.json({ success: true }); // signed-out clicks aren't leads yet
      const src = String(req.body.source || 'unknown').slice(0, 100);
      const [recent] = await sql`SELECT id FROM deal_leads WHERE user_id = ${session.uid} AND source = ${src} AND created_at > NOW() - interval '1 day'`;
      if (!recent) await sql`INSERT INTO deal_leads (user_id, source, created_at) VALUES (${session.uid}, ${src}, NOW())`;
      return res.json({ success: true });
    }

    // One-time IP agreement (recorded with a timestamp — this is the assent record)
    if (action === 'agree_ip') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      await sql`UPDATE users SET ip_agreed_at = COALESCE(ip_agreed_at, NOW()) WHERE id = ${session.uid}`;
      return res.json({ success: true });
    }

    // Logged-in password change (members and team alike)
    if (action === 'change_password') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      const { current_password, new_password } = req.body;
      if (!current_password || !new_password) return res.status(400).json({ error: 'Current and new password required' });
      if (new_password.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
      const [user] = await sql`SELECT id, password_hash FROM users WHERE id = ${session.uid}`;
      if (!user || !verifyPassword(current_password, user.password_hash)) {
        return res.status(401).json({ error: 'Current password is incorrect' });
      }
      await sql`UPDATE users SET password_hash = ${hashPassword(new_password)} WHERE id = ${user.id}`;
      return res.json({ success: true });
    }

    // 14-day one-course trial (first-10 waitlisters and referred signups).
    // They pick ONE course; the claim is once-per-account and can't be re-aimed.
    if (action === 'claim_trial_course') {
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      const courseId = /^mc\d+$/.test(req.body.course_id || '') ? req.body.course_id : null;
      if (!courseId) return res.status(400).json({ error: 'Pick a course' });
      const [u] = await sql`SELECT id, badges, referred_by, referred_code, membership_status FROM users WHERE id = ${session.uid}`;
      if (!u || u.membership_status !== 'active') return res.status(401).json({ error: 'Not signed in' });
      const eligible = (Array.isArray(u.badges) ? u.badges : []).includes('first10') || !!u.referred_by || !!u.referred_code;
      if (!eligible) return res.status(403).json({ error: 'No trial on this account' });
      const [prior] = await sql`SELECT id FROM entitlements WHERE user_id = ${u.id} AND source = 'referral_trial' LIMIT 1`;
      if (prior) return res.status(409).json({ error: 'Your trial has already been used' });
      const [ent] = await sql`INSERT INTO entitlements (user_id, course_id, source, expires_at, created_at)
        VALUES (${u.id}, ${courseId}, 'referral_trial', NOW() + interval '14 days', NOW()) RETURNING course_id, expires_at`;
      return res.json({ success: true, trial: ent });
    }

    // Free plan: the free-lesson perk is retired — free accounts see course
    // titles only. (Accounts that already claimed one keep it.)
    if (action === 'claim_free_lesson') {
      return res.status(403).json({ error: 'Lessons open with a membership or a course pass — free accounts can browse the full curriculum.' });
      // retired path below
      const session = getSession(req);
      if (!session || !session.uid) return res.status(401).json({ error: 'Not signed in' });
      const { key } = req.body;
      if (!key || !/^mc\d+:\d+$/.test(key)) return res.status(400).json({ error: 'Invalid lesson key' });
      const [user] = await sql`
        UPDATE users SET free_lesson_key = ${key}
        WHERE id = ${session.uid} AND (free_lesson_key IS NULL OR free_lesson_key = ${key})
        RETURNING id, name, email, tier, role, membership_status, free_lesson_key, created_at
      `;
      if (!user) return res.status(409).json({ error: 'Free lesson already used' });
      return res.json({ user });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

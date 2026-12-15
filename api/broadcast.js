import Stripe from 'stripe';
import { neon } from '@neondatabase/serverless';
import { requireAdmin } from './_utils.js';
import { sendBulk, sendEmail, siteUrl, broadcastEmail, eventEmail, lnlReminderEmail, meetingEmail, dealSupportNudgeEmail, passExpiryEmail, waitlistConfirmEmail, retainerInterestEmail, countdownEmail, recommendEmail, launchEmail, foundingThanksEmail, firstName } from './_email.js';
import { recommendPlan, sendRecommendBatch, sendLaunchBatch, logEmails } from './waitlist.js';
import { foundingSeats } from './stripe.js';
import { issues as WEEKLY_ISSUES, htmlFor as weeklyHtml } from './_weekly.js';
// Who gets the Thursday weekly: 'no_account' = waitlist people without an account; 'all' = whole waitlist.
const WEEKLY_AUDIENCE = 'no_account';
import { insiderReminderEmail, insiderLaunchMorningEmail, generalFoundingEmail, generalHeadsUpEmail, generalSeatsTomorrowEmail, NEWSLETTER_ISSUES, newsletterEmail } from './_email.js';
import { referredRevenue, rungFor } from './referrals.js';
import { foundingDaily, foundingWelcome, howToJoin, contactNotePreview, contactNoteSend, replyDraftsToGina, freePlanNote } from './_founding_daily.js';
import { contactCardEmail } from './_email.js';

// Team email tools: send a custom email or an event announcement to a segment.
// Audiences: all | Free | Basic | Premium | Elite | lnl (active Lunch & Learn access)

async function recipients(sql, audience) {
  // Qualified leads — anyone who's asked a deal-specific question (deal_leads table)
  if (audience === 'leads') {
    return sql`
      SELECT DISTINCT u.name, u.email FROM deal_leads d
      JOIN users u ON u.id = d.user_id
      WHERE u.membership_status = 'active'`;
  }
  if (audience === 'lnl') {
    return sql`
      SELECT DISTINCT u.name, u.email FROM entitlements e
      JOIN users u ON u.id = e.user_id
      WHERE e.course_id = 'lunchlearn' AND (e.expires_at IS NULL OR e.expires_at > NOW())`;
  }
  if (['Free', 'Basic', 'Builder', 'Premium', 'Elite'].includes(audience)) {
    return sql`SELECT name, email FROM users WHERE tier = ${audience} AND membership_status = 'active'`;
  }
  if (audience === 'paid') {
    return sql`SELECT name, email FROM users WHERE tier IN ('Basic','Premium','Elite') AND membership_status = 'active'`;
  }
  return sql`SELECT name, email FROM users WHERE membership_status = 'active'`;
}

// A scheduled send that fails must not fail quietly. Every caught error in the
// cron goes out as an email to Dakotah and the GroundUp inbox, and as an
// `error` update to the Vantage automations dashboard (which also emails her).
const ALERT_TO = [process.env.ALERT_EMAIL || 'dakotah@dakjencreative.com', process.env.ADMIN_EMAIL || 'admin@nreuv.com'];
// One heads-up a day when a general-list send is waiting on the team's approval
async function holdAlert(sql, what) {
  try {
    const key = 'general_launch_hold_' + new Date().toISOString().slice(0, 10);
    const [r] = await sql`INSERT INTO settings (key, value) VALUES (${key}, 'alerted') ON CONFLICT (key) DO NOTHING RETURNING key`;
    if (!r) return;
    const { teamAlert } = await import('./_email.js');
    await teamAlert(`Waiting on your OK: ${what} to the general waitlist`, `<p style="color:#444444;font-size:14px;line-height:1.8;">${what} to the general waitlist is ready but has not been approved, so it did not send. Approve the wording and it goes on the next daily run.</p>`);
  } catch (e) { console.error('hold alert failed', e.message); }
}

async function alertFailure(step, err, extra) {
  const msg = (err && err.stack) ? err.stack.split('\n').slice(0, 4).join('\n') : String(err);
  console.error('[cron failure]', step, msg);
  const esc = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  for (const to of [...new Set(ALERT_TO)]) {
    try { await sendEmail(to, `GroundUp cron FAILED — ${step}`,
      `<h2 style="color:#b80101;font-size:22px;margin:0 0 14px;">A scheduled job failed: ${esc(step)}</h2>
       <p style="color:#444444;font-size:14px;line-height:1.8;">The daily run at ${new Date().toLocaleString('en-US', { timeZone: 'America/New_York' })} ET hit an error in <strong>${esc(step)}</strong>. Whatever that step sends did not go out. It will retry on the next run, but the cause needs a look.</p>
       <pre style="background:#faf7f7;border:1px solid #e5dccf;border-radius:10px;padding:14px 18px;font-size:12px;white-space:pre-wrap;color:#333;">${esc(msg)}${extra ? '\n\n' + esc(JSON.stringify(extra)) : ''}</pre>`); } catch {}
  }
  try {
    await fetch('https://vantage.dakjencreative.com/api/ai-updates', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + (process.env.VANTAGE_TOKEN || 'OG0eSn2lcSRbkGda1got2TQYJusucP') },
      body: JSON.stringify({ automation: 'GroundUp daily cron', category: 'GroundUp', kind: 'error', title: `Failed: ${step}`, body: msg.slice(0, 1500) }) });
  } catch {}
}

export default async function handler(req, res) {
  // Launch day, 4 PM: the four insiders who clicked while the buttons were
  // broken. ?dry=1 returns the version marker and the list without sending.
  // Daily founding notes: a look at what a given day would send, and to whom.
  // Never sends. /api/broadcast?send=foundingdaily&key=<ops token>&day=2026-11-14
  if (req.method === 'GET' && req.query.send === 'foundingdaily' && req.query.key) {
    const sql = neon(process.env.DATABASE_URL);
    const [tok] = await sql`SELECT value FROM settings WHERE key = 'ops_token'`;
    if (!tok?.value || tok.value !== String(req.query.key)) return res.status(403).json({ error: 'forbidden' });
    if (req.query.what === 'howto') return res.json(await howToJoin(sql, { dry: true, ...(req.query.day ? { day: String(req.query.day) } : {}) }));
    return res.json(await foundingDaily(sql, { dry: true, ...(req.query.day ? { day: String(req.query.day) } : {}) }));
  }
  // Preview of the "save us as a contact" email. It can only ever go to
  // Dakotah's inbox, through Brevo like every other GroundUp email.
  if (req.method === 'GET' && req.query.send === 'contactpreview' && req.query.key) {
    const sql = neon(process.env.DATABASE_URL);
    const [tok] = await sql`SELECT value FROM settings WHERE key = 'ops_token'`;
    if (!tok?.value || tok.value !== String(req.query.key)) return res.status(403).json({ error: 'forbidden' });
    if (req.query.what === 'text') return res.json(await contactNotePreview(sql));
    // The real send, to everyone, once each. &dry=1 lists who would get it.
    // Free-account notes: &n=1..3 picks the note, &dry=1 lists who would get it.
    if (req.query.what === 'freeplan') return res.json(await freePlanNote(sql, { dry: req.query.dry === '1', index: Math.min(3, Math.max(1, parseInt(req.query.n, 10) || 1)) }));
    if (req.query.what === 'ginadrafts') return res.json(await replyDraftsToGina(sql));
    if (req.query.what === 'everyone') return res.json(await contactNoteSend(sql, { dry: req.query.dry === '1' }));
    const mail = contactCardEmail('Dakotah');
    const ok = await sendEmail('dakotah@dakjencreative.com', '[PREVIEW] ' + mail.subject, mail.html);
    await logEmails(sql, 'preview — save our contact', 'preview', mail.subject, [{ name: 'Dakotah Jennifer', email: 'dakotah@dakjencreative.com', ok: !!ok }]);
    return res.json({ v: 'cp1', sent: !!ok });
  }
  if (req.method === 'GET' && req.query.send === 'clickers' && req.query.key) {
    const sql = neon(process.env.DATABASE_URL);
    const [tok] = await sql`SELECT value FROM settings WHERE key = 'ops_token'`;
    if (!tok?.value || tok.value !== String(req.query.key)) return res.status(403).json({ error: 'forbidden' });
    const EMAILS = ['latrenda.perry@live.com', 'modular@roahousing.com', 'brit@blaholdingsllc.com', 'jason.paulateer@53.com'];
    const rows = await sql`SELECT name, email FROM waitlist WHERE LOWER(email) = ANY(${EMAILS})`;
    if (req.query.dry === '1') return res.json({ v: 'clickers1', to: rows });
    const { clickerOpenEmail } = await import('./_email.js');
    const seats = await foundingSeats(sql);
    const out = [];
    for (const r of rows) {
      const mail = clickerOpenEmail(r.name, { seatsLeft: seats.remaining, link: `${siteUrl()}/?join=1&email=${encodeURIComponent(r.email)}` });
      const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true });
      out.push({ email: r.email, name: r.name, ok: !!ok });
      await logEmails(sql, 'launch clickers — open to you', 'insider', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
    }
    return res.json({ v: 'clickers1', sent: out });
  }
  if (req.method === 'GET' && req.query.send === 'evening' && req.query.key && req.query.dry === '1') {
    const sql = neon(process.env.DATABASE_URL);
    const [tok] = await sql`SELECT value FROM settings WHERE key = 'ops_token'`;
    if (!tok?.value || tok.value !== String(req.query.key)) return res.status(403).json({ error: 'forbidden' });
    return res.json(await insiderEveningSend(sql, { dry: true }));
  }
  // Read-only, launch day: open/click counts per subject, from Brevo, for the
  // launch emails. Authed by settings.ops_token, set and removed from the terminal.
  if (req.method === 'GET' && req.query.stats === 'launch' && req.query.key) {
    const sql = neon(process.env.DATABASE_URL);
    const [tok] = await sql`SELECT value FROM settings WHERE key = 'ops_token'`;
    if (!tok?.value || tok.value !== String(req.query.key)) return res.status(403).json({ error: 'forbidden' });
    const key = process.env.BREVO_API_KEY;
    if (!key) return res.status(502).json({ error: 'Brevo is not configured' });
    const H = { 'api-key': key, accept: 'application/json' };
    const events = [];
    for (let off = 0; off < 5000; off += 500) {
      const r = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?limit=500&offset=${off}&days=2&sort=desc`, { headers: H });
      if (!r.ok) break;
      const j = await r.json(); const ev = j.events || []; events.push(...ev); if (ev.length < 500) break;
    }
    const by = {};
    for (const e of events) {
      const k = (e.subject || '').replace(/^[^,]*, /, '').replace(/\d+ left$/, 'N left');
      const b = by[k] ||= { delivered: new Set(), opened: new Set(), clicked: new Set(), bounced: new Set() };
      if (e.event === 'delivered') b.delivered.add(e.email);
      else if (e.event === 'opened' || e.event === 'uniqueOpened') b.opened.add(e.email);
      else if (e.event === 'clicks' || e.event === 'clicked') b.clicked.add(e.email);
      else if (/bounce/i.test(e.event)) b.bounced.add(e.email);
    }
    const out = Object.fromEntries(Object.entries(by).map(([k, b]) => [k, { delivered: b.delivered.size, opened: b.opened.size, clicked: b.clicked.size, bounced: b.bounced.size, openedBy: [...b.opened], clickedBy: [...b.clicked] }]));
    return res.json({ v: 'stats2', events: events.length, bySubject: out });
  }
  // Vercel daily cron: nudge anyone whose course pass just expired — 7 days to
  // extend, or 15% off an annual membership. Authed by CRON_SECRET, which
  // Vercel attaches to cron requests automatically.
  if (req.method === 'GET' && process.env.CRON_SECRET && req.headers.authorization === `Bearer ${process.env.CRON_SECRET}`) {
    try { return await cronRun(req, res); } catch (e) { await alertFailure('daily run (uncaught)', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  return handlerRest(req, res);
}

// 6 AM Eastern, every day (vercel.json, ?report=1): what the last 24 hours
// brought in and what went out, to Dakotah. Purchases, new paid members,
// founding seats, every email by kind, quiz results and scoping requests.
async function dailyReport(sql) {
  const since = new Date(Date.now() - 24 * 3600000);
  const money = (c) => '$' + (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
  const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const purchases = await sql`SELECT l.item, l.category, l.gross_cents, l.net_cents, l.status, l.created_at, u.name, u.email
    FROM revenue_ledger l LEFT JOIN users u ON u.stripe_customer_id = l.customer_id WHERE l.created_at >= ${since} ORDER BY l.created_at DESC`;
  const paidMembers = await sql`SELECT name, email, tier, badges, tier_since FROM users WHERE tier_since >= ${since} AND tier IN ('Basic','Builder','Premium','Elite') AND NOT COALESCE(comped, FALSE) ORDER BY tier_since DESC`;
  const seats = await foundingSeats(sql);
  const emails = await sql`SELECT kind, list, COUNT(*)::int AS n, SUM(CASE WHEN ok THEN 1 ELSE 0 END)::int AS ok FROM email_log WHERE created_at >= ${since} GROUP BY kind, list ORDER BY n DESC`;
  const emailTotal = emails.reduce((a, r) => a + r.n, 0);
  // Every member/waitlist email batch of the past 7 days, with clicks from Brevo.
  // Clicks, not opens: Apple Mail hides opens, and an open the second a mail lands
  // is the app pre-loading images. Personalized subjects are matched one by one.
  const weekAgo = new Date(Date.now() - 7 * 86400000);
  let clickRows = [];
  try {
    const batches = await sql`SELECT kind, list, DATE(created_at) AS day, MIN(created_at) AS first_at, COUNT(*)::int AS n
      FROM email_log WHERE ok = TRUE AND created_at >= ${weekAgo} AND kind NOT ILIKE 'preview%'
        AND recipient_email NOT IN ('dakotah@dakjencreative.com', 'djmj@nreuv.com', 'admin@nreuv.com', 'gmerritt@nreuv.com')
      GROUP BY kind, list, DATE(created_at) ORDER BY first_at DESC`;
    for (const b of batches) {
      const recips = await sql`SELECT recipient_name AS name, LOWER(recipient_email) AS email, subject FROM email_log WHERE kind = ${b.kind} AND COALESCE(list,'all') = ${b.list || 'all'} AND DATE(created_at) = ${b.day} AND ok = TRUE`;
      const rep = await engagementFor([...new Set(recips.map(r => r.subject).filter(Boolean))], new Date(b.first_at), recips);
      clickRows.push({ ...b, sent: recips.length, clicked: rep.clicked.length, who: rep.clicked.map(r => r.name || r.email) });
    }
  } catch (e) { console.error('daily clicks failed', e.message); }
  let quizzes = [], scoping = [];
  try { quizzes = await sql`SELECT name, email, outcome FROM quiz_results WHERE created_at >= ${since} ORDER BY created_at DESC`; } catch {}
  try { scoping = await sql`SELECT name, email, stage FROM scoping_requests WHERE created_at >= ${since} ORDER BY created_at DESC`; } catch {}
  const signups = await sql`SELECT COUNT(*)::int AS n FROM users WHERE created_at >= ${since}`;
  const gross = purchases.reduce((a, p) => a + Number(p.gross_cents || 0), 0);
  const dateText = new Date().toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' });
  const row = (cells) => `<tr>${cells.map(c => `<td style="padding:6px 10px;border-top:1px solid #eee8de;font-size:13px;color:#333333;">${c}</td>`).join('')}</tr>`;
  const table = (head, rows) => rows.length ? `<table style="border-collapse:collapse;width:100%;margin:8px 0 18px;"><tr>${head.map(h => `<th style="text-align:left;padding:6px 10px;font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#8a7070;">${h}</th>`).join('')}</tr>${rows.join('')}</table>` : `<p style="color:#8a8a8a;font-size:13px;margin:4px 0 18px;">None.</p>`;
  const h = (t) => `<div style="font-size:10px;color:#b80101;letter-spacing:2px;text-transform:uppercase;font-weight:bold;margin:18px 0 4px;">${t}</div>`;
  const html = `
    <h2 style="color:#161616;font-size:22px;margin:0 0 6px;">GroundUp, last 24 hours</h2>
    <p style="color:#666666;font-size:13px;margin:0 0 14px;">${esc(dateText)}, 6 AM Eastern. ${purchases.length} purchase${purchases.length === 1 ? '' : 's'} (${money(gross)} gross), ${paidMembers.length} new paid member${paidMembers.length === 1 ? '' : 's'}, ${signups[0]?.n || 0} new account${(signups[0]?.n || 0) === 1 ? '' : 's'}, ${emailTotal} email${emailTotal === 1 ? '' : 's'} sent. Founding seats: ${seats.taken} of ${seats.cap} taken.</p>
    ${h('Purchases')}${table(['When (ET)', 'Who', 'Item', 'Gross', 'Net', 'Status'], purchases.map(p => row([esc(new Date(p.created_at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })), esc(p.name || p.email || p.customer_id || '?'), esc(p.item), money(p.gross_cents), money(p.net_cents), esc(p.status)])))}
    ${h('New paid members')}${table(['Name', 'Email', 'Plan', 'Founding'], paidMembers.map(m => row([esc(m.name), esc(m.email), esc(m.tier), (Array.isArray(m.badges) ? m.badges : []).includes('founding25') ? '✦ yes' : ''])))}
    ${h('Emails sent')}${table(['Kind', 'List', 'Sent', 'Delivered to Brevo'], emails.map(e => row([esc(e.kind), esc(e.list || ''), e.n, e.ok])))}
    ${h('Clicks, last 7 days of sends')}${table(['Sent (ET)', 'Email', 'List', 'Sent to', 'Clicked', 'Who clicked'], clickRows.map(c => row([esc(new Date(c.first_at).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })), esc(c.kind), esc(c.list || ''), c.sent, `<strong style="color:${c.clicked ? '#1a7a3a' : '#333333'};">${c.clicked}</strong>`, esc(c.who.join(', ') || '—')])))}
    ${h('Get Started quiz')}${table(['Name', 'Email', 'Read'], quizzes.map(q => row([esc(q.name), esc(q.email), esc(q.outcome)])))}
    ${h('Scoping call requests')}${table(['Name', 'Email', 'Where they are'], scoping.map(s => row([esc(s.name), esc(s.email), esc(s.stage || '')])))}
    <p style="color:#7a5050;font-size:12px;line-height:1.7;">Full detail: Admin → Revenue, Users, Waitlist and Email. This report comes every morning at 6 AM Eastern.</p>`;
  const to = process.env.REPORT_EMAIL || 'dakotah@dakjencreative.com';
  await sendEmail(to, `GroundUp daily: ${purchases.length} purchase${purchases.length === 1 ? '' : 's'}, ${paidMembers.length} new paid, ${emailTotal} emails`, html);
  return { purchases: purchases.length, paid: paidMembers.length, emails: emailTotal };
}

// Launch day, 2 PM Eastern (vercel.json, ?launchday=1, Nov 1 only): if anyone
// has bought anything since the doors opened, Gina gets a note with the
// numbers and a congratulations. No purchases, no email. Sends once.
async function launchDayUpdate(sql) {
  const [done] = await sql`SELECT value FROM settings WHERE key = 'launchday_update_sent'`;
  if (done?.value) return { skipped: 'already sent' };
  const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
  const since = ins?.value ? new Date(ins.value) : new Date(Date.now() - 14 * 3600000);
  const purchases = await sql`SELECT l.item, l.gross_cents, l.status, l.created_at, u.name FROM revenue_ledger l LEFT JOIN users u ON u.stripe_customer_id = l.customer_id
    WHERE l.created_at >= ${since} AND l.status IS DISTINCT FROM 'refunded' ORDER BY l.created_at`;
  if (!purchases.length) return { skipped: 'no purchases yet' };
  const money = (c) => '$' + (Number(c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2 });
  const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const [{ n: emailsSent }] = await sql`SELECT COUNT(*)::int AS n FROM email_log WHERE created_at >= ${since} AND ok`;
  const paid = await sql`SELECT name, tier, badges FROM users WHERE tier_since >= ${since} AND tier IN ('Basic','Builder','Premium','Elite') AND NOT COALESCE(comped, FALSE) ORDER BY tier_since`;
  const seats = await foundingSeats(sql);
  const gross = purchases.reduce((a, p) => a + Number(p.gross_cents || 0), 0);
  const founding = paid.filter(m => (Array.isArray(m.badges) ? m.badges : []).includes('founding25')).length;
  const html = `
    <h2 style="color:#161616;font-size:24px;line-height:1.2;margin:0 0 12px;">Congratulations, Dr. Merritt. GroundUp is open, and people are buying.</h2>
    <p style="color:#444444;font-size:14px;line-height:1.8;">Fourteen hours in, here is where launch day stands as of 2 PM Eastern.</p>
    <table style="border-collapse:collapse;margin:14px 0 18px;">
      <tr><td style="padding:6px 14px 6px 0;color:#8a7070;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Purchases</td><td style="padding:6px 0;color:#161616;font-size:16px;font-weight:bold;">${purchases.length} · ${money(gross)}</td></tr>
      <tr><td style="padding:6px 14px 6px 0;color:#8a7070;font-size:12px;letter-spacing:1px;text-transform:uppercase;">New paid members</td><td style="padding:6px 0;color:#161616;font-size:16px;font-weight:bold;">${paid.length}${founding ? ` (${founding} founding)` : ''}</td></tr>
      <tr><td style="padding:6px 14px 6px 0;color:#8a7070;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Founding seats</td><td style="padding:6px 0;color:#161616;font-size:16px;font-weight:bold;">${seats.taken} of ${seats.cap} taken</td></tr>
      <tr><td style="padding:6px 14px 6px 0;color:#8a7070;font-size:12px;letter-spacing:1px;text-transform:uppercase;">Emails sent since midnight</td><td style="padding:6px 0;color:#161616;font-size:16px;font-weight:bold;">${emailsSent}</td></tr>
    </table>
    <div style="font-size:10px;color:#b80101;letter-spacing:2px;text-transform:uppercase;font-weight:bold;margin:6px 0 6px;">What was bought</div>
    ${purchases.map(p => `<p style="color:#444444;font-size:13.5px;line-height:1.7;margin:0 0 4px;"><strong style="color:#161616;">${esc(p.name || 'A member')}</strong> · ${esc(p.item)} · ${money(p.gross_cents)} · ${esc(new Date(p.created_at).toLocaleTimeString('en-US', { timeZone: 'America/New_York', hour: 'numeric', minute: '2-digit' }))}</p>`).join('')}
    <p style="color:#444444;font-size:14px;line-height:1.8;margin-top:18px;">Thirty years of work, and the first people just paid to learn from it. The insider window stays open through Thursday night. Dakotah's daily 6 AM report carries the running totals from here.</p>`;
  const ok = await sendEmail('gmerritt@nreuv.com', `Launch day: ${purchases.length} purchase${purchases.length === 1 ? '' : 's'} so far. Congratulations.`, html);
  await sql`INSERT INTO settings (key, value) VALUES ('launchday_update_sent', ${new Date().toISOString()}) ON CONFLICT (key) DO UPDATE SET value = ${new Date().toISOString()}`;
  return { sent: !!ok, purchases: purchases.length, emailsSent };
}

// Launch night, 10 PM Eastern (vercel.json ?evening=1, Nov 1 only): every
// insider who has not joined, except the four who got the 4 PM note. Once.
async function insiderEveningSend(sql, { dry = false } = {}) {
  const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_insider_evening'`;
  if (done?.value && !dry) return { skipped: 'already sent' };
  const SKIP = new Set(['latrenda.perry@live.com', 'modular@roahousing.com', 'brit@blaholdingsllc.com', 'jason.paulateer@53.com']);
  const joined = new Set((await sql`SELECT LOWER(email) AS email FROM users WHERE membership_status = 'active' AND tier IS DISTINCT FROM 'Free'`).map(r => r.email));
  const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'insider' AND NOT COALESCE(comped, FALSE)`)
    .filter(r => !joined.has(String(r.email).toLowerCase()) && !SKIP.has(String(r.email).toLowerCase()));
  if (dry) return { v: 'evening1', to: rows };
  const { insiderEveningEmail } = await import('./_email.js');
  const seats = await foundingSeats(sql);
  const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
  const [wd] = await sql`SELECT value FROM settings WHERE key = 'insider_window_days'`;
  const closesAt = new Date(ins.value).getTime() + (Math.max(1, parseInt(wd?.value, 10) || 5)) * 86400000;
  const closesText = new Date(closesAt).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
  let n = 0; const out = [];
  for (const r of rows) {
    const mail = insiderEveningEmail(r.name, { seatsLeft: seats.remaining, seatsTaken: seats.taken, closesText, link: `${siteUrl()}/?join=1&email=${encodeURIComponent(r.email)}` });
    const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
    out.push({ email: r.email, ok: !!ok });
    await logEmails(sql, 'launch night — seats are going', 'insider', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
  }
  await sql`INSERT INTO settings (key, value) VALUES ('drip_insider_evening', ${new Date().toISOString()}) ON CONFLICT (key) DO UPDATE SET value = ${new Date().toISOString()}`;
  return { v: 'evening1', sent: n, of: rows.length, detail: out };
}

async function cronRun(req, res) {
  if (req.query.evening === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try { return res.json({ success: true, evening: await insiderEveningSend(sql) }); }
    catch (e) { await alertFailure('launch night email failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  if (req.query.foundingwelcome === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try {
      const foundingwelcome = await foundingWelcome(sql);
      // The one-time step-by-step note rides the same 9 AM run (Nov 18 only).
      let howto = null;
      try { howto = await howToJoin(sql); } catch (e) { await alertFailure('how-to-join email failed', e); howto = { error: String(e?.message || e) }; }
      return res.json({ success: true, foundingwelcome, howto });
    }
    catch (e) { await alertFailure('founding email for late signup failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  if (req.query.freeplan === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try { return res.json({ success: true, freeplan: await freePlanNote(sql) }); }
    catch (e) { await alertFailure('free plan note failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  if (req.query.foundingdaily === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try { return res.json({ success: true, foundingdaily: await foundingDaily(sql) }); }
    catch (e) { await alertFailure('daily founding note failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  if (req.query.launchday === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try { return res.json({ success: true, launchday: await launchDayUpdate(sql) }); }
    catch (e) { await alertFailure('launch day update failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  if (req.query.report === '1') {
    const sql = neon(process.env.DATABASE_URL);
    try { return res.json({ success: true, report: await dailyReport(sql) }); }
    catch (e) { await alertFailure('daily report failed', e); return res.status(500).json({ error: String(e?.message || e) }); }
  }
  {
    const sql = neon(process.env.DATABASE_URL);
    // The 8 AM Eastern run (vercel.json, ?drip=1) sends only the launch emails, so
    // they land in the morning instead of at the 11 AM daily run.
    const dripOnly = req.query.drip === '1';
    const rows = dripOnly ? [] : await sql`
      SELECT e.id, e.course_id, u.name, u.email FROM entitlements e
      JOIN users u ON u.id = e.user_id
      WHERE e.source = 'stripe_onetime' AND e.course_id != 'lunchlearn'
        AND e.expires_at < NOW() AND e.expires_at > NOW() - interval '3 days'
        AND u.membership_status = 'active' AND u.tier = 'Free'`;
    let sent = 0;
    for (const r of rows) {
      const mail = passExpiryEmail(r.name, r.course_id !== 'all');
      const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true });
      if (ok) { sent++; await sql`UPDATE entitlements SET source = 'stripe_onetime_nudged' WHERE id = ${r.id}`; }
    }

    // Lifetime Pass Builder years that have run out: revert to Free — but only
    // accounts with no Stripe billing, so a real Builder subscription is never touched.
    const expiredBuilders = dripOnly ? [] : await sql`
      SELECT DISTINCT u.id, u.name, u.email FROM users u
      JOIN entitlements e ON e.user_id = u.id AND e.course_id = 'builder_year' AND e.source = 'lifetime' AND e.expires_at < NOW()
      WHERE u.tier = 'Builder' AND u.stripe_customer_id IS NULL AND COALESCE(u.role, 'member') = 'member'`;
    for (const b of expiredBuilders) {
      await sql`UPDATE users SET tier = 'Free' WHERE id = ${b.id}`;
      await sql`UPDATE entitlements SET source = 'lifetime_done' WHERE user_id = ${b.id} AND course_id = 'builder_year' AND source = 'lifetime'`;
      await sendEmail(b.email, 'Your Lifetime Pass — the year of Builder has wrapped',
        `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Your courses are yours forever, ${firstName(b.name)}.</h2>
         <p style="color:#444444;font-size:14px;line-height:1.8;">The free year of Builder that came with your Lifetime Pass has ended. Nothing changes about the heart of it: <strong style="color:#161616;">every course and every Lunch & Learn stays yours in perpetuity</strong>, and office hours run through your first five years. Want the community back — posting, live Lunch & Learns, the recording library? Any membership picks it right back up.</p>
         <a href="https://community.drginamerritt.net/pricing" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;margin-top:8px;">See Memberships</a>`);
    }

    // Scheduled lesson drops: any lesson whose release date has arrived flips
    // to published, and paid members hear about the day's new lessons in one
    // email. Idempotent — a flipped lesson is no longer a draft.
    if (!dripOnly) {
      try {
        const courses = await sql`SELECT id, title, lessons, hidden FROM courses`;
        const dropped = [];
        for (const c of courses) {
          const lessons = (typeof c.lessons === 'string' ? JSON.parse(c.lessons) : c.lessons) || [];
          let changed = false;
          for (const l of lessons) {
            if (l.draft && l.release_at && new Date(l.release_at) <= new Date()) { delete l.draft; delete l.drop; delete l.release_at; changed = true; if (!c.hidden) dropped.push({ course: c.title, courseId: c.id, title: l.title }); }
          }
          if (changed) await sql`UPDATE courses SET lessons = ${JSON.stringify(lessons)}::jsonb WHERE id = ${c.id}`;
        }
        if (dropped.length) {
          const esc = (x) => String(x || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
          const members = await sql`SELECT name, email FROM users WHERE tier IN ('Basic','Builder','Premium','Elite') AND membership_status = 'active' AND COALESCE(role,'member') = 'member'`;
          const list = dropped.map(d => `<li style="margin:0 0 8px;"><strong style="color:#161616;">${esc(d.title)}</strong><br><span style="color:#7a5050;font-size:12.5px;">${esc(d.course)}</span></li>`).join('');
          const subject = dropped.length === 1 ? `New lesson: ${dropped[0].title}` : `${dropped.length} new lessons in GroundUp`;
          for (const m of members) {
            await sendEmail(m.email, subject,
              `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">${dropped.length === 1 ? 'A new lesson just dropped' : dropped.length + ' new lessons just dropped'}, ${esc(firstName(m.name))}.</h2>
               <ul style="color:#444444;font-size:14px;line-height:1.7;padding-left:20px;margin:0 0 18px;">${list}</ul>
               <a href="https://community.drginamerritt.net/courses" style="display:inline-block;background:#b80101;color:#fff;border-radius:8px;padding:12px 26px;font-weight:bold;font-size:14px;text-decoration:none;">Open the courses</a>`, { marketing: true });
          }
          console.log('lesson drops announced', dropped.length, 'to', members.length);
        }
      } catch (e) { await alertFailure('lesson drop run failed', e); }
    }

    // Launch drip, driven by the countdown dates set in the admin: 14 days out
    // a save-the-date countdown, 7 days out each person's plan recommendation,
    // and the launch email (pay link, or the retainer discovery-call invite)
    // once the date arrives. Per list, idempotent — the countdown via a
    // settings flag, the other two via each row's notified flags.
    const drip = {};
    for (const list of ['insider', 'general']) {
      const key = list === 'insider' ? 'launch_insider_at' : 'launch_at';
      const [lr] = await sql`SELECT value FROM settings WHERE key = ${key}`;
      if (!lr?.value || isNaN(Date.parse(lr.value))) continue;
      const msLeft = new Date(lr.value) - Date.now();
      const DAY = 86400000;
      try {
        const sendCountdown = async (stage, flag) => {
          const [done] = await sql`SELECT value FROM settings WHERE key = ${flag}`;
          if (done?.value) return;
          // General list, Nov 29: the plain-text note with no founding mention
          // (Dakotah, Nov 22), and only once the team has approved the wording.
          if (list === 'general') {
            const G = await import('./_general_launch.js');
            if (!(await G.generalApproved(sql))) { await holdAlert(sql, 'the "GroundUp opens Tuesday" note'); return; }
            const entries = await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'general' AND NOT COALESCE(comped, FALSE)`;
            const rows = [];
            for (const r of entries) { const m = G.generalTwoDays(r.name); rows.push({ name: r.name, email: r.email, ok: await G.sendPlainText(r.email, m.subject, m.text) }); }
            drip[list + '_countdown_' + stage.replace(' ', '')] = rows.filter(r => r.ok).length;
            await logEmails(sql, `countdown — ${stage}`, list, G.generalTwoDays('').subject, rows);
            await sql`INSERT INTO settings (key, value) VALUES (${flag}, 'sent') ON CONFLICT (key) DO UPDATE SET value = 'sent'`;
            return;
          }
          const entries = await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = ${list} AND NOT COALESCE(comped, FALSE)`;
          if (entries.length) {
            const launchText = new Date(lr.value).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
            const mail = countdownEmail(stage, launchText, list);
            const n = await sendBulk(entries, mail.subject, mail.html);
            drip[list + '_countdown_' + stage.replace(' ', '')] = n;
            await logEmails(sql, `countdown — ${stage}`, list, mail.subject, entries.map(r => ({ name: r.name, email: r.email, ok: true })));
          }
          await sql`INSERT INTO settings (key, value) VALUES (${flag}, 'sent') ON CONFLICT (key) DO UPDATE SET value = 'sent'`;
        };
        if (msLeft <= 0) {
          const r = await sendLaunchBatch(sql, list);
          if (r.held) await holdAlert(sql, 'the "GroundUp is open" note');
          if (r.total) drip[list + '_launch'] = r.sent;
        } else if (msLeft <= 2 * DAY) {
          // Final stretch: make sure recommendations went out, then the 2-day hype
          const r = list === 'general' ? { total: 0 } : await sendRecommendBatch(sql, list); // general: folded into the Dec 1 note
          if (r.total) drip[list + '_recommend'] = r.sent;
          await sendCountdown('2 days', 'drip_countdown2_' + list);
        } else if (msLeft <= 7 * DAY) {
          const r = list === 'general' ? { total: 0 } : await sendRecommendBatch(sql, list); // general: folded into the Dec 1 note
          if (r.total) drip[list + '_recommend'] = r.sent;
        } else if (msLeft <= 14 * DAY) {
          await sendCountdown('2 weeks', 'drip_countdown14_' + list);
        }
      } catch (e) { await alertFailure('launch drip — ' + list, e); }
    }

    // PAYOUTS ON THE 15TH AND THE 30TH (Dakotah, Nov 22, 2026): see api/_payouts.js.
    // The 15th keeps $1,000 in Stripe, the 30th keeps $500; everything above that
    // which is past its 5-day refund window goes out, split NREUV / DakJen.
    let payout = null;
    if (!dripOnly && process.env.STRIPE_SECRET_KEY && process.env.NREUV_CONNECT_ACCOUNT) {
      try {
        const { runPayout } = await import('./_payouts.js');
        const r = await runPayout(sql, new Stripe(process.env.STRIPE_SECRET_KEY), { alert: alertFailure });
        payout = r;
        if (r.payday) {
          const { teamAlert } = await import('./_email.js');
          const m = (c) => '$' + ((c || 0) / 100).toFixed(2);
          await teamAlert(`Payout ${r.payday}: ${m(r.nreuv)} to NREUV · ${m(r.dakjen)} to DakJen`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">GroundUp payout ran</h2>
             <p style="color:#444444;font-size:14px;line-height:1.8;">${r.payments} payment${r.payments === 1 ? '' : 's'} paid out: <strong style="color:#161616;">${m(r.nreuv)}</strong> to NREUV and <strong style="color:#161616;">${m(r.dakjen)}</strong> to DakJen's bank. Kept in Stripe as the reserve: ${m(r.reserve)} (the rule keeps at least ${m(r.kept)} on this payday).</p>
             ${r.notes.length ? `<p style="color:#9a5b00;font-size:13px;line-height:1.7;">${r.notes.join('<br>')}</p>` : ''}
             <p style="color:#444444;font-size:13px;line-height:1.7;">Every payout is on the team portal: Revenue → Payouts.</p>`);
        }
      } catch (e) { await alertFailure('payout run', e); }
    }
    // Founding email — fires itself the day the insider waitlist reaches 25
    // non-comped signups. Once only (founding_thanked stamps each recipient);
    // anyone who joins the list later gets it on the next daily run.
    let founding = null;
    try {
      // Two ways in, whichever lands first: the list reaching 25 non-comped
      // signups (the original trigger), or the insider launch coming within 7
      // days — founding is claimed by paying once that launch opens, so the
      // email is the heads-up that starts the race and must not be missed.
      const [c] = await sql`SELECT COUNT(*) FILTER (WHERE NOT COALESCE(comped, FALSE))::int AS paying
        FROM waitlist WHERE COALESCE(list, 'insider') = 'insider'`;
      const [insRow] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const msToLaunch = insRow?.value ? new Date(insRow.value).getTime() - Date.now() : Infinity;
      const launchClose = msToLaunch <= 7 * 86400000;
      if (c.paying >= 25 || launchClose) {
        await sql`ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS founding_thanked TIMESTAMPTZ`;
        const rows = await sql`SELECT id, name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'insider' AND founding_thanked IS NULL`;
        let fsent = 0;
        for (const r of rows) {
          const mail = foundingThanksEmail(r.name);
          const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true, light: true });
          if (ok) { await sql`UPDATE waitlist SET founding_thanked = NOW() WHERE id = ${r.id}`; fsent++; }
        }
        const why = c.paying >= 25
          ? `The insider waitlist reached ${c.paying} non-comped signups`
          : 'The insider launch is a week out';
        founding = { window_open: true, sent: fsent, paying: c.paying, reason: c.paying >= 25 ? 'count' : 'launch_close' };
        if (fsent) await sendEmail(process.env.ADMIN_EMAIL || 'djmj@nreuv.com', `Founding email went out to ${fsent} insider${fsent === 1 ? '' : 's'}`, `<p style="color:#444444;font-size:14px;line-height:1.8;">${why}, so the founding email sent itself to ${fsent} ${fsent === 1 ? 'person' : 'people'} who hadn't received it yet — the first 25 who pay from November 1 claim the seats.</p>`);
      } else founding = { window_open: false, paying: c.paying, needed: 25 - c.paying, days_to_launch: Math.ceil(msToLaunch / 86400000) };
    } catch (e) { await alertFailure('founding auto-send failed', e); }

    // Weekly team digest — Fridays, only once the insider launch has passed.
    // Guarded by a settings flag so a re-run the same day never double-sends.
    let weekly = null;
    try {
      const nowEt = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const launched = ins?.value && new Date(ins.value).getTime() <= Date.now();
      const stamp = nowEt.toISOString().slice(0, 10);
      const [done] = await sql`SELECT value FROM settings WHERE key = 'weekly_digest_sent'`;
      if (nowEt.getDay() === 5 && done?.value !== stamp) {
        weekly = launched ? await sendWeeklyDigest(sql) : await sendWaitlistWeekly(sql);
        try { weekly.community = await sendCommunityWeekly(sql); } catch (e) { await alertFailure('community weekly failed', e); }
        await sql`INSERT INTO settings (key, value) VALUES ('weekly_digest_sent', ${stamp}) ON CONFLICT (key) DO UPDATE SET value = ${stamp}`;
      }
    } catch (e) { await alertFailure('weekly digest failed', e); }
    // Referral ladder — checked daily, because a rung is crossed when a referred
    // member passes the 60-day floor, not when anyone signs up or pays. The
    // reward is applied by hand in Admin → Users, so the alert is the trigger.
    let ladder = null;
    try {
      const rows = await referredRevenue(sql);
      const alerts = [];
      for (const r of rows) {
        const { earned } = rungFor(r.mrr_cents);
        const rung = earned ? [80000, 150000, 250000, 850000].indexOf(earned.at) + 1 : 0;
        const [pc] = await sql`SELECT * FROM partner_codes WHERE code = ${r.code}`;
        if (!pc) continue;
        if (rung > (pc.tier_alerted || 0)) {
          await sql`UPDATE partner_codes SET tier_alerted = ${rung} WHERE id = ${pc.id}`;
          const money = '$' + (r.mrr_cents / 100).toLocaleString(undefined, { minimumFractionDigits: 2 });
          await sendEmail(process.env.ADMIN_EMAIL || 'admin@nreuv.com',
            `REFERRAL TIER REACHED: ${pc.owner_name} (${pc.code}) — ${earned.name}`,
            `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">${pc.owner_name} reached ${earned.name}</h2>
             <p style="color:#444444;font-size:14px;line-height:1.9;">Their code <strong style="color:#161616;">${pc.code}</strong> is now carrying <strong style="color:#161616;">${money}/mo</strong> in referred revenue at list price, across <strong style="color:#161616;">${r.paid_members}</strong> paid member${r.paid_members === 1 ? '' : 's'} past the 60-day mark.</p>
             <p style="color:#444444;font-size:14px;line-height:1.9;">They have earned: <strong style="color:#161616;">${earned.reward}</strong>. Apply it from Admin → Users${pc.owner_email ? ' (' + pc.owner_email + ')' : ''}.</p>`);
          alerts.push({ code: pc.code, tier: earned.name, mrr_cents: r.mrr_cents });
        }
      }
      if (alerts.length) ladder = alerts;
    } catch (e) { await alertFailure('referral ladder check failed', e); }

    // Monthly report — the 1st of each month, once the insider launch has passed
    let monthly = null;
    try {
      const nowEt = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/New_York' }));
      const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const launched = ins?.value && new Date(ins.value).getTime() <= Date.now();
      const stamp = nowEt.toISOString().slice(0, 7);
      const [done] = await sql`SELECT value FROM settings WHERE key = 'monthly_report_sent'`;
      if (nowEt.getDate() === 1 && done?.value !== stamp) {
        // The GroundUp monthly waits for the insider launch; DakJen's own
        // monthly runs from November 1, 2026 regardless, so Dakotah sees
        // October's ledger before launch.
        monthly = launched ? await sendMonthlyReport(sql) : { skipped: 'before launch' };
        try { monthly.dakjen = await sendDakJenMonthly(sql); } catch (e) { await alertFailure('dakjen monthly failed', e); }
        await sql`INSERT INTO settings (key, value) VALUES ('monthly_report_sent', ${stamp}) ON CONFLICT (key) DO UPDATE SET value = ${stamp}`;
      }
    } catch (e) { await alertFailure('monthly report failed', e); }
    // Insider window (steps 5 and 6 of the sequence). The window runs
    // `insider_window_days` (default 5) from the insider launch. Midway, insiders
    // who have not joined get a seats-left reminder; when it closes, if founding
    // seats remain, the general list is told how many and may join early.
    try {
      const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const [wd] = await sql`SELECT value FROM settings WHERE key = 'insider_window_days'`;
      const days = Math.max(1, parseInt(wd?.value, 10) || 5);
      if (ins?.value && !isNaN(Date.parse(ins.value))) {
        const DAY = 86400000;
        const opened = new Date(ins.value).getTime();
        // The window closes at midnight Eastern on the day it ends. Adding whole days in
        // milliseconds drifts an hour when the clocks change (Nov 1), so snap back to midnight.
        let closesAt = opened + days * DAY;
        { const h = Number(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hour12: false }).format(new Date(closesAt))) % 24; if (h === 23) closesAt += 3600000; else if (h === 1) closesAt -= 3600000; }
        const closesText = new Date(closesAt).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' });
        const now = Date.now();
        const joined = new Set((await sql`SELECT LOWER(email) AS email FROM users WHERE membership_status = 'active' AND tier IS DISTINCT FROM 'Free'`).map(r => r.email));
        // Launch day — the general list hears that insiders are in, and the fixed
        // date their turn at any remaining founding seats begins
        const H = 3600000;
        if (now >= opened + 8 * H && now < closesAt) {
          const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_general_headsup'`;
          if (!done?.value) {
            const [pub] = await sql`SELECT value FROM settings WHERE key = 'launch_at'`;
            const fmtDay = (t) => new Date(t).toLocaleDateString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric' });
            const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'general' AND NOT COALESCE(comped, FALSE)`).filter(r => !joined.has(String(r.email).toLowerCase()));
            let n = 0;
            for (const r of rows) {
              const mail = generalHeadsUpEmail(r.name, { opensText: fmtDay(opened), seatsDate: fmtDay(closesAt), publicText: pub?.value ? fmtDay(pub.value) : 'December 1' });
              const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
              await logEmails(sql, 'launch day — insiders are in', 'general', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
            }
            drip.general_headsup = n;
            await sql`INSERT INTO settings (key, value) VALUES ('drip_general_headsup', 'sent') ON CONFLICT (key) DO UPDATE SET value = 'sent'`;
          }
        }
        // Launch morning, 10 AM Eastern: a second note to every insider who has
        // not joined yet, now that the doors have been open since midnight.
        // (The 15:00 UTC cron lands this; the midnight run sends "we're live".)
        if (now >= opened + 10 * H && now < opened + DAY) {
          const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_insider_launch_morning'`;
          if (!done?.value) {
            const seats = await foundingSeats(sql);
            const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'insider' AND NOT COALESCE(comped, FALSE)`).filter(r => !joined.has(String(r.email).toLowerCase()));
            let n = 0;
            for (const r of rows) {
              const mail = insiderLaunchMorningEmail(r.name, { seatsLeft: seats.remaining, seatsTaken: seats.taken, closesText, link: `${siteUrl()}/?join=1&email=${encodeURIComponent(r.email)}` });
              const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
              await logEmails(sql, 'launch morning follow-up', 'insider', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
            }
            drip.insider_launch_morning = n;
            await sql`INSERT INTO settings (key, value) VALUES ('drip_insider_launch_morning', 'sent') ON CONFLICT (key) DO UPDATE SET value = 'sent'`;
          }
        }
        // Step 5 — midpoint of the window
        if (now >= opened + Math.floor(days / 2) * DAY && now < closesAt) {
          const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_insider_reminder'`;
          if (!done?.value) {
            const seats = await foundingSeats(sql);
            const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'insider' AND NOT COALESCE(comped, FALSE)`).filter(r => !joined.has(String(r.email).toLowerCase()));
            let n = 0;
            for (const r of rows) {
              const mail = insiderReminderEmail(r.name, { seatsLeft: seats.remaining, closesText, closesShort: new Date(closesAt).toLocaleDateString('en-US', { timeZone: 'America/New_York', month: 'long', day: 'numeric' }), closesKey: new Date(closesAt - 1).toISOString().slice(0, 10), link: `${siteUrl()}/?join=1&email=${encodeURIComponent(r.email)}` });
              const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
              await logEmails(sql, 'insider reminder', 'insider', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
            }
            drip.insider_reminder = n;
            await sql`INSERT INTO settings (key, value) VALUES ('drip_insider_reminder', 'sent') ON CONFLICT (key) DO UPDATE SET value = 'sent'`;
          }
        }
        // 24 hours before the window closes, seats remain → tell the general list what's coming
        if (now >= closesAt - DAY + 8 * H && now < closesAt + 8 * H) {
          const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_general_tomorrow'`;
          if (!done?.value) {
            const seats = await foundingSeats(sql);
            let n = 0;
            if (seats.remaining > 0) {
              const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'general' AND NOT COALESCE(comped, FALSE)`).filter(r => !joined.has(String(r.email).toLowerCase()));
              for (const r of rows) {
                const mail = generalSeatsTomorrowEmail(r.name, { seatsLeft: seats.remaining, opensText: new Date(closesAt + 8 * H).toLocaleString('en-US', { timeZone: 'America/New_York', weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) });
                const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
                await logEmails(sql, 'founding seats tomorrow', 'general', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
              }
            }
            drip.general_tomorrow = n;
            await sql`INSERT INTO settings (key, value) VALUES ('drip_general_tomorrow', ${seats.remaining > 0 ? 'sent' : 'skipped-no-seats'}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
          }
        }
        // Step 6 — window closed, seats remain → the general list
        if (now >= closesAt + 8 * H) {
          const [done] = await sql`SELECT value FROM settings WHERE key = 'drip_general_founding'`;
          if (!done?.value) {
            const seats = await foundingSeats(sql);
            let n = 0;
            if (seats.remaining > 0) {
              const rows = (await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = 'general' AND NOT COALESCE(comped, FALSE)`).filter(r => !joined.has(String(r.email).toLowerCase()));
              for (const r of rows) {
                const mail = generalFoundingEmail(r.name, { seatsLeft: seats.remaining, link: `${siteUrl()}/?join=1&email=${encodeURIComponent(r.email)}` });
                const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true }); if (ok) n++;
                await logEmails(sql, 'founding seats open', 'general', mail.subject, [{ name: r.name, email: r.email, ok: !!ok }]);
              }
            }
            drip.general_founding = n;
            await sql`INSERT INTO settings (key, value) VALUES ('drip_general_founding', ${seats.remaining > 0 ? 'sent' : 'skipped-no-seats'}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
          }
        }
      }
    } catch (e) { await alertFailure('insider window drip failed', e); }
    // Per-send "Opens report" emails are retired (Dakotah, Nov 8, 2026): the 6 AM
    // daily report carries clicks for every email batch of the past week instead.

    // The pre-launch weekly: each issue goes once, on or after its Wednesday,
    // to the whole waitlist (both lists, comped and opted-out excluded), and
    // never more than six days late so a missed run cannot send a stale issue.
    try {
      const todayET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      for (const issue of NEWSLETTER_ISSUES) {
        if (todayET < issue.on) continue;
        if ((new Date(todayET) - new Date(issue.on)) / 86400000 > 6) continue;
        const [done] = await sql`SELECT value FROM settings WHERE key = ${'nl_sent_' + issue.key}`;
        if (done?.value) continue;
        const rows = await sql`SELECT name, email FROM waitlist WHERE NOT COALESCE(comped, FALSE)`;
        const mail = newsletterEmail(issue, '{{FIRSTNAME}}');
        const n = rows.length ? await sendBulk(rows, mail.subject, mail.html) : 0;
        await logEmails(sql, `weekly — ${issue.key}`, 'all', mail.subject, rows.map(r => ({ name: r.name, email: r.email, ok: true })));
        await sql`INSERT INTO settings (key, value) VALUES (${'nl_sent_' + issue.key}, ${`sent ${n} on ${todayET}`}) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
        drip['weekly_' + issue.key] = n;
      }
    } catch (e) { await alertFailure('weekly newsletter failed', e); }

    // The Thursday weekly, restarted Dec 17, 2026 (Dakotah, Dec 14: "u should be
    // sending out an email a week" / "set them up to send on thursdays"). Each
    // issue goes once, at the 10 am ET run on its Thursday (up to 2 days late if
    // a run is missed), as HTML in the GroundUp frame. Opt-outs are dropped by
    // sendBulk; comped team rows are skipped here.
    try {
      const todayET = new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
      for (const issue of WEEKLY_ISSUES) {
        if (todayET < issue.on) continue;
        if ((new Date(todayET) - new Date(issue.on)) / 86400000 > 2) continue;
        const [done] = await sql`SELECT value FROM settings WHERE key = ${'wk26_sent_' + issue.key}`;
        if (done?.value) continue;
        // Claim the issue before sending so an overlapping run can't double-send.
        await sql`INSERT INTO settings (key, value) VALUES (${'wk26_sent_' + issue.key}, ${'sending ' + todayET}) ON CONFLICT (key) DO NOTHING`;
        const [mine] = await sql`SELECT value FROM settings WHERE key = ${'wk26_sent_' + issue.key}`;
        if (mine?.value !== 'sending ' + todayET) continue;
        const rows = WEEKLY_AUDIENCE === 'all'
          ? await sql`SELECT DISTINCT ON (LOWER(email)) name, email FROM waitlist WHERE NOT COALESCE(comped, FALSE) ORDER BY LOWER(email), id`
          : await sql`SELECT DISTINCT ON (LOWER(w.email)) w.name, w.email FROM waitlist w
              WHERE NOT COALESCE(w.comped, FALSE)
                AND NOT EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER(w.email))
              ORDER BY LOWER(w.email), w.id`;
        const n = rows.length ? await sendBulk(rows, issue.subject, weeklyHtml(issue, '{{FIRSTNAME}}')) : 0;
        await logEmails(sql, `thursday weekly — ${issue.key}`, WEEKLY_AUDIENCE === 'all' ? 'all' : 'waitlist-no-account', issue.subject, rows.map(r => ({ name: r.name, email: r.email, ok: true })));
        await sql`UPDATE settings SET value = ${`sent ${n} on ${todayET}`} WHERE key = ${'wk26_sent_' + issue.key}`;
        drip['thursday_' + issue.key] = n;
      }
    } catch (e) { await alertFailure('thursday weekly failed', e); }
    // Watchdog: if a launch email was due today and anyone on that list is still
    // unsent, say so loudly instead of waiting for someone to notice.
    try {
      for (const list of ['insider', 'general']) {
        const [lr] = await sql`SELECT value FROM settings WHERE key = ${list === 'insider' ? 'launch_insider_at' : 'launch_at'}`;
        if (!lr?.value) continue;
        const msLeft = new Date(lr.value) - Date.now();
        // The general list has no separate recommendation email any more: the
        // plan we'd pick is inside its Dec 1 "GroundUp is open" email (Nov 22).
        if (list !== 'general' && msLeft <= 7 * 86400000 && msLeft > 0) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM waitlist WHERE recommended_notified = FALSE AND NOT COALESCE(comped, FALSE) AND COALESCE(list,'insider') = ${list}`;
          if (n > 0) await alertFailure(`plan recommendation due — ${list}`, new Error(`${n} people on the ${list} list still have no recommendation email after the run`));
        }
        if (msLeft <= 0 && msLeft > -3 * 86400000) {
          const [{ n }] = await sql`SELECT COUNT(*)::int AS n FROM waitlist WHERE launched_notified = FALSE AND NOT COALESCE(comped, FALSE) AND COALESCE(list,'insider') = ${list}`;
          if (n > 0) await alertFailure(`launch email due — ${list}`, new Error(`${n} people on the ${list} list still have no launch email after the run`));
        }
      }
    } catch (e) { await alertFailure('send watchdog', e); }
    if (dripOnly) return res.json({ success: true, drip });
    return res.json({ success: true, expired: rows.length, sent, drip, payout, weekly, monthly, founding, ladder });
  }
}

async function handlerRest(req, res) {

  if (!requireAdmin(req, res)) return;
  const sql = neon(process.env.DATABASE_URL);

  try {
    // GET ?audience=... → recipient count preview
    if (req.method === 'GET') {
      // Email engagement, straight from Brevo: 30-day aggregate + recent events
      // (delivered / opened / clicked, per recipient). ?email= filters to one person.
      if (req.query.engagement === '1') {
        const key = process.env.BREVO_API_KEY;
        if (!key) return res.status(502).json({ error: 'Brevo is not configured' });
        const H = { 'api-key': key, accept: 'application/json' };
        const emailFilter = req.query.email ? `&email=${encodeURIComponent(String(req.query.email).trim())}` : '';
        const [aggRes, evRes] = await Promise.all([
          fetch('https://api.brevo.com/v3/smtp/statistics/aggregatedReport?days=30', { headers: H }),
          fetch(`https://api.brevo.com/v3/smtp/statistics/events?limit=80&days=30&sort=desc${emailFilter}`, { headers: H }),
        ]);
        const agg = aggRes.ok ? await aggRes.json() : null;
        const ev = evRes.ok ? await evRes.json() : null;
        return res.json({
          stats: agg ? { sent: agg.requests || 0, delivered: agg.delivered || 0, opened: agg.uniqueOpens ?? agg.opens ?? 0, clicked: agg.uniqueClicks ?? agg.clicks ?? 0, bounced: (agg.hardBounces || 0) + (agg.softBounces || 0) } : null,
          events: (ev?.events || []).map(e => ({ email: e.email, event: e.event, subject: e.subject || '', date: e.date, link: e.link || null })),
        });
      }
      const rows = await recipients(sql, req.query.audience || 'all');
      return res.json({ count: rows.length });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const { kind, audience, subject, message, title, date, time, description, to_email, to_name, link } = req.body;

    // Team preview: the waitlist welcome emails, sent to any address so the
    // wording can be reviewed in a real inbox. Subjects are [PREVIEW]-prefixed.
    // Founding thank-you: preview to any addresses, or the real once-only send
    // to every insider waitlister who hasn't gotten it yet.
    // Weekly digest preview — sends the real numbers to whoever asks, tagged [PREVIEW]
    if (kind === 'waitlist_weekly_preview' || kind === 'waitlist_weekly_send') {
      const recips = kind === 'waitlist_weekly_send' ? ['gmerritt@nreuv.com', 'djmj@nreuv.com'] : String(to_email || '').split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
      if (!recips.length) return res.status(400).json({ error: 'Recipient email required' });
      const r = await sendWaitlistWeekly(sql, { to: recips, preview: kind === 'waitlist_weekly_preview' });
      return r.sent ? res.json({ success: true, sent: r.sent }) : res.status(502).json({ error: 'Email failed to send' });
    }

    if (kind === 'weekly_digest_preview') {
      const recips = String(to_email || '').split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
      if (!recips.length) return res.status(400).json({ error: 'Recipient email required' });
      const r = await sendWeeklyDigest(sql, { to: recips, preview: true });
      return r.sent ? res.json({ success: true, sent: r.sent }) : res.status(502).json({ error: 'Email failed to send' });
    }

    if (kind === 'dakjen_monthly_preview') {
      const recips = String(to_email || '').split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
      if (!recips.length) return res.status(400).json({ error: 'Recipient email required' });
      const r = await sendDakJenMonthly(sql, { to: recips, preview: true });
      return r.sent ? res.json({ success: true, sent: r.sent }) : res.status(502).json({ error: 'Email failed to send' });
    }

    if (kind === 'monthly_report_preview') {
      const recips = String(to_email || '').split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
      if (!recips.length) return res.status(400).json({ error: 'Recipient email required' });
      const r = await sendMonthlyReport(sql, { to: recips, preview: true });
      return r.sent ? res.json({ success: true, sent: r.sent }) : res.status(502).json({ error: 'Email failed to send' });
    }

    if (kind === 'founding_thanks') {
      if (to_email) {
        const mail = foundingThanksEmail('Dakotah');
        const recips = String(to_email).split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
        let sent = 0;
        for (const addr of recips) { if (await sendEmail(addr, `[PREVIEW] ${mail.subject}`, mail.html, { light: true })) sent++; }
        return sent ? res.json({ success: true, sent, preview: true }) : res.status(502).json({ error: 'Email failed to send — is Brevo configured?' });
      }
      await sql`ALTER TABLE waitlist ADD COLUMN IF NOT EXISTS founding_thanked TIMESTAMPTZ`;
      const rows = await sql`SELECT id, name, email FROM waitlist WHERE COALESCE(list,'insider') = 'insider' AND founding_thanked IS NULL`;
      let sent = 0;
      for (const r of rows) {
        const mail = foundingThanksEmail(r.name);
        const ok = await sendEmail(r.email, mail.subject, mail.html, { marketing: true, light: true });
        if (ok) { await sql`UPDATE waitlist SET founding_thanked = NOW() WHERE id = ${r.id}`; sent++; }
      }
      return res.json({ success: true, sent, total: rows.length });
    }

    if (kind === 'waitlist_preview') {
      if (!to_email) return res.status(400).json({ error: 'Recipient email required' });
      const first = firstName(to_name, 'Dakotah');
      const sampleRec = recommendPlan({ budget: '$150–$500', learn: 'Underwriting and the capital stack', reason: 'My numbers keep coming back short' });
      const [lr] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      const launchAt = lr?.value || null;
      const launchText = launchAt ? new Date(launchAt).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : 'Launch day';
      const sampleLink = `${siteUrl()}/?join=1&plan=${sampleRec.tier}`;
      const variants = [
        { label: 'Welcome · Insider', mail: waitlistConfirmEmail(first, false, false, 'insider') },
        { label: 'Welcome · Insider + Founding 25', mail: waitlistConfirmEmail(first, true, false, 'insider') },
        { label: 'Welcome · General (site popup)', mail: waitlistConfirmEmail(first, false, false, 'general') },
        { label: 'Countdown — 2 weeks', mail: countdownEmail('2 weeks', launchText) },
        { label: 'Plan recommendation — 7 days out', mail: recommendEmail(first, sampleRec, launchAt, 'My numbers keep coming back short') },
        { label: 'Launch + pay link', mail: launchEmail(first, sampleRec, sampleLink, 'My numbers keep coming back short', null) },
        { label: 'Senior Advisor Retainer — discovery call', mail: retainerInterestEmail(first, null) },
      ];
      const recips = String(to_email).split(/[,;\s]+/).map(a => a.trim()).filter(a => a.includes('@'));
      let sent = 0;
      for (const addr of recips) for (const v of variants) {
        const ok = await sendEmail(addr, `[PREVIEW · ${v.label}] ${v.mail.subject}`, v.mail.html);
        if (ok) sent++;
      }
      return sent ? res.json({ success: true, sent, total: variants.length * recips.length }) : res.status(502).json({ error: 'Email failed to send — is Brevo configured?' });
    }

    // One-off personal meeting email (1:1 sessions) — team drops the link, we send it
    if (kind === 'meeting') {
      if (!to_email || !date) return res.status(400).json({ error: 'Recipient email and date required' });
      if (link) { try { new URL(link); } catch { return res.status(400).json({ error: 'Invalid meeting link' }); } }
      const mail = meetingEmail(to_name || '', title, date, time, link);
      const ok = await sendEmail(to_email, mail.subject, mail.html, { marketing: true });
      return ok ? res.json({ success: true, sent: 1, total: 1 }) : res.status(502).json({ error: 'Email failed to send — is Brevo configured?' });
    }

    // Lunch & Learn reminder with the join link — goes to everyone who RSVP'd
    if (kind === 'lnl_reminder') {
      if (!date) return res.status(400).json({ error: 'Date required' });
      const [linkRow] = await sql`SELECT value FROM settings WHERE key = 'lnl_link'`;
      if (!linkRow?.value) return res.status(400).json({ error: 'Set the live session link first (Lunch & Learn tab)' });
      const [evRow] = await sql`SELECT value FROM settings WHERE key = 'lnl_event'`;
      const event = evRow?.value ? JSON.parse(evRow.value) : null;
      if (!event) return res.status(400).json({ error: 'Schedule the next session first (Lunch & Learn tab)' });
      const rows = await sql`
        SELECT u.name, u.email FROM lnl_rsvps r JOIN users u ON u.id = r.user_id
        WHERE r.event_key = ${event.date}`;
      if (rows.length === 0) return res.status(400).json({ error: 'No RSVPs yet for this session' });
      const mail = lnlReminderEmail(title, date, time || '', linkRow.value);
      const sent = await sendBulk(rows, mail.subject, mail.html);
      return res.json({ success: true, sent, total: rows.length });
    }

    const rows = await recipients(sql, audience || 'all');
    if (rows.length === 0) return res.status(400).json({ error: 'No recipients in that audience' });

    let sent = 0;
    if (kind === 'deal_support') {
      const mail = dealSupportNudgeEmail();
      sent = await sendBulk(rows, mail.subject, mail.html);
    } else if (kind === 'event') {
      if (!title || !date) return res.status(400).json({ error: 'Event title and date required' });
      const mail = eventEmail(title, date, time || '', description || '', audience === 'lnl');
      sent = await sendBulk(rows, mail.subject, mail.html);
    } else {
      if (!subject || !message) return res.status(400).json({ error: 'Subject and message required' });
      if (message.length > 10000) return res.status(400).json({ error: 'Message too long' });
      const mail = broadcastEmail(subject, message);
      sent = await sendBulk(rows, mail.subject, mail.html);
    }
    return res.json({ success: true, sent, total: rows.length });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}


// ── The Friday team digest: what happened this week, in one email ────────────
const PRICES = { Basic: 49.99, Builder: 149.99, Premium: 249.99, Elite: 499.99 };
const FOUNDING = { Basic: 37.49, Builder: 112.49, Premium: 187.49, Elite: 374.99 };
const TIER_LABEL = { Basic: 'Member', Builder: 'Builder', Premium: 'Premium', Elite: 'Owner' };
const mrrOf = (u) => (u.comped || u.role === 'admin' || !PRICES[u.tier]) ? 0 : ((Array.isArray(u.badges) ? u.badges : []).includes('founding25') ? FOUNDING[u.tier] : PRICES[u.tier]);
const money = (n) => '$' + Number(n || 0).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

export async function sendWeeklyDigest(sql, opts = {}) {
  const week = "NOW() - interval '7 days'";
  const users = await sql`SELECT id, name, email, tier, role, comped, badges, membership_status, created_at, tier_since, cancelled_at FROM users`;
  const active = users.filter(u => u.membership_status === 'active' && (u.role || 'member') === 'member');
  const paying = active.filter(u => mrrOf(u) > 0);
  const mrr = paying.reduce((a, u) => a + mrrOf(u), 0);
  const [ret] = await sql`SELECT COUNT(*)::int AS n, COALESCE(SUM(monthly_amount),0)::float AS mrr FROM retainers WHERE status = 'active'`;
  const totalMrr = mrr + Number(ret.mrr || 0);

  const since = new Date(Date.now() - 7 * 86400000);
  const newSignups = users.filter(u => new Date(u.created_at) >= since && (u.role || 'member') === 'member');
  const newPaid = active.filter(u => u.tier_since && new Date(u.tier_since) >= since && mrrOf(u) > 0);
  const gainedMrr = newPaid.reduce((a, u) => a + mrrOf(u), 0);
  const lost = users.filter(u => u.cancelled_at && new Date(u.cancelled_at) >= since);
  const lostMrr = lost.reduce((a, u) => a + (PRICES[u.tier] || 0), 0);

  const [wl] = await sql`SELECT COUNT(*)::int AS n FROM waitlist WHERE created_at >= NOW() - interval '7 days'`;
  const [posts] = await sql`SELECT COUNT(*)::int AS n FROM messages WHERE created_at >= NOW() - interval '7 days' AND deleted = FALSE`;
  const [dmsN] = await sql`SELECT COUNT(*)::int AS n FROM dms WHERE created_at >= NOW() - interval '7 days' AND from_admin = FALSE`;
  const [rsvps] = await sql`SELECT COUNT(*)::int AS n FROM lnl_rsvps WHERE created_at >= NOW() - interval '7 days'`;
  let lessonsDone = 0; try { const [l] = await sql`SELECT COUNT(*)::int AS n FROM lesson_progress WHERE completed_at >= NOW() - interval '7 days'`; lessonsDone = l.n; } catch {}
  let leads = 0; try { const [d] = await sql`SELECT COUNT(*)::int AS n FROM deal_leads WHERE created_at >= NOW() - interval '7 days'`; leads = d.n; } catch {}
  let tickets = 0; try { const [t] = await sql`SELECT COUNT(*)::int AS n FROM session_requests WHERE created_at >= NOW() - interval '7 days'`; tickets = t.n; } catch {}
  const tierCounts = ['Elite', 'Premium', 'Builder', 'Basic'].map(t => [TIER_LABEL[t], active.filter(u => u.tier === t).length]);

  const S = "'DM Sans',Arial,Helvetica,sans-serif";
  const stat = (label, value, sub, color = '#161616') => `<td style="padding:6px;width:33%;vertical-align:top;"><div style="background:#faf7f2;border:1px solid #e5dccf;border-radius:12px;padding:16px 14px;"><div style="font-family:${S};font-size:9px;letter-spacing:2px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;margin-bottom:8px;">${label}</div><div style="font-family:Georgia,serif;font-size:26px;font-weight:bold;color:${color};line-height:1;">${value}</div>${sub ? `<div style="font-family:${S};font-size:11px;color:#8a8a8a;margin-top:6px;">${sub}</div>` : ''}</div></td>`;
  const row = (label, value) => `<tr><td style="font-family:${S};font-size:13px;color:#444444;padding:6px 0;border-bottom:1px solid #f0ece4;">${label}</td><td align="right" style="font-family:${S};font-size:13px;color:#161616;font-weight:bold;padding:6px 0;border-bottom:1px solid #f0ece4;">${value}</td></tr>`;
  const person = (u, extra) => `<tr><td style="font-family:${S};font-size:13px;color:#161616;padding:5px 0;">${u.name} <span style="color:#8a8a8a;">· ${u.email}</span></td><td align="right" style="font-family:${S};font-size:12px;color:#8a8a8a;padding:5px 0;">${extra}</td></tr>`;
  const weekLabel = `${since.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} – ${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}`;

  const html = `
    <h2 style="font-family:Georgia,serif;color:#161616;font-size:24px;margin:0 0 4px;">The week at GroundUp</h2>
    <p style="font-family:${S};color:#8a8a8a;font-size:13px;margin:0 0 20px;">${weekLabel}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      ${stat('MRR now', money(totalMrr), `${paying.length} paying · ${ret.n} retainer${ret.n === 1 ? '' : 's'}`)}
      ${stat('Gained this week', '+' + money(gainedMrr), `${newPaid.length} new paid member${newPaid.length === 1 ? '' : 's'}`, '#1a7a3a')}
      ${stat('Lost this week', '−' + money(lostMrr), `${lost.length} cancellation${lost.length === 1 ? '' : 's'}`, lost.length ? '#b80101' : '#161616')}
    </tr></table>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:8px;"><tr>
      ${stat('New accounts', newSignups.length, 'signed up this week')}
      ${stat('Waitlist joins', wl.n, 'this week')}
      ${stat('ARR run-rate', money(totalMrr * 12), 'MRR × 12')}
    </tr></table>

    <div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:26px 0 8px;">Community & learning</div>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">
      ${row('Community posts', posts.n)}${row('Member DMs to the team', dmsN.n)}${row('Lessons completed', lessonsDone)}${row('Event RSVPs', rsvps.n)}${row('Deal leads (send-her-your-deal)', leads)}${row('Session requests', tickets)}
    </table>

    <div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:26px 0 8px;">Members by tier</div>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${tierCounts.map(([l, n]) => row(l, n)).join('')}</table>

    ${newPaid.length ? `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#1a7a3a;font-weight:bold;margin:26px 0 8px;">New paying members</div><table role="presentation" cellpadding="0" cellspacing="0" width="100%">${newPaid.map(u => person(u, `${TIER_LABEL[u.tier]} · ${money(mrrOf(u))}/mo`)).join('')}</table>` : ''}
    ${lost.length ? `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:26px 0 8px;">Cancellations</div><table role="presentation" cellpadding="0" cellspacing="0" width="100%">${lost.map(u => person(u, `was ${TIER_LABEL[u.tier] || u.tier}`)).join('')}</table>` : ''}
    ${newSignups.length && newSignups.length <= 25 ? `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;margin:26px 0 8px;">New accounts</div><table role="presentation" cellpadding="0" cellspacing="0" width="100%">${newSignups.map(u => person(u, TIER_LABEL[u.tier] || u.tier)).join('')}</table>` : ''}
    <p style="font-family:${S};color:#8a8a8a;font-size:12px;line-height:1.7;margin:28px 0 0;">Full detail lives in the admin: Revenue for the money, Users for the people, Waitlist for the pipeline. This digest goes out every Friday.</p>`;
  const subject = `GroundUp weekly — ${money(totalMrr)} MRR · +${newPaid.length} paid · ${newSignups.length} new accounts`;
  const to = opts.to || ['gmerritt@nreuv.com', 'djmj@nreuv.com'];
  let sent = 0;
  for (const addr of to) { if (await sendEmail(addr, (opts.preview ? '[PREVIEW] ' : '') + subject, html, { light: true })) sent++; }
  return { sent, to, subject, mrr: totalMrr, gained: gainedMrr, lost: lostMrr };
}


// NREUV's actual revenue = Stripe transfers to their connected account (the
// 75/90/100 splits, including refund-pot releases). Summed for a window.
async function nreuvTransfers(fromSec, toSec) {
  if (!process.env.STRIPE_SECRET_KEY || !process.env.NREUV_CONNECT_ACCOUNT) return null;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let total = 0, count = 0, starting_after;
  for (let page = 0; page < 20; page++) {
    const res = await stripe.transfers.list({ limit: 100, destination: process.env.NREUV_CONNECT_ACCOUNT, created: { gte: fromSec, lt: toSec }, ...(starting_after ? { starting_after } : {}) });
    for (const t of res.data) { total += t.amount - (t.amount_reversed || 0); count++; }
    if (!res.has_more) break; starting_after = res.data[res.data.length - 1].id;
  }
  return { total: total / 100, count };
}

// ── Section 3 statement: gross receipts, refunds and chargebacks, Platform
// Revenue by category, the fee per category, the reserve held and released ─────
export async function revenueStatement(sql, start, end) {
  const CATS = [['course_membership', 'Course & Membership', 25], ['advisory', 'Advisory', 10], ['lunch_learn', 'Lunch & Learn', 0]];
  let rows = [];
  try {
    rows = await sql`SELECT category, COUNT(*)::int AS n, COALESCE(SUM(gross_cents),0)::int AS gross, COALESCE(SUM(fee_cents),0)::int AS fees,
        COALESCE(SUM(CASE WHEN status IN ('refunded','partially_refunded') THEN refunded_cents ELSE 0 END),0)::int AS refunds,
        COALESCE(SUM(CASE WHEN status = 'disputed_lost' THEN gross_cents ELSE 0 END),0)::int AS chargebacks,
        COALESCE(SUM(nreuv_cents),0)::int AS nreuv_paid
      FROM revenue_ledger WHERE created_at >= ${start.toISOString()} AND created_at < ${end.toISOString()} GROUP BY category`;
  } catch { rows = []; }
  const by = Object.fromEntries(rows.map(r => [r.category, r]));
  const cats = CATS.map(([key, label, fee]) => {
    const r = by[key] || { n: 0, gross: 0, fees: 0, refunds: 0, chargebacks: 0, nreuv_paid: 0 };
    const platform = Math.max(0, r.gross - r.refunds - r.chargebacks - r.fees);   // Platform Revenue per the agreement
    const notable = Math.round(platform * fee / 100);
    return { key, label, feePct: fee, count: r.n, gross: r.gross, refunds: r.refunds, chargebacks: r.chargebacks, fees: r.fees, platform, notable, nreuv: platform - notable, nreuvPaid: r.nreuv_paid };
  });
  let heldEnd = 0, releasedInMonth = 0, releasedNreuv = 0, cap = null;
  try { const [h] = await sql`SELECT COALESCE(SUM(held_cents),0)::int AS t FROM held_transfers WHERE status = 'held' AND created_at < ${end.toISOString()}`; heldEnd = h?.t || 0; } catch {}
  try { const [r] = await sql`SELECT COALESCE(SUM(held_cents),0)::int AS t, COALESCE(SUM(FLOOR(held_cents * rate_pct / 100.0)),0)::int AS n FROM held_transfers WHERE status = 'released' AND released_at >= ${start.toISOString()} AND released_at < ${end.toISOString()}`; releasedInMonth = r?.t || 0; releasedNreuv = r?.n || 0; } catch {}
  try { const key = `pot_cap_${start.getFullYear()}-${String(start.getMonth() + 1).padStart(2, '0')}`; const [c] = await sql`SELECT value FROM settings WHERE key = ${key}`; cap = c?.value ? Number(c.value) : null; } catch {}
  const total = (k) => cats.reduce((a, c) => a + c[k], 0);
  return { cats, totals: { count: total('count'), gross: total('gross'), refunds: total('refunds'), chargebacks: total('chargebacks'), fees: total('fees'), platform: total('platform'), notable: total('notable'), nreuv: total('nreuv') }, reserve: { heldEnd, releasedInMonth, releasedNreuv, cap } };
}

export function statementHtml(st, monthName, S = "'DM Sans',Arial,Helvetica,sans-serif") {
  const m = (c) => '$' + ((c || 0) / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const th = (t, right) => `<th align="${right ? 'right' : 'left'}" style="font-family:${S};font-size:10px;letter-spacing:1.5px;text-transform:uppercase;color:#8a8a8a;padding:6px 8px;border-bottom:1px solid #e5dccf;">${t}</th>`;
  const td = (t, right, strong) => `<td align="${right ? 'right' : 'left'}" style="font-family:${S};font-size:13px;color:${strong ? '#161616' : '#444444'};font-weight:${strong ? 'bold' : 'normal'};padding:7px 8px;border-bottom:1px solid #f0ece4;white-space:nowrap;">${t}</td>`;
  const row = (c, strong) => `<tr>${td(c.label, false, strong)}${td(m(c.gross), true)}${td(c.refunds || c.chargebacks ? '(' + m(c.refunds + c.chargebacks) + ')' : '—', true)}${td('(' + m(c.fees) + ')', true)}${td(m(c.platform), true, true)}${td(c.feePct === undefined ? m(c.notable) : `${m(c.notable)} <span style="color:#8a8a8a;font-weight:normal;">(${c.feePct}%)</span>`, true)}${td(m(c.nreuv), true, true)}</tr>`;
  return `
    <div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:26px 0 8px;">Revenue statement — ${monthName}</div>
    <p style="font-family:${S};color:#8a8a8a;font-size:12px;margin:0 0 10px;line-height:1.6;">Per Section 3 of the services agreement. Platform Revenue is gross receipts less refunds, chargebacks and processing fees; the fee is calculated on Platform Revenue in each category, so both parties bear processing fees in proportion to their shares. A record of the split, not a bill.</p>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
      <tr>${th('Category')}${th('Gross', 1)}${th('Refunds / CB', 1)}${th('Stripe fees', 1)}${th('Platform revenue', 1)}${th('Notable fee', 1)}${th('NREUV share', 1)}</tr>
      ${st.cats.map(c => row(c)).join('')}
      ${row({ ...st.totals, label: 'Total' }, true)}
    </table>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:12px;">
      <tr>${td('Payments counted', false)}${td(String(st.totals.count), true, true)}</tr>
      <tr>${td('Transferred to NREUV this month (settlement on the 6th)', false)}${td(m(st.cats.reduce((a, c) => a + c.nreuvPaid, 0) + st.reserve.releasedNreuv), true, true)}</tr>
      <tr>${td('Held in the balance at month end (reserve + payments awaiting settlement)', false)}${td(m(st.reserve.heldEnd), true, true)}</tr>
      <tr>${td('Settled on the 6th during the month', false)}${td(st.reserve.releasedInMonth ? `${m(st.reserve.releasedInMonth)} <span style="color:#8a8a8a;font-weight:normal;">(${m(st.reserve.releasedNreuv)} to NREUV)</span>` : '—', true, true)}</tr>
      ${st.reserve.cap ? `<tr>${td('Reserve maximum for the month', false)}${td(m(st.reserve.cap), true, true)}</tr>` : ''}
    </table>`;
}

// ── The monthly report: the 1st of the month, the month that just closed ─────
export async function sendMonthlyReport(sql, opts = {}) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);   // first day of last month
  const end = new Date(now.getFullYear(), now.getMonth(), 1);         // first day of this month
  const monthName = start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const users = await sql`SELECT id, name, email, tier, role, comped, badges, membership_status, created_at, tier_since, cancelled_at FROM users`;
  const active = users.filter(u => u.membership_status === 'active' && (u.role || 'member') === 'member');
  const paying = active.filter(u => mrrOf(u) > 0);
  const memberMrr = paying.reduce((a, u) => a + mrrOf(u), 0);
  const [ret] = await sql`SELECT COUNT(*)::int AS n, COALESCE(SUM(monthly_amount),0)::float AS mrr FROM retainers WHERE status = 'active'`;
  const totalMrr = memberMrr + Number(ret.mrr || 0);

  const inMonth = (d) => d && new Date(d) >= start && new Date(d) < end;
  const newSignups = users.filter(u => inMonth(u.created_at) && (u.role || 'member') === 'member');
  const newPaid = active.filter(u => inMonth(u.tier_since) && mrrOf(u) > 0);
  const gainedMrr = newPaid.reduce((a, u) => a + mrrOf(u), 0);
  const lost = users.filter(u => inMonth(u.cancelled_at));
  const lostMrr = lost.reduce((a, u) => a + (PRICES[u.tier] || 0), 0);
  // "Above Premium" = Owner members and retainer clients who started this month
  const newOwners = newPaid.filter(u => u.tier === 'Elite');
  const newRetainers = await sql`SELECT r.*, u.name, u.email FROM retainers r JOIN users u ON u.id = r.user_id WHERE r.status = 'active' AND r.created_at >= ${start.toISOString()} AND r.created_at < ${end.toISOString()}`;

  // Pending: things waiting on the team right now
  const [dmPending] = await sql`SELECT COUNT(DISTINCT d.user_id)::int AS n FROM dms d
    WHERE d.from_admin = FALSE AND NOT EXISTS (SELECT 1 FROM dms a WHERE a.user_id = d.user_id AND a.from_admin = TRUE AND a.created_at > d.created_at)`;
  const [wsPending] = await sql`SELECT COUNT(DISTINCT m.retainer_id)::int AS n FROM retainer_messages m
    WHERE m.from_admin = FALSE AND NOT EXISTS (SELECT 1 FROM retainer_messages a WHERE a.retainer_id = m.retainer_id AND a.from_admin = TRUE AND a.created_at > m.created_at)`;
  let sessionsPending = 0; try { const [sp] = await sql`SELECT COUNT(*)::int AS n FROM session_requests WHERE status = 'pending'`; sessionsPending = sp.n; } catch {}
  let bookingsPending = 0; try { const [bp] = await sql`SELECT COUNT(*)::int AS n FROM bookings WHERE status = 'awaiting_booking'`; bookingsPending = bp.n; } catch {}
  let topicReqs = 0; try { const [tr] = await sql`SELECT COUNT(*)::int AS n FROM lnl_requests WHERE created_at >= ${start.toISOString()} AND created_at < ${end.toISOString()}`; topicReqs = tr.n; } catch {}

  // One-time revenue this month from Stripe, if reachable (passes, sessions, L&L, intake)
  let oneTime = null;
  try {
    if (process.env.STRIPE_SECRET_KEY) {
      const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
      let total = 0, count = 0, starting_after;
      for (let page = 0; page < 10; page++) {
        const res = await stripe.charges.list({ limit: 100, created: { gte: Math.floor(start.getTime() / 1000), lt: Math.floor(end.getTime() / 1000) }, ...(starting_after ? { starting_after } : {}) });
        for (const c of res.data) if (c.paid && !c.refunded) { total += c.amount; count++; }
        if (!res.has_more) break; starting_after = res.data[res.data.length - 1].id;
      }
      oneTime = { total: total / 100, count };
    }
  } catch (e) { console.error('monthly stripe pull failed', e.message); }

  const tierCounts = ['Elite', 'Premium', 'Builder', 'Basic'].map(t => [TIER_LABEL[t], active.filter(u => u.tier === t).length]);
  // NREUV's take — what actually moved to their Stripe account: last month and year to date
  const yearStart = new Date(start.getFullYear(), 0, 1);
  let nreuvMonth = null, nreuvYtd = null;
  try {
    nreuvMonth = await nreuvTransfers(Math.floor(start.getTime() / 1000), Math.floor(end.getTime() / 1000));
    nreuvYtd = await nreuvTransfers(Math.floor(yearStart.getTime() / 1000), Math.floor(end.getTime() / 1000));
  } catch (e) { console.error('nreuv transfer pull failed', e.message); }
  // NREUV's share of the recurring base (memberships 75%, retainers 90%)
  const nreuvMrr = memberMrr * 0.75 + Number(ret.mrr || 0) * 0.90;

  const S = "'DM Sans',Arial,Helvetica,sans-serif";
  const stat = (label, value, sub, color = '#161616') => `<td style="padding:6px;width:33%;vertical-align:top;"><div style="background:#faf7f2;border:1px solid #e5dccf;border-radius:12px;padding:16px 14px;"><div style="font-family:${S};font-size:9px;letter-spacing:2px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;margin-bottom:8px;">${label}</div><div style="font-family:Georgia,serif;font-size:26px;font-weight:bold;color:${color};line-height:1;">${value}</div>${sub ? `<div style="font-family:${S};font-size:11px;color:#8a8a8a;margin-top:6px;">${sub}</div>` : ''}</div></td>`;
  const row = (label, value) => `<tr><td style="font-family:${S};font-size:13px;color:#444444;padding:6px 0;border-bottom:1px solid #f0ece4;">${label}</td><td align="right" style="font-family:${S};font-size:13px;color:#161616;font-weight:bold;padding:6px 0;border-bottom:1px solid #f0ece4;">${value}</td></tr>`;
  const person = (name, email, extra) => `<tr><td style="font-family:${S};font-size:13px;color:#161616;padding:5px 0;">${name} <span style="color:#8a8a8a;">· ${email}</span></td><td align="right" style="font-family:${S};font-size:12px;color:#8a8a8a;padding:5px 0;">${extra}</td></tr>`;
  const head = (t, c = '#b80101') => `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:${c};font-weight:bold;margin:26px 0 8px;">${t}</div>`;

  const html = `
    <h2 style="font-family:Georgia,serif;color:#161616;font-size:24px;margin:0 0 4px;">GroundUp — ${monthName}</h2>
    <p style="font-family:${S};color:#8a8a8a;font-size:13px;margin:0 0 20px;">The month in full, from NREUV's seat. Sent the 1st of every month.</p>
    ${head('NREUV revenue')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      ${stat(monthName.split(' ')[0] + ' — paid to NREUV', nreuvMonth ? money(nreuvMonth.total) : '—', nreuvMonth ? `${nreuvMonth.count} transfer${nreuvMonth.count === 1 ? '' : 's'} to your Stripe account` : 'fills in on the server (Stripe)', '#1a7a3a')}
      ${stat(start.getFullYear() + ' year to date', nreuvYtd ? money(nreuvYtd.total) : '—', nreuvYtd ? `${nreuvYtd.count} transfers since Jan 1` : 'fills in on the server (Stripe)', '#1a7a3a')}
      ${stat('Recurring, your share', money(nreuvMrr) + '/mo', 'of ' + money(totalMrr) + ' gross MRR — 75% memberships · 90% retainers')}
    </tr></table>
    ${statementHtml(await revenueStatement(sql, start, end), monthName, S)}
    ${head('Membership base')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      ${stat('Gross MRR at month end', money(totalMrr), `${paying.length} paying · ${ret.n} retainer${ret.n === 1 ? '' : 's'}`)}
      ${stat('MRR gained', '+' + money(gainedMrr), `${newPaid.length} new paid`, '#1a7a3a')}
      ${stat('MRR lost', '−' + money(lostMrr), `${lost.length} cancellation${lost.length === 1 ? '' : 's'}`, lost.length ? '#b80101' : '#161616')}
    </tr></table>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:8px;"><tr>
      ${stat('Total collected (gross)', oneTime ? money(oneTime.total) : '—', oneTime ? `${oneTime.count} payments, all products` : 'fills in on the server (Stripe)')}
      ${stat('ARR run-rate (gross)', money(totalMrr * 12), 'MRR × 12')}
      ${stat('Net MRR change', (gainedMrr - lostMrr >= 0 ? '+' : '−') + money(Math.abs(gainedMrr - lostMrr)), 'gained minus lost', gainedMrr - lostMrr >= 0 ? '#1a7a3a' : '#b80101')}
    </tr></table>

    ${head('New sign-ups')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${row('New accounts', newSignups.length)}${row('New paying members', newPaid.length)}${row('Course-topic requests', topicReqs)}</table>

    ${head('New clients above Premium', '#7d6d6d')}
    ${newOwners.length || newRetainers.length ? `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${newRetainers.map(r => person(r.name, r.email, `Senior Advisor · ${r.hours_per_month} hrs · ${money(r.monthly_amount)}/mo`)).join('')}${newOwners.map(u => person(u.name, u.email, `Owner · ${money(mrrOf(u))}/mo`)).join('')}</table>` : `<p style="font-family:${S};font-size:13px;color:#8a8a8a;margin:0;">None this month.</p>`}

    ${head('Pending — waiting on the team', '#b80101')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${row('Member DMs without a reply', dmPending.n)}${row('Advisory workspaces awaiting a reply', wsPending.n)}${row('Session requests pending', sessionsPending)}${row('Paid sessions not yet booked', bookingsPending)}</table>

    ${head('Members by tier', '#8a8a8a')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${tierCounts.map(([l, n]) => row(l, n)).join('')}</table>
    ${lost.length ? head('Cancellations') + `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${lost.map(u => person(u.name, u.email, `was ${TIER_LABEL[u.tier] || u.tier}`)).join('')}</table>` : ''}
    <p style="font-family:${S};color:#8a8a8a;font-size:12px;line-height:1.7;margin:28px 0 0;">Money detail: Admin → Revenue. People: Admin → Users. Pipeline: Admin → Waitlist.</p>`;
  const subject = `GroundUp monthly — ${monthName}: ${money(totalMrr)} MRR · +${newPaid.length} paid · ${newOwners.length + newRetainers.length} above Premium`;
  const to = opts.to || ['gmerritt@nreuv.com', 'djmj@nreuv.com'];
  let sent = 0;
  for (const addr of to) { if (await sendEmail(addr, (opts.preview ? '[PREVIEW] ' : '') + subject, html, { light: true })) sent++; }
  return { sent, to, subject, mrr: totalMrr };
}


// ── The DakJen monthly: Notable-branded, DakJen's side of the ledger ─────────
// DakJen's GroundUp take = gross collected minus what transferred to NREUV
// (the platform absorbs Stripe fees, so this is before fees). Notable revenue
// is a slot for a second source once it's wired (QuickBooks / Notable Stripe).
async function grossCharges(fromSec, toSec) {
  if (!process.env.STRIPE_SECRET_KEY) return null;
  const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
  let total = 0, fees = 0, count = 0, starting_after;
  for (let page = 0; page < 20; page++) {
    const res = await stripe.charges.list({ limit: 100, created: { gte: fromSec, lt: toSec }, expand: ['data.balance_transaction'], ...(starting_after ? { starting_after } : {}) });
    for (const c of res.data) if (c.paid) { total += c.amount - (c.amount_refunded || 0); fees += (c.balance_transaction?.fee || 0); count++; }
    if (!res.has_more) break; starting_after = res.data[res.data.length - 1].id;
  }
  return { total: total / 100, fees: fees / 100, count };
}

export async function sendDakJenMonthly(sql, opts = {}) {
  const now = new Date();
  const start = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const end = new Date(now.getFullYear(), now.getMonth(), 1);
  const yearStart = new Date(start.getFullYear(), 0, 1);
  const monthName = start.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
  const mo = monthName.split(' ')[0];
  const sec = (d) => Math.floor(d.getTime() / 1000);

  let gM = null, gY = null, nM = null, nY = null;
  try { gM = await grossCharges(sec(start), sec(end)); gY = await grossCharges(sec(yearStart), sec(end)); nM = await nreuvTransfers(sec(start), sec(end)); nY = await nreuvTransfers(sec(yearStart), sec(end)); } catch (e) { console.error('dakjen stripe pull failed', e.message); }
  // DakJen's share is its cut of Platform Revenue (gross − refunds − fees), per
  // the revenue ledger. Not "whatever hasn't been sent to NREUV yet": money still
  // owed to NREUV sits in Stripe and is NREUV's (Dakotah, Dec 1).
  let sM = null, sY = null, held = null;
  try { const full = await revenueStatement(sql, start, end); sM = full.totals; held = full.reserve.heldEnd / 100; sY = (await revenueStatement(sql, yearStart, end)).totals; } catch (e) { console.error('dakjen ledger pull failed', e.message); }
  const L = (s, n) => s ? { gross: s.gross / 100, refunds: (s.refunds + s.chargebacks) / 100, fees: s.fees / 100, platform: s.platform / 100, nreuvOwed: s.nreuv / 100, dakjen: s.notable / 100, sent: n ? n.total : null } : null;
  const djM = L(sM, nM), djY = L(sY, nY);
  const stillOwed = djY && djY.sent !== null ? Math.max(0, djY.nreuvOwed - djY.sent) : null;

  const users = await sql`SELECT tier, role, comped, badges, membership_status, created_at, tier_since FROM users`;
  const active = users.filter(u => u.membership_status === 'active' && (u.role || 'member') === 'member');
  const paying = active.filter(u => mrrOf(u) > 0);
  const memberMrr = paying.reduce((a, u) => a + mrrOf(u), 0);
  const [ret] = await sql`SELECT COUNT(*)::int AS n, COALESCE(SUM(monthly_amount),0)::float AS mrr FROM retainers WHERE status = 'active'`;
  const djMrr = memberMrr * 0.25 + Number(ret.mrr || 0) * 0.10;
  const inMonth = (d) => d && new Date(d) >= start && new Date(d) < end;
  const newSignups = users.filter(u => inMonth(u.created_at) && (u.role || 'member') === 'member').length;
  const newPaid = active.filter(u => inMonth(u.tier_since) && mrrOf(u) > 0).length;
  const notable = opts.notable || null;

  // One clean statement: a single table, label left, amount right. No tiles.
  // DJC brand, per the marketing-report styling spec: Calibri; Navy #1B2A4A
  // headings and section bars; Rose #C0737A accent rules and stat numbers;
  // Dark Gray #2D2D2D body; Medium Gray #6B6B6B captions; Light Gray #F4F4F4 rows.
  const F = "Calibri,Arial,Helvetica,sans-serif";
  const NAVY = '#1B2A4A', ROSE = '#C0737A', DARK = '#2D2D2D', MID = '#6B6B6B', LIGHT = '#F4F4F4';
  let i = 0;
  const line = (label, value, o = {}) => { const bg = o.strong ? '#ffffff' : (i++ % 2 === 1 ? LIGHT : '#ffffff'); const top = o.strong ? 'border-top:2px solid ' + NAVY + ';' : ''; return `<tr>
    <td style="font-family:${F};font-size:14px;color:${o.strong ? NAVY : DARK};font-weight:${o.strong ? 'bold' : 'normal'};padding:9px 10px;background:${bg};${top}">${label}</td>
    <td align="right" style="font-family:${F};font-size:${o.strong ? '17px' : '14px'};color:${o.strong ? (o.color || ROSE) : DARK};font-weight:bold;padding:9px 10px;white-space:nowrap;background:${bg};${top}">${value}</td></tr>`; };
  const section = (title) => { i = 0; return `<tr><td colspan="2" style="padding:22px 0 0;"><div style="background:${NAVY};color:#ffffff;font-family:${F};font-size:13px;font-weight:bold;letter-spacing:0.5px;padding:8px 12px;">${title}</div></td></tr>`; };
  const statement = (T, label) => T
    ? line('Collected from members', money(T.gross))
      + (T.refunds ? line('Refunds and chargebacks', '(' + money(T.refunds) + ')') : '')
      + line('Stripe fees', '(' + money(T.fees) + ')')
      + line('Left after fees', money(T.platform))
      + line("NREUV's share (75% memberships · 90% advisory)", '(' + money(T.nreuvOwed) + ')')
      + line('DakJen share — ' + label, money(T.dakjen), { strong: true })
    : line('DakJen share — ' + label, 'fills in on the server', { strong: true, color: MID });
  const payoutLines = djM && djM.sent !== null
    ? section("NREUV's share: sent vs. still owed")
      + line('Sent to NREUV in ' + mo, money(djM.sent))
      + (held !== null ? line('Buffer held in Stripe at month end (reserve)', money(held)) : '')
      + line('Still owed to NREUV (in Stripe, not DakJen money)', money(stillOwed), { strong: true, color: NAVY })
    : '';

  const body = `
    <div style="font-family:${F};font-size:28px;font-weight:bold;color:${NAVY};line-height:1.1;margin:0 0 6px;">Monthly Statement</div>
    <div style="font-family:${F};font-size:13px;color:${MID};font-style:italic;margin:0 0 4px;">${monthName} · GroundUp platform revenue, Notable share</div>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-collapse:collapse;">
      ${section('GroundUp — ' + mo)}
      ${statement(djM, mo)}
      ${section('GroundUp — ' + start.getFullYear() + ' year to date')}
      ${statement(djY, 'YTD')}
      ${payoutLines}
      ${section('Recurring revenue')}
      ${line('Gross MRR at month end', money(memberMrr + Number(ret.mrr || 0)))}
      ${line('DakJen share of MRR (25% memberships · 10% retainers)', money(djMrr) + '/mo', { strong: true })}
      ${section('Notable')}
      ${notable ? line(mo + ' revenue', money(notable.month)) + line(start.getFullYear() + ' YTD', money(notable.ytd), { strong: true }) : line('Revenue source not yet connected', '—')}
      ${section('GroundUp growth')}
      ${line('New accounts', newSignups)}
      ${line('New paying members', newPaid)}
      ${line('Paying members now', paying.length)}
      ${line('Active retainers', ret.n)}
    </table>
    ${statementHtml(await revenueStatement(sql, start, end), monthName, F)}
    ${notable ? '' : `<p style="font-family:${F};color:${MID};font-size:12px;font-style:italic;line-height:1.6;margin:18px 0 0;">Notable fills in once its revenue source is connected (QuickBooks, a Notable Stripe account, or a sheet).</p>`}`;

  // DJC page: white, the DJC MARKETING header over a rose rule, the DJC footer
  const shell = `
    <div style="background:#ffffff;padding:28px 16px;font-family:${F};">
      <div style="max-width:600px;margin:0 auto;">
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-bottom:2px solid ${ROSE};margin-bottom:26px;"><tr>
          <td style="font-family:${F};font-size:15px;font-weight:bold;color:${NAVY};letter-spacing:1px;padding:0 0 10px;">NOTABLE</td>
          <td align="right" style="font-family:${F};padding:0 0 10px;"><div style="font-size:13px;font-weight:bold;color:${NAVY};">Powered by Notable Services</div><div style="font-size:11px;color:${MID};">Monthly Statement | ${monthName}</div></td>
        </tr></table>
        ${body}
        <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="border-top:1px solid ${ROSE};margin-top:30px;"><tr>
          <td style="font-family:${F};font-size:11px;color:${MID};padding-top:10px;">gobenotable.com &nbsp;|&nbsp; Powered by Notable Services</td>
          <td align="right" style="font-family:${F};font-size:11px;color:${MID};padding-top:10px;">Internal · not sent to NREUV</td>
        </tr></table>
      </div>
    </div>`;
  const subject = `DakJen monthly — ${monthName}: ${djM ? money(djM.dakjen) : '—'} DakJen share · ${djY ? money(djY.dakjen) : '—'} YTD`;
  const to = opts.to || ['dakotah@dakjencreative.com'];
  let sent = 0;
  for (const addr of to) { if (await sendEmail(addr, (opts.preview ? '[PREVIEW] ' : '') + subject, shell, { raw: true })) sent++; }
  return { sent, to, subject, month: djM, ytd: djY };
}


// ── Pre-launch Friday summary: the waitlist to date, NREUV's view ────────────
// Same per-person math as the admin Waitlist tab: each entry's recommended plan
// at the founding rate. No DakJen figures in this email.
const REC_MRR = { Basic: 37.49, Builder: 112.49, Premium: 187.49, Elite: 374.99 };
export async function sendWaitlistWeekly(sql, opts = {}) {
  const entries = await sql`SELECT id, name, email, list, budget, learn, reason, founding_lnl, first10, rec_override, comped, created_at FROM waitlist ORDER BY created_at DESC`;
  const since = new Date(Date.now() - 7 * 86400000);
  const fresh = entries.filter(e => new Date(e.created_at) >= since);
  const mrrFor = (e) => {
    if (e.comped) return 0;
    const r = recommendPlan(e);
    if (r.oneTime) return 0;
    if (r.tier === 'Advisor') return 3025;
    const list = { Basic: 49.99, Builder: 149.99, Premium: 249.99, Elite: 499.99 }[r.tier] || 0;
    return e.founding_lnl ? (REC_MRR[r.tier] || 0) : list;
  };
  const labelFor = (e) => { const r = recommendPlan(e); return r.tier === 'Advisor' ? 'Senior Advisor' : r.oneTime ? r.label : ({ Basic: 'Member', Builder: 'Builder', Premium: 'Premium', Elite: 'Owner' }[r.tier] || r.label); };
  const mrr = entries.reduce((a, e) => a + mrrFor(e), 0);
  const counts = {};
  for (const e of entries) { const l = labelFor(e); counts[l] = (counts[l] || 0) + 1; }
  const insiders = entries.filter(e => (e.list || 'insider') === 'insider').length;
  // Eligible for founding pricing, which is not the same as being a founding
  // member — that is earned by paying. Both are reported, separately.
  const foundingEligible = entries.filter(e => e.founding_lnl).length;
  let foundingPaid = 0;
  try {
    const [row] = await sql`SELECT COUNT(*)::int AS n FROM users
      WHERE badges @> '["founding25"]'::jsonb AND membership_status = 'active'
        AND COALESCE(role, 'member') = 'member' AND NOT COALESCE(comped, FALSE)
        AND tier IS DISTINCT FROM 'Free'`;
    foundingPaid = row?.n || 0;
  } catch { /* badge column older than the query */ }
  const retainerLeads = entries.filter(e => labelFor(e) === 'Senior Advisor').length;
  const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
  const daysToLaunch = ins?.value ? Math.max(0, Math.ceil((new Date(ins.value).getTime() - Date.now()) / 86400000)) : null;

  const S = "'DM Sans',Arial,Helvetica,sans-serif";
  const stat = (label, value, sub, color = '#161616') => `<td style="padding:6px;width:33%;vertical-align:top;"><div style="background:#faf7f2;border:1px solid #e5dccf;border-radius:12px;padding:16px 14px;"><div style="font-family:${S};font-size:9px;letter-spacing:2px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;margin-bottom:8px;">${label}</div><div style="font-family:Georgia,serif;font-size:26px;font-weight:bold;color:${color};line-height:1;">${value}</div>${sub ? `<div style="font-family:${S};font-size:11px;color:#8a8a8a;margin-top:6px;">${sub}</div>` : ''}</div></td>`;
  const row = (label, value) => `<tr><td style="font-family:${S};font-size:13px;color:#444444;padding:6px 0;border-bottom:1px solid #f0ece4;">${label}</td><td align="right" style="font-family:${S};font-size:13px;color:#161616;font-weight:bold;padding:6px 0;border-bottom:1px solid #f0ece4;">${value}</td></tr>`;
  const head = (t, c = '#b80101') => `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:${c};font-weight:bold;margin:26px 0 8px;">${t}</div>`;
  const order = ['Senior Advisor', 'Owner', 'Premium', 'Builder', 'Member'];
  const tierRows = [...order.filter(k => counts[k]), ...Object.keys(counts).filter(k => !order.includes(k))].map(k => row(k, counts[k])).join('');

  const html = `
    <h2 style="font-family:Georgia,serif;color:#161616;font-size:24px;margin:0 0 4px;">The waitlist, to date</h2>
    <p style="font-family:${S};color:#8a8a8a;font-size:13px;margin:0 0 20px;">${daysToLaunch !== null ? `${daysToLaunch} days to insider launch · ` : ''}${new Date().toLocaleDateString('en-US', { month: 'long', day: 'numeric' })}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      ${stat('On the waitlist', entries.length, `${insiders} insider · ${entries.length - insiders} general`)}
      ${stat('New this week', '+' + fresh.length, fresh.length ? fresh.slice(0, 3).map(e => e.name.split(' ')[0]).join(', ') + (fresh.length > 3 ? '…' : '') : 'quiet week', '#1a7a3a')}
      ${stat('Founding seats claimed', foundingPaid, `${foundingEligible} eligible, none claimed until they pay`)}
    </tr></table>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%" style="margin-top:8px;"><tr>
      ${stat('Anticipated MRR', money(mrr), 'if everyone joins their recommended plan', '#b80101')}
      ${stat('Anticipated ARR', money(mrr * 12), 'MRR × 12', '#b80101')}
      ${stat('Retainer leads', retainerLeads, 'Senior Advisor track', retainerLeads ? '#7d6d6d' : '#161616')}
    </tr></table>
    ${head('Where they’re headed')}
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${tierRows || row('No entries yet', '—')}</table>
    ${fresh.length ? head('Joined this week', '#1a7a3a') + `<table role="presentation" cellpadding="0" cellspacing="0" width="100%">${fresh.map(e => `<tr><td style="font-family:${S};font-size:13px;color:#161616;padding:5px 0;">${e.name} <span style="color:#8a8a8a;">· ${e.email}</span></td><td align="right" style="font-family:${S};font-size:12px;color:#8a8a8a;padding:5px 0;">${labelFor(e)}${e.founding_lnl ? ' · founding' : ''}</td></tr>`).join('')}</table>` : ''}
    <p style="font-family:${S};color:#8a8a8a;font-size:12px;line-height:1.7;margin:28px 0 0;">Every Friday until launch. After November 1 this becomes the weekly membership digest.</p>`;
  const subject = `GroundUp waitlist — ${entries.length} signed up · ${money(mrr)} anticipated MRR${fresh.length ? ` · +${fresh.length} this week` : ''}`;
  const to = opts.to || ['gmerritt@nreuv.com', 'djmj@nreuv.com'];
  let sent = 0;
  for (const addr of to) { if (await sendEmail(addr, (opts.preview ? '[PREVIEW] ' : '') + subject, html, { light: true })) sent++; }
  return { sent, to, subject, total: entries.length, mrr };
}


// ── The Friday community digest: every channel's week, for the team ─────────
// Replaces the email-per-post. Each team member's own mutes are respected.
export async function sendCommunityWeekly(sql, opts = {}) {
  const S = "'DM Sans',Arial,Helvetica,sans-serif", SERIF = "'Cormorant Garamond',Georgia,serif";
  const since = new Date(Date.now() - 7 * 86400000);
  const rows = await sql`
    SELECT m.id, m.channel_id, m.body, m.created_at, m.parent_id, c.name AS channel, u.name AS author, u.tier
    FROM messages m JOIN channels c ON c.id = m.channel_id LEFT JOIN users u ON u.id = m.user_id
    WHERE m.deleted = FALSE AND m.created_at >= ${since.toISOString()} AND NOT c.team_only
    ORDER BY c.position, c.id, m.created_at ASC`;
  const dms = await sql`SELECT COUNT(*)::int AS n FROM dms WHERE from_admin = FALSE AND created_at >= ${since.toISOString()}`;
  const team = opts.to ? opts.to.map(e => ({ email: e, id: null })) : await sql`SELECT id, email FROM users WHERE role = 'admin' AND email IS NOT NULL AND COALESCE(notify_mode, 'all') <> 'mentions'`;
  const esc = (x) => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  let sent = 0;
  for (const t of team) {
    const muted = t.id ? new Set((await sql`SELECT channel_id FROM channel_mutes WHERE user_id = ${t.id}`).map(r => r.channel_id)) : new Set();
    const mine = rows.filter(r => !muted.has(r.channel_id));
    const byChan = {};
    for (const r of mine) (byChan[r.channel] ||= []).push(r);
    const chans = Object.entries(byChan);
    const body = chans.length === 0
      ? `<p style="font-family:${S};color:#444444;font-size:14px;line-height:1.8;">A quiet week — nothing new in the channels you follow.</p>`
      : chans.map(([name, ms]) => `
        <div style="margin:0 0 22px;">
          <div style="font-family:${S};font-size:11px;color:#b80101;font-weight:bold;letter-spacing:2.5px;text-transform:uppercase;margin:0 0 8px;">#${esc(name)} · ${ms.length} post${ms.length === 1 ? '' : 's'}</div>
          ${ms.slice(0, 8).map(m => `<div style="border-left:3px solid #e5dccf;padding:6px 0 6px 12px;margin:0 0 8px;">
            <div style="font-family:${S};font-size:12px;color:#8a8a8a;">${esc(m.author || 'Member')}${m.tier ? ' · ' + esc(m.tier === 'Elite' ? 'Owner' : m.tier === 'Basic' ? 'Member' : m.tier) : ''} · ${new Date(m.created_at).toLocaleDateString('en-US', { weekday: 'short', month: 'short', day: 'numeric' })}${m.parent_id ? ' · reply' : ''}</div>
            <div style="font-family:${S};font-size:14px;color:#333333;line-height:1.7;">${esc(String(m.body).slice(0, 240))}${m.body.length > 240 ? '…' : ''}</div>
          </div>`).join('')}
          ${ms.length > 8 ? `<div style="font-family:${S};font-size:12px;color:#8a8a8a;">and ${ms.length - 8} more</div>` : ''}
        </div>`).join('');
  const html = `
      <div style="font-family:${S};font-size:11px;color:#b80101;font-weight:bold;letter-spacing:2.5px;text-transform:uppercase;margin:0 0 12px;">This week in the community</div>
      <h1 style="font-family:${SERIF};color:#161616;font-size:30px;line-height:1.15;font-weight:700;margin:0 0 10px;">${mine.length} post${mine.length === 1 ? '' : 's'} across ${chans.length} channel${chans.length === 1 ? '' : 's'}</h1>
      <p style="font-family:${S};color:#8a8a8a;font-size:13px;margin:0 0 22px;">${dms[0].n} member DM${dms[0].n === 1 ? '' : 's'} this week · channels you have muted are left out.</p>
      ${body}
      <p style="margin:18px 0 0;"><a href="${siteUrl()}/community" style="display:inline-block;background:#b80101;color:#ffffff;border-radius:10px;padding:12px 24px;font-weight:bold;font-size:13px;text-decoration:none;font-family:${S};">Open the community</a></p>`;
    if (await sendEmail(t.email, (opts.preview ? '[PREVIEW] ' : '') + `Community this week — ${mine.length} post${mine.length === 1 ? '' : 's'}`, html)) sent++;
  }
  return { sent, posts: rows.length };
}


// ── Who opened and clicked a send, from Brevo's event log ───────────────────
export async function engagementFor(subject, sentAt, recipients) {
  const key = process.env.BREVO_API_KEY;
  const subjects = new Set(Array.isArray(subject) ? subject : [subject]);
  const set = new Map(recipients.map(r => [String(r.email).toLowerCase(), { name: r.name || '', email: String(r.email).toLowerCase(), opens: 0, first: null, clicks: 0, delivered: false, bounced: false }]));
  if (key) {
    const days = Math.max(1, Math.min(30, Math.ceil((Date.now() - sentAt.getTime()) / 86400000) + 1));
    for (const ev of ['delivered', 'opened', 'clicks', 'hardBounces', 'softBounces']) {
      let offset = 0;
      for (let page = 0; page < 10; page++) {
        const r = await fetch(`https://api.brevo.com/v3/smtp/statistics/events?days=${days}&limit=2500&offset=${offset}&event=${ev}`, { headers: { 'api-key': key } });
        if (!r.ok) break;
        const d = await r.json(); const evs = d.events || [];
        for (const e of evs) {
          if (!subjects.has(e.subject)) continue;
          const row = set.get(String(e.email).toLowerCase()); if (!row) continue;
          if (ev === 'delivered') row.delivered = true;
          else if (ev === 'opened') { row.opens++; if (!row.first || e.date < row.first) row.first = e.date; }
          else if (ev === 'clicks') row.clicks++;
          else row.bounced = true;
        }
        if (evs.length < 2500) break; offset += 2500;
      }
    }
  }
  const rows = [...set.values()];
  // Opens within 90 seconds of the send are almost always a mail app pre-loading images, not a person
  const sentMs = sentAt.getTime();
  for (const r of rows) r.auto = !!(r.first && Math.abs(new Date(r.first).getTime() - sentMs) < 90000 && r.opens === 1 && !r.clicks);
  const opened = rows.filter(r => r.opens > 0).sort((a, b) => (b.clicks - a.clicks) || (b.opens - a.opens));
  return { rows, opened, clicked: rows.filter(r => r.clicks > 0), bounced: rows.filter(r => r.bounced), notOpened: rows.filter(r => !r.opens && !r.bounced), brevo: !!key };
}

export function engagementHtml(batch, rep) {
  const S = "'DM Sans',Arial,Helvetica,sans-serif";
  const when = (d) => d ? new Date(d).toLocaleString('en-US', { timeZone: 'America/New_York', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  const total = rep.rows.length, o = rep.opened.length, c = rep.clicked.length, likely = rep.opened.filter(r => !r.auto).length;
  const pct = (n) => total ? Math.round((n / total) * 100) + '%' : '—';
  const tile = (label, v, sub) => `<td style="padding:6px;width:25%;vertical-align:top;"><div style="background:#faf7f2;border:1px solid #e5dccf;border-radius:12px;padding:14px 12px;"><div style="font-family:${S};font-size:10px;letter-spacing:2px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;">${label}</div><div style="font-family:Georgia,serif;font-size:30px;font-weight:bold;color:#161616;line-height:1.1;margin-top:6px;">${v}</div><div style="font-family:${S};font-size:11.5px;color:#8a8a8a;margin-top:4px;">${sub}</div></div></td>`;
  const row = (r) => `<tr><td style="font-family:${S};font-size:13px;color:#161616;padding:6px 0;border-bottom:1px solid #f0ece4;">${r.name || '—'} <span style="color:#8a8a8a;">· ${r.email}</span></td><td align="right" style="font-family:${S};font-size:12px;color:${r.clicks ? '#1a7a3a' : r.auto ? '#9a9a9a' : '#444444'};padding:6px 0;border-bottom:1px solid #f0ece4;white-space:nowrap;">${r.clicks ? `clicked · ` : ''}${r.opens} open${r.opens === 1 ? '' : 's'} · first ${when(r.first)}${r.auto ? ' · likely automatic' : ''}</td></tr>`;
  return `
    <h2 style="font-family:Georgia,serif;color:#161616;font-size:22px;margin:0 0 4px;">Opens report — ${batch.kind}</h2>
    <p style="font-family:${S};color:#8a8a8a;font-size:13px;margin:0 0 18px;">“${batch.subject}” · ${batch.list || 'all'} list · sent ${when(batch.first_at)} ET · measured three days later${rep.brevo ? '' : ' · Brevo not reachable, counts are empty'}</p>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%"><tr>
      ${tile('Sent', total, rep.bounced.length ? `${rep.bounced.length} bounced` : 'all delivered')}
      ${tile('Opened', o, pct(o) + ' of sent')}
      ${tile('Likely real opens', likely, 'excludes instant auto-opens')}
      ${tile('Clicked', c, pct(c) + ' of sent')}
    </tr></table>
    <div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:22px 0 8px;">Opened (${o})</div>
    <table role="presentation" cellpadding="0" cellspacing="0" width="100%">${rep.opened.map(row).join('') || `<tr><td style="font-family:${S};font-size:13px;color:#8a8a8a;">No opens recorded yet.</td></tr>`}</table>
    <div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#8a8a8a;font-weight:bold;margin:22px 0 8px;">Not opened (${rep.notOpened.length})</div>
    <p style="font-family:${S};font-size:12.5px;color:#444444;line-height:1.8;margin:0;">${rep.notOpened.map(r => r.name || r.email).join(' · ') || '—'}</p>
    ${rep.bounced.length ? `<div style="font-family:${S};font-size:10px;letter-spacing:2.5px;text-transform:uppercase;color:#b80101;font-weight:bold;margin:22px 0 8px;">Bounced (${rep.bounced.length})</div><p style="font-family:${S};font-size:12.5px;color:#444444;line-height:1.8;margin:0;">${rep.bounced.map(r => `${r.name || ''} ${r.email}`).join(' · ')}</p>` : ''}
    <p style="font-family:${S};font-size:11.5px;color:#9a9a9a;line-height:1.7;margin:22px 0 0;">Opens come from Brevo's tracking image. Apple Mail privacy hides opens for some recipients, so real readership is higher than shown. Clicks are the reliable signal.</p>`;
}

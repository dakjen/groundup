import { neon } from '@neondatabase/serverless';
import { getAdmin } from './_utils.js';
import { sendEmail, sendBulk, addContact, siteUrl, waitlistConfirmEmail, countdownEmail, launchEmail, recommendEmail, retainerInterestEmail } from './_email.js';

// ── The recommendation algorithm ──
// Two signals: what their ANSWERS say they need, and what their BUDGET says
// they can spend. Their words set the ambition; their budget sets the ceiling;
// we recommend where the two meet — never a plan above their stated budget.
const PLANS = {
  Basic: { tier: 'Basic', label: 'Member', price: '$49.99/mo', rank: 1, features: [
    'Every course — all seven, plus new ones as they drop', 'All written lessons, case studies & worksheets',
    'Community access — read every channel', 'Resource lists & reading guides',
  ] },
  Builder: { tier: 'Builder', label: 'Builder', price: '$149.99/mo', rank: 2, features: [
    'Everything in Member', 'Post, reply & network in the community',
    'View-only access to every guide, template & the Developer\'s Playbook',
  ] },
  Premium: { tier: 'Premium', label: 'Premium', price: '$249.99/mo', rank: 3, features: [
    'Everything in Builder', 'Read every guide and template in the library', 'The Opportunity Board — RFPs & funding windows',
    'The Premium channels — Financial Structuring, Financial Modeling, JV & Partnerships', 'Lunch & Learn recordings', 'Group office hours with Dr. Merritt + priority booking', 'One included 1:1 session a year, after 4 months', '10% off every 1:1 session',
  ] },
  Elite: { tier: 'Elite', label: 'Owner', price: '$499.99/mo', rank: 4, features: [
    'Everything in Premium', 'Direct messages to Dr. Merritt & her team (replies within 2 business days, Mon–Fri)',
    '3 one-on-one advisory calls a year', "Download 3 guides or templates a month — the Playbook included, after 4 months",
    '30% off every 1:1 session', 'Owner Lounge and the Deal Room — the private Owner channels', 'Small-group advisory sessions & networking invites',
  ] },
};

// Every campaign send leaves a permanent record — who, what, when — so the
// team can always see exactly which emails went out.
export async function logEmails(sql, kind, list, subject, recipients) {
  try {
    for (const r of recipients) {
      await sql`INSERT INTO email_log (kind, list, subject, recipient_name, recipient_email, ok, created_at)
        VALUES (${kind}, ${list || 'all'}, ${subject}, ${r.name || ''}, ${r.email}, ${r.ok !== false}, NOW())`;
    }
  } catch (err) { console.error('email log failed', err.message); }
}

// What each form answer says they NEED (1 = courses cover it / 2 = needs the
// community, tools & Opportunity Board / 3 = needs Dr. Merritt directly).
// Principle: the more complex the topic and the more human the pain point,
// the higher the plan. The community (Premium) is where partners, capital
// connections, and networking live; Elite is direct access to Gina.
const LEARN_NEED = {
  // Learning topics — the courses and Lunch & Learns teach these → Member
  'Real estate development basics': 1,
  'Finding & evaluating deals': 1,
  'LIHTC & tax credits': 1,
  'JV partnerships & structuring': 1,
  'Construction & design management': 1,
  // Doing — financing and getting deals done → Premium
  'Financing & capital stacks': 2,
  'Getting my first deal done': 2,
  // Operating at scale / Gina's specialty → Elite
  'Public-private partnerships': 3,
  'Scaling my business & pipeline': 3,
  'Scaling my existing pipeline': 3,        // legacy option, kept for old entries
  'All of the above': 2,                    // broad hunger — community-level need
  'I need deal-specific support on a live project': 3,   // only Elite (or the retainer) includes deal support
};
const PAIN_NEED = {
  "I don't know where to start": 1,         // courses are the on-ramp
  "I don't understand the numbers": 2,      // numbers → Premium tools & sessions
  "I can't find the capital": 2,            // capital access → community + Opportunity Board
  'I need partners or a team': 2,           // partners = the community
  'No network in the industry': 2,          // networking = the community
  'Navigating government & compliance': 3,  // Gina's home turf → direct access
  "I have a deal but I'm stuck": 3,         // live deal in trouble → hands-on help
};

export function recommendPlan(e) {
  // A team override always wins — set from the admin waitlist sheet
  if (e.rec_override && (PLANS[e.rec_override] || e.rec_override === 'Advisor')) {
    if (e.rec_override !== 'Advisor') return { ...PLANS[e.rec_override], next: null };
    // fall through to the Advisor block below
    e = { ...e, budget: '$2,000+' };
  }
  // Thought partnership ($2,000+): this is retainer territory, not a membership —
  // recommend the Senior Advisor engagement and route them to a call, not checkout
  if (e.budget === '$2,000+' || e.budget === '$3,000+') {
    return {
      tier: 'Advisor', label: 'Senior Advisor Retainer', price: 'from $3,025/mo',
      ctaLabel: 'Book your engagement call →', next: null,
      features: [
        'Dr. Merritt embedded on YOUR project, month over month',
        'Deal review, capital strategy & negotiation prep',
        'A private client workspace — documents, messages, logged hours',
        'Her expertise and business infrastructure under your foundation',
        'Everything in Owner included',
      ],
    };
  }
  // Budget decides the ceiling; inside the $25–$100 band their ANSWERS decide:
  //   $300+ / $500+           → Elite ($499.99)
  //   $100–$200 / $150–$500   → Premium ($249.99)
  //   $25–$100 / $50–$150     → Builder ($149.99) when their answers point at the
  //                             community (networking, partners, active deals,
  //                             "all of the above") — otherwise Member ($49.99)
  //   below                   → Member
  const need = Math.max(LEARN_NEED[e.learn] || 1, PAIN_NEED[e.reason] || 1);
  // Budget bands (current form: $50 · $50–$150 · $150–$500 · deal help · $2,000+):
  //   $150–$500 → Premium fits; Elite when their answers point at Dr. Merritt (need 3)
  //   $50–$150  → Builder when the community is the need, else Member
  //   $50       → Member (the only tier at that budget)
  //   Legacy band values from older forms keep their original meaning.
  // Founding members pay 25% off, so higher tiers honestly fit smaller
  // budgets: Premium at $187.49 fits a $100–$200 budget, Owner at $374.99
  // fits $300+. The bands widen for them.
  const founding = !!e.founding_lnl;
  const HIGH_B = founding ? ['$150–$500', '$300+', '$100–$200'] : ['$150–$500', '$300+'];
  const MID_B = founding ? ['$50–$150'] : ['$50–$150', '$100–$200'];
  // Deal-specific support exists ONLY at Elite and the Senior Advisor retainer —
  // if that's what they said they need, no lower tier is an honest recommendation.
  const wantsDealSupport = e.learn === 'I need deal-specific support on a live project';
  // "I already know what tier I want" — their pick IS the recommendation
  const PASS_PICKS = {
    'I want Single Course Pass': { tier: 'pass_single', label: 'Single Course Pass', price: '$100 one-time', oneTime: true, ctaLabel: 'Get your pass →', next: null, features: ['60 days of one course — written lessons', 'Pick any course in the catalog', 'Your 7-day rejoin offer when it ends'] },
    'I want All-Access Pass': { tier: 'pass_all', label: 'All-Access Pass', price: '$275 one-time', oneTime: true, ctaLabel: 'Get your pass →', next: null, features: ['30 days of EVERY course — written lessons', 'New courses included while active', 'Your 7-day rejoin offer when it ends'] },
    'I want Lifetime Pass': { tier: 'pass_lifetime', label: 'GroundUp Lifetime Pass', price: '$5,000 one-time', oneTime: true, ctaLabel: 'Claim your Lifetime Pass →', next: null, features: ['Every course, forever — new ones included', 'One year of Builder membership free', 'Office hours for your first 5 years', 'Every Lunch & Learn — live + recordings — for life'] },
  };
  if (PASS_PICKS[e.budget]) return PASS_PICKS[e.budget];
  const wanted = /^I want (Member|Builder|Premium|Elite|Senior Advisor)$/.exec(e.budget || '');
  if (wanted) {
    if (wanted[1] === 'Senior Advisor') return recommendPlan({ ...e, budget: '$2,000+' });
    const map = { Member: 1, Builder: 2, Premium: 3, Elite: 4 };
    const r = map[wanted[1]];
    return { ...{ 1: PLANS.Basic, 2: PLANS.Builder, 3: PLANS.Premium, 4: PLANS.Elite }[r], next: r < 4 ? { 1: PLANS.Builder, 2: PLANS.Premium, 3: PLANS.Elite }[r] : null };
  }
  // No budget stated at all — onboarding deliberately doesn't ask, because
  // asking what someone can spend immediately before showing them prices reads
  // as a qualifier. Recommend from what they actually need instead, and stay
  // conservative: their answers set the floor, not the ceiling.
  if (!e.budget) {
    const byNeed = wantsDealSupport ? 4 : { 1: 1, 2: 2, 3: 3 }[need] || 1;
    const LADDER0 = { 1: PLANS.Basic, 2: PLANS.Builder, 3: PLANS.Premium, 4: PLANS.Elite };
    let r0 = LADDER0[byNeed];
    if (founding) {
      const FP0 = { Basic: '$37.49/mo', Builder: '$112.49/mo', Premium: '$187.49/mo', Elite: '$374.99/mo' };
      if (FP0[r0.tier]) r0 = { ...r0, price: `${FP0[r0.tier]} founding rate, first year` };
    }
    return { ...r0, next: byNeed < 4 ? LADDER0[byNeed + 1] : null };
  }
  const rank = wantsDealSupport ? 4
    : e.budget === 'I want to learn the industry' ? 1
    : e.budget === 'I want to become an expert' ? 2
    : e.budget === 'I need specific, customized deal help' ? 4
    : (e.budget === 'I need general deal support & guidance' || e.budget === 'I need general support & guidance') ? 3
    : e.budget === '$500+' ? 4
    : HIGH_B.includes(e.budget) ? (need >= 3 ? 4 : 3)
    : MID_B.includes(e.budget) && need >= 2 ? 2
    : 1;
  const LADDER = { 1: PLANS.Basic, 2: PLANS.Builder, 3: PLANS.Premium, 4: PLANS.Elite };
  let rec = LADDER[rank];
  // Founding members see their actual first-year price on every recommendation
  if (founding) {
    const FP = { Basic: '$37.49/mo', Builder: '$112.49/mo', Premium: '$187.49/mo', Elite: '$374.99/mo' };
    if (FP[rec.tier]) rec = { ...rec, price: `${FP[rec.tier]} founding rate, first year` };
  }
  // THE STRETCH OFFER: budget $50–$500 but their need sits one tier above what
  // they can afford (no network, can't find capital, needs partners, complex
  // learning goals) → offer the next tier at 10% off their first year.
  const inStretchBand = ['$50', '$50–$150', '$25–$100', '$100–$200'].includes(e.budget);
  // First-10 waitlisters ALWAYS get the stretch offer, and at 15% instead of 10% —
  // being early on the list earns the better deal.
  const insider = (e.list || 'insider') === 'insider';
  // Elite is never discounted — the stretch offer only ever lifts Member → Premium.
  // Premium-budget people see Elite as plain optionality (full price) instead.
  // Stretch: Member recs in the mid band get Builder at a discount (insiders
  // always; the need>rank case is covered because those folks are ALREADY
  // recommended Builder now). Elite is never discounted.
  const qualifies = inStretchBand && rank === 1 && insider;
  if (qualifies) {
    const up = PLANS.Builder;
    const pct = e.first10 ? 15 : 10; // first-10 earns the deeper cut
    return { ...rec, next: null, stretch: {
      tier: up.tier, label: up.label, price: up.price, pct,
      offer: `${pct}% off your first year${e.first10 ? " — you're one of our first 10" : ''}`,
      extras: up.features.filter(f => !f.startsWith('Everything in')).slice(0, 4),
    } };
  }
  // Otherwise show plain optionality: what the next tier costs and adds
  const next = rank < 4 ? LADDER[rank + 1] : null;
  if (!next) return { ...rec, next: null };
  const delta = (parseFloat(next.price.replace(/[^0-9.]/g, '')) - parseFloat(rec.price.replace(/[^0-9.]/g, ''))).toFixed(2);
  return { ...rec, next: { label: next.label, price: next.price, delta: `$${delta}/mo more`, extras: next.features.filter(f => !f.startsWith('Everything in')).slice(0, 4) } };
}

export const PLAN_INFO = {
  Basic: { label: 'Member', monthly: 49.99 },
  Premium: { label: 'Premium', monthly: 249.99 },
  Elite: { label: 'Owner', monthly: 499.99 },
  pass_single: { label: 'Single Course Pass', once: 100 },
  pass_all: { label: 'All-Access Pass', once: 250 },
};

// Conservative monthly estimate per budget range, for anticipated-revenue math
export const BUDGET_EST = {
  // current form options
  '$50': 50, '$50–$150': 100, '$150–$500': 325, '$500+': 600, '$2,000+': 3025, '$3,000+': 3025,
  'I already know what tier I want': 250, // never stored — the form sends "I want <Tier>"
  'I want Member': 50, 'I want Builder': 150, 'I want Premium': 250, 'I want Elite': 500, 'I want Senior Advisor': 3025,
  // One-time picks: no MRR — their dollars live in BUDGET_ONETIME below
  'I want Single Course Pass': 0, 'I want All-Access Pass': 0, 'I want Lifetime Pass': 0,
  'I need general deal support & guidance': 250, 'I need general support & guidance': 250,
  'I want to learn the industry': 50, 'I want to become an expert': 150,
  'I need specific, customized deal help': 500,
  // legacy ranges from earlier signups
  'Under $25': 15, '$25–$100': 60, '$100–$200': 166, '$300+': 600, 'Under $50': 40,
};
export const BUDGET_ONETIME = { 'I want Single Course Pass': 100, 'I want All-Access Pass': 275, 'I want Lifetime Pass': 5000 };


// ── Shared launch-drip sends: used by the admin buttons AND the daily cron ──
// Both are idempotent (recommended_notified / launched_notified per row), so
// the cron can call them every day without ever double-sending.
export async function sendRecommendBatch(sql, target) {
  const entries = target
    ? await sql`SELECT * FROM waitlist WHERE recommended_notified = FALSE AND NOT COALESCE(comped, FALSE) AND COALESCE(list, 'insider') = ${target}`
    : await sql`SELECT * FROM waitlist WHERE recommended_notified = FALSE AND NOT COALESCE(comped, FALSE)`;
  if (entries.length === 0) return { sent: 0, total: 0 };
  const [launchRow] = await sql`SELECT value FROM settings WHERE key = ${target === 'insider' ? 'launch_insider_at' : 'launch_at'}`;
  let sent = 0;
  const logRows = [];
  for (let i = 0; i < entries.length; i += 10) {
    const chunk = entries.slice(i, i + 10);
    const results = await Promise.allSettled(chunk.map(e => {
      const rec = recommendPlan(e);
      const mail = recommendEmail(e.name, rec, launchRow?.value || null, e.reason);
      return sendEmail(e.email, mail.subject, mail.html, { marketing: true }).then(ok => { logRows.push({ name: e.name, email: e.email, ok: !!ok, plan: rec.label }); return ok; });
    }));
    sent += results.filter(x => x.status === 'fulfilled' && x.value).length;
  }
  await logEmails(sql, 'plan recommendation', target, "Here's the plan we'd pick for you", logRows.map(r => ({ ...r, name: `${r.name} → ${r.plan}` })));
  // Record who holds a stretch offer ("Tier|pct") — checkout verifies against this
  for (const e of entries) {
    const rec = recommendPlan(e);
    await sql`UPDATE waitlist SET stretch_offer = ${rec.stretch ? `${rec.stretch.tier}|${rec.stretch.pct}` : null} WHERE id = ${e.id}`;
  }
  if (target) await sql`UPDATE waitlist SET recommended_notified = TRUE WHERE COALESCE(list, 'insider') = ${target}`;
  else await sql`UPDATE waitlist SET recommended_notified = TRUE`;
  return { sent, total: entries.length };
}

export async function sendLaunchBatch(sql, target) {
  // General list, Dec 1: the plain-text "GroundUp is open" note with no founding
  // mention and the plan we'd pick (Dakotah, Nov 22), once the team approves it.
  if (target === 'general') {
    const G = await import('./_general_launch.js');
    if (!(await G.generalApproved(sql))) return { sent: 0, total: 0, held: true };
    // Funnel sign-ups get the Dec 1 note too; they just aren't shown on the waitlist
    const entries = await sql`SELECT * FROM waitlist WHERE launched_notified = FALSE AND NOT COALESCE(comped, FALSE) AND COALESCE(list, 'insider') IN ('general', 'funnel')`;
    if (entries.length === 0) return { sent: 0, total: 0 };
    const [callRow] = await sql`SELECT value FROM settings WHERE key = 'advisor_call_link'`;
    // Skip anyone who unsubscribed or already pays (Dakotah, Nov 30)
    const optedOut = new Set((await sql`SELECT LOWER(email) AS e FROM email_optouts`).map(r => r.e));
    const paying = new Set((await sql`SELECT LOWER(email) AS e FROM users WHERE tier IN ('Basic','Builder','Premium','Elite') AND membership_status = 'active'`).map(r => r.e));
    const rows = [];
    for (const e of entries) {
      if (optedOut.has(String(e.email).toLowerCase()) || paying.has(String(e.email).toLowerCase())) { await sql`UPDATE waitlist SET launched_notified = TRUE WHERE id = ${e.id}`; continue; }
      const rec = recommendPlan(e);
      const m = G.generalLaunch(e.name, rec, G.generalLinkFor(rec, e.email), callRow?.value || null);
      const ok = await G.sendPlainText(e.email, m.subject, m.text);
      rows.push({ name: `${e.name} → ${rec.label}`, email: e.email, ok });
      if (ok) await sql`UPDATE waitlist SET launched_notified = TRUE WHERE id = ${e.id}`;
    }
    await logEmails(sql, 'launch + pay link', 'general', 'GroundUp is open', rows);
    return { sent: rows.filter(r => r.ok).length, total: entries.length };
  }
  const entries = target
    ? await sql`SELECT * FROM waitlist WHERE launched_notified = FALSE AND NOT COALESCE(comped, FALSE) AND COALESCE(list, 'insider') = ${target}`
    : await sql`SELECT * FROM waitlist WHERE launched_notified = FALSE AND NOT COALESCE(comped, FALSE)`;
  if (entries.length === 0) return { sent: 0, total: 0 };
  const [callRow] = await sql`SELECT value FROM settings WHERE key = 'advisor_call_link'`;
  let sent = 0;
  const logRows = [];
  for (let i = 0; i < entries.length; i += 10) {
    const chunk = entries.slice(i, i + 10);
    const results = await Promise.allSettled(chunk.map(e => {
      const rec = recommendPlan(e);
      const link = rec.oneTime ? `${siteUrl()}/pricing` : `${siteUrl()}/?join=1&plan=${rec.tier}&email=${encodeURIComponent(e.email)}`;
      const stretchLink = rec.stretch ? `${siteUrl()}/?join=1&plan=${rec.stretch.tier}&promo=stretch10&email=${encodeURIComponent(e.email)}` : null;
      // Retainer track: no pay link — the launch email IS the discovery-call invite
      const mail = rec.tier === 'Advisor' ? retainerInterestEmail(e.name, callRow?.value || null) : launchEmail(e.name, rec, link, e.reason, stretchLink);
      return sendEmail(e.email, mail.subject, mail.html, { marketing: true }).then(ok => { logRows.push({ name: `${e.name} → ${rec.label}`, email: e.email, ok: !!ok }); return ok; });
    }));
    sent += results.filter(x => x.status === 'fulfilled' && x.value).length;
  }
  await logEmails(sql, 'launch + pay link', target, "We're live — here's the plan we recommend for you", logRows);
  for (const e of entries) {
    const rec = recommendPlan(e);
    await sql`UPDATE waitlist SET stretch_offer = ${rec.stretch ? `${rec.stretch.tier}|${rec.stretch.pct}` : null} WHERE id = ${e.id}`;
  }
  if (target) await sql`UPDATE waitlist SET launched_notified = TRUE WHERE COALESCE(list, 'insider') = ${target}`;
  else await sql`UPDATE waitlist SET launched_notified = TRUE`;
  return { sent, total: entries.length };
}

export default async function handler(req, res) {
  const sql = neon(process.env.DATABASE_URL);
  const admin = getAdmin(req);

  try {
    // Public: launch dates — general drives pre-launch mode; insider drives the /waitlist countdown
    if (req.method === 'GET' && req.query.public === '1') {
      // One trip for every setting this endpoint needs. It used to make a
      // separate round trip per key, on a request that fires for every visitor
      // including anonymous ones.
      const settingRows = await sql`SELECT key, value FROM settings
        WHERE key IN ('launch_at', 'launch_insider_at', 'advisor_call_link', 'insider_closes_at', 'elite_cap')`;
      const setting = (k) => settingRows.find(r => r.key === k)?.value;
      const launchRow = { value: setting('launch_at') };
      const insiderRow = { value: setting('launch_insider_at') };
      const callRow = { value: setting('advisor_call_link') };
      // The insider list stops taking names when the general list opens. It is
      // a separate date from the insider LAUNCH — insiders keep their early
      // access, they just stop being recruited.
      const insiderCloseRow = { value: setting('insider_closes_at') };
      // Live Elite scarcity: seats spoken for = paid Elite members + waitlisters
      // headed for Elite (budget says so, or the team marked them Elite)
      let elite = null;
      try {
        const cap = parseInt(setting('elite_cap'), 10) || 15;
        const [counts] = await sql`SELECT
          (SELECT COUNT(*)::int FROM users WHERE tier='Elite' AND membership_status='active' AND COALESCE(role,'member')='member' AND NOT COALESCE(comped,FALSE)) AS paid`;
        // Owner intent used to be a SQL match on budget IN ('$300+','$500+').
        // Neither string exists in the data any more — the budget options have
        // changed since — so it counted nobody, including people who picked
        // "I want Elite" outright. recommendPlan is what decides a tier
        // everywhere else, so it decides here too and cannot drift again.
        const wlRows = await sql`SELECT budget, learn, reason, rec_override, founding_lnl, comped FROM waitlist`;
        const intent = wlRows.filter(e => (e.rec_override || recommendPlan(e).tier) === 'Elite').length;
        const claimed = Math.min(cap, (counts?.paid || 0) + intent);
        elite = { cap, claimed, left: Math.max(0, cap - claimed) };
      } catch (e) { console.error('elite spots failed', e.message); }
      // Referral partners feed the how-did-you-hear dropdown, live: add a
      // code in Admin → Referrals and they appear here immediately.
      let partners = [];
      try {
        const rows = await sql`SELECT code, owner_name, company FROM partner_codes ORDER BY owner_name`;
        partners = rows.map(r => ({ code: r.code, label: r.company || r.owner_name }));
      } catch { /* table appears after first migrate */ }
      // Founding seats: the live race — 25 seats, 15 days from the insider launch
      let founding = null;
      try { const { foundingSeats } = await import('./stripe.js'); founding = await foundingSeats(sql); } catch (e) { console.error('founding seats failed', e.message); }
      // Every visitor hits this, anonymous ones included. A minute at the CDN
      // removes almost all of that load; nothing here changes faster than that,
      // and the seat counts are scarcity indicators rather than a ledger.
      res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60, stale-while-revalidate=300');
      return res.json({ launch_at: launchRow?.value || null, launch_insider_at: insiderRow?.value || null, insider_closes_at: insiderCloseRow?.value || null, advisor_call_link: callRow?.value || null, elite, founding, partners });
    }

    // Admin: full list + launch date + revenue rollup
    if (req.method === 'GET') {
      if (!admin) return res.status(401).json({ error: 'Unauthorized' });
      // Funnel sign-ups live on Funnel Leads, not the waitlist (Dakotah, Nov 30)
      // has_account: the Interest list (admin Lists page) leaves out anyone who already made an account (Dakotah, Dec 1)
      // is_funnel: they also came through a funnel page, so the Funnel list has them (one list per person)
      try { const { ensureFunnelTable } = await import('./_funnel.js'); await ensureFunnelTable(sql); } catch {}
      const entries = await sql`SELECT w.*, EXISTS (SELECT 1 FROM users u WHERE LOWER(u.email) = LOWER(w.email)) AS has_account,
          EXISTS (SELECT 1 FROM funnel_leads f WHERE LOWER(f.email) = LOWER(w.email)) AS is_funnel
        FROM waitlist w WHERE COALESCE(w.list, 'insider') <> 'funnel' ORDER BY w.created_at DESC`;
      const partyRows = await sql`SELECT key, value FROM settings WHERE key IN ('launch_party_details', 'launch_party_rsvp')`;
      const [wdRow] = await sql`SELECT value FROM settings WHERE key = 'insider_window_days'`;
      const insider_window_days = parseInt(wdRow?.value, 10) || 5;
      const launch_party = { details: partyRows.find(r => r.key === 'launch_party_details')?.value || '', rsvp: partyRows.find(r => r.key === 'launch_party_rsvp')?.value || '' };
      // Complete record of every campaign email sent, newest first
      let email_log = [];
      try { email_log = await sql`SELECT * FROM email_log ORDER BY created_at DESC LIMIT 500`; } catch { /* table appears after first migrate */ }
      const [launchRow] = await sql`SELECT value FROM settings WHERE key = 'launch_at'`;
      const [insiderRow] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
      // Anticipated revenue from stated budgets (falls back to chosen plan for old entries)
      let mrr = 0, oneTime = 0;
      for (const e of entries) {
        if (e.budget && BUDGET_EST[e.budget] !== undefined) { mrr += BUDGET_EST[e.budget]; oneTime += BUDGET_ONETIME[e.budget] || 0; continue; }
        const p = PLAN_INFO[e.plan];
        if (p?.monthly) mrr += p.monthly;
        if (p?.once) oneTime += p.once;
      }
      return res.json({ entries, launch_party, insider_window_days, launch_at: launchRow?.value || null, launch_insider_at: insiderRow?.value || null, mrr: Math.round(mrr * 100) / 100, oneTime: Math.round(oneTime * 100) / 100 });
    }

    if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
    const action = req.body?.action;

    // Public: join the waitlist with a chosen plan
    // Partner interest form — organizations exploring cohort sponsorship.
    // Goes straight to the team, no account needed.
    if (action === 'partner_interest') {
      const org = String(req.body.org || '').trim().slice(0, 200);
      const contact = String(req.body.contact || '').trim().slice(0, 200);
      const email = String(req.body.email || '').trim().slice(0, 200);
      const phone = String(req.body.phone || '').trim().slice(0, 50);
      const size = String(req.body.size || '').trim().slice(0, 50);
      const needs = String(req.body.needs || '').trim().slice(0, 2000);
      if (!org || !contact || !email) return res.status(400).json({ error: 'Organization, contact name, and email are required' });
      if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return res.status(400).json({ error: 'That email doesn\'t look right' });
      const html = `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">Partner interest — ${org}</h2>
        <p style="color:#444444;font-size:14px;line-height:1.9;">
          <strong style="color:#161616;">Organization:</strong> ${org}<br/>
          <strong style="color:#161616;">Contact:</strong> ${contact}<br/>
          <strong style="color:#161616;">Email:</strong> ${email}<br/>
          ${phone ? `<strong style="color:#161616;">Phone:</strong> ${phone}<br/>` : ''}
          ${size ? `<strong style="color:#161616;">Cohort size:</strong> ${size}<br/>` : ''}
        </p>
        ${needs ? `<p style="color:#444444;font-size:14px;line-height:1.8;background:#faf7f7;border:1px solid #e5dccf;border-radius:10px;padding:14px 18px;">${needs}</p>` : ''}
        <p style="color:#7a5050;font-size:12px;line-height:1.7;">The partner model: they sponsor their cohort's first year at a group discount, developers continue as individual members after. A branded /partner page can be set up from Admin → Courses.</p>`;
      for (const addr of ['djmj@nreuv.com', 'bhardie@nreuv.com']) {
        await sendEmail(addr, `PARTNER INTEREST: ${org} (${contact})`, html);
      }
      return res.json({ success: true });
    }

    if (action === 'join') {
      const { name, email, phone, learn, pain, budget, source, list, website, elapsed } = req.body;
      // Spam guard: bots fill the honeypot or submit instantly. Fake success —
      // never tell a bot it was caught.
      if ((website && String(website).trim()) || (elapsed !== undefined && Number(elapsed) < 1500)) {
        return res.status(201).json({ success: true });
      }
      const safeList = list === 'general' ? 'general' : 'insider';
      // The insider waitlist CLOSES once insiders get access — after the insider
      // launch passes, the door is shut (latecomers use the general list).
      if (safeList === 'insider') {
        const [ins] = await sql`SELECT value FROM settings WHERE key = 'launch_insider_at'`;
        if (ins?.value && new Date(ins.value).getTime() <= Date.now()) {
          return res.status(403).json({ error: 'The insider waitlist is closed — doors are open for insiders. Sign in or join the general list.' });
        }
      }

      if (!name || !email) return res.status(400).json({ error: 'Name and email required' });
      if (!phone || !String(phone).trim()) return res.status(400).json({ error: 'Phone number required' });
      if (!learn || !String(learn).trim()) return res.status(400).json({ error: 'Tell us what you want to learn' });
      if (!pain || !String(pain).trim()) return res.status(400).json({ error: 'Tell us your biggest pain point' });
      if (BUDGET_EST[budget] === undefined) return res.status(400).json({ error: 'Pick a monthly budget' });
      // Per-IP rate limit: 8 joins/hour. Keeps scripted signups from spamming
      // the list — or inflating a referral code's count toward a comp.
      try {
        const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || 'unknown';
        const key = 'wljoin:' + ip;
        const [row] = await sql`SELECT COUNT(*)::int AS n FROM auth_attempts WHERE key = ${key} AND created_at > NOW() - interval '1 hour'`;
        if ((row?.n || 0) >= 8) return res.status(429).json({ error: 'Too many signups from this connection — try again in an hour.' });
        await sql`INSERT INTO auth_attempts (key, created_at) VALUES (${key}, NOW())`;
      } catch (e) { console.error('wl rate limit failed', e.message); }
      const cleanEmail = String(email).trim().toLowerCase();
      const cleanPhone = String(phone).trim().slice(0, 30);
      const cleanLearn = String(learn).trim().slice(0, 2000);
      const cleanPain = String(pain).trim().slice(0, 2000);
      const cleanSource = source ? String(source).trim().slice(0, 200) : null;
      const [entry] = await sql`
        INSERT INTO waitlist (name, email, phone, learn, reason, budget, source, list, created_at)
        VALUES (${String(name).trim()}, ${cleanEmail}, ${cleanPhone}, ${cleanLearn}, ${cleanPain}, ${budget}, ${cleanSource}, ${safeList}, NOW())
        ON CONFLICT (email) DO UPDATE SET name = ${String(name).trim()}, phone = ${cleanPhone}, learn = ${cleanLearn}, reason = ${cleanPain}, budget = ${budget}, source = ${cleanSource}
        RETURNING *`;
      // A resubmission updates the row but keeps created_at — use that to label the alert
      const isNew = Date.now() - new Date(entry.created_at).getTime() < 10000;
      // Founding 25: the first 25 people on the ELITE INSIDER waitlist get their
      // first year of Lunch & Learns free (granted at account creation — see
      // signup in api/auth.js, which reads this flag by email).
      let founding = entry.founding_lnl;
      if (isNew && !founding && entry.list === 'insider') {
        const [row] = await sql`
          UPDATE waitlist SET founding_lnl = TRUE
          WHERE id = ${entry.id} AND list = 'insider'
            AND (SELECT COUNT(*) FROM waitlist WHERE founding_lnl) < 25
          RETURNING id`;
        founding = !!row;
      }
      // First 10 on the waitlist: a 14-day one-course trial + a personal referral
      // link, both delivered when they create their account (see api/auth.js).
      let first10 = entry.first10;
      if (isNew && !first10) {
        const [row] = await sql`
          UPDATE waitlist SET first10 = TRUE
          WHERE id = ${entry.id} AND (SELECT COUNT(*) FROM waitlist WHERE first10) < 10
          RETURNING id`;
        first10 = !!row;
      }
      const mail = waitlistConfirmEmail(entry.name, founding, first10, entry.list || 'insider');
      const [{ n: total }] = await sql`SELECT COUNT(*)::int AS n FROM waitlist`;
      // Retainer-track signups are flagged in the admin alert. Before launch
      // their discovery-call email waits for the launch send; once we're live,
      // new retainer leads get it immediately at signup.
      const isRetainerLead = recommendPlan(entry).tier === 'Advisor';
      // The referral ladder is revenue-based and matures at 60 days, so a rung
      // cannot be crossed by a waitlist signup. The daily run checks it instead.
      let retainerMail = null;
      if (isRetainerLead && isNew) {
        const launchKey = (entry.list || 'insider') === 'insider' ? 'launch_insider_at' : 'launch_at';
        const [lr] = await sql`SELECT value FROM settings WHERE key = ${launchKey}`;
        if (lr?.value && new Date(lr.value) <= new Date()) {
          const [cl] = await sql`SELECT value FROM settings WHERE key = 'advisor_call_link'`;
          retainerMail = retainerInterestEmail(entry.name, cl?.value || null);
        }
      }
      await Promise.allSettled([
        ...(retainerMail ? [sendEmail(entry.email, retainerMail.subject, retainerMail.html, { marketing: true })] : []),
        sendEmail(entry.email, mail.subject, mail.html, { marketing: true }),
        addContact(entry.email, entry.name, { WAITLIST_BUDGET: budget, SMS: cleanPhone }),
        // The team inbox and Dakotah both get every waitlist alert.
        ...[process.env.ADMIN_EMAIL || 'admin@nreuv.com', 'dakotah@dakjencreative.com'].map(to => sendEmail(to,
          `${isNew ? 'WAITLIST +1' : 'Waitlist update'}: ${entry.name} (${entry.list === 'insider' ? 'Insider' : 'General'})${isRetainerLead ? ' · RETAINER LEAD' : ''}${founding ? ' · FOUNDING 25' : ''} — ${total} total`,
          `<h2 style="color:#161616;font-size:22px;margin:0 0 14px;">${isNew ? 'New waitlist signup' : 'Waitlist entry updated'}</h2>
           <p style="color:#444444;font-size:14px;line-height:1.9;">
             <strong style="color:#161616;">${entry.name}</strong> — ${entry.email}${entry.phone ? ' · ' + entry.phone : ''}<br/>
             List: <strong style="color:#161616;">${entry.list === 'insider' ? 'Insider' : 'General'}</strong> · Budget: <strong style="color:#161616;">${entry.budget || '—'}</strong><br/>
             Wants to learn: ${entry.learn || '—'}<br/>
             Pain point: ${entry.reason || '—'}<br/>
             Heard about us: ${entry.source || '—'}
           </p>
           <p style="color:#444444;font-size:13px;">That's <strong style="color:#161616;">${total}</strong> on the waitlist. Full sheet is in Admin → Waitlist.</p>`)),
      ]);
      return res.status(201).json({ success: true });
    }

    // ── Admin actions ──
    if (!admin) return res.status(401).json({ error: 'Unauthorized' });
    // View-only admins (Dr. Merritt's account) can read the list but change nothing
    if (admin.viewer) return res.status(403).json({ error: 'Your admin access is view-only — ask Dakotah to make this change.' });

    // Launch party (Washington, DC; date TBC): the details and RSVP link that go into the
    // founding-member invitation. `notify` re-sends the invitation to every
    // founding member who has already paid, so late details still reach them.
    if (action === 'set_insider_window') {
      const days = parseInt(req.body.days, 10);
      if (!Number.isFinite(days) || days < 1 || days > 30) return res.status(400).json({ error: 'Window must be 1–30 days' });
      await sql`INSERT INTO settings (key, value) VALUES ('insider_window_days', ${String(days)}) ON CONFLICT (key) DO UPDATE SET value = ${String(days)}`;
      return res.json({ success: true });
    }

    if (action === 'set_launch_party') {
      const details = String(req.body.details || '').slice(0, 2000);
      const rsvp = String(req.body.rsvp || '').trim().slice(0, 500);
      if (rsvp && !/^https?:\/\//.test(rsvp)) return res.status(400).json({ error: 'RSVP link must start with http' });
      await sql`INSERT INTO settings (key, value) VALUES ('launch_party_details', ${details}) ON CONFLICT (key) DO UPDATE SET value = ${details}`;
      await sql`INSERT INTO settings (key, value) VALUES ('launch_party_rsvp', ${rsvp}) ON CONFLICT (key) DO UPDATE SET value = ${rsvp}`;
      let sent = 0;
      if (req.body.notify) {
        const { launchPartyInviteEmail } = await import('./_email.js');
        const founders = await sql`SELECT id, name, email FROM users WHERE badges @> '["founding25"]'::jsonb AND membership_status = 'active'`;
        for (const f of founders) {
          const mail = launchPartyInviteEmail(f.name, { details, rsvp });
          if (await sendEmail(f.email, mail.subject, mail.html)) sent++;
        }
      }
      return res.json({ success: true, sent });
    }

    if (action === 'set_launch') {
      const at = req.body.launch_at;
      if (at && isNaN(Date.parse(at))) return res.status(400).json({ error: 'Invalid date' });
      const key = req.body.which === 'insider' ? 'launch_insider_at' : 'launch_at';
      await sql`INSERT INTO settings (key, value) VALUES (${key}, ${at || ''}) ON CONFLICT (key) DO UPDATE SET value = ${at || ''}`;
      return res.json({ success: true });
    }

    // Countdown drip: stage is display text like "2 days" / "12 hours"
    if (action === 'countdown') {
      const { stage } = req.body;
      if (!stage) return res.status(400).json({ error: 'stage required' });
      const [launchRow] = await sql`SELECT value FROM settings WHERE key = 'launch_at'`;
      const launchText = launchRow?.value ? new Date(launchRow.value).toLocaleString('en-US', { weekday: 'long', month: 'long', day: 'numeric', hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }) : '';
      const target = ['insider', 'general'].includes(req.body.list) ? req.body.list : null;
      const entries = target
        ? await sql`SELECT name, email FROM waitlist WHERE COALESCE(list, 'insider') = ${target}`
        : await sql`SELECT name, email FROM waitlist`;
      if (entries.length === 0) return res.status(400).json({ error: 'That waitlist is empty' });
      const mail = countdownEmail(stage, launchText, target || 'insider');
      const sent = await sendBulk(entries, mail.subject, mail.html);
      await logEmails(sql, `countdown: ${stage}`, target, mail.subject, entries.map(e => ({ ...e, ok: true })));
      return res.json({ success: true, sent, total: entries.length });
    }

    // ~7 days out: send everyone their plan recommendation (no pay link yet)
    if (action === 'recommend') {
      const target = ['insider', 'general'].includes(req.body.list) ? req.body.list : null;
      const r = await sendRecommendBatch(sql, target);
      if (r.total === 0) return res.status(400).json({ error: 'Everyone on that list already got their recommendation' });
      return res.json({ success: true, ...r });
    }

    // Launch: first notice + a personal plan recommendation from budget + pain point
    if (action === 'launch') {
      const target = ['insider', 'general'].includes(req.body.list) ? req.body.list : null;
      const r = await sendLaunchBatch(sql, target);
      if (r.total === 0) return res.status(400).json({ error: 'Everyone on that list has already been notified' });
      return res.json({ success: true, ...r });
    }

    // Mark a waitlist entry as a planned comp — kept out of anticipated revenue
    // and out of the pay-link emails; the team creates their comped account by hand
    if (action === 'set_comped') {
      await sql`UPDATE waitlist SET comped = ${!!req.body.comped} WHERE id = ${Number(req.body.id)}`;
      return res.json({ success: true });
    }

    // Team override of a person's plan recommendation ('' clears back to the algorithm)
    if (action === 'set_override') {
      const val = ['Basic', 'Builder', 'Premium', 'Elite', 'Advisor'].includes(req.body.tier) ? req.body.tier : null;
      await sql`UPDATE waitlist SET rec_override = ${val} WHERE id = ${Number(req.body.id)}`;
      return res.json({ success: true, rec_override: val });
    }

    if (action === 'remove') {
      const { id } = req.body;
      await sql`DELETE FROM waitlist WHERE id = ${id}`;
      return res.json({ success: true });
    }

    return res.status(400).json({ error: 'Unknown action' });
  } catch (err) {
    console.error(err);
    return res.status(500).json({ error: 'Server error' });
  }
}

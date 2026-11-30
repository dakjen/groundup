// Mon Nov 30, 2026 (Dakotah: "Please make sure you send them"):
//  1. members: launch party postponed (from party-postponed.mjs, "As a member")
//  2. general waitlist (not paying, not opted out): "GroundUp launches tomorrow"
//   count: node --env-file=.env.local design/save-the-date/nov30-sends.mjs count
//   send:  node --env-file=.env.local design/save-the-date/nov30-sends.mjs send
import { neon } from '@neondatabase/serverless';
import { mail, html } from './party-postponed.mjs';

const party = { subject: mail.subject, body: (f) => mail.body(f).replace('As a founding member, you', 'As a member, you') };

const tomorrow = {
  subject: 'GroundUp launches tomorrow',
  body: (first) => `Hi ${first},

GroundUp officially launches tomorrow, Tuesday, December 1.

One thing to know: joining the waitlist didn't create an account. You'll make yours tomorrow. That morning I'll send you your personal link, along with the plan I'd pick for you based on what you told us.

Inside, you'll find the courses, a community of people building real projects, and my Lunch & Learns.

See you tomorrow.

Warmly,
Gina

Dr. Gina Merritt
Founder, GroundUp
community.drginamerritt.net

———
You're getting this because you joined the GroundUp waitlist.`,
};

const first = (name) => {
  const p = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!p.length) return 'there';
  if (/^(Dr|Mr|Mrs|Ms|Mx|Prof|Rev)\.?$/i.test(p[0])) return p[1] ? `${p[0]} ${p[1]}` : 'there';
  return p[0];
};

async function send(to, subject, text, htmlContent) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: 'groundup@drginamerritt.net', name: 'Gina Merritt' },
      replyTo: { email: process.env.BREVO_REPLY_TO || 'djmj@nreuv.com', name: 'Gina Merritt' },
      to: [{ email: to }], subject, textContent: text, ...(htmlContent ? { htmlContent } : {}),
    }),
  });
  return res.ok;
}

const sql = neon(process.env.DATABASE_URL);
const out = new Set((await sql`SELECT LOWER(email) AS e FROM email_optouts`).map(r => r.e));
const paid = ['Basic', 'Builder', 'Premium', 'Elite'];
const users = await sql`SELECT name, LOWER(email) AS e, tier, membership_status AS s, COALESCE(role,'member') AS role FROM users`;
const members = users.filter(u => u.role === 'member' && paid.includes(u.tier) && u.s === 'active' && !out.has(u.e));
const memSet = new Set(users.filter(u => paid.includes(u.tier) && u.s === 'active').map(u => u.e));
const team = new Set(users.filter(u => u.role !== 'member').map(u => u.e));
const seen = new Set(); const general = [];
for (const r of await sql`SELECT name, LOWER(email) AS e FROM waitlist WHERE COALESCE(list,'insider')='general' AND NOT COALESCE(comped,FALSE) ORDER BY created_at`) {
  if (!r.e || out.has(r.e) || memSet.has(r.e) || team.has(r.e) || seen.has(r.e)) continue;
  seen.add(r.e); general.push(r);
}
// never twice: skip anyone already logged for these kinds
const done = new Set((await sql`SELECT kind || ':' || LOWER(recipient_email) AS k FROM email_log WHERE kind IN ('party_postponed','general_launch_tomorrow') AND ok`).map(r => r.k));
console.log({ members: members.length, general: general.length, already: done.size });
if (process.argv[2] === 'send') {
  let sent = 0, failed = 0;
  for (const [kind, list, m, rows, withHtml] of [['party_postponed', 'members', party, members, true], ['general_launch_tomorrow', 'general', tomorrow, general, false]]) {
    for (const r of rows) {
      if (done.has(kind + ':' + r.e)) continue;
      const f = first(r.name);
      const ok = await send(r.e, m.subject, m.body(f), withHtml ? html(f).replace('As a founding member, you', 'As a member, you') : null);
      try { await sql`INSERT INTO email_log (kind, list, subject, recipient_name, recipient_email, ok, created_at) VALUES (${kind}, ${list}, ${m.subject}, ${r.name || ''}, ${r.e}, ${ok}, NOW())`; } catch {}
      ok ? sent++ : failed++;
      await new Promise(res => setTimeout(res, 400));
    }
  }
  console.log({ sent, failed });
}

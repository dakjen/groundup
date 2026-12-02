import { neon } from '@neondatabase/serverless';

// Serves /waitlist. GroundUp opened to everyone on Dec 1, 2026, so there is no
// waitlist any more (Dakotah, Dec 2: "the waitlist page shouldn't exist anymore,
// it should route you to payment"). Every /waitlist link, including the ones
// already out in emails, posts and partner shares, now goes straight to the
// sign-up and payment popup (/?join=1), keeping what the link carried:
//   ?plan=Basic|Builder|Premium|Elite  -> that plan is preselected
//   ?email=                            -> the email is filled in
//   ?source=ref:<partner code>         -> becomes ?ref=<code>, so the partner
//                                         discount and credit still apply
// Link-preview crawlers (iMessage, LinkedIn, Slack...) get a small page with
// the share card, a partner's own card when the link carries their code.

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const BOT = /bot|crawler|spider|facebookexternalhit|facebot|slack|linkedin|whatsapp|telegram|discord|embedly|preview|skype|pinterest|redditbot|applebot|google-structured/i;

export default async function handler(req, res) {
  const proto = (req.headers['x-forwarded-proto'] || 'https').split(',')[0];
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const origin = `${proto}://${host}`;

  const q = req.query || {};
  const source = String(q.source || '');
  const code = /^ref:/.test(source) ? source.slice(4).trim().toLowerCase() : String(q.ref || '').trim().toLowerCase();
  const validCode = /^[a-z0-9-]{1,64}$/.test(code) ? code : '';
  const plan = ['Basic', 'Builder', 'Premium', 'Elite'].includes(String(q.plan || '')) ? String(q.plan) : '';
  const email = String(q.email || '').trim().slice(0, 200);
  const params = new URLSearchParams({ join: '1' });
  if (plan) params.set('plan', plan);
  if (email && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) params.set('email', email);
  if (validCode) params.set('ref', validCode);
  const dest = `/?${params.toString()}`;

  if (!BOT.test(String(req.headers['user-agent'] || ''))) {
    res.setHeader('Location', dest);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(302).end();
  }

  // Share card for crawlers
  let title = 'GroundUp by Dr. Gina Merritt — Learn Affordable Housing Development';
  let desc = 'GroundUp is open. Real development education, community, and support for underrepresented developers — built on 30+ years and $2B of deals worked on.';
  let image = `${origin}/api/og`;
  if (validCode) {
    try {
      const sql = neon(process.env.DATABASE_URL);
      const [pc] = await sql`SELECT owner_name, company FROM partner_codes WHERE code = ${validCode}`;
      if (pc) {
        const label = pc.company || pc.owner_name;
        title = `${label} invited you to GroundUp`;
        desc = `${pc.owner_name} thinks GroundUp is for you. Join through them and take $5 to $25 off every month for two years — affordable housing development taught by Dr. Gina Merritt.`;
        image = `${origin}/api/og?ref=${encodeURIComponent(validCode)}`;
      }
    } catch (e) { console.error('partner lookup failed', e.message); }
  }
  const url = `${origin}${dest}`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8" />
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}" />
<meta property="og:type" content="website" />
<meta property="og:title" content="${esc(title)}" />
<meta property="og:description" content="${esc(desc)}" />
<meta property="og:image" content="${esc(image)}" />
<meta property="og:url" content="${esc(url)}" />
<meta name="twitter:card" content="summary_large_image" />
<meta name="twitter:title" content="${esc(title)}" />
<meta name="twitter:description" content="${esc(desc)}" />
<meta name="twitter:image" content="${esc(image)}" />
<meta http-equiv="refresh" content="0;url=${esc(dest)}" />
</head><body><a href="${esc(dest)}">Continue to GroundUp</a></body></html>`;
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=60');
  return res.status(200).send(html);
}

// Thursday weekly notes to the waitlist, restarting Dec 17, 2026 (Dakotah, Dec 14:
// "u should be sending out an email a week" / "set them up to send on thursdays").
// Text-only from "Gina Merritt" so they land in the main inbox.
// Sent by the daily /api/broadcast cron at 10 am ET on each issue's Thursday.
// Preview copy and review sender: design/weekly-2026/issues.mjs
const JOIN = 'community.drginamerritt.net/?join=Free';
const LL = `Every GroundUp account, even a free one, includes one live Lunch & Learn with me at no cost. The first one of the new year is Friday, January 29, at 11 am Eastern.`;
const HOW = `How to join:
1. Make your free account at ${JOIN} using this email address.
2. Open Lunch & Learns and RSVP for January 29.`;
const foot = `You're getting this because you joined the GroundUp waitlist. To stop these notes, reply with the word "stop".`;

export const issues = [
  { key: 'w1', on: '2026-12-17', subject: 'Start 2027 with a step in the right direction', body: `You joined the GroundUp waitlist, but you haven't made your account yet, so I didn't want you to miss this.

${LL}

Start this year off with a step in the right direction: learn a new skill you can put to work on your project, and get your questions answered by me, live.

${HOW}

It's free, and it's yours to use.

See you in January,
Gina` },

  { key: 'w2', on: '2026-12-24', subject: 'You don\'t have to buy the land first', body: `One of the first questions I hear is "how do I afford the land?" Most of the time, the answer is that you don't buy it yet.

What you need first is site control: the right to buy the land later, on terms you agreed to now. The most common way is an option. You pay the owner a small fee to hold the property for a set time, and during that time you do your homework: zoning, soil, the numbers, a first conversation with the city. If the deal works, you buy. If it doesn't, you walk away and lose only the option fee, not the price of the land.

A purchase contract with a long study period can do the same job. So can a long-term ground lease, where you never buy the land at all.

The point is the order. Control the site, prove the deal, then spend the big money. Developers who buy first and figure it out later are the ones who end up holding land they can't build on.

If you want to go deeper, this is where GroundUp starts. Make a free account at ${JOIN}, and you'll also get a free seat at my live Lunch & Learn on Friday, January 29.

Merry Christmas,
Gina` },

  { key: 'w3', on: '2026-12-31', subject: 'Nobody develops alone', body: `As the year ends, here's something I wish more first-time developers knew: you are not supposed to know how to do everything. You are supposed to know who to call, and when.

A development team usually comes together in this order:

Early, before you spend real money: a land use attorney or zoning consultant, and an architect who can tell you what fits on the site.
Once the deal looks real: a civil engineer, a cost estimator or general contractor, and a lender or capital partner.
Closer to closing: your construction attorney, your title company, your insurance broker, and the property manager who will run the building when it's done.

Bring people in too late and you pay to redo work. Bring everyone in too early and you spend money on a deal that may not happen. Your job as the developer is to hold the whole picture and add each person at the right moment.

If 2027 is your year to start, begin with a free GroundUp account at ${JOIN}. It includes a free seat at my live Lunch & Learn on Friday, January 29.

Happy New Year,
Gina` },

  { key: 'w4', on: '2027-01-07', subject: 'The capital stack, in plain words', body: `"Capital stack" sounds like finance jargon, but it's just a list of where the money comes from and who gets paid back first.

Picture it from the bottom up.

At the bottom is senior debt, usually a bank construction loan. It's the biggest piece and the cheapest money, and it gets paid back first.

Above that can sit gap money: a second loan, a grant, tax credit equity, or public funding. In affordable housing, this layer is often where the deal is won or lost.

At the top is equity, the cash from you and your investors. It's the riskiest money, so it expects the highest return, and it gets paid last.

When a lender asks "what's your stack?", they're asking how every dollar of the project cost is covered, and who stands where in line. If the layers don't add up to the full cost, the deal isn't ready yet.

We'll talk about questions like this live at my Lunch & Learn on Friday, January 29, at 11 am Eastern. It's free with any GroundUp account. Make yours at ${JOIN}, then RSVP under Lunch & Learns.

Gina` },

  { key: 'w5', on: '2027-01-14', subject: 'Reading a pro forma without being a finance person', body: `A pro forma is a spreadsheet that tells the story of your deal in numbers. You don't need to build one from scratch to read one. You need to know where to look.

Start with the total development cost: land, construction, and the soft costs like design, permits, legal and financing fees. That's the number your capital stack has to cover.

Then look at the income: the rents, minus vacancy and operating expenses. What's left is the net operating income, and it's what pays the loan and the investors.

Then check the one question every lender asks: does the income cover the debt payment with room to spare? If it barely does, the deal is fragile.

Last, look at the assumptions. Rent growth, construction cost, interest rate, how long lease-up takes. A pro forma is only as honest as the guesses underneath it.

If you want to practice this with me, the Lunch & Learn on Friday, January 29, is free with any GroundUp account. Make yours at ${JOIN}, then RSVP under Lunch & Learns.

Gina` },

  { key: 'w6', on: '2027-01-21', subject: 'One week until the Lunch & Learn', body: `A quick reminder: my first live Lunch & Learn of the year is next Friday, January 29, at 11 am Eastern.

${LL.replace(' The first one of the new year is Friday, January 29, at 11 am Eastern.', '')} If you haven't used yours yet, this is a good one to use it on.

${HOW}

Bring a question about your project. I'll answer as many as I can, live.

See you next Friday,
Gina` },
];

export const textFor = (i, first) => `Hi ${first || 'there'},

${i.body}

${foot}`;


// ── HTML versions (Dakotah, Dec 14: "I want you to do HTML") ──
// Same GroundUp frame as the Oct–Nov newsletter (sendEmail's wrap), photo on top.
export const photos = {
  w1: ['/opt/gina-dcre-2026.jpg', 'Dr. Gina Merritt'],
  w2: ['/opt/hough-exterior.jpg', '9410 Hough, Cleveland'],
  w3: ['/opt/StevieAwards-GroupPhoto.jpg', 'Dr. Merritt and team'],
  w4: ['/opt/beacon-center.jpg', 'The Beacon Center, Washington, DC'],
  w5: ['/opt/hough-blue-hero.jpg', '9410 Hough, Cleveland'],
  w6: ['/opt/GM%20at%20DCRE.jpg', 'Dr. Gina Merritt'],
};
const SITE = 'https://community.drginamerritt.net';
const SANS = "'DM Sans',Arial,Helvetica,sans-serif";
const SERIF = "'Cormorant Garamond',Georgia,'Times New Roman',serif";
const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;');
const P = (t) => `<p style="font-family:${SANS};color:#444444;font-size:15px;line-height:1.85;margin:0 0 18px;">${t}</p>`;
export function htmlFor(i, first) {
  const parts = i.body.split(/\n\n+/);
  const sign = parts.pop();                       // "See you in January,\nGina"
  const out = [];
  for (const raw of parts) {
    const lines = raw.split('\n');
    if (lines.some(l => /^\d\. /.test(l))) {        // the "How to join" steps
      const head = lines.filter(l => !/^\d\. /.test(l)).join(' ');
      const steps = lines.filter(l => /^\d\. /.test(l)).map(l => esc(l.replace(/^\d\. /, '')).replace(/community\.drginamerritt\.net\/\?join=Free/, `<a href="${SITE}/?join=Free" style="color:#b80101;font-weight:bold;">community.drginamerritt.net</a>`));
      out.push(`<div style="background:#faf6f0;border-left:3px solid #b80101;border-radius:8px;padding:16px 20px;margin:0 0 22px;">
        ${head ? `<div style="font-family:${SANS};font-size:11px;color:#b80101;font-weight:bold;letter-spacing:2px;text-transform:uppercase;margin:0 0 10px;">${esc(head.replace(/:$/, ''))}</div>` : ''}
        <ol style="font-family:${SANS};color:#333333;font-size:14.5px;line-height:1.8;margin:0;padding-left:20px;">${steps.map(s => `<li>${s}</li>`).join('')}</ol></div>`);
    } else {
      out.push(P(lines.map(l => esc(l).replace(/community\.drginamerritt\.net\/\?join=Free/, `<a href="${SITE}/?join=Free" style="color:#b80101;font-weight:bold;">community.drginamerritt.net</a>`)).join('<br />')));
    }
  }
  const [src, alt] = photos[i.key];
  const [bye, name] = sign.split('\n');
  return `
    <img src="${SITE}${src}" alt="${alt}" width="496" style="width:100%;border-radius:10px;display:block;margin:0 0 26px;" />
    <div style="font-family:${SANS};font-size:11px;color:#b80101;font-weight:bold;letter-spacing:2.5px;text-transform:uppercase;margin:0 0 12px;">This week from GroundUp</div>
    <h1 style="font-family:${SERIF};color:#161616;font-size:32px;line-height:1.15;font-weight:700;margin:0 0 20px;">${esc(i.subject)}</h1>
    ${P(`Hi ${esc(first || 'there')},`)}
    ${out.join('\n')}
    <p style="margin:6px 0 26px;"><a href="${SITE}/?join=Free" style="display:inline-block;background:#b80101;color:#ffffff;border-radius:10px;padding:14px 32px;font-weight:bold;font-size:14px;text-decoration:none;font-family:${SANS};">Make your free account</a></p>
    <p style="font-family:${SANS};color:#777777;font-size:14px;line-height:1.8;margin:0;">${esc(bye)}<br /><strong style="color:#161616;">${name === 'Gina' ? 'Dr. Gina Merritt' : esc(name || '')}</strong></p>`;
}


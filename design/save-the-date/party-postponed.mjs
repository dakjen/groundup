// Launch party postponed (Dakotah, Nov 25, 2026): to members only, new date TBD.
// REVIEW ONLY for now: sends a marked copy to the addresses given.
//   node --env-file=.env.local design/save-the-date/party-postponed.mjs review a@x.com,b@y.com
const URL = 'community.drginamerritt.net';

export const mail = {
  subject: 'A change to our December 5 launch party',
  body: (first) => `Hi ${first},

I wanted you to hear this from me directly: we're postponing the GroundUp Launch Party that was planned for Saturday, December 5 in Washington, DC.

This fourth quarter has been busier than we expected. Things have ramped up on a few of our projects, and several of them are in closing mode right now. That work needs our full attention, and you deserve a party we can actually be present for.

Your invitation stands. As a founding member, you'll be the first to know the new date, and you'll get it as soon as it's set.

Nothing else changes. GroundUp opens to everyone on Tuesday, December 1, and everything in your membership is there for you as always at ${URL}.

Thank you for your patience, and for being here from the start.

Warmly,
Gina`,
};

const esc = (t) => String(t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
export function html(first) {
  const paras = mail.body(first).split(/\n\n/);
  const P = (t) => `<p style="margin:0 0 16px;font-family:Georgia,'Times New Roman',serif;font-size:16px;line-height:1.7;color:#2b2222;">${esc(t).replace(/\n/g, '<br>')}</p>`;
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f4efe9;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4efe9;padding:28px 12px;"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;border:1px solid #e8ddd2;">
  <tr><td style="background:#0d0404;padding:26px 32px;">
    <div style="font-family:Arial,Helvetica,sans-serif;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#ff8a8a;font-weight:bold;">GroundUp &middot; Dr. Gina Merritt</div>
    <div style="font-family:Georgia,'Times New Roman',serif;font-size:28px;line-height:1.2;color:#ffffff;font-weight:bold;margin-top:8px;">A change to our launch party</div>
  </td></tr>
  <tr><td style="height:5px;background:#b80101;font-size:0;line-height:0;">&nbsp;</td></tr>
  <tr><td style="padding:30px 32px 14px;">${paras.map(P).join('\n')}</td></tr>
</table>
</td></tr></table></body></html>`;
}

async function send(to, subject, text, htmlContent) {
  const res = await fetch('https://api.brevo.com/v3/smtp/email', {
    method: 'POST',
    headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({
      sender: { email: 'groundup@drginamerritt.net', name: 'Gina Merritt' },
      replyTo: { email: process.env.BREVO_REPLY_TO || 'djmj@nreuv.com', name: 'Gina Merritt' },
      to: [{ email: to }], subject, textContent: text, htmlContent,
    }),
  });
  return res.ok;
}

if (process.argv[2] === 'review' && process.argv[3]) {
  for (const to of process.argv[3].split(',')) {
    const ok = await send(to.trim(), `[For your review] ${mail.subject}`, mail.body('[first name]'), html('[first name]'));
    console.log(to, ok ? 'sent' : 'FAILED');
  }
}

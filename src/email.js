// Outgoing email (invitations) via Resend's HTTP API. Set RESEND_API_KEY and EMAIL_FROM in Vercel.
// Without a key, nothing is sent and the caller gets { sent: false, error } – the invitation link can
// then be copied and sent by hand. In test mode (LINKUP_MOCK) emails are kept in an in-memory outbox.

const RESEND_URL = 'https://api.resend.com/emails';
const DEFAULT_FROM = 'playdesc <onboarding@resend.dev>';

function createMailer({ apiKey, from, mock = false, fetchImpl = fetch, log = console.log } = {}) {
  const outbox = [];
  return {
    configured: !!apiKey || mock,
    outbox,
    async send({ to, subject, html, text, replyTo }) {
      if (!apiKey) {
        if (mock) {
          outbox.push({ to, subject, html, text, replyTo });
          log(`[MOCK] Email to ${to}: ${subject}\n${text}`);
          return { sent: true, mock: true };
        }
        return { sent: false, error: 'Email is not set up yet – add RESEND_API_KEY in Vercel.' };
      }
      try {
        const res = await fetchImpl(RESEND_URL, {
          method: 'POST',
          headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
          body: JSON.stringify({ from: from || DEFAULT_FROM, to: [to], subject, html, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
          signal: AbortSignal.timeout(15000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) return { sent: false, error: `The email service said: ${body.message || body.error || res.status}` };
        return { sent: true, id: body.id || null };
      } catch (err) {
        return { sent: false, error: `Could not send the email: ${err.message}` };
      }
    },
  };
}

const escHtml = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** The invitation email: a new customer's first admin, or a colleague invited by someone at the customer. */
function inviteEmail({ customer, inviter, name, link, role, expiresAt, newCustomer = false }) {
  const first = String(name || '').trim().split(/\s+/)[0];
  const hi = first ? `Hi ${first},` : 'Hi,';
  const until = expiresAt ? new Date(expiresAt).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' }) : null;
  const subject = newCustomer
    ? `Your playdesc account for ${customer} is ready`
    : `${inviter || 'A colleague'} invited you to ${customer} on playdesc`;
  const lead = newCustomer
    ? `An account has been created for ${customer} on playdesc. Click the button to choose your login name and password${role === 'admin' ? ' – you will be the admin and can invite your colleagues' : ''}.`
    : `${inviter || 'A colleague'} has invited you to ${customer}'s workspace on playdesc. Click the button to choose your login name and password.`;
  const after = 'After logging in, the first step is to connect your LinkedIn account.';
  const expiry = until ? `The link works once and is valid until ${until}.` : 'The link works once.';
  const text = [hi, '', lead, '', link, '', after, expiry, '', "If you weren't expecting this, you can ignore this email."].join('\n');
  const html = `<!doctype html><html><body style="margin:0;padding:24px;background:#f4f5f7;font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;color:#14161f">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:12px;padding:28px">
      <tr><td style="font-size:20px;font-weight:700;padding-bottom:16px">playdesc</td></tr>
      <tr><td style="font-size:15px;line-height:1.55">
        <p style="margin:0 0 12px">${escHtml(hi)}</p>
        <p style="margin:0 0 20px">${escHtml(lead)}</p>
        <p style="margin:0 0 20px"><a href="${escHtml(link)}" style="display:inline-block;background:#14161f;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:8px;font-weight:600">${newCustomer ? 'Set up your account' : 'Accept the invitation'}</a></p>
        <p style="margin:0 0 12px;color:#4b5563;font-size:13px">${escHtml(after)} ${escHtml(expiry)}</p>
        <p style="margin:0;color:#6b7280;font-size:12px">Button not working? Copy this link into your browser:<br><span style="word-break:break-all">${escHtml(link)}</span></p>
      </td></tr>
    </table>
    <p style="color:#9ca3af;font-size:12px;margin-top:12px">If you weren't expecting this, you can ignore this email.</p>
  </td></tr></table></body></html>`;
  return { subject, html, text };
}

module.exports = { createMailer, inviteEmail, DEFAULT_FROM };

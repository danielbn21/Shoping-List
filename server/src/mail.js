import nodemailer from 'nodemailer';
import { getSetting } from './util.js';

export function isSmtpConfigured(db) {
  const s = getSetting(db, 'smtp');
  return !!(s && s.host && s.from);
}

// Tests put a fake transport here; nothing else should.
let override = null;
export const _setTransportForTests = (t) => { override = t; };

export async function sendMail(db, { to, subject, text }) {
  if (!isSmtpConfigured(db)) throw new Error('smtp_not_configured');
  const s = getSetting(db, 'smtp');
  const transport = override ?? nodemailer.createTransport({
    host: s.host,
    port: Number(s.port) || 587,
    secure: !!s.secure,
    auth: s.user ? { user: s.user, pass: s.pass } : undefined,
    // A person is waiting for the answer (the admin who just created an account): give up after a few seconds, not minutes.
    connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 20000,
  });
  await transport.sendMail({ from: s.from, to, subject, text });
}

const day = (ms) => new Date(ms).toISOString().slice(0, 10);

// The invitation (1.9.3): a link that lets the person choose their password at once, and the one-time password as a fallback. English, then Hebrew.
export function inviteMail({ base, name, inviter, username, otp, token, expiresAt }) {
  const link = `${base}/reset?token=${token}&invite=1`;
  const until = day(expiresAt);
  return {
    subject: 'Your shopping list account / החשבון שלך ברשימת הקניות',
    text: [
      `Hi ${name},`,
      `${inviter} set up an account for you.`,
      '',
      `Choose your password (works once, until ${until}):`,
      link,
      '',
      `Or sign in at ${base} with username ${username} and this one-time password: ${otp}`,
      'You will be asked to choose a new password. The one-time password also works until ' + until + '.',
      '',
      '----------',
      '',
      `שלום ${name},`,
      `${inviter} פתח/ה עבורך חשבון.`,
      '',
      `בחירת סיסמה (חד־פעמי, בתוקף עד ${until}):`,
      link,
      '',
      `או היכנסו אל ${base} עם שם המשתמש ${username} והסיסמה החד־פעמית: ${otp}`,
      `תתבקשו לבחור סיסמה חדשה. הסיסמה החד־פעמית בתוקף עד ${until}.`,
    ].join('\n'),
  };
}

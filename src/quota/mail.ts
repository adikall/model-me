import { ClassifiedError } from '../diagnostics.ts';

export interface Mail {
  /** The same mail always has the same key: the mail service then sends it once, however often it is asked within a day. */
  key: string;
  to: string;
  subject: string;
  text: string;
}
/** Resolves once the mail service has taken the mail. */
export type SendMail = (mail: Mail) => Promise<void>;

const TIMEOUT_MS = 10_000;

/** Resend, over its plain HTTP interface. Plain text only: no picture, no tracked link. */
export function createMailer(settings: { url: string; key: string; from: string }): SendMail {
  return async ({ key, to, subject, text }) => {
    const response = await fetch(`${settings.url}/emails`, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { authorization: `Bearer ${settings.key}`, 'content-type': 'application/json', 'idempotency-key': key, 'user-agent': 'model-me-core' },
      body: JSON.stringify({ from: settings.from, to: [to], subject, text }),
    });
    await response.body?.cancel();
    if (!response.ok) throw new ClassifiedError('mail_refused');
  };
}

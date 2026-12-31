import type { Reader } from './reader.ts';

/**
 * Settings of the managed Cloud edition: payment, mail, and what a paying customer's files need.
 * Community never reads these, and Cloud refuses to start unless every one of them is there and
 * well-formed. Problems are names of settings, never values.
 */
export interface CloudConfig {
  stripe: {
    /** Where Stripe is. Another address than its own is only ever this computer, for tests. */
    url: string;
    secretKey: string;
    webhookSecret: string;
    /** Whether the key takes real money. */
    live: boolean;
    prices: { month: string; year: string };
    /** Whether Stripe works out tax and adds it. Off until the owner's tax settings and registrations are there. */
    automaticTax: boolean;
  };
  mail: { url: string; key: string; from: string };
  /** Whether the files of somebody whose trial or plan ended are deleted 30 days later, after two mails. For good, so it is off unless said. */
  deleteAfterPlan: boolean;
  /** How often what is due is looked for: plans to check with Stripe and mail to send. */
  checkEveryMs: number;
}

const STRIPE = 'https://api.stripe.com';
const RESEND = 'https://api.resend.com';
const ADDRESS = '[^\\s@<>,"]+@[^\\s@<>,"]+\\.[^\\s@<>,"]+';
const FROM = new RegExp(`^(?:${ADDRESS}|[^<>"\\r\\n]{1,80} <${ADDRESS}>)$`);
/** The value that says the owner approved real charges. */
export const LIVE_APPROVED = 'approved-by-owner';

/** Only this computer may stand in for a provider. */
const standIn = (value: string): string | undefined => {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.origin === value.replace(/\/$/, '') ? url.origin : undefined;
};

export function cloudSettings(read: Reader, has: { privateStore: boolean; provider: boolean }): CloudConfig {
  const { problems, get, secretFile, integer } = read;
  const matching = (name: string, pattern: RegExp): string => {
    const value = get(name);
    if (value === undefined || !pattern.test(value)) problems.add(name);
    return value ?? '';
  };
  const secret = (name: string, pattern: RegExp): string => {
    const value = get(name) ?? secretFile(`${name}_FILE`);
    if (value === undefined) {
      if (!problems.has(`${name}_FILE`)) problems.add(`${name} or ${name}_FILE`);
    } else if (!pattern.test(value)) {
      problems.add(get(name) === undefined ? `${name}_FILE` : name);
    }
    return value ?? '';
  };
  const address = (name: string, own: string): string => {
    const value = get(name);
    if (value === undefined) return own;
    const other = standIn(value);
    if (other === undefined) problems.add(name);
    return other ?? own;
  };

  // The files of a customer must not be on the disk of a container, which goes with it, and people sign in for themselves.
  if (!has.privateStore) problems.add('MEDIA_STORE');
  if (!has.provider) problems.add('GOOGLE_CLIENT_ID or GITHUB_CLIENT_ID');

  const secretKey = secret('STRIPE_SECRET_KEY', /^[sr]k_(?:test|live)_[A-Za-z0-9]{8,240}$/);
  const live = /^[sr]k_live_/.test(secretKey);
  const approved = get('STRIPE_LIVE_PAYMENTS');
  // A live key alone charges nobody: that needs the owner's word, in a setting of its own.
  if (approved === undefined ? live : approved !== LIVE_APPROVED) problems.add('STRIPE_LIVE_PAYMENTS');

  const tax = get('STRIPE_AUTOMATIC_TAX');
  if (tax !== undefined && tax !== 'on' && tax !== 'off') problems.add('STRIPE_AUTOMATIC_TAX');

  const deleting = get('DELETE_AFTER_PLAN');
  if (deleting !== undefined && deleting !== 'on' && deleting !== 'off') problems.add('DELETE_AFTER_PLAN');

  return {
    stripe: {
      url: address('STRIPE_API_URL', STRIPE),
      secretKey,
      live,
      webhookSecret: secret('STRIPE_WEBHOOK_SECRET', /^whsec_[A-Za-z0-9+/=_-]{16,240}$/),
      prices: { month: matching('STRIPE_PRICE_MONTHLY', /^price_[A-Za-z0-9]{4,240}$/), year: matching('STRIPE_PRICE_YEARLY', /^price_[A-Za-z0-9]{4,240}$/) },
      automaticTax: tax === 'on',
    },
    mail: { url: address('RESEND_API_URL', RESEND), key: secret('RESEND_API_KEY', /^re_[A-Za-z0-9_]{8,240}$/), from: matching('MAIL_FROM', FROM) },
    deleteAfterPlan: deleting === 'on',
    checkEveryMs: integer('BILLING_CHECK_SECONDS', 60, 1, 3_600) * 1_000,
  };
}

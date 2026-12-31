import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import * as z from 'zod';
import { ClassifiedError } from '../diagnostics.ts';

/**
 * The few things this service asks of Stripe, over its plain HTTP interface, and the check that a
 * message really comes from there. No card ever passes through here: it is entered on Stripe's own page.
 */

/** Pinned, and every request below was compared with the reference of exactly this version (decision 0028), so that Stripe's answers keep the shape that is read here whatever the account's default is. */
export const API_VERSION = '2026-12-16.endive';
const TIMEOUT_MS = 10_000;
/** How old a signed message may be, as in Stripe's own libraries. */
const SIGNATURE_TOLERANCE_S = 300;

const seconds = z.int().nonnegative();
const STATUSES = ['incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused'] as const;

/** On a bill, `status` says whether the tax was worked out. */
const automaticTax = z.object({ enabled: z.boolean(), status: z.string().nullish() });
const subscription = z.object({
  id: z.string(),
  status: z.enum(STATUSES),
  created: seconds,
  cancel_at: seconds.nullish(),
  cancel_at_period_end: z.boolean(),
  ended_at: seconds.nullish(),
  trial_start: seconds.nullish(),
  trial_end: seconds.nullish(),
  items: z.object({ data: z.array(z.object({ current_period_start: seconds, current_period_end: seconds, price: z.object({ recurring: z.object({ interval: z.string() }).nullish() }) })).min(1) }),
  automatic_tax: automaticTax.pick({ enabled: true }),
  metadata: z.record(z.string(), z.string()).nullish(),
  latest_invoice: z.object({ status: z.string().nullable(), created: seconds, amount_remaining: z.int(), currency: z.string(), next_payment_attempt: seconds.nullish(), automatic_tax: automaticTax }).nullish(),
});
export type StripeSubscription = z.output<typeof subscription>;
const subscriptions = z.object({ data: z.array(subscription), has_more: z.boolean() });
const preview = z.object({ amount_due: z.int(), currency: z.string(), automatic_tax: automaticTax });
const price = z.object({ active: z.boolean(), currency: z.string(), unit_amount: z.int().nullable(), recurring: z.object({ interval: z.string(), interval_count: z.int() }).nullish(), tax_behavior: z.string().nullish() });
const customers = z.object({ data: z.array(z.object({ id: z.string(), metadata: z.record(z.string(), z.string()).nullish() })), has_more: z.boolean() });
const page = z.object({ id: z.string(), url: z.url() });
const named = z.union([z.string(), z.object({ id: z.string() })]).nullish();
const checkout = z.object({ status: z.enum(['open', 'complete', 'expired']), customer: named, subscription: named });
const idIn = (value: z.output<typeof named>): string | undefined => (typeof value === 'string' ? value : value?.id);
const openPages = z.object({ data: z.array(z.object({ id: z.string(), status: z.literal('open') })), has_more: z.boolean() });
const refusal = z.object({ error: z.object({ code: z.string().optional(), param: z.string().optional() }) });

/** A page where a card is entered: whether it can still be used, whose it is, and which subscription came of it, as far as Stripe says. */
export interface CheckoutPage { id: string; status: 'open' | 'complete' | 'expired'; customerId: string | undefined; subscriptionId: string | undefined }
/** The number of the last ending a subscription was begun after (decision 0031). None for one that was not made here, or before that was written down. */
const ENDINGS = 'endings';
export const endingsBefore = ({ metadata }: Pick<StripeSubscription, 'metadata'>): number => Number(/^\d{1,15}$/.exec(metadata?.[ENDINGS] ?? '')?.[0] ?? 0);

export type StripePrice = z.output<typeof price>;
/** Whether the amount of a bill is whole. While its tax is not worked out it is too low, and is not shown. */
export const taxIsIn = (bill: { automatic_tax: z.output<typeof automaticTax> }): boolean => !bill.automatic_tax.enabled || bill.automatic_tax.status === 'complete';

/** Stripe understood the request and said no. Its own short code is kept to decide with, and is not logged. */
export class StripeRefused extends ClassifiedError {
  readonly code: string | undefined;
  readonly param: string | undefined;

  constructor(code: string | undefined, param: string | undefined) {
    super('billing_refused');
    this.code = code;
    this.param = param;
  }
}

type Fields = Record<string, string | number | undefined>;

export interface CheckoutWish {
  customerId: string;
  userId: string;
  priceId: string;
  /** The number of the last ending of a plan of theirs that Stripe confirmed, 0 without one. It stays with the subscription. */
  endings: number;
  /** When the trial ends, in seconds. Undefined means that there is none and the charge is made at once. */
  trialEnd: number | undefined;
  /** Whether Stripe adds tax, to the first bill and to every later one. */
  automaticTax: boolean;
  /** Until when a card can be entered, in seconds. */
  expiresAt: number;
  /** Shown by Stripe beside the button. */
  message: string;
  successUrl: string;
  cancelUrl: string;
}

export interface Stripe {
  createCustomer(userId: string, email: string, signal?: AbortSignal): Promise<string>;
  /** Every customer that was made for this account with this address, newest first. */
  customersOf(userId: string, email: string, signal?: AbortSignal): Promise<string[]>;
  price(id: string, signal?: AbortSignal): Promise<StripePrice>;
  /** Every subscription a customer has or had, newest first. Null for a customer who was deleted at Stripe. */
  subscriptions(customerId: string, signal?: AbortSignal): Promise<StripeSubscription[] | null>;
  /** What the next bill of a subscription will come to, with tax where Stripe adds it, or null when Stripe says there will be none. */
  nextBill(subscription: Pick<StripeSubscription, 'id' | 'automatic_tax'>, signal?: AbortSignal): Promise<{ cents: number; currency: string } | null>;
  /** Ends it now. One that is not there any more is no failure. */
  cancelNow(subscriptionId: string, signal?: AbortSignal): Promise<void>;
  openCheckout(wish: CheckoutWish, signal?: AbortSignal): Promise<{ id: string; url: string }>;
  /** Every page of a customer where a card can still be entered, whoever made it. */
  openCheckouts(customerId: string, signal?: AbortSignal): Promise<string[]>;
  /** What Stripe says of such a page now. */
  checkoutState(sessionId: string, signal?: AbortSignal): Promise<CheckoutPage>;
  /**
   * After this no card can be entered there. Rejects unless Stripe says so: it was closed now, or it was used or over already.
   */
  closeCheckout(sessionId: string, signal?: AbortSignal): Promise<CheckoutPage>;
  /**
   * What time it is by Stripe's clock: what its last answer said, and what has gone by here since, which no clock that is set changes.
   * Undefined while Stripe did not say.
   */
  time(): number | undefined;
  /** With a subscription, the page opens where that one is cancelled. */
  openPortal(customerId: string, returnUrl: string, cancelSubscription?: string): Promise<string>;
}

export function createStripe(settings: { url: string; secretKey: string }): Stripe {
  let told: { time: number; at: number } | undefined;
  /** The one place a request leaves from. With `once`, a repeated request is the same request to Stripe. */
  const ask = async <S extends z.ZodType>(shape: S, method: 'GET' | 'POST' | 'DELETE', path: string, fields: Fields = {}, options: { once?: string; signal?: AbortSignal | undefined } = {}): Promise<z.output<S>> => {
    const form = new URLSearchParams();
    for (const [name, value] of Object.entries(fields)) if (value !== undefined) form.append(name, String(value));
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let status: number;
    let body: unknown;
    try {
      const response = await fetch(`${settings.url}${path}${method === 'GET' && form.size > 0 ? `?${form.toString()}` : ''}`, {
        method,
        redirect: 'error',
        signal: options.signal ? AbortSignal.any([timeout, options.signal]) : timeout,
        headers: {
          authorization: `Bearer ${settings.secretKey}`,
          'stripe-version': API_VERSION,
          'user-agent': 'model-me-core',
          ...(options.once === undefined ? {} : { 'idempotency-key': options.once }),
        },
        ...(method === 'GET' ? {} : { body: form }),
      });
      ({ status } = response);
      const said = Date.parse(response.headers.get('date') ?? '');
      told = Number.isNaN(said) ? undefined : { time: said, at: performance.now() };
      body = await response.json();
    } catch (error) {
      throw new ClassifiedError('billing_unavailable', { cause: error });
    }
    if (status >= 200 && status < 300) {
      const parsed = shape.safeParse(body);
      // An answer that cannot be read must never be taken for one that says there is no plan.
      if (!parsed.success) throw new ClassifiedError('billing_unavailable');
      return parsed.data;
    }
    // Only these two say something about what was asked. A key that is refused, a limit or an outage does not.
    if (status !== 400 && status !== 404) throw new ClassifiedError('billing_unavailable');
    const said = refusal.safeParse(body).data?.error;
    throw new StripeRefused(said?.code, said?.param);
  };
  const pageIn = (id: string, { status, customer, subscription: made }: z.output<typeof checkout>): CheckoutPage => ({ id, status, customerId: idIn(customer), subscriptionId: idIn(made) });
  const checkoutState: Stripe['checkoutState'] = async (sessionId, signal) =>
    pageIn(sessionId, await ask(checkout, 'GET', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}`, {}, { signal }));
  const missing = (error: unknown): boolean => error instanceof StripeRefused && error.code === 'resource_missing';

  return {
    createCustomer: async (userId, email, signal) => {
      const once = `customer/${createHash('sha256').update(`${userId}\n${email}`).digest('hex')}`;
      return (await ask(z.object({ id: z.string() }), 'POST', '/v1/customers', { email, 'metadata[account]': userId }, { once, signal })).id;
    },
    customersOf: async (userId, email, signal) => {
      const found: { id: string; metadata?: Record<string, string> | null | undefined }[] = [];
      for (;;) {
        const { data, has_more: more } = await ask(customers, 'GET', '/v1/customers', { email, limit: 100, starting_after: found.at(-1)?.id }, { signal });
        found.push(...data);
        // The address alone says too little: it may have belonged to an account that was closed since.
        if (!more || data.length === 0) return found.filter((item) => item.metadata?.account === userId).map((item) => item.id);
      }
    },
    price: (id, signal) => ask(price, 'GET', `/v1/prices/${encodeURIComponent(id)}`, {}, { signal }),
    subscriptions: async (customerId, signal) => {
      const found: StripeSubscription[] = [];
      try {
        for (;;) {
          const { data, has_more: more } = await ask(subscriptions, 'GET', '/v1/subscriptions', { customer: customerId, status: 'all', limit: 100, 'expand[]': 'data.latest_invoice', starting_after: found.at(-1)?.id }, { signal });
          found.push(...data);
          if (!more || data.length === 0) return found;
        }
      } catch (error) {
        if (missing(error) && (error as StripeRefused).param === 'customer') return null;
        throw error;
      }
    },
    nextBill: async (subscription, signal) => {
      try {
        const bill = await ask(preview, 'POST', '/v1/invoices/create_preview', { subscription: subscription.id }, { signal });
        // An amount without the tax that will be on it is no answer.
        if (!taxIsIn(bill) || bill.automatic_tax.enabled !== subscription.automatic_tax.enabled) throw new ClassifiedError('billing_unavailable');
        return { cents: bill.amount_due, currency: bill.currency };
      } catch (error) {
        if (error instanceof StripeRefused && error.code === 'invoice_upcoming_none') return null;
        throw error;
      }
    },
    cancelNow: async (subscriptionId, signal) => {
      await ask(z.unknown(), 'DELETE', `/v1/subscriptions/${encodeURIComponent(subscriptionId)}`, {}, { signal }).catch((error: unknown) => {
        if (!missing(error)) throw error;
      });
    },
    openCheckout: (wish, signal) =>
      ask(page, 'POST', '/v1/checkout/sessions', {
        mode: 'subscription',
        customer: wish.customerId,
        client_reference_id: wish.userId,
        'line_items[0][price]': wish.priceId,
        'line_items[0][quantity]': 1,
        'allowed_payment_method_types[0]': 'card',
        payment_method_collection: 'always',
        'subscription_data[metadata][account]': wish.userId,
        [`subscription_data[metadata][${ENDINGS}]`]: wish.endings,
        'subscription_data[trial_end]': wish.trialEnd,
        // If the card was taken out again by the end of the trial, the plan ends instead of leaving a bill.
        'subscription_data[trial_settings][end_behavior][missing_payment_method]': wish.trialEnd === undefined ? undefined : 'cancel',
        // Stripe asks for the address the tax depends on. Kept with the customer there, it holds for the later bills too.
        ...(wish.automaticTax ? { 'automatic_tax[enabled]': 'true', 'customer_update[address]': 'auto' } : {}),
        'custom_text[submit][message]': wish.message,
        expires_at: wish.expiresAt,
        success_url: wish.successUrl,
        cancel_url: wish.cancelUrl,
      }, { signal }),
    openCheckouts: async (customerId, signal) => {
      const found: string[] = [];
      try {
        for (;;) {
          const { data, has_more: more } = await ask(openPages, 'GET', '/v1/checkout/sessions', { customer: customerId, status: 'open', limit: 100, starting_after: found.at(-1) }, { signal });
          found.push(...data.map((item) => item.id));
          if (!more) return found;
          // More are said to be there and none came. That is no whole answer.
          if (data.length === 0) throw new ClassifiedError('billing_unavailable');
        }
      } catch (error) {
        if (missing(error) && (error as StripeRefused).param === 'customer') return [];
        throw error;
      }
    },
    checkoutState,
    closeCheckout: async (sessionId, signal) => {
      try {
        return pageIn(sessionId, await ask(checkout.extend({ status: z.literal('expired') }), 'POST', `/v1/checkout/sessions/${encodeURIComponent(sessionId)}/expire`, {}, { signal }));
      } catch (error) {
        // A refusal has many reasons. Only the page itself says whether a card can still be entered.
        if (!(error instanceof StripeRefused)) throw error;
        const page = await checkoutState(sessionId, signal);
        if (page.status === 'open') throw error;
        return page;
      }
    },
    time: () => told && told.time + performance.now() - told.at,
    openPortal: async (customerId, returnUrl, cancelSubscription) =>
      (await ask(z.object({ url: z.url() }), 'POST', '/v1/billing_portal/sessions', {
        customer: customerId,
        return_url: returnUrl,
        ...(cancelSubscription === undefined ? {} : { 'flow_data[type]': 'subscription_cancel', 'flow_data[subscription_cancel][subscription]': cancelSubscription }),
      })).url,
  };
}

/** Whether Stripe signed exactly these bytes, not long ago. */
export function signedByStripe(body: Buffer, header: string | undefined, secret: string, nowMs: number): boolean {
  if (header === undefined || header.length > 4_096) return false;
  const entries = header.split(',').map((entry) => entry.trim().split('=', 2));
  const time = entries.find(([name]) => name === 't')?.[1];
  if (time === undefined || !/^\d{1,12}$/.test(time) || Math.abs(nowMs / 1_000 - Number(time)) > SIGNATURE_TOLERANCE_S) return false;
  const expected = createHmac('sha256', secret).update(`${time}.`).update(body).digest();
  return entries.some(([name, value]) => name === 'v1' && value !== undefined && /^[0-9a-f]{64}$/.test(value) && timingSafeEqual(Buffer.from(value, 'hex'), expected));
}

/** What is read of a message: whom it is about. What it says may be out of date, so that is asked for. */
export const stripeEvent = z.object({
  id: z.string().min(1).max(255),
  type: z.string(),
  livemode: z.boolean(),
  data: z.object({ object: z.object({ customer: z.union([z.string(), z.object({ id: z.string() })]).nullish() }) }),
});

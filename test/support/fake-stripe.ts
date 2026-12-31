import { createHmac, randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * Stands in for Stripe and for Resend on this machine, for the tests only. It keeps the few objects
 * this service reads, in the shape Stripe documents for them, and does what Stripe does where that
 * matters: a key that is checked, a repeated request that is the same request, a page that can no
 * longer be used once it was closed, and signed messages, which a test sends when and as often as it
 * likes. Placeholder keys only.
 *
 * It speaks one version of Stripe's interface, the one that is pinned, and refuses what that version
 * refuses: another version, a route it does not have, and a parameter that is not in its reference.
 */
export interface FakeSubscription {
  id: string; customer: string; status: string; created: number; cancel_at: number | null; cancel_at_period_end: boolean; ended_at: number | null;
  trial_start: number | null; trial_end: number | null; price: string; periodStart: number; periodEnd: number;
  /** Whether tax is added to its bills. */
  tax: boolean;
  /** What is not said is that of an open bill, made with the subscription, with its tax worked out. */
  latest_invoice: { status?: 'draft' | 'open' | 'paid' | 'void' | 'uncollectible'; created?: number; amount_remaining: number; currency: string; next_payment_attempt: number | null; tax_status?: string | null } | null;
  /** The page it was made on. */
  session: string;
  /** What that page gave it. */
  metadata?: Record<string, string>;
}
interface FakeSession { subscription?: string; id: string; customer: string; price: string; trialEnd: number | null; status: 'open' | 'complete' | 'expired'; fields: Record<string, string> }
export interface FakeMail { key: string; to: string[]; from: string; subject: string; text: string }

export const STRIPE_KEYS = { secretKey: 'sk_test_placeholder0000', webhookSecret: 'whsec_placeholder00000000' };
const VERSION = '2026-12-16.endive';
/**
 * The parameters of each request, from https://docs.stripe.com/api for that version, read on 2026-12-29. A name stands for
 * itself and everything inside it; where this service sends something nested, the names inside are listed instead.
 */
const PARAMETERS: [method: string, path: RegExp, names: string][] = [
  ['POST', /^\/v1\/customers$/, 'address balance business_name cash_balance description email expand individual_name invoice_prefix invoice_settings metadata name next_invoice_sequence payment_method phone preferred_locales shipping source tax tax_exempt tax_id_data test_clock'],
  ['GET', /^\/v1\/customers$/, 'created email ending_before expand limit starting_after test_clock'],
  ['GET', /^\/v1\/prices\/[^/]+$/, 'expand'],
  ['GET', /^\/v1\/subscriptions$/, 'automatic_tax collection_method created current_period_end current_period_start customer customer_account ending_before expand limit price starting_after status test_clock'],
  ['DELETE', /^\/v1\/subscriptions\/[^/]+$/, 'cancellation_details expand invoice_now prorate'],
  ['POST', /^\/v1\/invoices\/create_preview$/, 'automatic_tax currency customer customer_account customer_details discounts expand invoice_items issuer on_behalf_of preview_mode schedule schedule_details subscription subscription_details'],
  ['POST', /^\/v1\/checkout\/sessions$/, 'adaptive_pricing after_expiration allow_promotion_codes allowed_payment_method_types automatic_tax billing_address_collection branding_settings cancel_url client_reference_id consent_collection currency custom_fields custom_text[after_submit][message] custom_text[shipping_address][message] custom_text[submit][message] custom_text[terms_of_service_acceptance][message] customer customer_account customer_creation customer_email customer_update discounts excluded_payment_method_types expand expires_at integration_identifier invoice_creation line_items[0][adjustable_quantity] line_items[0][metadata] line_items[0][price] line_items[0][price_data] line_items[0][quantity] line_items[0][tax_rates] locale managed_payments metadata mode name_collection optional_items origin_context payment_intent_data payment_method_collection payment_method_configuration payment_method_data payment_method_options permissions phone_number_collection redirect_on_completion return_url saved_payment_method_options setup_intent_data shipping_address_collection shipping_options submit_type subscription_data[application_fee_percent] subscription_data[billing_cycle_anchor] subscription_data[billing_cycle_anchor_config] subscription_data[billing_mode] subscription_data[default_tax_rates] subscription_data[description] subscription_data[invoice_settings] subscription_data[metadata] subscription_data[on_behalf_of] subscription_data[pending_invoice_item_interval] subscription_data[proration_behavior] subscription_data[transfer_data] subscription_data[trial_end] subscription_data[trial_period_days] subscription_data[trial_settings][end_behavior][missing_payment_method] success_url tax_id_collection ui_mode wallet_options'],
  ['GET', /^\/v1\/checkout\/sessions$/, 'created customer customer_account customer_details ending_before expand limit payment_intent payment_link starting_after status subscription'],
  ['GET', /^\/v1\/checkout\/sessions\/[^/]+$/, 'expand'],
  ['POST', /^\/v1\/checkout\/sessions\/[^/]+\/expire$/, 'expand'],
  ['POST', /^\/v1\/billing_portal\/sessions$/, 'configuration customer customer_account expand flow_data[after_completion] flow_data[subscription_cancel][retention] flow_data[subscription_cancel][subscription] flow_data[subscription_update] flow_data[subscription_update_confirm] flow_data[type] locale on_behalf_of return_url'],
];
/** The first parameter that this request does not have, or undefined. */
const unknownParameter = (method: string, path: string, names: string[]): string | undefined => {
  const known = PARAMETERS.find(([verb, pattern]) => verb === method && pattern.test(path))?.[2].split(' ') ?? [];
  return names.find((name) => !known.some((item) => name === item || name.startsWith(`${item}[`)));
};
const RESEND_KEY = 're_placeholder0000';
const PRICES: Record<string, { unit_amount: number; interval: string; tax_behavior: string }> = { price_month1: { unit_amount: 2_900, interval: 'month', tax_behavior: 'exclusive' }, price_year01: { unit_amount: 27_600, interval: 'year', tax_behavior: 'exclusive' } };
/** A made-up tax, the same everywhere. */
export const withTax = (cents: number): number => Math.round(cents * 1.08);
const seconds = (): number => Math.floor(Date.now() / 1_000);
const DAY = 86_400;

export async function startFakeStripe() {
  const customers = new Map<string, { id: string; email: string; account: string; address: boolean }>();
  const subscriptions = new Map<string, FakeSubscription>();
  const sessions = new Map<string, FakeSession>();
  const answered = new Map<string, unknown>();
  const requests: { method: string; path: string; fields: Record<string, string> }[] = [];
  const mails: FakeMail[] = [];
  const portals: Record<string, string>[] = [];
  const state = {
    mode: 'up' as 'up' | 'down' | 'stall' | 'garbled',
    mail: 'up' as 'up' | 'down',
    /** Ids of subscriptions that are there and not in the list yet. */
    unlisted: new Set<string>(),
    /** Whether an answer says what time it is, as every one of Stripe's does. */
    dated: true,
    prices: structuredClone(PRICES),
    /** Whether the tax of the next bill can be worked out. */
    taxStatus: 'complete' as 'complete' | 'failed' | 'requires_location_inputs',
    /** Called before a request is answered, to put something between two of them. */
    before: undefined as ((path: string) => Promise<void> | void) | undefined,
    /** Called after the answer was worked out and before it is sent. */
    after: undefined as ((path: string) => Promise<void> | void) | undefined,
    /** Answers one kind of request like this instead of doing it. */
    refuse: undefined as ((method: string, path: string, fields: Record<string, string>) => { status: number; code?: string } | undefined) | undefined,
  };
  const stalled = new Set<http.ServerResponse>();
  const id = (prefix: string): string => `${prefix}_${randomBytes(8).toString('hex')}`;

  const shown = ({ price, periodStart, periodEnd, session, tax, latest_invoice: bill, metadata, ...rest }: FakeSubscription) => ({
    object: 'subscription', ...rest, automatic_tax: { enabled: tax },
    latest_invoice: bill && { object: 'invoice', status: bill.status ?? 'open', created: bill.created ?? rest.created, amount_remaining: bill.amount_remaining, currency: bill.currency, next_payment_attempt: bill.next_payment_attempt, automatic_tax: { enabled: tax, status: !tax ? null : bill.tax_status === undefined ? 'complete' : bill.tax_status } }, metadata: { made_on: session, ...metadata },
    items: { object: 'list', data: [{ id: 'si_1', current_period_start: periodStart, current_period_end: periodEnd, price: { id: price, recurring: { interval: state.prices[price]?.interval, interval_count: 1 } } }] },
  });

  const shownPage = (session: FakeSession) => ({ id: session.id, object: 'checkout.session', customer: session.customer, status: session.status, subscription: session.subscription ?? null });

  const answer = (method: string, path: string, fields: Record<string, string>): { status: number; body: unknown } => {
    const ok = (body: unknown) => ({ status: 200, body });
    const refuse = (status: number, code: string, param?: string) => ({ status, body: { error: { code, param, message: 'canary-stripe-text' } } });
    const said = state.refuse?.(method, path, fields);
    if (said) return refuse(said.status, said.code ?? 'api_error');
    const unknown = unknownParameter(method, path, Object.keys(fields));
    if (unknown !== undefined) return refuse(400, unknown.startsWith('payment_method_types') ? 'payment_method_types_no_longer_supported' : 'parameter_unknown', unknown);
    const [, , kind = '', name = '', action = '', verb = ''] = path.split('/');
    if (method === 'POST' && path === '/v1/customers') {
      const customer = { id: id('cus'), email: fields.email ?? '', account: fields['metadata[account]'] ?? '', address: false };
      customers.set(customer.id, customer);
      return ok(customer);
    }
    if (method === 'GET' && path === '/v1/customers') {
      const data = [...customers.values()].filter((item) => item.email === fields.email).reverse().map((item) => ({ id: item.id, object: 'customer', email: item.email, metadata: { account: item.account } }));
      return ok({ object: 'list', data, has_more: false });
    }
    if (method === 'GET' && kind === 'prices') {
      const price = state.prices[name];
      return price ? ok({ id: name, active: true, currency: 'usd', unit_amount: price.unit_amount, tax_behavior: price.tax_behavior, recurring: { interval: price.interval, interval_count: 1 } }) : refuse(404, 'resource_missing', 'price');
    }
    if (method === 'GET' && path === '/v1/subscriptions') {
      if (!customers.has(fields.customer ?? '')) return refuse(400, 'resource_missing', 'customer');
      const data = [...subscriptions.values()].filter((item) => item.customer === fields.customer && !state.unlisted.has(item.id)).sort((a, b) => b.created - a.created).map(shown);
      return ok({ object: 'list', data, has_more: false });
    }
    if (method === 'DELETE' && kind === 'subscriptions') {
      const found = subscriptions.get(name);
      if (!found || found.status === 'canceled') return refuse(404, 'resource_missing', 'id');
      Object.assign(found, { status: 'canceled', ended_at: seconds() });
      return ok(shown(found));
    }
    if (method === 'POST' && path === '/v1/invoices/create_preview') {
      const found = subscriptions.get(fields.subscription ?? '');
      if (!found || found.cancel_at_period_end || found.cancel_at !== null || found.status === 'canceled') return refuse(400, 'invoice_upcoming_none');
      const amount = state.prices[found.price]?.unit_amount ?? 0;
      const worked = found.tax && state.taxStatus === 'complete';
      return ok({ amount_due: worked ? withTax(amount) : amount, currency: 'usd', automatic_tax: { enabled: found.tax, status: found.tax ? state.taxStatus : null } });
    }
    if (method === 'POST' && path === '/v1/checkout/sessions') {
      if (fields.mode !== 'subscription' || !(fields['line_items[0][price]'] ?? '') || fields['allowed_payment_method_types[0]'] !== 'card') return refuse(400, 'parameter_invalid', 'mode');
      if ((fields['custom_text[submit][message]'] ?? '').length > 1_200) return refuse(400, 'parameter_invalid', 'custom_text[submit][message]');
      const customer = customers.get(fields.customer ?? '');
      if (!customer) return refuse(400, 'resource_missing', 'customer');
      // Of a customer whose address is not known the tax cannot be worked out, unless the page asks for it and keeps it.
      if (fields['automatic_tax[enabled]'] === 'true' && !customer.address && fields['customer_update[address]'] !== 'auto') return refuse(400, 'customer_tax_location_invalid', 'automatic_tax');
      const trialEnd = fields['subscription_data[trial_end]'] === undefined ? null : Number(fields['subscription_data[trial_end]']);
      if (trialEnd !== null && trialEnd < seconds() + 2 * DAY) return refuse(400, 'parameter_invalid', 'subscription_data[trial_end]');
      if (Number(fields.expires_at) < seconds() + 1_800 || Number(fields.expires_at) > seconds() + DAY) return refuse(400, 'parameter_invalid', 'expires_at');
      const session: FakeSession = { id: id('cs_test'), customer: fields.customer ?? '', price: fields['line_items[0][price]'] ?? '', trialEnd, status: 'open', fields };
      sessions.set(session.id, session);
      return ok({ id: session.id, url: `https://checkout.stripe.test/${session.id}` });
    }
    if (method === 'GET' && path === '/v1/checkout/sessions') {
      if (fields.customer !== undefined && !customers.has(fields.customer)) return refuse(400, 'resource_missing', 'customer');
      if (fields.status !== undefined && !['open', 'complete', 'expired'].includes(fields.status)) return refuse(400, 'parameter_invalid', 'status');
      const limit = Number(fields.limit ?? 10);
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) return refuse(400, 'parameter_invalid', 'limit');
      const found = [...sessions.values()].filter((item) => item.customer === (fields.customer ?? item.customer) && item.status === (fields.status ?? item.status));
      const from = fields.starting_after === undefined ? 0 : found.findIndex((item) => item.id === fields.starting_after) + 1;
      if (fields.starting_after !== undefined && from === 0) return refuse(400, 'resource_missing', 'starting_after');
      return ok({ object: 'list', url: path, data: found.slice(from, from + limit).map(shownPage), has_more: found.length > from + limit });
    }
    if (kind === 'checkout' && action !== '') {
      const session = sessions.get(action);
      if (!session) return refuse(404, 'resource_missing', 'session');
      if (method === 'POST' && verb === 'expire') {
        // The words of the refusal are not in Stripe's reference, so nothing here may depend on them.
        if (session.status !== 'open') return refuse(400, 'made_up_reason');
        session.status = 'expired';
        // With the page goes the subscription of a card that was refused on it.
        for (const item of subscriptions.values()) if (item.session === session.id && item.status === 'incomplete') Object.assign(item, { status: 'incomplete_expired', ended_at: seconds() });
      }
      return ok(shownPage(session));
    }
    if (method === 'POST' && path === '/v1/billing_portal/sessions') {
      portals.push(fields);
      return ok({ url: `https://billing.stripe.test/${id('bps')}` });
    }
    return refuse(404, 'unknown_route');
  };

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://stripe.test');
        const text = Buffer.concat(chunks).toString('utf8');
        const send = (status: number, body: unknown): void => { res.sendDate = state.dated; res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body)); };
        const once = req.headers['idempotency-key'] as string | undefined;
        if (url.pathname === '/emails') {
          if (state.mail === 'down') { send(503, { message: 'canary-mail-text' }); return; }
          if (req.headers.authorization !== `Bearer ${RESEND_KEY}`) { send(401, {}); return; }
          // As in https://resend.com/docs/api-reference/emails/send-email and .../emails/idempotency-keys, read on 2026-12-29.
          const said = JSON.parse(text) as Omit<FakeMail, 'key'>;
          if (Object.keys(said).some((name) => !['from', 'to', 'subject', 'text'].includes(name)) || !said.from || said.to.length < 1 || said.to.length > 50 || !said.subject || !said.text) { send(422, { name: 'validation_error' }); return; }
          if (once !== undefined && (once.length < 1 || once.length > 256)) { send(400, { name: 'invalid_idempotency_key' }); return; }
          const mail = { key: once ?? '', ...said };
          const before = mails.find((item) => item.key === mail.key);
          if (before && JSON.stringify(before) !== JSON.stringify(mail)) { send(409, { name: 'invalid_idempotent_request' }); return; }
          if (!before) mails.push(mail);
          await state.after?.('/emails');
          send(200, { id: 'mail' });
          return;
        }
        const fields = Object.fromEntries(req.method === 'GET' ? url.searchParams : new URLSearchParams(text));
        requests.push({ method: req.method ?? '', path: url.pathname, fields });
        await state.before?.(url.pathname);
        if (state.mode === 'stall') { stalled.add(res); return; }
        if (state.mode === 'down') { send(503, { error: { message: 'canary-stripe-text' } }); return; }
        if (state.mode === 'garbled') { send(200, { object: 'list', data: 'canary-stripe-text' }); return; }
        if (req.headers.authorization !== `Bearer ${STRIPE_KEYS.secretKey}`) { send(401, { error: {} }); return; }
        if (req.headers['stripe-version'] !== VERSION) { send(400, { error: { code: 'made_up_version', message: 'canary-stripe-text' } }); return; }
        const known = once === undefined ? undefined : answered.get(once);
        const { status, body } = known === undefined ? answer(req.method ?? '', url.pathname, fields) : { status: 200, body: known };
        if (once !== undefined && status === 200) answered.set(once, body);
        await state.after?.(url.pathname);
        send(status, body);
      })();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  /** What Stripe signs, and how. */
  const signed = (body: string, at = seconds(), secret = STRIPE_KEYS.webhookSecret): string => `t=${at},v1=${createHmac('sha256', secret).update(`${at}.${body}`).digest('hex')},v0=${'0'.repeat(64)}`;

  return {
    url, state, customers, subscriptions, sessions, requests, mails, portals, signed,
    /** Settings that send both services here. */
    env: {
      STRIPE_SECRET_KEY: STRIPE_KEYS.secretKey, STRIPE_WEBHOOK_SECRET: STRIPE_KEYS.webhookSecret, STRIPE_PRICE_MONTHLY: 'price_month1', STRIPE_PRICE_YEARLY: 'price_year01',
      STRIPE_API_URL: url, RESEND_API_KEY: RESEND_KEY, RESEND_API_URL: url, MAIL_FROM: 'Model Me <hello@example.test>',
    },
    /**
     * A person enters a card on the page they were sent to. Refused, as at Stripe, when the page is closed.
     * `processing`: the card was taken and the payment is not decided yet. `declined`: the page stays open for another card.
     */
    pay: (address: string, how: 'works' | 'processing' | 'declined' = 'works'): FakeSubscription => {
      const session = sessions.get(address.split('/').at(-1) ?? '');
      if (session?.status !== 'open') throw new Error('this page is closed');
      if (how !== 'declined') session.status = 'complete';
      const now = seconds();
      const tax = session.fields['automatic_tax[enabled]'] === 'true';
      const customer = customers.get(session.customer);
      if (customer && session.fields['customer_update[address]'] === 'auto') customer.address = true;
      const length = state.prices[session.price]?.interval === 'year' ? 365 * DAY : 30 * DAY;
      const made: FakeSubscription = {
        id: id('sub'), customer: session.customer, status: how !== 'works' ? 'incomplete' : session.trialEnd === null ? 'active' : 'trialing', session: session.id, created: now, cancel_at: null, cancel_at_period_end: false, ended_at: null,
        trial_start: session.trialEnd === null ? null : now, trial_end: session.trialEnd, price: session.price, tax, periodStart: now,
        metadata: Object.fromEntries(Object.entries(session.fields).flatMap(([name, value]) => { const key = /^subscription_data\[metadata\]\[(.+)\]$/.exec(name)?.[1]; return key === undefined ? [] : [[key, value]]; })),
        periodEnd: session.trialEnd ?? now + length, latest_invoice: null,
      };
      subscriptions.set(made.id, made);
      if (how !== 'declined') session.subscription = made.id;
      return made;
    },
    /** Breaks off what was left without an answer, so that the next test does not wait for the time limit of this one. */
    letGo: (): void => { for (const res of stalled) res.destroy(); stalled.clear(); },
    /** A message as Stripe would send it, not sent yet. */
    message: (type: string, customer: string | null, over: Record<string, unknown> = {}): string =>
      JSON.stringify({ id: id('evt'), object: 'event', type, livemode: false, data: { object: { id: 'x', customer } }, ...over }),
    /** Sends a message to a service. */
    tell: async (baseUrl: string, body: string, signature: string | null = signed(body)): Promise<number> => {
      const response = await fetch(`${baseUrl}/v1/billing/stripe-events`, { method: 'POST', headers: { 'content-type': 'application/json; charset=utf-8', ...(signature === null ? {} : { 'stripe-signature': signature }) }, body });
      await response.text();
      return response.status;
    },
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}
export type FakeStripe = Awaited<ReturnType<typeof startFakeStripe>>;

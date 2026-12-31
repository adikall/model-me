import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import { loadConfig } from '../../src/config/index.ts';
import { createPlans } from '../../src/billing/plans.ts';
import type { Plans } from '../../src/billing/plans.ts';
import { API_VERSION, createStripe } from '../../src/billing/stripe.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, find } from '../support/asking.ts';
import { errorCode, soon, startCloud } from '../support/cloud.ts';
import type { Cloud, Person } from '../support/cloud.ts';
import { STRIPE_KEYS, withTax } from '../support/fake-stripe.ts';
import { fixture } from '../support/library.ts';
import { readFile } from 'node:fs/promises';
import type pg from 'pg';

/** Trial, plan and payment (decision 0028), with a stand-in for Stripe. */
const DAY = 86_400;
let cloud: Cloud;
let plans: Plans;
let pool: pg.Pool;
const lines: string[] = [];
before(async () => {
  cloud = await startCloud();
  const config = loadConfig(cloud.service.env);
  const logger = createLogger('debug', (line) => lines.push(line));
  pool = createPool(config.database, logger);
  const { stripe } = config.cloud ?? assert.fail();
  // The same code beside the service, for what only the regular look and the closing of an account call.
  plans = createPlans({ pool, logger, stripe: createStripe(stripe), prices: stripe.prices, automaticTax: stripe.automaticTax, site: 'https://www.model-me.test' });
});
afterEach(() => { Object.assign(cloud.stripe.state, { mode: 'up', before: undefined, after: undefined, refuse: undefined }); cloud.stripe.letGo(); });
after(async () => { await pool.end(); await cloud.stop(); });

const face = await readFile(fixture('face.jpg'));
const at = (seconds: number | null | undefined): string => new Date((seconds ?? 0) * 1_000).toISOString();
const sub = (id: string) => cloud.stripe.subscriptions.get(id) ?? assert.fail();
/** What Stripe would tell, and the moment until it was looked into. */
const tell = async (type: string, who: Person): Promise<void> => {
  assert.equal(await cloud.stripe.tell(cloud.service.baseUrl, cloud.stripe.message(type, await who.customer())), 200);
};
const until = (who: Person, state: string) => soon(() => who.plan(), ({ plan }) => plan?.state === state);
/** As if the time for the regular look had come for this person only. */
const lookNow = async (who: Person): Promise<void> => {
  await cloud.service.database.query("UPDATE model_me.billing_customers SET check_at = CASE WHEN user_id = $1 THEN now() ELSE now() + interval '1 day' END", [who.userId]);
  await plans.checkDue();
};

test('before the card: what it costs, when, and how it ends; then a trial of 14 days with 2 GB that becomes the plan chosen', async () => {
  const who = await cloud.person();
  const { plan, offer, uploads } = await who.plan();
  assert.deepEqual([plan, uploads, offer?.trial, offer?.prices], [null, 'no_plan', { days: 14, storageBytes: 2_000_000_000 }, { month: 2_900, year: 27_600 }]);
  const shown = offer?.trialEndsAt ?? assert.fail();
  assert.ok(Date.parse(shown) >= Date.now() + 14 * DAY * 1_000, 'never less than 14 days');

  const { body } = await who.browser.request('POST', '/v1/account/plan/start', { every: 'year', trialEndsAt: shown });
  const { fields } = [...cloud.stripe.sessions.values()].at(-1) ?? assert.fail();
  assert.equal(fields['subscription_data[trial_end]'], String(Date.parse(shown) / 1_000), 'exactly the moment that was shown');
  assert.deepEqual([fields['line_items[0][price]'], fields.mode, fields.payment_method_collection, fields['allowed_payment_method_types[0]']], ['price_year01', 'subscription', 'always', 'card']);
  assert.match(fields['custom_text[submit][message]'] ?? '', /^Nothing is charged now\. Cancel before .* UTC at https:\/\/www\.model-me\.test\/plan and you pay nothing\. After that your card is charged \$276, normally within a few hours, then \$276 every year until you cancel\.$/);
  assert.equal(fields.success_url, 'https://www.model-me.test/plan?from=stripe');
  assert.equal((await who.plan()).plan, null, 'opening the page starts nothing');

  const { id } = cloud.stripe.pay(body.url as string);
  await tell('checkout.session.completed', who);
  const running = await soon(() => who.plan(), ({ plan: made }) => made?.nextCharge != null);
  assert.deepEqual(running.plan, { state: 'trial', every: 'year', trialEndsAt: shown, nextCharge: { at: shown, cents: 27_600, currency: 'usd' }, beingCharged: null, endsAt: null });
  assert.deepEqual([running.storage.limitBytes, running.uploads, running.offer], [2_000_000_000, 'open', null]);
  assert.equal((await who.agents[0].upload(face)).status, 201);

  // The trial is over and the first charge worked.
  Object.assign(sub(id), { status: 'active', periodEnd: sub(id).periodEnd + 365 * DAY });
  await tell('invoice.paid', who);
  const paid = await soon(() => who.plan(), ({ plan: made }) => made?.state === 'running' && made.nextCharge !== null);
  assert.deepEqual([paid.storage.limitBytes, paid.plan?.nextCharge], [50_000_000_000, { at: at(sub(id).periodEnd), cents: 27_600, currency: 'usd' }]);
});

test('coming back from Stripe shows the plan at once, without any message', async () => {
  const who = await cloud.person();
  const { body } = await who.start();
  cloud.stripe.pay(body.url as string);
  await cloud.service.database.query("UPDATE model_me.billing_customers SET asked_at = now() - interval '1 minute' WHERE user_id = $1", [who.userId]);
  assert.equal((await who.plan(true)).plan?.state, 'trial');
  // Loaded over and over, it does not ask Stripe over and over.
  const before = cloud.stripe.requests.length;
  for (let n = 0; n < 5; n += 1) await who.plan(true);
  assert.equal(cloud.stripe.requests.length, before);
});

test('only what was shown can be started, and only by the person themselves', async () => {
  const who = await cloud.person();
  const good = (await who.plan()).offer?.trialEndsAt ?? assert.fail();
  for (const shown of [null, new Date(Date.parse(good) + 365 * DAY * 1_000).toISOString(), new Date(Date.now() + 5 * DAY * 1_000).toISOString()]) {
    const refused = await who.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: shown });
    assert.deepEqual([refused.status, errorCode(refused)], [409, 'offer_changed'], String(shown));
  }
  assert.equal((await who.browser.request('POST', '/v1/account/plan/start', { every: 'week', trialEndsAt: good })).status, 400);
  for (const [method, path] of [['GET', '/v1/account/plan'], ['POST', '/v1/account/plan/start'], ['POST', '/v1/account/plan/manage']] as const) {
    const [agent] = who.agents;
    const headers = { authorization: `Bearer ${agent.key}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) };
    assert.equal((await fetch(`${cloud.service.baseUrl}${path}`, { method, headers, ...(method === 'POST' ? { body: '{}' } : {}) })).status, 401, 'an agent opens nothing here');
    assert.equal((await who.browser.request(method, path, {}, { origin: 'https://evil.example.test' })).status, 403);
  }
  assert.equal((await who.browser.request('POST', '/v1/account/plan/manage', {})).status, 404, 'nothing at Stripe yet');
});

test('a price at Stripe that is not the one shown sends nobody there', async () => {
  const who = await cloud.person();
  const { price_month1: price } = cloud.stripe.state.prices;
  assert.ok(price);
  price.unit_amount = 3_900;
  try {
    const refused = await who.start();
    assert.deepEqual([refused.status, errorCode(refused)], [503, 'service_unavailable']);
    assert.equal(cloud.stripe.sessions.size, [...cloud.stripe.sessions.values()].filter((item) => item.customer !== '').length);
    assert.match(cloud.service.logs.join(''), /"event":"billing\.price_differs","every":"month"/);
  } finally {
    price.unit_amount = 2_900;
  }
});

test('two starts at once, and a page left open in another tab, never end in two plans', async () => {
  const who = await cloud.person();
  const { offer } = await who.plan();
  const ask = () => who.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: offer?.trialEndsAt });
  const answers = await Promise.all([ask(), ask(), ask()]);
  assert.ok(answers.every((item) => item.status === 200 || errorCode(item) === 'rate_limited'));
  assert.ok(answers.some((item) => item.status === 200));
  const first = answers.find((item) => item.status === 200)?.body.url as string;
  const second = (await ask()).body.url as string;
  assert.throws(() => cloud.stripe.pay(first), /closed/, 'the earlier page takes no card any more');
  cloud.stripe.pay(second);
  // Paid a moment ago, and nothing was heard yet.
  assert.equal(errorCode(await ask()), 'plan_running');
  const customer = await who.customer();
  assert.equal([...cloud.stripe.subscriptions.values()].filter((item) => item.customer === customer).length, 1);
  assert.equal([...cloud.stripe.customers.values()].filter((item) => item.account === who.userId).length, 1);
});

test('one trial for each account: afterwards the plan starts with a charge, and the page says so', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  await tell('customer.subscription.deleted', who);
  const ended = await until(who, 'ended');
  assert.deepEqual([ended.uploads, ended.offer?.trial, ended.offer?.trialEndsAt, ended.plan?.nextCharge], ['no_plan', null, null, null]);
  const refused = await who.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: new Date(Math.ceil(Date.now() / 1_000) * 1_000 + 14.05 * DAY * 1_000).toISOString() });
  assert.equal(errorCode(refused), 'offer_changed');
  const { body } = await who.start();
  const { fields } = [...cloud.stripe.sessions.values()].at(-1) ?? assert.fail();
  assert.equal(fields['subscription_data[trial_end]'], undefined);
  assert.match(fields['custom_text[submit][message]'] ?? '', /^\$29 is charged now, then \$29 every month until you cancel\./);
  cloud.stripe.pay(body.url as string);
  await tell('customer.subscription.created', who);
  assert.equal((await until(who, 'running')).storage.limitBytes, 50_000_000_000);
});

test('cancelled in the trial: no charge is announced, it runs to its end, and then uploads pause and nothing is lost', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const [agent] = who.agents;
  await define(agent, 'Mara');
  assert.equal((await agent.upload(face)).status, 201);
  const manage = await who.browser.request('POST', '/v1/account/plan/manage', { cancel: true });
  assert.match(manage.body.url as string, /^https:\/\/billing\.stripe\.test\//);
  assert.deepEqual(cloud.stripe.portals.at(-1), { customer: await who.customer(), return_url: 'https://www.model-me.test/plan?from=stripe', 'flow_data[type]': 'subscription_cancel', 'flow_data[subscription_cancel][subscription]': id });

  // The portal says it in one of two ways.
  for (const over of [{ cancel_at_period_end: true, cancel_at: null }, { cancel_at_period_end: false, cancel_at: sub(id).trial_end }]) {
    Object.assign(sub(id), over);
    await tell('customer.subscription.updated', who);
    const { plan, uploads } = await soon(() => who.plan(), (value) => value.plan?.endsAt !== null);
    assert.deepEqual([plan?.state, plan?.nextCharge, plan?.endsAt, uploads], ['trial', null, at(sub(id).trial_end), 'open']);
    Object.assign(sub(id), { cancel_at_period_end: false, cancel_at: null });
    await tell('customer.subscription.updated', who);
    await soon(() => who.plan(), (value) => value.plan?.endsAt === null);
  }
  Object.assign(sub(id), { status: 'canceled', ended_at: sub(id).trial_end });
  await tell('customer.subscription.deleted', who);
  assert.equal((await until(who, 'ended')).uploads, 'no_plan');
  assert.equal((await find(agent)).characters.length, 1);
  assert.equal((await who.plan()).storage.usedBytes, face.length, 'nothing is erased');
});

test('a payment that fails: everything goes on while Stripe tries again, and pauses when it gives up', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const retry = Math.floor(Date.now() / 1_000) + 3 * DAY;
  Object.assign(sub(id), { status: 'past_due', periodEnd: sub(id).periodEnd + 30 * DAY, latest_invoice: { amount_remaining: 2_900, currency: 'usd', next_payment_attempt: retry } });
  await tell('invoice.payment_failed', who);
  const failed = await until(who, 'payment_failed');
  assert.deepEqual([failed.plan?.nextCharge, failed.uploads], [{ at: at(retry), cents: 2_900, currency: 'usd' }, 'open']);
  assert.equal((await who.agents[0].upload(face)).status, 201);

  Object.assign(sub(id), { status: 'unpaid' });
  await tell('customer.subscription.updated', who);
  assert.equal((await until(who, 'unpaid')).uploads, 'no_plan');
  assert.equal(errorCode(await who.start()), 'plan_running', 'the bill is paid in the portal, not with a second plan');

  Object.assign(sub(id), { status: 'active', latest_invoice: null });
  await tell('invoice.paid', who);
  assert.equal((await until(who, 'running')).uploads, 'open');
});

test('messages twice, late and in the wrong order leave what Stripe says now', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const customer = await who.customer();
  const { message } = cloud.stripe;
  const [created, updated, deleted] = [message('customer.subscription.created', customer), message('customer.subscription.updated', customer), message('customer.subscription.deleted', customer)];
  Object.assign(sub(id), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  for (const item of [deleted, created, deleted, updated, created]) assert.equal(await cloud.stripe.tell(cloud.service.baseUrl, item), 200);
  await until(who, 'ended');
  // A message taken before is not looked into again.
  const asked = cloud.stripe.requests.length;
  assert.equal(await cloud.stripe.tell(cloud.service.baseUrl, created), 200);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(cloud.stripe.requests.length, asked);
  assert.equal((await who.plan()).plan?.state, 'ended');
});

test('an older answer of Stripe that comes in later does not replace a newer one', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  // Once the plan it read comes in late, and once the next bill.
  for (const [slowPath, status] of [['/v1/subscriptions', 'active'], ['/v1/invoices/create_preview', 'trialing']] as const) {
    let go: (() => void) | undefined;
    const slow = new Promise<void>((resolve) => { go = resolve; });
    let first = true;
    cloud.stripe.state.after = (path) => {
      if (path !== slowPath || !first) return undefined;
      first = false;
      return slow;
    };
    const older = plans.sync(await who.customer());
    await soon(() => !first);
    Object.assign(sub(id), { status, periodEnd: sub(id).periodEnd + 30 * DAY, trial_end: sub(id).periodEnd + 30 * DAY });
    await plans.sync(await who.customer());
    const newer = (await who.plan()).plan;
    assert.deepEqual([newer?.state, newer?.nextCharge?.at], [status === 'active' ? 'running' : 'trial', at(sub(id).periodEnd)]);
    go?.();
    await older;
    assert.deepEqual((await who.plan()).plan, newer, slowPath);
  }
});

test('a message that was lost is made up for by the regular look, which then waits for the next date', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'active', periodEnd: sub(id).periodEnd + 30 * DAY });
  assert.equal((await who.plan()).plan?.state, 'trial', 'nothing was heard');
  await lookNow(who);
  assert.equal((await who.plan()).plan?.state, 'running');
  const [due] = await cloud.service.database.query<{ hours: number }>('SELECT extract(epoch FROM check_at - now()) / 3600 AS hours FROM model_me.billing_customers WHERE user_id = $1', [who.userId]);
  assert.ok(Number(due?.hours) > 23 && Number(due?.hours) <= 24, 'at least once a day');

  // Shortly before something changes, it is looked at right after.
  Object.assign(sub(id), { cancel_at_period_end: true, periodEnd: Math.floor(Date.now() / 1_000) + 3_600 });
  await lookNow(who);
  const [next] = await cloud.service.database.query<{ minutes: number }>('SELECT extract(epoch FROM check_at - now()) / 60 AS minutes FROM model_me.billing_customers WHERE user_id = $1', [who.userId]);
  assert.ok(Number(next?.minutes) > 60 && Number(next?.minutes) <= 66);
});

test('the service itself looks regularly: a page that was paid with no message and no visit still becomes a plan', async () => {
  const who = await cloud.person();
  const { body } = await who.start();
  cloud.stripe.pay(body.url as string);
  await cloud.service.database.query("UPDATE model_me.billing_customers SET check_at = CASE WHEN user_id = $1 THEN now() ELSE now() + interval '1 day' END", [who.userId]);
  const config = loadConfig({ ...cloud.service.env, BILLING_CHECK_SECONDS: '1' });
  config.http.port = 0;
  const beside = await startRuntime(config, createLogger('info', () => undefined));
  try {
    await until(who, 'trial');
  } finally {
    await beside.stop();
  }
});

test('a forged message is refused and changes nothing', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const customer = await who.customer();
  Object.assign(sub(id), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  const { tell: send, message, signed } = cloud.stripe;
  const { baseUrl } = cloud.service;
  const body = message('customer.subscription.deleted', customer);
  const now = Math.floor(Date.now() / 1_000);
  const asked = cloud.stripe.requests.length;
  for (const [why, sent, signature] of [
    ['no signature', body, null],
    ['another secret', body, signed(body, now, 'whsec_somebody_else_entirely')],
    ['another body', body.replace('deleted', 'updated'), signed(body)],
    ['too old', body, signed(body, now - 301)],
    ['from the future', body, signed(body, now + 400)],
    ['nonsense', body, 't=,v1='],
    ['real money, where only tests are taken', JSON.stringify({ ...(JSON.parse(body) as object), livemode: true }), undefined],
    ['not JSON', 'hello', undefined],
  ] as const) assert.equal(await send(baseUrl, sent, signature === undefined ? signed(sent) : signature), 400, why);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(cloud.stripe.requests.length, asked, 'nothing was asked');
  assert.equal((await who.plan()).plan?.state, 'trial');
  assert.equal((await cloud.service.database.query('SELECT 1 FROM model_me.billing_events WHERE event_id = $1', [(JSON.parse(body) as { id: string }).id])).length, 0);
  // The same message, really signed.
  assert.equal(await send(baseUrl, body), 200);
  await until(who, 'ended');
});

test('a message about nobody here is taken, and one about something bought is reported', async () => {
  const { tell: send, message } = cloud.stripe;
  assert.equal(await send(cloud.service.baseUrl, message('product.updated', null)), 200);
  assert.doesNotMatch(cloud.service.logs.join(''), /billing\.customer_unknown/);
  assert.equal(await send(cloud.service.baseUrl, message('customer.subscription.created', 'cus_unknown')), 200);
  assert.match(cloud.service.logs.join(''), /"level":"error".*billing\.customer_unknown|billing\.customer_unknown.*"level":"error"/);
});

test('while Stripe is down, slow or answers nonsense, the library works as before and nobody loses a plan', async () => {
  const who = await cloud.person();
  await who.trial();
  const [agent] = who.agents;
  const before = await who.plan();
  for (const mode of ['down', 'garbled', 'stall'] as const) {
    cloud.stripe.state.mode = mode;
    await tell('customer.subscription.updated', who);
    const started = Date.now();
    await define(agent, `Mara ${mode}`);
    assert.equal((await agent.upload(face)).status, 201, mode);
    await find(agent);
    assert.deepEqual((await who.plan()).plan, before.plan, mode);
    assert.ok(Date.now() - started < 3_000, `${mode}: nothing waited for Stripe`);
    if (mode !== 'stall') assert.equal((await who.browser.request('POST', '/v1/account/plan/manage', {})).status, 503);
  }
  cloud.stripe.state.mode = 'down';
  const refused = await who.browser.request('POST', '/v1/account/plan/manage', {});
  assert.deepEqual([refused.status, errorCode(refused)], [503, 'service_unavailable']);
  assert.doesNotMatch(cloud.service.logs.join('') + JSON.stringify(refused.body), /canary-stripe-text|sk_test|whsec|cus_[0-9a-f]{16}|sub_[0-9a-f]{16}|person-\d+@/);
});

test('on the last day of a trial uploads go on until Stripe says that it is over', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  // An hour before, and then a moment after, while nothing was heard yet: nobody is stopped by a clock here.
  for (const left of [3_600, -30]) {
    const end = Math.floor(Date.now() / 1_000) + left;
    Object.assign(sub(id), { trial_end: end, periodEnd: end });
    await lookNow(who);
    assert.equal((await who.agents[0].upload(face)).status, 201, String(left));
    assert.equal((await who.plan()).plan?.nextCharge?.at, at(end));
  }
});

const closing = (who: Person): Promise<void> => plans.end(who.userId, new AbortController().signal);

test('closing an account ends the subscription at once, and again changes nothing', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'active' });
  await closing(who);
  assert.equal(sub(id).status, 'canceled');
  assert.equal((await who.plan()).plan?.state, 'ended');
  await closing(who);
  assert.equal(errorCode(await who.start()), 'rate_limited', 'no new plan while the account is being closed');

  // Then the account goes, and what is remembered of the plan with it.
  await cloud.service.database.query('DELETE FROM model_me.workspaces WHERE owner_user_id = $1', [who.userId]);
  await cloud.service.database.query('DELETE FROM model_me_auth."user" WHERE "id" = $1', [who.userId]);
  assert.equal((await cloud.service.database.query('SELECT user_id FROM model_me.billing_accounts WHERE user_id = $1 UNION SELECT user_id FROM model_me.billing_customers WHERE user_id = $1 UNION SELECT user_id FROM model_me.storage_notices WHERE user_id = $1', [who.userId])).length, 0);
});

test('closing an account: a page still open takes no card, a plan nobody heard of ends too, and without any there is nothing to do', async () => {
  const nobody = await cloud.person();
  const asked = cloud.stripe.requests.length;
  await closing(nobody);
  assert.equal(cloud.stripe.requests.length, asked);

  const open = await cloud.person();
  const { body } = await open.start();
  await closing(open);
  assert.throws(() => cloud.stripe.pay(body.url as string), /closed/);

  const unheard = await cloud.person();
  const paid = cloud.stripe.pay((await unheard.start()).body.url as string);
  await closing(unheard);
  assert.equal(sub(paid.id).status, 'canceled');
});

test('closing an account stops when Stripe cannot be asked, and works the next time', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  cloud.stripe.state.mode = 'down';
  await assert.rejects(closing(who), { reason: 'billing_unavailable' });
  assert.equal(sub(id).status, 'trialing');
  cloud.stripe.state.mode = 'up';
  await closing(who);
  assert.equal(sub(id).status, 'canceled');
  const stopped = new AbortController();
  stopped.abort();
  await assert.rejects(plans.end((await cloud.person().then(async (other) => { await other.trial(); return other; })).userId, stopped.signal));
});

test('a customer who was deleted at Stripe has no plan, and it is not taken for an outage', async () => {
  const who = await cloud.person();
  await who.trial();
  cloud.stripe.customers.delete(await who.customer());
  await lookNow(who);
  assert.equal((await who.plan()).uploads, 'no_plan');
});

/** Somebody who used their trial, with a payment that is made at once. */
const trialUsed = async (): Promise<Person> => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000), created: sub(id).created - 60 });
  await lookNow(who);
  assert.equal((await who.plan()).plan?.state, 'ended');
  return who;
};
const mine = async (who: Person) => { const customer = await who.customer(); return [...cloud.stripe.subscriptions.values()].filter((item) => item.customer === customer); };

test('a first payment that is still being processed gives no storage and keeps a second plan from starting; then it is paid', async () => {
  const who = await trialUsed();
  const { id } = cloud.stripe.pay((await who.start('month')).body.url as string, 'processing');
  await tell('customer.subscription.created', who);
  const pending = await until(who, 'pending');
  assert.deepEqual([pending.uploads, pending.storage.limitBytes, pending.offer, pending.plan?.nextCharge], ['no_plan', null, null, null]);
  assert.equal((await who.agents[0].upload(face)).status, 409);
  const pages = cloud.stripe.sessions.size;
  const second = await who.browser.request('POST', '/v1/account/plan/start', { every: 'year', trialEndsAt: null });
  assert.deepEqual([second.status, errorCode(second)], [409, 'plan_running']);
  assert.equal(cloud.stripe.sessions.size, pages, 'no second page was made');
  const [due] = await cloud.service.database.query<{ minutes: number }>('SELECT extract(epoch FROM check_at - now()) / 60 AS minutes FROM model_me.billing_customers WHERE user_id = $1', [who.userId]);
  assert.ok(Number(due?.minutes) <= 5, 'looked at again soon, in case no message comes');

  Object.assign(sub(id), { status: 'active' });
  await tell('invoice.paid', who);
  assert.deepEqual([(await until(who, 'running')).storage.limitBytes, (await mine(who)).filter((item) => item.status === 'active').length], [50_000_000_000, 1]);
});

test('a first payment that never worked: once Stripe has ended it, a new start works', async () => {
  const who = await trialUsed();
  const { id } = cloud.stripe.pay((await who.start()).body.url as string, 'processing');
  await lookNow(who);
  assert.equal((await who.plan()).plan?.state, 'pending');
  Object.assign(sub(id), { status: 'incomplete_expired', ended_at: Math.floor(Date.now() / 1_000) });
  await tell('customer.subscription.updated', who);
  await soon(() => who.plan(), ({ offer }) => offer !== null);
  const again = await who.start('year');
  assert.equal(again.status, 200);
  cloud.stripe.pay(again.body.url as string);
  await tell('customer.subscription.created', who);
  assert.equal((await until(who, 'running')).plan?.every, 'year');
});

test('a card that was refused on the page is no payment being processed: the person can start again at once, and only once', async () => {
  const who = await trialUsed();
  const first = (await who.start()).body.url as string;
  const { id } = cloud.stripe.pay(first, 'declined');
  await lookNow(who);
  const { plan, offer } = await who.plan();
  assert.deepEqual([plan?.state, offer === null], ['ended', false]);
  const second = await who.start('year');
  assert.equal(second.status, 200);
  assert.equal(sub(id).status, 'incomplete_expired');
  assert.throws(() => cloud.stripe.pay(first), /closed/);
});

test('a page at Stripe that could not be closed: no new one is made and no account is closed, until Stripe says that it is over', async () => {
  const who = await trialUsed();
  const first = (await who.start()).body.url as string;
  const pages = cloud.stripe.sessions.size;
  const isExpiry = (method: string, path: string): boolean => method === 'POST' && path.endsWith('/expire');
  for (const refuse of [
    // Refused for whatever reason, and the page is still open.
    (method: string, path: string) => (isExpiry(method, path) ? { status: 400, code: 'parameter_invalid' } : undefined),
    // Refused, and then nobody can say what became of it.
    (method: string, path: string) => (isExpiry(method, path) || (method === 'GET' && path.startsWith('/v1/checkout/')) ? { status: 404, code: 'resource_missing' } : undefined),
    (method: string, path: string) => (isExpiry(method, path) ? { status: 400 } : method === 'GET' && path.startsWith('/v1/checkout/') ? { status: 503 } : undefined),
  ]) {
    cloud.stripe.state.refuse = refuse;
    assert.equal((await who.start()).status, 503);
    assert.equal(cloud.stripe.sessions.size, pages);
    await assert.rejects(closing(who));
    // As if the hour in which a closing account starts nothing had passed.
    await cloud.service.database.query('UPDATE model_me.billing_accounts SET closing_at = NULL WHERE user_id = $1', [who.userId]);
  }
  // Refused because it was used: then the subscriptions say what there is.
  cloud.stripe.state.refuse = undefined;
  const { id } = cloud.stripe.pay(first);
  assert.equal(errorCode(await who.start()), 'plan_running');
  await closing(who);
  assert.equal(sub(id).status, 'canceled');
});

test('while Stripe cannot say what the next bill comes to, somebody who paid uploads all the same, and it is asked again soon', async () => {
  const who = await trialUsed();
  cloud.stripe.pay((await who.start()).body.url as string);
  cloud.stripe.state.refuse = (_method, path) => (path === '/v1/invoices/create_preview' ? { status: 503 } : undefined);
  await tell('invoice.paid', who);
  const paid = await until(who, 'running');
  assert.deepEqual([paid.uploads, paid.storage.limitBytes, paid.plan?.nextCharge], ['open', 50_000_000_000, null]);
  assert.equal((await who.agents[0].upload(face)).status, 201);
  const due = async (): Promise<number> => Number((await cloud.service.database.query<{ minutes: number }>('SELECT extract(epoch FROM check_at - now()) / 60 AS minutes FROM model_me.billing_customers WHERE user_id = $1', [who.userId]))[0]?.minutes);
  await soon(due, (minutes) => minutes > 2 && minutes <= 5);
  cloud.stripe.state.refuse = undefined;
  await lookNow(who);
  assert.equal((await who.plan()).plan?.nextCharge?.cents, 2_900);
  assert.ok((await due()) > 60);
});

/** Stripe's own order of things when a trial ends: the plan is active at once, and the bill is a draft for about an hour. */
const trialEnds = (id: string, bill: 'none yet' | 'draft' | 'open' | 'paid', over: object = {}): void => {
  const end = Math.floor(Date.now() / 1_000) - 60;
  const [amount_remaining, status, created] = bill === 'none yet' ? [0, 'paid' as const, end - 14 * DAY] : [bill === 'paid' ? 0 : 2_900, bill, end + 1];
  Object.assign(sub(id), { status: 'active', trial_end: end, periodStart: end, periodEnd: end + 30 * DAY, latest_invoice: { status, created, amount_remaining, currency: 'usd', next_payment_attempt: null }, ...over });
};

test('the hour after a trial: the first charge is shown as being taken, and the following month only once it is paid', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const minutes = async (): Promise<number> => Number((await cloud.service.database.query<{ minutes: number }>('SELECT extract(epoch FROM check_at - now()) / 60 AS minutes FROM model_me.billing_customers WHERE user_id = $1', [who.userId]))[0]?.minutes);
  for (const [bill, amount] of [['none yet', null], ['draft', { cents: 2_900, currency: 'usd' }], ['open', { cents: 2_900, currency: 'usd' }]] as const) {
    trialEnds(id, bill);
    await lookNow(who);
    const { plan, storage, uploads } = await who.plan();
    assert.deepEqual([plan?.state, plan?.nextCharge, plan?.beingCharged, plan?.endsAt], ['running', null, { amount }, null], bill);
    assert.deepEqual([storage.limitBytes, uploads], [50_000_000_000, 'open'], 'the plan is there already');
    assert.ok((await minutes()) <= 5, 'looked at again soon, in case no message comes');
  }
  trialEnds(id, 'paid');
  await tell('invoice.paid', who);
  const { plan } = await soon(() => who.plan(), (value) => value.plan?.nextCharge != null);
  assert.deepEqual([plan?.nextCharge, plan?.beingCharged], [{ at: at(sub(id).periodEnd), cents: 2_900, currency: 'usd' }, null]);
  assert.ok((await minutes()) > 60);
});

test('cancelled in that hour, the charge that is being taken is still shown; a charge that fails is told as failed', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  trialEnds(id, 'draft', { cancel_at_period_end: true });
  await lookNow(who);
  const { plan } = await who.plan();
  assert.deepEqual([plan?.beingCharged, plan?.nextCharge, plan?.endsAt], [{ amount: { cents: 2_900, currency: 'usd' } }, null, at(sub(id).periodEnd)]);
  const retry = Math.floor(Date.now() / 1_000) + 3 * DAY;
  trialEnds(id, 'open', { status: 'past_due', latest_invoice: { status: 'open', amount_remaining: 2_900, currency: 'usd', next_payment_attempt: retry } });
  await lookNow(who);
  const failed = (await who.plan()).plan;
  assert.deepEqual([failed?.state, failed?.beingCharged, failed?.nextCharge], ['payment_failed', null, { at: at(retry), cents: 2_900, currency: 'usd' }]);
});

test('without the tax setting Stripe is sent nothing about tax and nobody is told of any', async () => {
  const who = await cloud.person();
  assert.equal((await who.plan()).offer?.taxAdded, false);
  await who.start();
  const { fields } = [...cloud.stripe.sessions.values()].at(-1) ?? assert.fail();
  assert.deepEqual(Object.keys(fields).filter((name) => /tax|address|customer_update/.test(name)), []);
  assert.doesNotMatch(fields['custom_text[submit][message]'] ?? '', /tax/);
});

test('with the tax setting it is said before the card, Stripe asks for the address, and each charge is shown with its tax', async () => {
  const taxed = await startCloud({ STRIPE_AUTOMATIC_TAX: 'on' });
  try {
    const who = await taxed.person();
    const { offer } = await who.plan();
    assert.deepEqual([offer?.taxAdded, offer?.prices], [true, { month: 2_900, year: 27_600 }]);
    const { stripe } = taxed;

    // A price that has the tax in it, or does not say, is not the one shown.
    const { price_year01: price } = stripe.state.prices;
    assert.ok(price);
    for (const behavior of ['inclusive', 'unspecified']) {
      price.tax_behavior = behavior;
      assert.equal((await who.start('year')).status, 503, behavior);
    }
    price.tax_behavior = 'exclusive';
    assert.equal(stripe.sessions.size, 0);

    const { body } = await who.start('year');
    const { fields } = [...stripe.sessions.values()].at(-1) ?? assert.fail();
    assert.deepEqual([fields['automatic_tax[enabled]'], fields['customer_update[address]']], ['true', 'auto']);
    assert.match(fields['custom_text[submit][message]'] ?? '', /charged \$276 plus any tax, normally within a few hours/);
    const customer = stripe.customers.get(await who.customer());
    assert.equal(customer?.address, false, 'nothing is known of where the person lives');
    const made = stripe.pay(body.url as string);
    assert.equal(customer.address, true);

    const look = async () => {
      await taxed.service.database.query("UPDATE model_me.billing_customers SET asked_at = NULL WHERE user_id = $1", [who.userId]);
      return (await who.plan(true)).plan;
    };
    assert.deepEqual((await look())?.nextCharge, { at: at(made.trial_end), cents: withTax(27_600), currency: 'usd' });
    // An amount without its tax is not shown as if it were all.
    for (const status of ['failed', 'requires_location_inputs'] as const) {
      stripe.state.taxStatus = status;
      const plan = await look();
      assert.deepEqual([plan?.state, plan?.nextCharge], ['trial', null], status);
    }
    stripe.state.taxStatus = 'complete';

    const end = Math.floor(Date.now() / 1_000) - 60;
    const bill = { status: 'draft' as const, created: end, amount_remaining: 27_600, currency: 'usd', next_payment_attempt: null };
    Object.assign(made, { status: 'active', trial_end: end, periodStart: end, periodEnd: end + 365 * DAY, latest_invoice: { ...bill, tax_status: null } });
    assert.deepEqual((await look())?.beingCharged, { amount: null });
    Object.assign(made, { latest_invoice: { ...bill, amount_remaining: withTax(27_600) } });
    assert.deepEqual((await look())?.beingCharged, { amount: { cents: withTax(27_600), currency: 'usd' } });
  } finally {
    await taxed.stop();
  }
});

test('somebody who was here before plans gets the same trial, and only by starting it themselves', async () => {
  const who = await cloud.person();
  const [agent] = who.agents;
  // As if a file had been saved before there were plans. The count is the one the trigger keeps.
  await cloud.service.database.query('INSERT INTO model_me.storage_used (workspace_id, bytes) VALUES ($1, 5000000) ON CONFLICT (workspace_id) DO UPDATE SET bytes = 5000000', [agent.workspaceId]);
  const asked = cloud.stripe.requests.length;
  await plans.checkDue();
  for (const refresh of [false, true]) {
    const { plan, offer, uploads, storage } = await who.plan(refresh);
    assert.deepEqual([plan, uploads, storage.usedBytes, offer?.trial], [null, 'no_plan', 5_000_000, { days: 14, storageBytes: 2_000_000_000 }]);
    assert.ok(Date.parse(offer?.trialEndsAt ?? '') >= Date.now() + 14 * DAY * 1_000, 'counted from now, not from the day they came');
  }
  assert.equal((await agent.upload(face)).status, 409);
  assert.equal(await who.customer(), '');
  assert.equal(cloud.stripe.requests.length, asked, 'Stripe was not told of anybody');
  await who.trial();
  assert.deepEqual([(await who.plan()).plan?.state, (await who.plan()).uploads], ['trial', 'open']);
});

test('cancelled in paid time: no renewal, 50 GB to the end of the period, then uploads pause', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  trialEnds(id, 'paid', { cancel_at_period_end: true });
  await lookNow(who);
  const { plan, storage, uploads } = await who.plan();
  assert.deepEqual([plan?.state, plan?.nextCharge, plan?.beingCharged, plan?.endsAt, storage.limitBytes, uploads], ['running', null, null, at(sub(id).periodEnd), 50_000_000_000, 'open']);
  assert.equal((await who.agents[0].upload(face)).status, 201);
  Object.assign(sub(id), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  await tell('customer.subscription.deleted', who);
  const ended = await until(who, 'ended');
  assert.deepEqual([ended.uploads, ended.plan?.nextCharge, ended.storage.usedBytes], ['no_plan', null, face.length], 'nothing is erased');
});

test('closing an account in paid time ends the plan at once and asks Stripe for no refund and no last bill', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  trialEnds(id, 'paid');
  await lookNow(who);
  const asked = cloud.stripe.requests.length;
  await closing(who);
  const made = cloud.stripe.requests.slice(asked).filter(({ method, path }) => method !== 'GET' && !path.startsWith('/v1/checkout/'));
  assert.deepEqual(made, [{ method: 'DELETE', path: `/v1/subscriptions/${id}`, fields: {} }], 'Stripe prorates only when it is asked to');
  assert.deepEqual([(await who.plan()).plan?.state, (await who.plan()).uploads], ['ended', 'no_plan']);
});

/** How long until Stripe is asked about somebody again by itself, in minutes. */
const nextLook = async (who: Person): Promise<number> => Number((await cloud.service.database.query<{ minutes: number }>('SELECT extract(epoch FROM check_at - now()) / 60 AS minutes FROM model_me.billing_customers WHERE user_id = $1', [who.userId]))[0]?.minutes);
const askedLongAgo = (who: Person) => cloud.service.database.query("UPDATE model_me.billing_customers SET asked_at = now() - interval '6 seconds' WHERE user_id = $1", [who.userId]);

test('a declined card, then one that works, and every later message lost: the next look is minutes away, and coming back shows the plan', async () => {
  for (const way of ['the regular look', 'coming back'] as const) {
    const who = await trialUsed();
    const url = (await who.start()).body.url as string;
    assert.ok((await nextLook(who)) <= 5, 'from the moment the page is there');
    cloud.stripe.pay(url, 'declined');
    await tell('customer.subscription.created', who);
    await soon(() => nextLook(who), (minutes) => minutes > 2.5);
    assert.ok((await nextLook(who)) <= 5, 'the card that was declined moves nothing away');
    cloud.stripe.pay(url);
    // Within five seconds of the last reading the service says that it did not ask.
    const early = await who.plan(true);
    assert.deepEqual([early.fresh, early.plan?.state], [false, 'ended']);
    if (way === 'coming back') {
      await askedLongAgo(who);
      const back = await who.plan(true);
      assert.deepEqual([back.fresh, back.plan?.state], [true, 'running']);
    } else {
      await lookNow(who);
    }
    const { plan, uploads, fresh } = await who.plan();
    assert.deepEqual([plan?.state, uploads, fresh], ['running', 'open', false], way);
    assert.equal((await who.agents[0].upload(face)).status, 201);
    assert.ok((await nextLook(who)) > 60, 'what came of the page is known, so the daily look is back');
  }
});

test('a page that is left without paying is looked at until it is over, and then once a day', async () => {
  const who = await trialUsed();
  const page = cloud.stripe.sessions.get(((await who.start()).body.url as string).split('/').at(-1) ?? '') ?? assert.fail();
  for (let n = 0; n < 2; n += 1) {
    await lookNow(who);
    assert.ok((await nextLook(who)) > 2.5 && (await nextLook(who)) <= 5);
  }
  // Not known is not over either, and what else Stripe says still counts.
  cloud.stripe.state.refuse = (method, path) => (method === 'GET' && path.startsWith('/v1/checkout/') ? { status: 404, code: 'resource_missing' } : undefined);
  await lookNow(who);
  assert.ok((await nextLook(who)) > 2.5 && (await nextLook(who)) <= 5);
  cloud.stripe.state.refuse = undefined;
  page.status = 'expired';
  await lookNow(who);
  assert.ok((await nextLook(who)) > 60);
  const asked = cloud.stripe.requests.length;
  await lookNow(who);
  assert.ok(cloud.stripe.requests.slice(asked).every(({ path }) => !path.startsWith('/v1/checkout/')), 'a page that is over is not asked about again');
  assert.equal((await who.plan()).plan?.state, 'ended');
});

test('a look that began before the page was made does not move the next one away', async () => {
  const who = await trialUsed();
  let go: (() => void) | undefined;
  const slow = new Promise<void>((resolve) => { go = resolve; });
  let held = false;
  cloud.stripe.state.after = (path) => {
    if (path !== '/v1/subscriptions' || held) return undefined;
    held = true;
    return slow;
  };
  const older = plans.sync(await who.customer());
  await soon(() => held);
  assert.equal((await who.start()).status, 200);
  go?.();
  await older;
  assert.ok((await nextLook(who)) <= 5);
});

test('two loads directly one after the other, or at once, ask Stripe once, and only the one that did says so', async () => {
  const who = await cloud.person();
  await who.trial();
  await askedLongAgo(who);
  const reads = () => cloud.stripe.requests.filter(({ path }) => path === '/v1/subscriptions').length;
  const before = reads();
  const [first, second] = [await who.plan(true), await who.plan(true)];
  assert.deepEqual([first.fresh, second.fresh, reads() - before], [true, false, 1]);
  await askedLongAgo(who);
  const both = await Promise.all([who.plan(true), who.plan(true)]);
  assert.deepEqual([both.filter(({ fresh }) => fresh).length, reads() - before], [1, 2]);
  // Stripe did not answer: that is not taken for an answer.
  await askedLongAgo(who);
  cloud.stripe.state.mode = 'down';
  assert.equal((await who.plan(true)).fresh, false);
  const nobody = await cloud.person();
  assert.equal((await nobody.plan(true)).fresh, true, 'there is nobody to ask about');
});

test('at a renewal Stripe may still name the paid bill of the time before: the new charge is being taken, not the one after it', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  const start = Math.floor(Date.now() / 1_000) - 60;
  const paid = (created: number) => ({ status: 'paid' as const, created, amount_remaining: 0, currency: 'usd', next_payment_attempt: null });
  Object.assign(sub(id), { status: 'active', trial_end: start - 30 * DAY, periodStart: start, periodEnd: start + 30 * DAY, latest_invoice: paid(start - 30 * DAY) });
  await lookNow(who);
  const { plan } = await who.plan();
  assert.deepEqual([plan?.nextCharge, plan?.beingCharged], [null, { amount: null }]);
  // One that was given up says what was owed then, and nothing about the charge that is being taken now.
  for (const status of ['void', 'uncollectible'] as const) {
    Object.assign(sub(id), { latest_invoice: { ...paid(start - 30 * DAY), status, amount_remaining: 2_900 } });
    await lookNow(who);
    assert.deepEqual((await who.plan()).plan?.beingCharged, { amount: null }, status);
  }
  // The bill of this period, made as the period began, whichever of the two Stripe wrote down first.
  for (const created of [start - 2, start, start + 5]) {
    Object.assign(sub(id), { latest_invoice: paid(created) });
    await lookNow(who);
    assert.deepEqual([(await who.plan()).plan?.beingCharged, (await who.plan()).plan?.nextCharge?.at], [null, at(start + 30 * DAY)]);
  }
});

test('of two plans the one that gives storage counts, and it is reported', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'active' });
  const other = { ...sub(id), id: 'sub_newer', status: 'unpaid', created: sub(id).created + 60 };
  cloud.stripe.subscriptions.set(other.id, other);
  await lookNow(who);
  assert.deepEqual([(await who.plan()).plan?.state, (await who.plan()).uploads], ['running', 'open']);
  assert.match(lines.join(''), /billing\.two_plans_for_one_account/);
});

test('where Stripe does not take the direct way to cancelling, the portal opens', async () => {
  const who = await cloud.person();
  await who.trial();
  cloud.stripe.state.refuse = (_method, path, fields) => (path === '/v1/billing_portal/sessions' && fields['flow_data[type]'] ? { status: 400, code: 'made_up' } : undefined);
  const answer = await who.browser.request('POST', '/v1/account/plan/manage', { cancel: true });
  assert.deepEqual([answer.status, cloud.stripe.portals.at(-1)], [200, { customer: await who.customer(), return_url: 'https://www.model-me.test/plan?from=stripe' }]);
});

test('a paused plan is told as paused, not as an unpaid one', async () => {
  const who = await cloud.person();
  const id = await who.trial();
  Object.assign(sub(id), { status: 'paused' });
  await lookNow(who);
  const { plan, uploads, offer } = await who.plan();
  assert.deepEqual([plan?.state, plan?.nextCharge, plan?.trialEndsAt, uploads, offer], ['paused', null, null, 'no_plan', null]);
});

/** A page that somebody's process opened and never wrote down, on this customer or on theirs. */
const forgotten = async (who: Person, customer?: string): Promise<string> => {
  const { stripe } = loadConfig(cloud.service.env).cloud ?? assert.fail();
  const { url } = await createStripe(stripe).openCheckout({
    endings: 0,
    customerId: customer ?? (await who.customer()), userId: who.userId, priceId: 'price_month1', trialEnd: undefined, automaticTax: false,
    expiresAt: Math.floor(Date.now() / 1_000) + 1_900, message: 'x', successUrl: 'https://www.model-me.test/plan', cancelUrl: 'https://www.model-me.test/plan',
  });
  return url;
};
/** A second customer of the same person, as a process that ended before writing it down leaves behind. */
const secondCustomer = (who: Person): string => {
  const id = `cus_second${cloud.stripe.customers.size}`;
  cloud.stripe.customers.set(id, { id, email: who.email, account: who.userId, address: true });
  return id;
};
const openPagesOf = (...customers: string[]): number => [...cloud.stripe.sessions.values()].filter((item) => customers.includes(item.customer) && item.status === 'open').length;

test('a process that ends between opening a page and writing down its id: the next start, or the closing, closes that page', async () => {
  const who = await cloud.person();
  const first = (await who.start()).body.url as string;
  // As at the moment when the process ended: Stripe has the page, and nothing here says so.
  await cloud.service.database.query('UPDATE model_me.billing_accounts SET checkout_session_id = NULL WHERE user_id = $1', [who.userId]);
  const second = (await who.start()).body.url as string;
  assert.throws(() => cloud.stripe.pay(first), /closed/);
  await cloud.service.database.query('UPDATE model_me.billing_accounts SET checkout_session_id = NULL WHERE user_id = $1', [who.userId]);
  await closing(who);
  assert.throws(() => cloud.stripe.pay(second), /closed/);
});

test('more pages than one answer of Stripe holds: every one is closed, at a start and at a closing', async () => {
  const who = await cloud.person();
  await who.start();
  const customer = await who.customer();
  const [like] = [...cloud.stripe.sessions.values()].filter((item) => item.customer === customer);
  const many = (): void => { for (let n = 0; n < 130; n += 1) { const id = `cs_test_${cloud.stripe.sessions.size}`; cloud.stripe.sessions.set(id, { ...(like ?? assert.fail()), id, status: 'open' }); } };
  many();
  assert.equal(openPagesOf(customer), 131);
  assert.equal((await who.start()).status, 200);
  assert.equal(openPagesOf(customer), 1);
  many();
  await closing(who);
  assert.equal(openPagesOf(customer), 0);
});

test('somebody pays on a forgotten page at the very moment it is closed: that plan is found', async () => {
  const who = await cloud.person();
  await who.start();
  const paidIn = async (act: () => Promise<unknown>): Promise<string> => {
    const page = await forgotten(who);
    let made = '';
    cloud.stripe.state.before = (path) => { if (made === '' && path === `/v1/checkout/sessions/${page.split('/').at(-1)}/expire`) made = cloud.stripe.pay(page).id; };
    await act();
    cloud.stripe.state.before = undefined;
    assert.notEqual(made, '');
    return made;
  };
  const first = await paidIn(async () => { assert.equal(errorCode(await who.start()), 'plan_running'); });
  assert.equal((await who.plan()).plan?.state, 'running');
  Object.assign(sub(first), { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  const second = await paidIn(() => closing(who));
  assert.equal(sub(second).status, 'canceled');

  // Stripe says that the page was used, and its subscription does not show yet: nothing goes on as if there were none.
  const other = await cloud.person();
  await other.start();
  const page = await forgotten(other);
  const made: { sub?: ReturnType<typeof cloud.stripe.pay> } = {};
  cloud.stripe.state.before = (path) => {
    if (made.sub || !path.endsWith('/expire') || !path.includes(page.split('/').at(-1) ?? '?')) return;
    made.sub = cloud.stripe.pay(page);
    cloud.stripe.subscriptions.delete(made.sub.id);
  };
  const pages = cloud.stripe.sessions.size;
  assert.equal((await other.start()).status, 503);
  assert.equal(cloud.stripe.sessions.size, pages);
});

test('a forgotten page that cannot be closed, or a list that does not come: no new page, and the closing waits', async () => {
  const who = await cloud.person();
  await who.start();
  const page = await forgotten(who);
  const pages = cloud.stripe.sessions.size;
  for (const refuse of [
    (method: string, path: string) => (method === 'POST' && path.endsWith(`${page.split('/').at(-1)}/expire`) ? { status: 400 } : undefined),
    (method: string, path: string) => (method === 'GET' && path === '/v1/checkout/sessions' ? { status: 500 } : undefined),
    (method: string, path: string) => (method === 'GET' && path === '/v1/checkout/sessions' ? { status: 400, code: 'parameter_unknown' } : undefined),
  ]) {
    cloud.stripe.state.refuse = refuse;
    assert.equal((await who.start()).status, 503);
    assert.equal(cloud.stripe.sessions.size, pages);
    await assert.rejects(closing(who));
    await cloud.service.database.query('UPDATE model_me.billing_accounts SET closing_at = NULL WHERE user_id = $1', [who.userId]);
  }
  cloud.stripe.state.refuse = undefined;
  await closing(who);
  assert.throws(() => cloud.stripe.pay(page), /closed/);
});

test('one account with two customers at Stripe: pages and plans of both count, and both end with it', async () => {
  const who = await cloud.person();
  await who.start();
  const [first, second] = [await who.customer(), secondCustomer(who)];
  const page = await forgotten(who, second);
  assert.equal((await who.start()).status, 200);
  assert.throws(() => cloud.stripe.pay(page), /closed/);

  // A plan at the other one is this person's plan: it is shown, keeps a second from starting, and is heard of.
  const paid = cloud.stripe.pay(await forgotten(who, second));
  assert.equal(await cloud.stripe.tell(cloud.service.baseUrl, cloud.stripe.message('checkout.session.completed', second)), 200);
  await until(who, 'running');
  assert.equal(await who.customer(), second, 'the one whose plan counts');
  assert.deepEqual(await cloud.service.database.query('SELECT others FROM model_me.billing_customers WHERE user_id = $1', [who.userId]), [{ others: [first] }]);
  assert.equal(errorCode(await who.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })) ?? 'none', 'offer_changed');
  await who.browser.request('POST', '/v1/account/plan/manage', {});
  assert.equal(cloud.stripe.portals.at(-1)?.customer, second);
  assert.equal(await cloud.stripe.tell(cloud.service.baseUrl, cloud.stripe.message('invoice.paid', first)), 200, 'and the first is still known');

  const other = cloud.stripe.pay(await forgotten(who, first));
  const [left, right] = [await forgotten(who, first), await forgotten(who, second)];
  await closing(who);
  assert.deepEqual([sub(paid.id).status, sub(other.id).status], ['canceled', 'canceled']);
  for (const one of [left, right]) assert.throws(() => cloud.stripe.pay(one), /closed/);
});

test('the stand-in refuses what the pinned version of Stripe refuses', async () => {
  const ask = (path: string, fields: Record<string, string>, version = API_VERSION) =>
    fetch(`${cloud.stripe.url}${path}`, { method: 'POST', headers: { authorization: `Bearer ${STRIPE_KEYS.secretKey}`, 'stripe-version': version }, body: new URLSearchParams(fields) });
  assert.equal((await ask('/v1/customers', { email: 'a@example.test' })).status, 200);
  assert.equal((await ask('/v1/customers', { email: 'a@example.test' }, '2026-08-26.dahlia')).status, 400);
  assert.equal((await ask('/v1/customers', { mail: 'a@example.test' })).status, 400);
  const refused = await ask('/v1/checkout/sessions', { mode: 'subscription', 'payment_method_types[0]': 'card' });
  assert.deepEqual([refused.status, ((await refused.json()) as { error: { param: string } }).error.param], [400, 'payment_method_types[0]']);
  // The list of pages: https://docs.stripe.com/api/checkout/sessions/list
  const list = async (query: string): Promise<number> => (await fetch(`${cloud.stripe.url}/v1/checkout/sessions?${query}`, { headers: { authorization: `Bearer ${STRIPE_KEYS.secretKey}`, 'stripe-version': API_VERSION } })).status;
  const customer = [...cloud.stripe.customers.keys()][0] ?? assert.fail();
  assert.equal(await list(`customer=${customer}&status=open&limit=100`), 200);
  for (const query of [`customer=${customer}&status=all`, `customer=${customer}&limit=101`, 'customer=cus_nobody', `customer=${customer}&state=open`, `customer=${customer}&starting_after=cs_nothing`]) assert.equal(await list(query), 400, query);
});

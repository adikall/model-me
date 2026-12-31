import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import pg from 'pg';
import { createPlanEndings } from '../../src/account/plan-endings.ts';
import { blockAccount } from '../../src/auth/blocks.ts';
import { createPlans } from '../../src/billing/plans.ts';
import { createStripe } from '../../src/billing/stripe.ts';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { command, create, emptyTarget, serve } from '../support/backups.ts';
import type { Backups } from '../support/backups.ts';
import { AGREED, errorIn, idOf, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import { googlePerson } from '../support/fake-providers.ts';
import type { FakeSubscription } from '../support/fake-stripe.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { TestService } from '../support/library.ts';
import { mortal } from '../support/mortal.ts';
import { visitorTo } from '../support/visitor.ts';

/** Blocking an account ends its plan (decision 0031). */
let cloud: Cloud;
let service: TestService;
let place: Backups;
before(async () => {
  cloud = await startCloud(OPEN_ENV);
  ({ service } = cloud);
  place = cloud.backups ?? assert.fail('no backups');
});
afterEach(() => { Object.assign(cloud.stripe.state, { mode: 'up', before: undefined, after: undefined, refuse: undefined }); cloud.stripe.letGo(); });
after(async () => { await cloud.stop(); });

type Known = Somebody & { userId: string };
const somebody = async (): Promise<Known> => { const one = await somebodyAt(service, cloud.providers); return { ...one, userId: await idOf(service, one.email) }; };
const planOf = async ({ browser }: Pick<Somebody, 'browser'>, refresh = false): Promise<PlanAnswer> => (await browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`)).body as unknown as PlanAnswer;
const start = async (one: Pick<Somebody, 'browser'>) => one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await planOf(one)).offer?.trialEndsAt ?? null });
const pageOf = async (one: Pick<Somebody, 'browser'>): Promise<string> => { const answer = await start(one); assert.equal(answer.status, 200, JSON.stringify(answer.body)); return answer.body.url as string; };
async function customer(): Promise<Known & { plan: FakeSubscription }> {
  const one = await somebody();
  const plan = cloud.stripe.pay(await pageOf(one));
  await service.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [one.userId]);
  assert.equal((await planOf(one, true)).plan?.state, 'trial');
  return { ...one, plan };
}
/** The command itself asks Stripe at once. Here it leaves that to the service, unless a test wants it. */
const LEFT_TO_THE_SERVICE = [() => Promise.resolve()] as const;
async function admin(args: string[], env = service.env, endPlan: readonly [] | typeof LEFT_TO_THE_SERVICE = LEFT_TO_THE_SERVICE): Promise<string> {
  const lines: string[] = [];
  assert.equal(await runAccountCommand(args, env, (line) => lines.push(line), createLogger('info', () => undefined), ...endPlan), 0, lines.join('\n'));
  return lines.join('\n');
}
/** Another start on the same database, for as long as `work` takes. Answers what it logged. */
async function another(work: (logs: () => string) => Promise<unknown>, env = service.env): Promise<string> {
  const lines: string[] = [];
  const config = loadConfig(env);
  config.http.port = 0;
  const { stop } = await startRuntime(config, createLogger('info', (line) => lines.push(line)), undefined, () => Promise.resolve(new Map()));
  try { await work(() => lines.join('')); } finally { await stop(); }
  return lines.join('');
}
interface Ending { turn: string; attempts: number; done: boolean }
const endingOf = async (userId: string, of: Pick<TestService, 'database'> = service): Promise<Ending | undefined> =>
  (await of.database.query<Ending>('SELECT turn, attempts, done_at IS NOT NULL AS done FROM model_me.plan_endings WHERE user_id = $1', [userId]))[0];
const isDone = (userId: string, of?: Pick<TestService, 'database'>) => async (): Promise<boolean> => (await endingOf(userId, of))?.done === true;
const community = (): NodeJS.ProcessEnv => ({ ...Object.fromEntries(Object.entries(service.env).filter(([name]) => !/^(STRIPE|RESEND|MAIL|BILLING)_/.test(name))), MODEL_ME_EDITION: 'community' });
const signInAgain = async (one: Known, of: Pick<TestService, 'baseUrl'> = service): Promise<Known> => {
  cloud.providers.people.google = googlePerson(one.email);
  const browser = visitorTo(of, cloud.providers);
  assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
  return { ...one, browser };
};

test('blocked with a trial while Stripe is away: access ends at once, the plan as soon as Stripe answers, without a last bill or a refund', async () => {
  const one = await customer();
  cloud.stripe.state.mode = 'down';
  const said = await admin(['block', one.email, 'fraud']);
  assert.match(said, /^Blocked\.[\s\S]*Plan: NOT ended yet, because Stripe has not confirmed it\. It ends there with every payment page that is still open\. What Stripe said last: a trial until 2/);
  assert.match(said, new RegExp(`no further bill is made, and nothing is refunded[\\s\\S]*customer ${one.plan.customer} in the Stripe dashboard`));
  assert.deepEqual([(await one.browser.session()).signedIn, (await one.agent.op('library_search')).error.code], [false, 'account_blocked']);
  await another((logs) => soon(() => logs().includes('"event":"account.plan_ending_failed","reason":"billing_unavailable"')));
  assert.equal((await endingOf(one.userId))?.done, false);
  assert.match(await admin(['blocks']), new RegExp(`${one.email} {2}plan: NOT ended yet, asked for \\S+, tries: \\d`));

  cloud.stripe.state.mode = 'up';
  const from = cloud.stripe.requests.length;
  await service.database.query('UPDATE model_me.plan_endings SET next_try_at = now()');
  await another(() => soon(isDone(one.userId)));
  assert.equal(one.plan.status, 'canceled');
  assert.deepEqual(cloud.stripe.requests.slice(from).filter((item) => item.method === 'DELETE').map((item) => item.fields), [{}], 'neither a last bill nor a credit is asked for');
  assert.match(await admin(['blocks']), new RegExp(`${one.email} {2}plan: ended, confirmed by Stripe 2`));
  assert.match(await admin(['block', one.email, 'fraud']), /blocked already[^\n]*\nPlan: Stripe confirmed on /);
  assert.deepEqual(await endingOf(one.userId), { turn: '1', attempts: 2, done: true }, 'a second command asks for nothing more');

  // Let in again: the plan does not come back, and another one can be chosen, without a second trial.
  assert.match(await admin(['unblock', one.email]), /does not come back\. The person can choose one again on their plan page, without another trial\./);
  const again = await signInAgain(one);
  const { plan, offer } = await planOf(again);
  assert.deepEqual([plan?.state, offer?.trial], ['ended', null]);
  assert.equal(cloud.stripe.pay(await pageOf(again)).status, 'active');
});

test('whoever notes that a plan has ended takes the copy of the plan before the list, like whoever writes down what Stripe says', async () => {
  const one = await customer();
  await admin(['block', one.email, 'fraud']);
  const pool = new pg.Pool({ connectionString: service.appUrl, max: 2 });
  const gate = new pg.Client({ connectionString: service.database.connectionString });
  await gate.connect();
  try {
    await gate.query('BEGIN');
    await gate.query("SELECT set_config('model_me.owner_id', $1, true)", [one.userId]);
    assert.equal((await gate.query('SELECT 1 FROM model_me.billing_accounts WHERE user_id = $1 FOR UPDATE', [one.userId])).rowCount, 1);
    const looking = createPlanEndings({ pool, logger: createLogger('info', () => undefined), end: () => Promise.resolve() }).look();
    await soon(async () => (await service.database.query('SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()')).length > 0);
    // It waits for the first of the two and holds nothing of the second.
    assert.equal((await gate.query('SELECT 1 FROM model_me.plan_endings WHERE user_id = $1 FOR UPDATE NOWAIT', [one.userId])).rowCount, 1);
    await gate.query('COMMIT');
    await looking;
    assert.equal(await isDone(one.userId)(), true);
  } finally {
    await gate.end();
    await pool.end();
  }
});

test('blocked with an open payment page, also one that is being paid that very moment: the page closes, and what came of it ends', async () => {
  const [one, late] = [await somebody(), await somebody()];
  const [page, paid] = [await pageOf(one), await pageOf(late)];
  await admin(['block', one.email, 'abuse']);
  assert.match(await admin(['block', late.email, 'abuse']), /no plan, but a payment page that may still be open/);
  let made: FakeSubscription | undefined;
  cloud.stripe.state.before = (path) => { if (path.endsWith(`${paid.split('/').at(-1)}/expire`)) made ??= cloud.stripe.pay(paid); };
  await another(() => soon(async () => (await isDone(one.userId)()) && (await isDone(late.userId)())));
  assert.throws(() => cloud.stripe.pay(page), /closed/);
  assert.equal(made?.status, 'canceled');
});

test('no payment settings in the process that finds the work: it is kept as it was and reported, and the command says so', async () => {
  const one = await customer();
  assert.match(await admin(['block', one.email, 'abuse'], community()), /Plan: NOT ended\. This is not the Cloud edition[\s\S]*end it by hand: customer cus_/);
  const before = await service.database.query('SELECT * FROM model_me.plan_endings ORDER BY user_id');
  const logs = await another(() => new Promise((resolve) => { setTimeout(resolve, 400); }), community());
  assert.equal([...logs.matchAll(/"level":"error","event":"account\.plan_endings_need","reason":"end_subscription","count":1/g)].length, 1, logs);
  assert.deepEqual(await service.database.query('SELECT * FROM model_me.plan_endings ORDER BY user_id'), before);
  assert.equal(one.plan.status, 'trialing');
  await another(() => soon(isDone(one.userId)));
  assert.equal(one.plan.status, 'canceled');
  // Blocked where nothing of plans is known at all, and without a note: the first look with the settings finds them.
  const other = await customer();
  await service.database.query("INSERT INTO model_me.account_blocks (user_id, reason) VALUES ($1, 'other')", [other.userId]);
  await another(() => soon(isDone(other.userId)));
  assert.equal(other.plan.status, 'canceled');
});

test('nobody who was let in again before Stripe answered gets a second plan that is then ended by mistake', async () => {
  const one = await customer();
  await admin(['block', one.email, 'security']);
  assert.match(await admin(['unblock', one.email]), /as soon as Stripe has confirmed the end of the old one/);
  const again = await signInAgain(one);
  const early = await again.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null });
  assert.equal(errorIn(early), 'rate_limited');
  await another(() => soon(isDone(one.userId)));
  assert.equal(one.plan.status, 'canceled', 'lifting the block does not keep the plan');
  assert.equal(cloud.stripe.pay(await pageOf(again)).status, 'active');
});

test('a plan that turns up for somebody who is blocked, however it was made, ends too', async () => {
  const one = await customer();
  await admin(['block', one.email, 'abuse']);
  await another(() => soon(isDone(one.userId)));
  const made: FakeSubscription = { ...one.plan, id: 'sub_by_hand', status: 'active', ended_at: null, created: one.plan.created + 5 };
  cloud.stripe.subscriptions.set(made.id, made);
  assert.equal(await cloud.stripe.tell(service.baseUrl, cloud.stripe.message('customer.subscription.created', one.plan.customer)), 200);
  await soon(async () => (await endingOf(one.userId))?.turn === '2');
  await another(() => soon(isDone(one.userId)));
  assert.equal(made.status, 'canceled');
});

test('a block in the very moment a plan is started: whichever is first, nothing is left that could charge', async () => {
  // The block comes first: the start waits for it and is refused, with nobody asked at Stripe.
  const one = await somebody();
  const offer = (await planOf(one)).offer?.trialEndsAt ?? null;
  const gate = new pg.Client({ connectionString: service.database.connectionString });
  await gate.connect();
  // Everything of a block but its end, as it is while its last statement runs.
  const held = { query: async (sql: string, params?: unknown[]) => (sql === 'COMMIT' ? undefined : gate.query(sql, params)) } as unknown as pg.Client;
  assert.equal(await blockAccount(held, one.email, 'abuse'), 'blocked');
  const from = cloud.stripe.requests.length;
  const starting = one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: offer });
  await soon(async () => (await service.database.query("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()")).length > 0);
  await gate.query('COMMIT');
  await gate.end();
  assert.equal(errorIn(await starting), 'unauthenticated');
  assert.equal(cloud.stripe.requests.length, from);

  // The start comes first: its page is not known yet, so the ending waits for it and closes it then.
  const other = await somebody();
  let blocked = '';
  cloud.stripe.state.before = async (path) => { if (blocked === '' && path === '/v1/prices/price_month1') blocked = await admin(['block', other.email, 'abuse']); };
  const page = await pageOf(other);
  assert.match(blocked, /Plan: NOT ended yet/);
  await another(() => soon(isDone(other.userId)));
  assert.throws(() => cloud.stripe.pay(page), /closed/);
});

/** What the service puts together for this work, on another pool. */
const worker = (pool: pg.Pool) => {
  const logger = createLogger('error', () => undefined);
  const { stripe } = loadConfig(service.env).cloud ?? assert.fail('not cloud');
  const plans = createPlans({ pool, logger, stripe: createStripe(stripe), prices: stripe.prices, automaticTax: false, site: 'https://www.model-me.test' });
  return createPlanEndings({ pool, logger, end: (userId, signal, spares) => plans.end(userId, signal, spares) });
};

test('a stop before and after every single step: the block and the note are one, and the next look finishes it', { timeout: 180_000 }, async () => {
  const one = await customer();
  let points = 0;
  for (const side of ['before', 'after'] as const) {
    // The block itself, on its own connection.
    for (let at = 1; ; at += 1) {
      await service.database.query('DELETE FROM model_me.plan_endings WHERE user_id = $1', [one.userId]);
      await service.database.query('DELETE FROM model_me.account_blocks WHERE user_id = $1', [one.userId]);
      const dying = mortal(service.appUrl, at, side);
      const client = await dying.pool.connect();
      await blockAccount(client, one.email, 'abuse').catch(() => undefined);
      points = dying.count();
      dying.bury();
      await soon(async () => (await service.database.query("SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'")).length === 0);
      const [state] = await service.database.query<{ blocks: number; notes: number }>('SELECT (SELECT count(*)::int FROM model_me.account_blocks WHERE user_id = $1 AND lifted_at IS NULL) AS blocks, (SELECT count(*)::int FROM model_me.plan_endings WHERE user_id = $1) AS notes', [one.userId]);
      assert.equal(state?.blocks, state?.notes, `died ${side} point ${at}`);
      // It got to its end: there was no such point any more.
      if (points < at) break;
    }
  }
  assert.ok(points >= 7, String(points));

  let steps = 0;
  for (const side of ['before', 'after'] as const) {
    for (let at = 1; ; at += 1) {
      const where = `died ${side} point ${at}`;
      Object.assign(one.plan, { status: 'trialing', ended_at: null });
      await admin(['block', one.email, 'abuse']);
      await service.database.query('UPDATE model_me.plan_endings SET done_at = NULL, attempts = 0, next_try_at = now(), turn = turn + 1 WHERE user_id = $1', [one.userId]);
      await service.database.query('UPDATE model_me.billing_accounts SET busy_until = NULL WHERE user_id = $1', [one.userId]);
      const dying = mortal(service.appUrl, at, side);
      await worker(dying.pool).look();
      steps = dying.count();
      dying.bury();
      const done = (await endingOf(one.userId))?.done === true;
      if (done) assert.equal(one.plan.status, 'canceled', `${where}: never done before Stripe said so`);
      const pool = new pg.Pool({ connectionString: service.appUrl, max: 4 });
      await service.database.query('UPDATE model_me.plan_endings SET next_try_at = now()');
      await worker(pool).look();
      await pool.end();
      assert.deepEqual([(await endingOf(one.userId))?.done, one.plan.status], [true, 'canceled'], where);
      if (steps < at) break;
    }
  }
  assert.ok(steps >= 10, String(steps));
});

test('two processes at the same ending, one of them held between any two requests: it ends once, and nobody calls it done too early', { timeout: 60_000 }, async () => {
  const one = await customer();
  const pools = [new pg.Pool({ connectionString: service.appUrl, max: 4 }), new pg.Pool({ connectionString: service.appUrl, max: 4 })];
  const [first, second] = pools.map(worker);
  let requests = 99;
  for (let at = 1; at <= requests; at += 1) {
    Object.assign(one.plan, { status: 'trialing', ended_at: null });
    await admin(['block', one.email, 'abuse']);
    await service.database.query('UPDATE model_me.plan_endings SET done_at = NULL, next_try_at = now(), turn = turn + 1 WHERE user_id = $1', [one.userId]);
    let seen = 0;
    let inside = false;
    cloud.stripe.state.before = async () => {
      if (inside) return;
      seen += 1;
      if (seen !== at) return;
      inside = true;
      // The pause was longer than the time one has it to itself.
      await service.database.query('UPDATE model_me.plan_endings SET next_try_at = now() WHERE done_at IS NULL');
      await second?.look();
      assert.deepEqual([await isDone(one.userId)(), one.plan.status], [true, 'canceled']);
      inside = false;
    };
    await first?.look();
    cloud.stripe.state.before = undefined;
    requests = at === 1 ? Math.max(seen, 1) : Math.max(requests === 99 ? 1 : requests, seen);
    assert.deepEqual([await isDone(one.userId)(), one.plan.status], [true, 'canceled'], `held at request ${at}`);
  }
  assert.ok(requests >= 5, String(requests));
  await Promise.all(pools.map((pool) => pool.end()));
});

test('Stripe goes away in the middle, answers nonsense, or refuses to cancel: nothing counts as ended', async () => {
  const one = await customer();
  await admin(['block', one.email, 'abuse']);
  const pool = new pg.Pool({ connectionString: service.appUrl, max: 4 });
  const again = async (): Promise<void> => { await service.database.query('UPDATE model_me.plan_endings SET next_try_at = now()'); await worker(pool).look(); };
  cloud.stripe.state.refuse = (method) => (method === 'DELETE' ? { status: 400, code: 'made_up_reason' } : undefined);
  await again();
  assert.deepEqual([await isDone(one.userId)(), one.plan.status], [false, 'trialing']);
  // Says it did, and did not.
  cloud.stripe.state.refuse = (method) => (method === 'DELETE' ? { status: 404, code: 'resource_missing' } : undefined);
  await again();
  assert.equal(await isDone(one.userId)(), false);
  cloud.stripe.state.refuse = undefined;
  cloud.stripe.state.after = (path) => { if (path === `/v1/subscriptions/${one.plan.id}`) cloud.stripe.state.mode = 'garbled'; };
  await again();
  assert.deepEqual([await isDone(one.userId)(), one.plan.status], [false, 'canceled'], 'ended there, and not believed before it was read');
  Object.assign(cloud.stripe.state, { mode: 'up', after: undefined });
  await again();
  assert.equal(await isDone(one.userId)(), true);
  await pool.end();
});

test('after a restore: whoever is blocked in the backup has their plan ended again, and whoever was not is blocked anew', { timeout: 120_000 }, async () => {
  const [blocked, later, lifted] = [await customer(), await customer(), await customer()];
  await admin(['block', blocked.email, 'abuse']);
  await admin(['block', lifted.email, 'abuse']);
  await admin(['unblock', lifted.email]);
  const id = await create({ env: { ...service.env, DATABASE_URL: service.database.connectionString } }, place);
  // After the backup: the ending is done, one more is blocked, and the one who was let in chooses another plan.
  await admin(['block', later.email, 'fraud']);
  await another(() => soon(async () => (await isDone(blocked.userId)()) && (await isDone(later.userId)()) && (await isDone(lifted.userId)())));
  // Stripe counts in seconds, and the block was lifted in this one.
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const chosen = cloud.stripe.pay(await pageOf(await signInAgain(lifted)));
  // Somebody blocked has a plan again at Stripe, by whatever way.
  const made: FakeSubscription = { ...blocked.plan, id: 'sub_since', status: 'active', ended_at: null, created: blocked.plan.created + 9 };
  cloud.stripe.subscriptions.set(made.id, made);
  // And one whose page was opened before the block, whatever time Stripe gives it.
  const early: FakeSubscription = { ...lifted.plan, id: 'sub_from_before', status: 'active', ended_at: null, created: chosen.created + 3_600 };
  cloud.stripe.subscriptions.set(early.id, early);

  const into = await emptyTarget(service);
  const files = await startFakeS3();
  let back: TestService | undefined;
  try {
    const env: NodeJS.ProcessEnv = { ...service.env, ...into.env, S3_ENDPOINT: files.endpoint, BILLING_CHECK_SECONDS: '1' };
    delete env.PORT;
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    const target = { database: into.database };
    assert.deepEqual([(await endingOf(blocked.userId, target))?.done, await endingOf(later.userId, target)], [false, undefined]);
    // The operator blocks again whom the backup does not know as blocked. The guide says so.
    assert.match(await admin(['block', later.email, 'fraud'], env), /What Stripe said last: not known, because this database was restored/);
    // The plan of this one goes on as if they had never been blocked: at Stripe, too.
    Object.assign(later.plan, { status: 'active', ended_at: null });
    back = await serve(into, env);
    const running = back;
    await soon(async () => (await isDone(blocked.userId, running)()) && (await isDone(later.userId, running)()) && (await isDone(lifted.userId, running)()), Boolean, 20_000);
    assert.deepEqual([made.status, later.plan.status, early.status, chosen.status], ['canceled', 'canceled', 'canceled', 'active'], 'only what was chosen after the block was lifted stays');
  } finally {
    if (back) await back.stop(); else await into.close();
    await files.close();
  }
});

test('blocked and then closed by the operator’s own way: an ending does not stand in the way of a closing', async () => {
  const one = await customer();
  await admin(['block', one.email, 'abuse']);
  await admin(['unblock', one.email]);
  const again = await signInAgain(one);
  assert.deepEqual((await press(again.browser, (await shownTo(again.browser)).seen)).body, { finished: true });
  assert.equal(one.plan.status, 'canceled');
  assert.equal(await endingOf(one.userId), undefined);
});

test('a page from before the block that is paid only after it was lifted, or by a Stripe whose clock is ahead: it ends like everything else', async () => {
  for (const [what, ahead] of [['paid later', 0], ['another clock', 2]] as const) {
    const one = await somebody();
    const page = await pageOf(one);
    await admin(['block', one.email, 'abuse']);
    const during = ahead > 0 ? cloud.stripe.pay(page) : undefined;
    if (during) during.created += ahead;
    await admin(['unblock', one.email]);
    // Stripe counts in seconds, and the block was lifted in this one.
    if (!during) await new Promise((resolve) => setTimeout(resolve, 1_100));
    const paid = during ?? cloud.stripe.pay(page);
    const pool = new pg.Pool({ connectionString: service.appUrl, max: 4 });
    await worker(pool).look();
    await pool.end();
    assert.deepEqual([paid.status, (await endingOf(one.userId))?.done], ['canceled', true], what);
    // Only after that somebody who was let in again can choose a plan, and it stays.
    const again = await signInAgain(one);
    assert.equal(cloud.stripe.pay(await pageOf(again)).status, 'active');
  }
});

test('the command ends the plan itself and says so; where Stripe does not answer, the service does it by itself', async () => {
  const one = await customer();
  assert.match(await admin(['block', one.email, 'abuse'], service.env, []), /Plan: Stripe confirmed on /);
  assert.deepEqual([one.plan.status, (await endingOf(one.userId))?.done], ['canceled', true]);
  const other = await customer();
  cloud.stripe.state.mode = 'down';
  assert.match(await admin(['block', other.email, 'abuse'], service.env, []), /Plan: NOT ended yet, because Stripe has not confirmed it\./);
  cloud.stripe.state.mode = 'up';
  assert.equal((await endingOf(other.userId))?.done, false);
  await service.database.query('UPDATE model_me.plan_endings SET next_try_at = now()');
  await another(() => soon(isDone(other.userId)));
  assert.equal(other.plan.status, 'canceled');
});

test('the command once more asks Stripe at once, however short a time ago it was away', async () => {
  const one = await customer();
  cloud.stripe.state.mode = 'down';
  assert.match(await admin(['block', one.email, 'abuse'], service.env, []), /Plan: NOT ended yet, because Stripe has not confirmed it\./);
  cloud.stripe.state.mode = 'up';
  assert.match(await admin(['block', one.email, 'abuse'], service.env, []), /blocked already[^]*Plan: Stripe confirmed on /);
  assert.deepEqual([one.plan.status, (await endingOf(one.userId))?.done], ['canceled', true]);
});

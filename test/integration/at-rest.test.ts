import assert from 'node:assert/strict';
import { subscribe, unsubscribe } from 'node:diagnostics_channel';
import { rename } from 'node:fs/promises';
import http from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { TimerOptions } from 'node:timers';
import { after, before, mock, test } from 'node:test';
import timers from 'node:timers/promises';
import pg from 'pg';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define } from '../support/asking.ts';
import { readerOf } from '../support/backups.ts';
import type { Backups } from '../support/backups.ts';
import { idOf, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import type { FakeSubscription } from '../support/fake-stripe.ts';
import type { TestService } from '../support/library.ts';

/**
 * What a service asks its database while nobody uses it (decision 0033). Hours pass by moving the timers and the clock that measures
 * how long ago something was, which stand still in between; the database and everything else is real, so whatever is asked is asked and counted.
 */
let cloud: Cloud;
let service: TestService;
let place: Backups;
let reader: string;
before(async () => {
  cloud = await startCloud({ ...OPEN_ENV, DELETE_AFTER_PLAN: 'on' });
  ({ service } = cloud);
  place = cloud.backups ?? assert.fail('no backups');
  reader = await readerOf(service.database);
});
after(async () => { await cloud.stop(); });

type Env = NodeJS.ProcessEnv;
const without = (env: Env, ...prefixes: string[]): Env => Object.fromEntries(Object.entries(env).filter(([name]) => !prefixes.some((prefix) => name.startsWith(prefix))));
/** The settings of the installations there are today: sign-in for whoever is invited, and nothing of what the launch adds. */
const today = (): Env => without(service.env, 'PORT', 'STRIPE_', 'RESEND_', 'MAIL_', 'BILLING_', 'BACKUP_', 'DELETE_AFTER_PLAN', 'SIGN_UP', 'ACCOUNT_PAGE', 'TERMS_', 'PRIVACY_', 'SUPPORT_', 'MODEL_ME_EDITION');
const withBackups = (): Env => ({ ...without(service.env, 'PORT', 'STRIPE_', 'RESEND_', 'MAIL_', 'BILLING_', 'DELETE_AFTER_PLAN', 'MODEL_ME_EDITION'), BACKUP_EVERY_HOURS: '24', BACKUP_DATABASE_URL: reader });
const inCloud = (): Env => ({ ...without(service.env, 'PORT', 'BILLING_'), BACKUP_EVERY_HOURS: '24', BACKUP_DATABASE_URL: reader });

interface Resting {
  /** Lets this many minutes pass, one by one, with whoever watches the service asking whether it is ready in each. Answers in which of them the database was asked. */
  pass: (minutes: number) => Promise<number[]>;
  get: (path: string, cookie?: string) => Promise<number>;
  /** Waits for the end of something that goes on by itself. No minute passes meanwhile. */
  until: (what: string, isSo: () => Promise<boolean>) => Promise<void>;
  /** How many statements there were so far. */
  asked: () => number;
  logs: () => string;
}
const MEASURED = 'measured';
/** A service of its own on this database, whose hours pass as fast as `pass` lets them. */
async function resting(env: Env, work: (service: Resting) => Promise<void>): Promise<void> {
  const real = performance.now.bind(performance);
  const from = real();
  let ahead = 0;
  let minute = 0;
  let asked = 0;
  let open = 0;
  let minutes = new Set<number>();
  const mine = new WeakSet<object>();
  const { connect, query } = pg.Client.prototype as unknown as Record<'connect' | 'query', (this: object, ...args: unknown[]) => unknown>;
  const { setTimeout: pause } = timers;
  mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  mock.method(performance, 'now', () => from + ahead);
  // Only what this service asks. The one the tests came to is in the same process, and has its own looks at the real time.
  const own = new URL(env.APP_DATABASE_URL ?? '');
  own.searchParams.set('application_name', MEASURED);
  const ended = (): void => { open -= 1; };
  mock.method(pg.Client.prototype, 'connect', function connected(this: pg.Client, ...args: unknown[]) {
    if (this.user === 'model_me_backup' || (this as unknown as { connectionParameters: { application_name?: string } }).connectionParameters.application_name === MEASURED) mine.add(this);
    open += 1;
    const [told] = args;
    // The pool wants to be told, everybody else waits for the answer.
    if (typeof told === 'function') return connect.call(this, (...result: unknown[]) => { ended(); (told as (...result: unknown[]) => void)(...result); });
    const answer = connect.apply(this, args) as Promise<unknown>;
    answer.then(ended, ended);
    return answer;
  });
  mock.method(pg.Client.prototype, 'query', function counted(this: pg.Client, ...args: unknown[]) {
    if (!mine.has(this)) return query.apply(this, args);
    asked += 1;
    minutes.add(minute);
    const answer = query.apply(this, args);
    if (answer instanceof Promise) {
      open += 1;
      answer.then(ended, ended);
    }
    return answer;
  });
  const lines: string[] = [];
  // Questions to Stripe and to the stores, from the first byte to the last.
  const requests = new Set<unknown>();
  const started = (message: unknown): void => { requests.add((message as { request: unknown }).request); };
  const finished = (message: unknown): void => { requests.delete((message as { request: unknown }).request); };
  const channels = [['http.client.request.start', started], ['http.client.response.finish', finished], ['http.client.request.error', finished], ['undici:request:create', started], ['undici:request:trailers', finished], ['undici:request:error', finished]] as const;
  for (const [name, told] of channels) subscribe(name, told);
  // Pauses before another try, for short. A twentieth of them is enough here.
  mock.method(timers, 'setTimeout', (ms?: number, ...rest: [unknown?, TimerOptions?]) => {
    open += 1;
    const answer = pause((ms ?? 0) / 20, ...rest);
    answer.then(ended, ended);
    return answer;
  });
  syncBuiltinESMExports();
  /** A minute that passes in the middle of something would end it: every limit is a timer. */
  const busy = (): boolean => open > 0 || requests.size > 0 || process.getActiveResourcesInfo().some((what) => what.startsWith('FSReq'));
  const turn = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
  const moment = async (): Promise<void> => { for (const end = real() + 20; real() < end;) await turn(); };
  /** Until whatever began has ended, and nothing more begins for a moment. */
  const settle = async (): Promise<void> => {
    let quiet = real();
    let last = asked;
    // On a busy machine that moment can be over before anybody had a turn.
    for (let turns = 0; turns < 25 || real() - quiet < 25; turns += 1) {
      await turn();
      if (busy() || asked !== last) { quiet = real(); last = asked; turns = 0; }
    }
  };
  let runtime: Awaited<ReturnType<typeof startRuntime>> | undefined;
  try {
    const config = loadConfig({ ...env, APP_DATABASE_URL: own.toString() });
    config.http.port = 0;
    runtime = await startRuntime(config, createLogger('info', (line) => lines.push(line)), undefined, () => Promise.resolve(new Map()));
    const { port } = runtime;
    const get = (path: string, cookie = ''): Promise<number> => new Promise((resolve, reject) => {
      http.get({ host: '127.0.0.1', port, path, agent: false, headers: { cookie } }, (response) => { response.resume().on('end', () => { resolve(response.statusCode ?? 0); }); }).on('error', reject);
    });
    await settle();
    await work({
      // With whatever a visit still does once it has its answer.
      get: async (path, cookie) => {
        const status = await get(path, cookie);
        await settle();
        return status;
      },
      until: async (what, isSo) => {
        const end = real() + 60_000;
        while (!(await isSo())) {
          assert.ok(real() < end, `never: ${what}`);
          await moment();
        }
        await settle();
      },
      asked: () => asked,
      logs: () => lines.join(''),
      pass: async (count) => {
        minutes = new Set();
        for (let n = 0; n < count; n += 1) {
          minute = n;
          // Second by second, and not while something is under way: it began in this minute, and its limits would be over with it.
          for (let second = 0; second < 60; second += 1) {
            const before = asked;
            ahead += 1_000;
            mock.timers.tick(1_000);
            await turn();
            if (busy() || asked !== before) await settle();
          }
          assert.equal(await get('/readyz'), 200);
          await settle();
        }
        return [...minutes];
      },
    });
  } finally {
    if (runtime) {
      // Its own patience with whoever does not end is a timer as well.
      const patience = { over: false };
      void runtime.stop().finally(() => { patience.over = true; });
      while (!patience.over) { await moment(); mock.timers.tick(1_000); }
    }
    for (const [name, told] of channels) unsubscribe(name, told);
    // In this order: the pause that was taken away here is one that the timers had taken away before.
    mock.restoreAll();
    mock.timers.reset();
    syncBuiltinESMExports();
  }
}

type Known = Somebody & { userId: string };
const somebody = async (): Promise<Known> => { const one = await somebodyAt(service, cloud.providers); return { ...one, userId: await idOf(service, one.email) }; };
const planOf = async ({ browser }: Pick<Somebody, 'browser'>): Promise<PlanAnswer> => (await browser.request('GET', '/v1/account/plan?refresh=true')).body as unknown as PlanAnswer;
async function customer(): Promise<Known & { plan: FakeSubscription }> {
  const one = await somebody();
  const answer = await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await planOf(one)).offer?.trialEndsAt ?? null });
  assert.equal(answer.status, 200);
  const plan = cloud.stripe.pay(answer.body.url as string);
  await service.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [one.userId]);
  assert.equal((await planOf(one)).plan?.state, 'trial');
  return { ...one, plan };
}
/** Everything that is written down for later is this much nearer. */
const nearer = async (minutes: number): Promise<void> => {
  for (const [table, column] of [['billing_customers', 'check_at'], ['plan_endings', 'next_try_at'], ['file_countdowns', 'held_until'], ['countdown_mails', 'next_try_at'], ['storage_notices', 'next_try_at'], ['closings', 'next_try_at'], ['closings', 'held_until']] as const) {
    if ((await service.database.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'model_me' AND table_name = $1 AND column_name = $2", [table, column])).length === 1) await service.database.query(`UPDATE model_me.${table} SET ${column} = ${column} - $1 * interval '1 minute'`, [minutes]);
  }
};

test('whatever has a known time wakes the service at that time, in Cloud', { timeout: 60_000 }, async () => {
  const one = await customer();
  await service.database.query("UPDATE model_me.billing_customers SET check_at = now() + interval '1 day'");
  await service.database.query("UPDATE model_me.billing_customers SET check_at = now() + interval '25 minutes' WHERE user_id = $1", [one.userId]);
  await resting(inCloud(), async (running) => {
    await running.pass(5);
    await nearer(5);
    assert.deepEqual(await running.pass(18), []);
    await nearer(20);
    Object.assign(one.plan, { status: 'active' });
    const minutes = await running.pass(5);
    assert.ok(minutes.length > 0);
    await running.until('Stripe was asked, and no message said so', async () => (await service.database.query("SELECT 1 FROM model_me.billing_customers WHERE user_id = $1 AND check_at > now() + interval '1 hour'", [one.userId])).length === 1);
  });
});

test('what another process wrote down, such as a block, is found a minute after somebody used the service, and within the hour where nobody does', { timeout: 60_000 }, async () => {
  for (const isUsed of [true, false]) {
    const one = await customer();
    await resting(inCloud(), async (running) => {
      await running.pass(5);
      await service.database.query("INSERT INTO model_me.account_blocks (user_id, reason) VALUES ($1, 'other')", [one.userId]);
      await service.database.query('INSERT INTO model_me.plan_endings (user_id) VALUES ($1)', [one.userId]);
      if (isUsed) {
        assert.equal(one.plan.status, 'trialing');
        assert.equal(await running.get('/v1/account/session', one.browser.cookie()), 200);
        await running.pass(1);
      } else {
        await running.pass(20);
        assert.equal(one.plan.status, 'trialing', 'nobody woke it');
        await running.pass(40);
      }
      // Not only ended at Stripe: written down as well, or whoever starts next goes on with it.
      await running.until('the end of the plan', async () => (await service.database.query('SELECT 1 FROM model_me.plan_endings WHERE user_id = $1 AND done_at IS NOT NULL', [one.userId])).length === 1);
      assert.equal(one.plan.status, 'canceled', String(isUsed));
    });
  }
});

test('one visit is followed by one look a minute later, also where the last look was a moment ago, and starting is no visit', { timeout: 60_000 }, async () => {
  const one = await customer();
  await service.database.query("UPDATE model_me.billing_customers SET check_at = now() + interval '1 day'");
  await resting(inCloud(), async (running) => {
    // The start asks, and whether the service is ready is asked of the database for a minute after that.
    assert.deepEqual((await running.pass(20)).filter((minute) => minute > 1), []);
    await running.pass(42);
    for (const wait of [0, 1, 3, 4]) {
      // After the look every hour, or after the one before.
      await running.pass(wait);
      assert.equal(await running.get('/v1/account/session', one.browser.cookie()), 200);
      const minutes = await running.pass(wait === 4 ? 40 : 3);
      assert.ok(minutes.includes(0), 'the look a minute later');
      assert.deepEqual(minutes.filter((minute) => minute > 1), [], `${wait}: and nothing after it`);
    }
  });
});

test('what was begun and could not be finished is tried again as quickly as ever, also after a restart, and then it is quiet again', { timeout: 120_000 }, async () => {
  const one = await somebody();
  await rename(place.root, `${place.root}.away`);
  try {
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
    await service.database.query("INSERT INTO model_me.removal_outbox (removal_id, workspace_id, record_ids, media_ids, whole_workspace) VALUES ('rmv_at_rest', $1, ARRAY['ref_at_rest'], ARRAY[]::text[], false)", [one.workspaceId]);
    await resting(inCloud(), async (running) => {
      const minutes = await running.pass(7);
      assert.deepEqual(minutes, [0, 1, 2, 3, 4, 5, 6], 'what the removal log has to have every minute');
      assert.ok([...running.logs().matchAll(/"event":"account\.closing_failed"/g)].length >= 2, 'the closing every five');
    });
  } finally {
    await rename(`${place.root}.away`, place.root);
  }
  // The next start does it, as soon as it is due.
  await nearer(10);
  await resting(inCloud(), async (running) => {
    await running.until('closed', async () => (await idOf(service, one.email)) === '');
    await running.until('in the removal log', async () => (await service.database.query('SELECT 1 FROM model_me.removal_outbox WHERE logged_at IS NULL')).length === 0);
    await running.pass(6);
    assert.deepEqual(await running.pass(40), []);
  });
});

/** The last one, because it takes longest. The service the tests came to looks at the real time, a minute after it read a plan, and might do what the others say nobody does. */
test('with nothing waiting the database is asked about once an hour, for the settings of today, for Community with backups and for Cloud, however often somebody asks whether the service is ready', { timeout: 120_000 }, async (t) => {
  const one = await customer();
  const over = await customer();
  await define(over.agent, 'Kept for a while');
  Object.assign(over.plan, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
  await service.database.query('UPDATE model_me.billing_customers SET check_at = now(), asked_at = NULL WHERE user_id = $1', [over.userId]);
  assert.equal((await planOf(over)).plan?.state, 'ended');
  assert.equal((await service.database.query('SELECT 1 FROM model_me.file_countdowns WHERE user_id = $1', [over.userId])).length, 1);
  assert.ok(one.userId);
  for (const [what, env] of [['today', today()], ['Community with backups', withBackups()], ['Cloud', inCloud()]] as const) {
    await resting(env, async (service) => {
      // The start, the first backup, and what the start leaves behind.
      await service.pass(10);
      const before = service.asked();
      const minutes = await service.pass(300);
      const count = service.asked() - before;
      /** Times at which it was woken: minutes in a row are one. */
      const times = minutes.filter((minute) => !minutes.includes(minute - 1));
      assert.ok(times.length >= 4 && times.length <= 5, `${what}: ${times.join(' ')}`);
      assert.ok(minutes.length <= 2 * times.length, `${what}: ${minutes.join(' ')}`);
      for (const [n, time] of times.entries()) if (n > 0) assert.ok(time - (times[n - 1] ?? 0) >= 58, `${what}: ${minutes.join(' ')}`);
      assert.doesNotMatch(service.logs(), /"level":"error"/, what);
      t.diagnostic(`at rest, ${what}: ${count} statements in five hours, in ${minutes.length} of 300 minutes`);
    });
  }
});

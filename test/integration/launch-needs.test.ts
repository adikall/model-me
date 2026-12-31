import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { after, afterEach, before, test } from 'node:test';
import { createClosings } from '../../src/account/close.ts';
import { rememberLog } from '../../src/backup/outbox.ts';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { startRuntime } from '../../src/runtime.ts';
import { approvalIn, define, ok, opened, pressed, save } from '../support/asking.ts';
import type { Waiting } from '../support/asking.ts';
import { backupFolder, command, create, emptyTarget, logOf, moveTo, serve } from '../support/backups.ts';
import type { Backups } from '../support/backups.ts';
import { AGREED, errorIn, idOf, mentions, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import { googlePerson } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { FakeS3 } from '../support/fake-s3.ts';
import { agentWithKey, startTestService } from '../support/library.ts';
import type { Browser, TestService } from '../support/library.ts';
import { visitorTo } from '../support/visitor.ts';

/**
 * A closing knows from the press on what it needs, and whoever goes on with it with other settings erases nothing. And after
 * a restore no page at Stripe is left that nobody here knows of (decisions 0026, 0027 and 0028).
 */
let cloud: Cloud;
let place: Backups;
let providers: FakeProviders;
before(async () => {
  cloud = await startCloud(OPEN_ENV);
  place = cloud.backups ?? assert.fail('no backups');
  ({ providers } = cloud);
});
afterEach(() => { Object.assign(cloud.stripe.state, { mode: 'up', before: undefined, after: undefined, refuse: undefined }); });
after(async () => { await cloud.stop(); });

const without = (env: NodeJS.ProcessEnv, ...prefixes: string[]): NodeJS.ProcessEnv => Object.fromEntries(Object.entries(env).filter(([name]) => !prefixes.some((prefix) => name.startsWith(prefix))));
/** Another start on the same database with these settings, for as long as `work` takes. Answers what it logged. */
async function another(env: NodeJS.ProcessEnv, work: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const config = loadConfig(env);
  config.http.port = 0;
  const { stop } = await startRuntime(config, createLogger('info', (line) => lines.push(line)), undefined, () => Promise.resolve(new Map()));
  try { await work(); } finally { await stop(); }
  return lines.join('');
}
const needsIn = (logs: string): string[] => [...logs.matchAll(/"level":"error","event":"account\.closing_needs","reason":"(\w+)"/g)].map(([, reason]) => reason ?? '');
/** Lets one go until it has said what it lacks, and looks that nothing was erased by it. */
async function waits(of: TestService, env: NodeJS.ProcessEnv, marks: string[], needs: string[]): Promise<void> {
  const state = async (): Promise<string[]> => [...(await mentions(of.database, marks)), ...(await of.database.query<{ all: string }>('SELECT (c.*)::text AS all FROM model_me.closings c ORDER BY id')).map((row) => row.all)];
  const before = await state();
  assert.ok(before.length > 0);
  assert.deepEqual(needsIn(await another(env, () => new Promise((resolve) => { setTimeout(resolve, 400); }))), needs);
  assert.deepEqual(await state(), before, 'nothing is erased, and the closing is as it was');
}
const count = async (of: Pick<TestService, 'database'>, sql: string, params: unknown[] = []): Promise<number> => (await of.database.query(sql, params)).length;
const isGone = (of: Pick<TestService, 'database'>, userId: string) => async (): Promise<boolean> => (await count(of, 'SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [userId])) === 0;
const asBrowser = ({ browser }: Pick<Somebody, 'browser'>): Browser => Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => browser.request(method, path, body), { cookie: browser.cookie });
const entries = async (into: Backups, of: TestService, ...ids: string[]): Promise<number> => [...(await logOf(into, of).readAll()).values()].filter((entry) => ids.includes(entry.workspaceId)).length;
const away = async <T>(of: Backups, work: () => Promise<T>): Promise<T> => {
  await rename(of.root, `${of.root}.away`);
  try { return await work(); } finally { await rename(`${of.root}.away`, of.root); }
};
const filled = async (one: Pick<Somebody, 'agent'>, name: string): Promise<string> => {
  const { characterId } = await define(one.agent, name);
  return (await save(one.agent, 'face.jpg', { characters: [{ characterId, role: 'primary_identity' }] })).referenceId;
};
const ownerEnv = (of: TestService): Pick<TestService, 'env'> => ({ env: { ...of.env, DATABASE_URL: of.database.connectionString } });
/** Restores this backup into an empty database, and answers which of these are in it. */
async function broughtBack(of: TestService, into: Backups, id: string, marks: string[]): Promise<string[]> {
  const target = await emptyTarget(of);
  const files = await startFakeS3();
  try {
    const answer = await command(['restore', id], { ...without(of.env, 'S3_', 'MEDIA_STORE'), ...target.env, ...into.env });
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    return await mentions(target.database, marks);
  } finally {
    await target.close();
    await files.close();
  }
}
const admin = async (env: NodeJS.ProcessEnv, ...args: string[]): Promise<[number, string]> => {
  const lines: string[] = [];
  return [await runAccountCommand(args, env, (line) => lines.push(line), createLogger('info', () => undefined)), lines.join('\n')];
};
type Known = Somebody & { userId: string };
const somebody = async (): Promise<Known> => { const one = await somebodyAt(cloud.service, cloud.providers); return { ...one, userId: await idOf(cloud.service, one.email) }; };
const planOf = async ({ browser }: Pick<Somebody, 'browser'>, refresh = false): Promise<PlanAnswer> => (await browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`)).body as unknown as PlanAnswer;
const start = async (one: Pick<Somebody, 'browser'>) => one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await planOf(one)).offer?.trialEndsAt ?? null });
const pageOf = async (one: Pick<Somebody, 'browser'>): Promise<string> => { const answer = await start(one); assert.equal(answer.status, 200, JSON.stringify(answer.body)); return answer.body.url as string; };
/** A trial that runs, and that this service has heard of. */
const trialOf = async (one: Known) => {
  const made = cloud.stripe.pay(await pageOf(one));
  await cloud.service.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [one.userId]);
  assert.equal((await planOf(one, true)).plan?.state, 'trial');
  return made;
};
const closeIt = async (one: Somebody, finished: boolean): Promise<void> => { assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished }); };

test('Cloud, begun with a plan and a removal log: a process without backups, and one as Community, erase nothing; one with everything goes on', { timeout: 60_000 }, async () => {
  const { service, stripe } = cloud;
  const one = await somebody();
  const runs = await trialOf(one);
  const marks = [one.userId, one.email, one.workspaceId, await filled(one, 'Quendolin Needed')];
  const backup = await create(ownerEnv(service), place);
  // First the place of the backups is away. The plan ends, and nothing is erased.
  await away(place, () => closeIt(one, false));
  assert.equal(runs.status, 'canceled');
  // Cloud starts without backups when nobody can close an account there.
  const noBackups: NodeJS.ProcessEnv = { ...without(service.env, 'BACKUP_', 'SIGN_UP'), ACCOUNT_PAGE: 'off' };
  await waits(service, noBackups, marks, ['removal_log']);
  assert.match((await admin(service.env, 'closings'))[1], /account {4}rmv_\w+ {2}needs: end_subscription, removal_log/);

  // Then Stripe is away.
  const other = await somebody();
  const goesOn = await trialOf(other);
  stripe.state.mode = 'down';
  await closeIt(other, false);
  stripe.state.mode = 'up';
  const community: NodeJS.ProcessEnv = { ...without(service.env, 'BACKUP_', 'STRIPE_', 'RESEND_', 'MAIL_', 'BILLING_'), MODEL_ME_EDITION: 'community' };
  await waits(service, community, [...marks, other.userId, other.email], ['end_subscription', 'removal_log']);
  await waits(service, { ...community, ...place.env }, [other.userId], ['end_subscription']);
  assert.equal(goesOn.status, 'trialing');

  await another(service.env, () => soon(async () => (await isGone(service, one.userId)()) && (await isGone(service, other.userId)())));
  assert.equal(goesOn.status, 'canceled');
  assert.deepEqual(await mentions(service.database, [...marks, other.userId]), []);
  assert.equal(await entries(place, service, one.userId), 2);
  assert.deepEqual(await broughtBack(service, place, backup, marks), []);
});

test('Community with backups that were switched off: closings, a workspace by itself and single deletions wait, and go on once the settings are back', { timeout: 60_000 }, async () => {
  const mine = await backupFolder();
  const service = await startTestService({ ...OPEN_ENV, ...mine.env });
  const plain = without(service.env, 'BACKUP_');
  try {
    const [one, two, three] = [await somebodyAt(service, providers), await somebodyAt(service, providers), await somebodyAt(service, providers)];
    const [mark, , single] = [await filled(one, 'Orla Waits'), await filled(two, 'Whole Place'), await filled(three, 'Single File')];
    const userId = await idOf(service, one.email);
    const backup = await create(ownerEnv(service), mine);
    const { approvalUrl } = await ok<Waiting>(three.agent, 'library_remove', { references: [{ referenceId: single, expectedVersion: 1 }], mutationKey: 'needs-1-0123456789' });
    await away(mine, async () => {
      await closeIt(one, false);
      assert.deepEqual((await press(two.browser, (await shownTo(two.browser, two.workspaceId)).seen, two.workspaceId)).body, { finished: false });
      assert.equal(errorIn(await pressed(asBrowser(three), approvalUrl)), 'removal_not_logged');
    });
    const marks = [mark, one.email, userId, one.workspaceId, two.workspaceId];
    await waits(service, plain, [...marks, single], ['removal_log']);
    assert.deepEqual((await admin(service.env, 'closings'))[1].split('\n').map((line) => line.replace(/^\S+ {2}(\w+) +\S+/, '$1')).sort(), ['account  needs: removal_log', 'workspace  needs: removal_log', 'workspace  needs: removal_log']);

    // Whoever asks while it runs without the settings is not told that anything is finished, also of what is pressed only now.
    const four = await somebodyAt(service, providers);
    const pressedLater = await filled(four, 'Pressed Later');
    const later = await ok<Waiting>(four.agent, 'library_remove', { references: [{ referenceId: pressedLater, expectedVersion: 1 }], mutationKey: 'needs-2-0123456789' });
    const five = await somebodyAt(service, providers);
    const fiveId = await idOf(service, five.email);
    const logs = await another({ ...plain, PORT: service.env.PORT }, async () => {
      const lacking = await serveBeside(plain);
      try {
        const at = ({ browser }: Somebody): Browser => (async (method, path, body) => {
          const response = await fetch(`${lacking.url}${path}`, { method, headers: { origin: OPEN_ENV.BROWSER_ORIGINS, cookie: browser.cookie(), 'content-type': 'application/json' }, body: JSON.stringify(body ?? {}) });
          return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
        }) as Browser;
        assert.equal(errorIn(await opened(at(three), approvalUrl)), 'removal_not_logged');
        assert.equal(errorIn(await at(three)('POST', '/v1/account/approval/answer', { approval: approvalIn(approvalUrl), delete: true, seen: '0'.repeat(64) })), 'removal_not_logged');
        assert.equal(errorIn(await pressed(at(four), later.approvalUrl)), 'removal_not_logged');
        const asked = await agentWithKey(lacking.url, four.agent.key, four.agent.agentId, four.workspaceId).op('library_remove', { references: [{ referenceId: pressedLater, expectedVersion: 1 }], mutationKey: 'needs-2-0123456789' });
        assert.equal(asked.error.code, 'removal_not_logged');
        const { seen } = (await at(five)('POST', '/v1/account/closing', {})).body;
        assert.deepEqual((await at(five)('POST', '/v1/account/closing/answer', { seen })).body, { finished: false });
        assert.equal(await isGone(service, fiveId)(), false);
      } finally {
        await lacking.stop();
      }
    });
    assert.match(logs, /"level":"error","event":"removals\.not_logged","reason":"removal_log_not_set"/);

    await another(service.env, () => soon(async () => (await isGone(service, userId)()) && (await isGone(service, fiveId)()) && (await count(service, 'SELECT 1 FROM model_me.closings UNION ALL SELECT 1 FROM model_me.removal_outbox WHERE logged_at IS NULL')) === 0));
    assert.deepEqual((await opened(asBrowser(three), approvalUrl)).body, { deleted: true });
    assert.deepEqual(await mentions(service.database, marks), []);
    assert.deepEqual(await broughtBack(service, mine, backup, [...marks, single]), []);
  } finally {
    await service.stop();
    await mine.close();
  }
});
/** The same service on an address of its own, with other settings. */
async function serveBeside(env: NodeJS.ProcessEnv): Promise<{ url: string; stop: () => Promise<void> }> {
  const config = loadConfig(env);
  config.http.port = 0;
  const { port, stop } = await startRuntime(config, createLogger('error', () => undefined), undefined, () => Promise.resolve(new Map()));
  return { url: `http://127.0.0.1:${port}`, stop };
}

test('a closing that comes back with a restore needs the log, also when no log was begun at its press', async () => {
  const mine = await backupFolder();
  const held = { steps: [{ name: 'made_up_step', run: () => Promise.reject(new Error('away')) }] };
  const service = await startTestService(OPEN_ENV, undefined, undefined, undefined, held);
  const target = await emptyTarget(service);
  let back: TestService | undefined;
  try {
    const one = await somebodyAt(service, providers);
    const userId = await idOf(service, one.email);
    const alone = await somebodyAt(service, providers);
    await filled(one, 'Before Any Backup');
    await closeIt(one, false);
    assert.deepEqual(await service.database.query('SELECT needs_log, needs_steps FROM model_me.closings WHERE workspace_id IS NULL'), [{ needs_log: false, needs_steps: ['made_up_step'] }]);
    const id = await create(ownerEnv(service), mine);
    assert.equal((await command(['restore', id], { ...target.env, ...mine.env })).code, 0);
    assert.deepEqual(await target.database.query('SELECT DISTINCT needs_log FROM model_me.closings'), [{ needs_log: true }]);
    const files = { ...OPEN_ENV, APP_DATABASE_URL: target.env.APP_DATABASE_URL, AUTH_SECRET: service.env.AUTH_SECRET, MEDIA_ROOT: target.mediaRoot };
    await waits({ ...service, database: target.database }, files, [userId, one.workspaceId], ['made_up_step', 'removal_log']);
    // Also what is pressed only now, in a service that has no settings for the log.
    back = await serve(target, OPEN_ENV);
    providers.people.google = googlePerson(alone.email);
    const browser = visitorTo(back, providers);
    assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
    await closeIt({ ...alone, browser }, false);
    assert.equal(await isGone(back, await idOf(back, alone.email))(), false);
  } finally {
    if (back) await back.stop(); else await target.close();
    await service.stop();
    await mine.close();
  }
});

test('a log that is begun while a process without one is erasing: it stops before the next piece', async () => {
  const mine = await backupFolder();
  const service = await startTestService(OPEN_ENV);
  const pool = createPool(loadConfig(service.env).database, createLogger('error', () => undefined));
  try {
    const one = await somebodyAt(service, providers);
    await filled(one, 'Halfway Begun');
    const userId = await idOf(service, one.email);
    const lines: string[] = [];
    const local = createLocalMediaStore(service.mediaRoot);
    const closings = createClosings({ pool, logger: createLogger('info', (line) => lines.push(line)), store: { remove: async (...args) => { await local.remove(...args); await rememberLog(pool); } } });
    assert.equal(await closings.begin(userId, (await closings.show(userId))?.seen ?? ''), 'begun');
    assert.equal(await closings.finish(userId), false);
    assert.equal(await count(service, 'SELECT 1 FROM model_me.workspaces WHERE id = $1', [one.workspaceId]), 1);
    assert.match(lines.join(''), /"event":"account\.closing_failed","reason":"removal_log_not_set"/);
    assert.equal(await closings.finish(userId), false);
    assert.deepEqual(needsIn(lines.join('')), ['removal_log']);
    // With the settings it goes on.
    await moveTo(mine, service);
    await another({ ...service.env, ...mine.env }, () => soon(isGone(service, userId)));
    assert.equal(await entries(mine, service, userId), 2);
  } finally {
    await pool.end();
    await service.stop();
    await mine.close();
  }
});

test('giving up on purpose: the command says what is lost, does nothing until it is told to, and refuses where the settings are there', { timeout: 60_000 }, async () => {
  const mine = await backupFolder();
  const service = await startTestService({ ...OPEN_ENV, ...mine.env });
  const plain = without(service.env, 'BACKUP_');
  try {
    const [one, two] = [await somebodyAt(service, providers), await somebodyAt(service, providers)];
    const [userId, single] = [await idOf(service, one.email), await filled(two, 'Single Again')];
    await filled(one, 'Given Up');
    // As if this person had come from the Cloud edition. Then a press in Community needs the end of their plan as well.
    await service.database.query("INSERT INTO model_me.billing_customers (customer_id, user_id, others) VALUES ('cus_left', $1, '{cus_other}')", [userId]);
    const { approvalUrl } = await ok<Waiting>(two.agent, 'library_remove', { references: [{ referenceId: single, expectedVersion: 1 }], mutationKey: 'give-up-1-0123456789' });
    await away(mine, async () => { await closeIt(one, false); await pressed(asBrowser(two), approvalUrl); });
    await waits(service, plain, [userId], ['end_subscription', 'removal_log']);

    const state = () => service.database.query('SELECT needs_steps, needs_log FROM model_me.closings ORDER BY id');
    const before = await state();
    const refused = await admin(service.env, 'close-without', 'backups', 'confirm');
    assert.deepEqual([refused[0], /Backups are set up here/.test(refused[1])], [1, true]);
    assert.equal((await admin({ ...plain, MODEL_ME_EDITION: 'cloud' }, 'close-without', 'plans', 'confirm'))[0], 1);
    for (const wrong of [['close-without'], ['close-without', 'everything'], ['close-without', 'plans', 'yes']]) assert.equal((await admin(plain, ...wrong))[0], 1);
    const plans = await admin(plain, 'close-without', 'plans');
    assert.match(plans[1], /cus_left, cus_other[\s\S]*goes on being charged[\s\S]*Nothing was changed/);
    const backups = await admin(plain, 'close-without', 'backups');
    assert.match(backups[1], /removal log: 2\. .* wait for one: 1\.[\s\S]*brings back[\s\S]*Nothing was changed/);
    assert.deepEqual(await state(), before);

    assert.match((await admin(plain, 'close-without', 'backups', 'confirm'))[1], /^Done\./m);
    await waits(service, plain, [userId], ['end_subscription']);
    assert.deepEqual((await opened(asBrowser(two), approvalUrl)).body, { deleted: true });
    assert.match((await admin(plain, 'close-without', 'plans', 'confirm'))[1], /^Done\./m);
    await another(plain, () => soon(isGone(service, userId)));
    assert.match((await admin(plain, 'closings'))[1], /Nothing is being deleted/);
  } finally {
    await service.stop();
    await mine.close();
  }
});

test('pages opened after the backup: after the restore each is closed before anything is said, so nobody has two plans and no closed account gets one', { timeout: 90_000 }, async () => {
  const { service: old, stripe } = cloud;
  const [fresh, leaves, known, paid] = [await somebody(), await somebody(), await somebody(), await somebody()];
  // This one was at Stripe before, and their page from then is written down and still open.
  const written = await pageOf(known);
  const id = await create(ownerEnv(old), place);
  const pages = [await pageOf(fresh), await pageOf(leaves), await pageOf(known), await pageOf(paid)];
  const [page1 = '', page2 = '', page3 = '', page4 = ''] = pages;
  // And one of them has a second customer there, with a page of its own.
  stripe.customers.set('cus_twice', { id: 'cus_twice', email: fresh.email, account: fresh.userId, address: true });
  const [like] = stripe.sessions.values();
  stripe.sessions.set('cs_test_twice', { ...(like ?? assert.fail()), id: 'cs_test_twice', customer: 'cus_twice', status: 'open' });

  const into = await emptyTarget(old);
  const files: FakeS3 = await startFakeS3();
  const env: NodeJS.ProcessEnv = { ...old.env, ...into.env, S3_ENDPOINT: files.endpoint };
  delete env.PORT;
  let again: TestService | undefined;
  try {
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    // Stripe answers everything but closes no page: then nothing is known yet.
    stripe.state.refuse = (method, path) => (method === 'POST' && path.endsWith('/expire') ? { status: 400 } : undefined);
    const back = again = await serve(into, { ...env, BILLING_CHECK_SECONDS: '1' });
    const signedIn = async (one: Known): Promise<Known> => {
      cloud.providers.people.google = googlePerson(one.email);
      const browser = visitorTo(back, cloud.providers);
      assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
      return { ...one, browser };
    };
    const [fresh2, leaves2, known2, paid2] = [await signedIn(fresh), await signedIn(leaves), await signedIn(known), await signedIn(paid)];
    for (const one of [fresh2, leaves2, known2]) {
      assert.equal(errorIn(await one.browser.request('GET', '/v1/account/plan?refresh=true')), 'service_unavailable');
      assert.equal(errorIn(await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })), 'service_unavailable');
      assert.equal(errorIn(await one.browser.request('POST', '/v1/account/closing', {})), 'service_unavailable');
    }
    // Somebody pays on theirs while it is being closed.
    const lateId = page4.split('/').at(-1) ?? '';
    let made = '';
    stripe.state.before = (path) => { if (made === '' && path === `/v1/checkout/sessions/${lateId}/expire`) made = stripe.pay(page4).id; };
    stripe.state.refuse = undefined;
    await back.database.query('UPDATE model_me.billing_customers SET check_at = now()');
    const mine = [fresh, leaves, known, paid].map((one) => one.userId);
    await soon(async () => (await back.database.query('SELECT 1 FROM model_me.billing_accounts WHERE restored_at IS NOT NULL AND user_id = ANY ($1)', [mine])).length, (left) => left === 0, 20_000);
    for (const page of [written, page1, page2, page3, page4, 'x/cs_test_twice']) assert.throws(() => stripe.pay(page), /closed/, page);
    assert.notEqual(made, '');
    assert.equal((await planOf(paid2)).plan?.state, 'trial', 'and what came of it is there');

    // A new page is the only one, and what is paid there the only plan.
    for (const one of [fresh2, known2]) {
      stripe.pay(await pageOf(one));
      const theirs = [...stripe.customers.values()].filter((item) => item.account === one.userId).map((item) => item.id);
      assert.equal([...stripe.subscriptions.values()].filter((item) => theirs.includes(item.customer)).length, 1);
    }
    await closeIt(leaves2, true);
    assert.equal(await isGone(back, leaves.userId)(), true);
    const left = [...stripe.customers.values()].filter((item) => item.account === leaves.userId).map((item) => item.id);
    assert.deepEqual([...stripe.sessions.values()].filter((item) => left.includes(item.customer) && item.status === 'open'), []);
  } finally {
    if (again) await again.stop(); else await into.close();
    await files.close();
  }
});

test('a backup of the Cloud edition, restored where nothing ends a plan: whoever was not looked up at Stripe since waits with their closing, also when the backup knows of no customer', { timeout: 120_000 }, async () => {
  // In one of them somebody else is at Stripe, in the other nobody ever was.
  await trialOf(await somebody());
  for (const what of ['with a customer', 'without any']) {
    const of = what === 'without any' ? await startCloud(OPEN_ENV) : cloud;
    try {
      const one = await somebodyAt(of.service, of.providers);
      const userId = await idOf(of.service, one.email);
      const backups = of.backups ?? assert.fail('no backups');
      const id = await create(ownerEnv(of.service), backups);
      const plan = of.stripe.pay(await pageOf(one));
      const into = await emptyTarget(of.service);
      const files = await startFakeS3();
      let running: TestService | undefined;
      try {
        const env: NodeJS.ProcessEnv = { ...of.service.env, ...into.env, S3_ENDPOINT: files.endpoint };
        delete env.PORT;
        const answer = await command(['restore', id], env);
        assert.equal(answer.code, 0, answer.printed + answer.logs);
        const community: NodeJS.ProcessEnv = { ...without(env, 'STRIPE_', 'RESEND_', 'MAIL_', 'BILLING_'), MODEL_ME_EDITION: 'community' };
        running = await serve(into, community);
        of.providers.people.google = googlePerson(one.email);
        const browser = visitorTo(running, of.providers);
        assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
        await closeIt({ ...one, browser }, false);
        assert.deepEqual([await isGone(running, userId)(), plan.status], [false, 'trialing'], what);
        assert.match((await admin(running.env, 'closings'))[1], /needs: end_subscription, removal_log/, what);
        // One with the settings goes on with it.
        await another(env, () => soon(isGone({ database: into.database }, userId), Boolean, 15_000));
        assert.equal(plan.status, 'canceled', what);
      } finally {
        if (running) await running.stop(); else await into.close();
        await files.close();
      }
    } finally {
      if (of !== cloud) await of.stop();
    }
  }
});

test('a backup of an ordinary Community installation asks for nothing of the kind: a closing after the restore is finished at once', { timeout: 60_000 }, async () => {
  const mine = await backupFolder();
  const service = await startTestService({ ...OPEN_ENV, ...mine.env });
  const into = await emptyTarget(service);
  let back: TestService | undefined;
  try {
    const one = await somebodyAt(service, providers);
    const id = await create(ownerEnv(service), mine);
    const answer = await command(['restore', id], { ...into.env, ...mine.env });
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    back = await serve(into, { ...OPEN_ENV, ...mine.env });
    providers.people.google = googlePerson(one.email);
    const browser = visitorTo(back, providers);
    assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
    await closeIt({ ...one, browser }, true);
  } finally {
    if (back) await back.stop(); else await into.close();
    await service.stop();
    await mine.close();
  }
});

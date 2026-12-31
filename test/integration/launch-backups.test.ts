import assert from 'node:assert/strict';
import { rename } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { createBackup } from '../../src/backup/create.ts';
import type { Created } from '../../src/backup/create.ts';
import { finishedBackups, takenAtOf } from '../../src/backup/manifest.ts';
import { openStore } from '../../src/backup/place.ts';
import { joined } from '../../src/backup/removal-log.ts';
import type { Removal } from '../../src/backup/removal-log.ts';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, ok, pressed, save } from '../support/asking.ts';
import type { Waiting } from '../support/asking.ts';
import { backdated, backupFolder, command, create, emptyTarget, logOf, readerOf, serve } from '../support/backups.ts';
import type { Backups, Target } from '../support/backups.ts';
import { AGREED, errorIn, idOf, mentions, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import { googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { FakeS3 } from '../support/fake-s3.ts';
import { agentWithKey, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { callbackOf, visitorTo } from '../support/visitor.ts';

/** Where backups and the removal log meet open sign-up, plans and closing (decisions 0026, 0027 and 0028). */
const DAY = 86_400_000;
let providers: FakeProviders;
let s3: FakeS3;
let backups: Backups;
let service: TestService;
let reader: string;
/** A step of somebody else that comes before anything is erased, as the end of a subscription is. */
let step: 'answers' | 'is away' = 'answers';
const steps = [{ name: 'subscription', run: () => (step === 'answers' ? Promise.resolve() : Promise.reject(new Error('away'))) }];
const bucket = (of: FakeS3) => ({ MEDIA_STORE: 's3', S3_ENDPOINT: of.endpoint, S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' });
before(async () => {
  [providers, s3, backups] = [await startFakeProviders(), await startFakeS3(), await backupFolder()];
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService({ ...OPEN_ENV, ...backups.env, ...bucket(s3) }, undefined, undefined, undefined, { steps });
  // The clock of the database, which a test can set back. Every new connection finds these functions before PostgreSQL's own.
  await service.database.query(`CREATE SCHEMA clock; CREATE TABLE clock.back (by interval NOT NULL); INSERT INTO clock.back VALUES ('0');
    CREATE FUNCTION clock.now() RETURNS timestamptz LANGUAGE sql STABLE AS 'SELECT pg_catalog.now() - by FROM clock.back';
    CREATE FUNCTION clock.clock_timestamp() RETURNS timestamptz LANGUAGE sql VOLATILE AS 'SELECT pg_catalog.clock_timestamp() - by FROM clock.back';
    GRANT USAGE ON SCHEMA clock TO PUBLIC; GRANT SELECT ON clock.back TO PUBLIC;
    DO $$ BEGIN EXECUTE format('ALTER DATABASE %I SET search_path = clock, pg_catalog, public', current_database()); END $$`);
  reader = await readerOf(service.database);
});
after(async () => {
  await service.stop();
  await s3.close();
  await providers.close();
  await backups.close();
});

const store = () => openStore(loadConfig(service.env).media.store as Extract<ReturnType<typeof loadConfig>['media']['store'], { kind: 's3' }>);
const backUp = (now = new Date(), more: Partial<Parameters<typeof createBackup>[0]> = {}): Promise<Created> =>
  createBackup({ vault: backups.vault, connection: { connectionString: reader }, connectionTimeoutMs: 5_000, store: store(), keepDays: 28, now: () => now, ...more });
/** This many days ago, by the clock of the database, until `work` is done. */
async function daysAgo<T>(days: number, work: (now: Date) => Promise<T>): Promise<T> {
  await service.database.query('UPDATE clock.back SET by = $1', [`${days} days`]);
  try { return await work(new Date(Date.now() - days * DAY)); } finally { await service.database.query("UPDATE clock.back SET by = '0'"); }
}
/** Another start of the service, which goes on with whatever was begun, for as long as `work` takes. */
async function another<T>(of: TestService, work: () => Promise<T>, beforeClosing: Parameters<typeof startRuntime>[5] = { steps }): Promise<T> {
  const config = loadConfig(of.env);
  config.http.port = 0;
  const { stop } = await startRuntime(config, createLogger('info', (line) => of.logs.push(line)), undefined, undefined, undefined, beforeClosing);
  try { return await work(); } finally { await stop(); }
}
const asBrowser = ({ browser }: Pick<Somebody, 'browser'>): Browser => Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => browser.request(method, path, body), { cookie: browser.cookie });
const count = async (of: Pick<TestService, 'database'>, sql: string, params: unknown[] = []): Promise<number> => (await of.database.query(sql, params)).length;
const isGone = (of: TestService, userId: string) => async (): Promise<boolean> => (await count(of, 'SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [userId])) === 0;
const entriesOf = async (into: Backups, of: TestService, ...ids: string[]): Promise<Removal[]> =>
  [...(await logOf(into, of).readAll()).values()].filter((entry) => ids.includes(entry.workspaceId)).sort((a, b) => a.at.getTime() - b.at.getTime());
const filled = async (one: Pick<Somebody, 'agent'>, name: string): Promise<{ characterId: string; referenceId: string }> => {
  const { characterId } = await define(one.agent, name);
  const { referenceId } = await save(one.agent, 'face.jpg', { characters: [{ characterId, role: 'primary_identity' }] });
  return { characterId, referenceId };
};
const EVERYTHING = ['model_me_auth."user"', 'model_me_auth.session', 'model_me.workspaces', 'model_me.agents', 'model_me.agent_keys', 'model_me.characters', 'model_me.refs', 'model_me.media'];
/** The small copies are left out: they are made on their own time. */
const contents = async (of: TestService): Promise<number[]> => { const all: number[] = []; for (const table of EVERYTHING) all.push(await count(of, `SELECT 1 FROM ${table}`)); return [...all, [...s3.objects.keys()].filter((key) => !/\.(?:tiny|small|large)$/.test(key)).length]; };

test('a closing that is held up for days, with backups all the while: whichever of them is restored later, nothing of the person comes back', { timeout: 180_000 }, async (t) => {
  const one = await somebodyAt(service, providers);
  const other = await somebodyAt(service, providers);
  const theirs = await filled(one, 'Quendolin Held');
  const stays = await filled(other, 'Bystander');
  const second = (await one.browser.request('POST', '/v1/workspaces', { name: 'Second place' })).body.workspaceId as string;
  const userId = await idOf(service, one.email);
  const marks = [one.email, userId, one.workspaceId, second, theirs.characterId, theirs.referenceId, 'quendolin'];
  const at = async (day: number, work?: (now: Date) => Promise<unknown>): Promise<void> => { await daysAgo(day, async (now) => { await work?.(now); await backdated(backups, await backUp(now)); }); };

  await at(50);
  step = 'is away';
  await at(48, async () => { assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false }); });
  assert.deepEqual(await entriesOf(backups, service, userId, one.workspaceId, second), [], 'nothing is erased, so nothing is written down as erased');
  for (const day of [46, 43, 40, 37]) await at(day);
  assert.equal(await count(service, 'SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId]), 1);

  // The step answers, and now the storage of the files does not.
  step = 'answers';
  s3.fail((method) => method === 'DELETE');
  await at(34, () => another(service, () => soon(async () => (await count(service, 'SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId])) === 0)));
  await at(31, () => another(service, () => new Promise((resolve) => { setTimeout(resolve, 300); })));
  const [begun, ...more] = await entriesOf(backups, service, userId);
  assert.deepEqual([more.length, Math.round((Date.now() - (begun?.at.getTime() ?? 0)) / DAY)], [0, 34], 'the time of the first erasing, not that of the press');
  assert.equal((await entriesOf(backups, service, one.workspaceId)).length, 1, 'and trying again writes nothing new');

  s3.recover();
  await at(28, () => another(service, () => soon(isGone(service, userId))));
  assert.deepEqual(await mentions(service.database, marks), []);
  assert.deepEqual([...s3.objects.keys()].filter((key) => key.includes(one.workspaceId)), []);
  for (const id of [userId, one.workspaceId, second]) {
    const said = await entriesOf(backups, service, id);
    // The second one had no files, so nothing held it up any longer.
    if (id !== second) assert.equal(Math.round((Date.now() - (said.at(-1)?.at.getTime() ?? 0)) / DAY), 28, 'once more with the time of the last erasing');
    assert.equal(joined(said).length, 1, 'one removal');
  }

  // Backups go on, the old ones go, and with them the entries that no backup needs.
  let restored = 0;
  for (let day = 25; day >= 1; day -= 3) {
    await at(day);
    const [oldest = ''] = await finishedBackups(backups.vault);
    const age = Math.round((Date.now() - (takenAtOf(oldest)?.getTime() ?? 0)) / DAY);
    if (day > 13) continue;
    const into = await emptyTarget(service);
    try {
      const answer = await command(['restore', oldest], { ...into.env, ...backups.env });
      assert.equal(answer.code, 0, answer.printed);
      assert.deepEqual(await mentions(into.database, marks), [], `the oldest one that is left is ${age} days old`);
      assert.equal(await count(into, 'SELECT 1 FROM model_me.refs WHERE id = $1', [stays.referenceId]), 1);
      if (age > 28) restored += 1;
    } finally {
      await into.close();
    }
  }
  t.diagnostic(`${restored} of the restored backups were made while the closing was held up`);
  assert.ok(restored >= 2, String(restored));
});

test('while the place of the backups is away a closing waits: nothing is erased, it says so, and it goes on by itself', async () => {
  const one = await somebodyAt(service, providers);
  await filled(one, 'Waiting');
  const userId = await idOf(service, one.email);
  const before = await contents(service);
  const { seen } = await shownTo(one.browser);
  await rename(backups.root, `${backups.root}.away`);
  try {
    assert.deepEqual((await press(one.browser, seen)).body, { finished: false });
    await another(service, () => new Promise((resolve) => { setTimeout(resolve, 300); }));
    assert.deepEqual([await count(service, 'SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId]), await count(service, 'SELECT 1 FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])], [1, 1]);
    // Only the way in is shut, and that is no erasing: the person's sessions ended with the press.
    const now = await contents(service);
    assert.deepEqual([now[0], ...now.slice(2)], [before[0], ...before.slice(2)]);
  } finally {
    await rename(`${backups.root}.away`, backups.root);
  }
  await another(service, () => soon(isGone(service, userId)));
  const said = await entriesOf(backups, service, userId, one.workspaceId);
  assert.deepEqual(said.map((entry) => [entry.workspaceId === userId, entry.wholeWorkspace]), [[true, true], [false, true], [false, true], [true, true]]);
  assert.deepEqual(await mentions(service.database, [userId, one.workspaceId, one.email]), []);
});

test('the place goes away in the middle: the workspace and the person stay until the log has the last entry as well', async () => {
  const one = await somebodyAt(service, providers);
  await filled(one, 'Halfway');
  const userId = await idOf(service, one.email);
  s3.fail((method) => method === 'DELETE');
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
  s3.recover();
  await rename(backups.root, `${backups.root}.away`);
  try {
    await another(service, () => soon(async () => (await count(service, 'SELECT 1 FROM model_me.media_cleanup WHERE workspace_id = $1', [one.workspaceId])) === 0));
    assert.deepEqual([await count(service, 'SELECT 1 FROM model_me.workspaces WHERE id = $1', [one.workspaceId]), await isGone(service, userId)()], [1, false]);
  } finally {
    await rename(`${backups.root}.away`, backups.root);
  }
  await another(service, () => soon(isGone(service, userId)));
});

test('a deletion that waits for the log, and then its whole workspace: nothing stays in the outbox', async () => {
  const one = await somebodyAt(service, providers);
  const { referenceId } = await filled(one, 'Single');
  const asked = await ok<Waiting>(one.agent, 'library_remove', { references: [{ referenceId, expectedVersion: 1 }], mutationKey: one.agent.nextKey() });
  await rename(backups.root, `${backups.root}.away`);
  try {
    await pressed(asBrowser(one), asked.approvalUrl);
    assert.equal(await count(service, 'SELECT 1 FROM model_me.removal_outbox WHERE workspace_id = $1 AND logged_at IS NULL', [one.workspaceId]), 1);
  } finally {
    await rename(`${backups.root}.away`, backups.root);
  }
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: true });
  assert.equal(await count(service, 'SELECT 1 FROM model_me.removal_outbox WHERE workspace_id = $1', [one.workspaceId]), 0);
});

test('a service that is stopped right after its start reports nothing about the removal log or a closing', async () => {
  service.logs.length = 0;
  for (let round = 0; round < 5; round += 1) await another(service, () => Promise.resolve());
  await new Promise((resolve) => { setTimeout(resolve, 200); });
  assert.deepEqual(service.logs.filter((line) => /"event":"(?:removals|account)\./.test(line)), []);
});

test('deletions, closings, uploads and a backup side by side: nobody waits for the backup, no two wait for each other, and nothing is miscounted', { timeout: 120_000 }, async () => {
  const people: Somebody[] = [];
  while (people.length < 6) people.push(await somebodyAt(service, providers));
  const [quiet = assert.fail()] = people;
  const kept = await filled(quiet, 'Quiet');
  const things = await Promise.all(people.slice(1).map((one, index) => filled(one, `Busy ${index}`)));
  const seen = await Promise.all(people.slice(4).map(async (one) => (await shownTo(one.browser)).seen));
  service.logs.length = 0;
  let inside = (): void => undefined;
  const begun = new Promise<void>((resolve) => { inside = resolve; });
  let letGo = (): void => undefined;
  const held = new Promise<void>((resolve) => { letGo = resolve; });
  // The backup stands still in the transaction that reads the database, as with a large library.
  const slow = { ...backups.vault, put: async (...args: Parameters<Backups['vault']['put']>) => { if (args[0].startsWith('database/')) { inside(); await held; } return backups.vault.put(...args); } };
  const backup = backUp(new Date(), { vault: slow });
  await begun;
  const from = Date.now();
  await Promise.all([
    ...people.slice(1, 4).flatMap((one, index) => [
      save(one.agent, 'side.png'),
      save(one.agent, 'voice.wav'),
      (async () => { const { approvalUrl } = await ok<Waiting>(one.agent, 'library_remove', { references: [{ referenceId: things[index]?.referenceId, expectedVersion: 1 }], mutationKey: one.agent.nextKey() }); await pressed(asBrowser(one), approvalUrl); })(),
    ]),
    ...people.slice(4).map(async (one, index) => { assert.deepEqual((await press(one.browser, seen[index] ?? '')).body, { finished: true }); }),
    another(service, () => new Promise((resolve) => { setTimeout(resolve, 500); })),
  ]);
  assert.ok(Date.now() - from < 20_000);
  const waiting = await service.database.query("SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING (pid) WHERE NOT l.granted AND a.datname = current_database()");
  assert.deepEqual(waiting, []);
  letGo();
  const made = await backup;
  assert.equal(made.thinningFailed, undefined);
  assert.deepEqual(service.logs.filter((line) => /40P01|55P03|removals\.(?:not_logged|drain_failed)|closing_failed|"level":"error"/.test(line)), []);
  assert.deepEqual(await count(service, 'SELECT 1 FROM model_me.removal_outbox WHERE logged_at IS NULL'), 0);
  assert.deepEqual(await miscounted(service), []);

  // What went while the backup was made is not in what it brings back.
  const into = await emptyTarget(service);
  try {
    assert.equal((await command(['restore', made.manifest.backupId], { ...into.env, ...backups.env })).code, 0);
    const closed = people.slice(4).map((one) => one.email);
    assert.deepEqual(await mentions(into.database, [...closed, ...things.slice(0, 3).map((item) => item.referenceId), ...people.slice(4).map((one) => one.workspaceId)]), []);
    assert.equal(await count(into, 'SELECT 1 FROM model_me.refs WHERE id = $1', [kept.referenceId]), 1);
    assert.deepEqual(await miscounted(into), []);
  } finally {
    await into.close();
  }
});
const miscounted = (of: Pick<TestService, 'database'>): Promise<unknown[]> => of.database.query(
  `SELECT w.id, u.bytes AS counted, f.bytes AS stored FROM model_me.workspaces w LEFT JOIN model_me.storage_used u ON u.workspace_id = w.id
     LEFT JOIN (SELECT workspace_id, sum(size_bytes) AS bytes FROM model_me.media WHERE status = 'ready' GROUP BY 1) f ON f.workspace_id = w.id WHERE coalesce(u.bytes, 0) <> coalesce(f.bytes, 0)`,
);

test('the managed service after a restore: blocks stand, closings go on, storage is right, and nothing is said of a plan before Stripe was read', { timeout: 180_000 }, async () => {
  const cloud: Cloud = await startCloud(OPEN_ENV);
  const { service: old, stripe } = cloud;
  const place = cloud.backups ?? assert.fail('no backups');
  const into: Target = await emptyTarget(old);
  const files = await startFakeS3();
  let again: TestService | undefined;
  const planOf = async (one: Pick<Somebody, 'browser'>, refresh = false) => (await one.browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`));
  const shown = async (one: Pick<Somebody, 'browser'>, refresh = false): Promise<PlanAnswer> => (await planOf(one, refresh)).body as unknown as PlanAnswer;
  const start = async (one: Somebody) => one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await shown(one)).offer?.trialEndsAt ?? null });
  const customer = async (): Promise<Somebody & { userId: string }> => { const one = await somebodyAt(old, cloud.providers); return { ...one, userId: await idOf(old, one.email) }; };
  const trial = async (one: Somebody & { userId: string }) => {
    const made = stripe.pay((await start(one)).body.url as string);
    await old.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [one.userId]);
    assert.equal((await shown(one, true)).plan?.state, 'trial');
    return made;
  };
  try {
    const [blocked, closing, running, late, never, cancelled] = [await customer(), await customer(), await customer(), await customer(), await customer(), await customer()];
    const runs = await trial(running);
    const ended = await trial(cancelled);
    await trial(closing);
    await filled(running, 'Stored');
    await save(running.agent, 'side.png');
    await filled(closing, 'Leaves');
    Object.assign(ended, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
    const admin = async (args: string[], env: NodeJS.ProcessEnv): Promise<string[]> => { const lines: string[] = []; assert.equal(await runAccountCommand(args, env, (line) => lines.push(line), createLogger('info', () => undefined)), 0); return lines; };
    // Two rows, so that the number of the next one matters.
    for (const args of [['block', never.email, 'abuse'], ['unblock', never.email], ['block', blocked.email, 'abuse']]) assert.ok((await admin(args, old.env)).length > 0, args.join());
    const blocks = await old.database.query('SELECT id, user_id, lifted_at IS NULL AS stands FROM model_me.account_blocks ORDER BY id');
    assert.equal(blocks.length, 2);
    await old.database.query(`INSERT INTO model_me.storage_notices (id, user_id, limit_bytes, percent, used_bytes, mail) VALUES (repeat('a', 32), $1, 2000000000, 80, 1, 'sent'), (repeat('b', 32), $1, 2000000000, 95, 1, 'waiting')`, [running.userId]);
    // Stripe is away, so this closing is under way when the backup is made.
    stripe.state.mode = 'down';
    assert.deepEqual((await press(closing.browser, (await shownTo(closing.browser)).seen)).body, { finished: false });
    stripe.state.mode = 'up';
    // Of an upload that is arriving, and of a message of Stripe, nothing is in the backup.
    await old.database.query("INSERT INTO model_me.storage_reserved VALUES ($1, 'med_x', 5, now() + interval '1 day')", [running.workspaceId]);
    assert.equal(await stripe.tell(old.baseUrl, stripe.message('customer.subscription.updated', runs.customer)), 200);

    const id = await create({ env: { ...old.env, DATABASE_URL: old.database.connectionString } }, place);

    // After the backup: a trial becomes a paid plan, and somebody starts and cancels their one trial.
    Object.assign(runs, { status: 'active', trial_end: Math.floor(Date.now() / 1_000) - 10 });
    const lateTrial = await trial(late);
    Object.assign(lateTrial, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
    const consent = await old.database.query('SELECT "id", "agreedTo", "agreedAt", "firstWorkspaceAt" FROM model_me_auth."user" ORDER BY 1');

    const env: NodeJS.ProcessEnv = { ...old.env, ...into.env, ...bucket(files) };
    delete env.PORT;
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    assert.deepEqual(await into.database.query('SELECT "id", "agreedTo", "agreedAt", "firstWorkspaceAt" FROM model_me_auth."user" ORDER BY 1'), consent, 'what everybody agreed to, and when');
    assert.deepEqual(await into.database.query('SELECT id, user_id, lifted_at IS NULL AS stands FROM model_me.account_blocks ORDER BY id'), blocks);
    for (const table of ['storage_reserved', 'billing_events']) assert.deepEqual(await into.database.query(`SELECT 1 FROM model_me.${table}`), [], table);
    assert.deepEqual(await miscounted(into), []);
    assert.ok((await into.database.query('SELECT 1 FROM model_me.storage_used WHERE bytes > 0')).length > 0);
    // The limit of the paid plan is nearly reached: they may have been told already.
    await into.database.query('UPDATE model_me.storage_used SET bytes = 41000000000 WHERE workspace_id = $1', [running.workspaceId]);

    stripe.state.mode = 'down';
    stripe.mails.length = 0;
    const paused = await serve(into, { ...env, BILLING_CHECK_SECONDS: '1' });
    again = paused;
    const signedIn = async (one: Somebody): Promise<Somebody> => {
      cloud.providers.people.google = googlePerson(one.email);
      const browser = visitorTo(paused, cloud.providers);
      assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
      return { ...one, browser };
    };
    const connected = async (one: Somebody): Promise<TestAgent> => {
      const made = (await one.browser.request('POST', '/v1/agents', { workspaceId: one.workspaceId, name: 'After' })).body as { agentId: string; key: string };
      return agentWithKey(paused.baseUrl, made.key, made.agentId, one.workspaceId);
    };
    cloud.providers.people.google = googlePerson(blocked.email);
    assert.notEqual(await visitorTo(paused, cloud.providers).signIn('google', 'approve', AGREED), '/library', 'a blocked account stays blocked');
    const back = { running: await signedIn(running), late: await signedIn(late), never: await signedIn(never), cancelled: await signedIn(cancelled) };
    const agent = await connected(back.running);
    for (const one of Object.values(back)) {
      for (const refresh of [false, true]) assert.deepEqual([(await planOf(one, refresh)).status, errorIn(await planOf(one, refresh))], [503, 'service_unavailable'], one.email);
      assert.equal(errorIn(await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: null })), 'service_unavailable', 'and none is started');
      assert.equal(errorIn(await one.browser.request('POST', '/v1/account/plan/manage', {})), 'service_unavailable');
      assert.equal(errorIn(await one.browser.request('POST', '/v1/account/closing', {})), 'service_unavailable');
    }
    const upload = await agent.op('upload_prepare', { fileNames: ['more.jpg'] });
    assert.deepEqual([upload.status, upload.error.code], [503, 'service_unavailable']);
    assert.equal((await agent.op('library_search')).status, 200, 'everything else goes on');
    assert.match((await admin(['block', never.email, 'abuse'], paused.env)).join('\n'), /not known, because this database was restored/);
    await admin(['unblock', never.email], paused.env);
    assert.equal((await paused.database.query('SELECT 1 FROM model_me.closings')).length, 2, 'the closing waits for Stripe, with its workspace');

    stripe.state.mode = 'up';
    // One that Stripe did not answer for is asked about again after two minutes. The test does not wait that long.
    await paused.database.query('UPDATE model_me.billing_customers SET check_at = now()');
    await soon(async () => (await paused.database.query('SELECT 1 FROM model_me.billing_accounts WHERE restored_at IS NOT NULL')).length, (left) => left === 0, 15_000);
    assert.equal((await shown(back.running)).plan?.state, 'running', 'what Stripe says now, not what the backup says');
    assert.equal((await agent.op('upload_prepare', { fileNames: ['more.jpg'] })).status, 200);
    const [again1, again2] = [await shown(back.late), await shown(back.cancelled)];
    for (const one of [again1, again2]) assert.deepEqual([one.plan?.state, one.offer?.trial, one.offer?.trialEndsAt], ['ended', null, null], 'their one trial stays used, also when it began after the backup');
    const offered = await shown(await signedIn(never));
    assert.deepEqual([offered.plan, offered.offer?.trial?.days], [null, 14]);

    // The closing goes on, and ends the plan at Stripe.
    await another(paused, () => soon(isGone(paused, closing.userId), Boolean, 15_000), {});
    assert.deepEqual(await mentions(paused.database, [closing.userId, closing.email, closing.workspaceId]), []);
    assert.deepEqual((await entriesOf(place, paused, closing.userId)).length, 2);
    // Nobody is written to a second time.
    assert.deepEqual(stripe.mails.map((mail) => mail.subject), []);
    assert.deepEqual(await paused.database.query('SELECT percent, limit_bytes::text AS "limit", mail FROM model_me.storage_notices ORDER BY limit_bytes, percent'), [
      { percent: 80, limit: '2000000000', mail: 'sent' }, { percent: 95, limit: '2000000000', mail: 'gave_up' }, { percent: 80, limit: '50000000000', mail: 'passed' },
    ]);
    // And the next block gets a number of its own.
    assert.ok((await admin(['block', cancelled.email, 'abuse'], paused.env)).some((line) => line.startsWith('Blocked.')));
  } finally {
    if (again) await again.stop();
    else await into.close();
    await files.close();
    await cloud.stop();
  }
});

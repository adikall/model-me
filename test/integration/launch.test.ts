import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { after, afterEach, before, test } from 'node:test';
import pg from 'pg';
import { limitOf } from '../../src/billing/plans.ts';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { sendNotices } from '../../src/quota/notices.ts';
import { createStorage } from '../../src/quota/storage.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, ok, pressed, save } from '../support/asking.ts';
import type { SaveAnswer, Waiting } from '../support/asking.ts';
import { AGREED, errorIn, idOf, inOrder, mentions, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Shown, Somebody } from '../support/closing.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { Cloud, PlanAnswer } from '../support/cloud.ts';
import type { FakeSubscription } from '../support/fake-stripe.ts';
import { agentWithKey, fixture, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { visitorTo } from '../support/visitor.ts';

/** Open sign-up, plans, storage, blocking and closing in one service, from the first sign-in to nothing (decisions 0027 and 0028). */
const TRIAL = 2_000_000_000;
let cloud: Cloud;
let service: TestService;
before(async () => {
  cloud = await startCloud(OPEN_ENV);
  ({ service } = cloud);
});
afterEach(() => { cloud.stripe.state.mode = 'up'; cloud.stripe.state.mail = 'up'; cloud.stripe.state.before = undefined; });
after(async () => { await cloud.stop(); });

type Planned = Shown & { plan?: string };
const planOf = async ({ browser }: Somebody, refresh = false): Promise<PlanAnswer> => (await browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`)).body as unknown as PlanAnswer;
/** Somebody new who agreed to the terms, with an agent, and with a trial they started. */
async function customer(): Promise<Somebody & { userId: string; plan: FakeSubscription }> {
  const one = await somebodyAt(service, cloud.providers);
  const userId = await idOf(service, one.email);
  return { ...one, userId, plan: await startTrial(one, userId) };
}
async function startTrial(one: Somebody, userId: string): Promise<FakeSubscription> {
  const { offer } = await planOf(one);
  const page = await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: offer?.trialEndsAt ?? null });
  assert.equal(page.status, 200, JSON.stringify(page.body));
  const made = cloud.stripe.pay(page.body.url as string);
  await service.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [userId]);
  assert.equal((await planOf(one, true)).plan?.state, 'trial');
  return made;
}
const secondWorkspace = async ({ browser }: Somebody): Promise<TestAgent> => {
  const { workspaceId } = (await browser.request('POST', '/v1/workspaces', { name: 'Second' })).body as { workspaceId: string };
  const made = (await browser.request('POST', '/v1/agents', { workspaceId, name: 'Second agent' })).body as { agentId: string; key: string };
  return agentWithKey(service.baseUrl, made.key, made.agentId, workspaceId);
};
const holds = (workspaceId: string, bytes: number): Promise<unknown> =>
  service.database.query('INSERT INTO model_me.storage_used (workspace_id, bytes) VALUES ($1, $2) ON CONFLICT (workspace_id) DO UPDATE SET bytes = EXCLUDED.bytes', [workspaceId, bytes]);
const rows = async (sql: string, params: unknown[] = []): Promise<number> => (await service.database.query(sql, params)).length;
/** What is counted for each workspace that is there, beside what its files really come to. */
const miscounted = (): Promise<unknown[]> => service.database.query(
  `SELECT w.id, coalesce(u.bytes, 0) AS counted, coalesce(f.bytes, 0) AS stored FROM model_me.workspaces w LEFT JOIN model_me.storage_used u ON u.workspace_id = w.id
     LEFT JOIN (SELECT workspace_id, sum(size_bytes) AS bytes FROM model_me.media WHERE status = 'ready' GROUP BY 1) f ON f.workspace_id = w.id WHERE coalesce(u.bytes, 0) <> coalesce(f.bytes, 0)`,
);
const isReachable = async ({ browser, agent }: Somebody): Promise<[boolean, number]> => [(await browser.session()).signedIn, (await agent.op('library_search')).status];
const asks = (from: number): string[] => cloud.stripe.requests.slice(from).map((item) => `${item.method} ${item.path.split('/').slice(0, 3).join('/')}`);
async function command(...args: string[]): Promise<string[]> {
  const lines: string[] = [];
  assert.equal(await runAccountCommand(args, service.env, (line) => lines.push(line), createLogger('info', () => undefined)), 0);
  return lines;
}
/** Another process, or this one after a new start. It goes on with whatever was begun. */
async function startedAgain(): Promise<() => Promise<void>> {
  const config = loadConfig(service.env);
  config.http.port = 0;
  return (await startRuntime(config, createLogger('info', (line) => service.logs.push(line)))).stop;
}
/** A new start goes on with what was begun, until this is so. */
async function finishedBy(isDone: () => Promise<boolean>): Promise<void> {
  const stop = await startedAgain();
  try { await soon(isDone); } finally { await stop(); }
}
const nothingLeft = (marks: string[]) => async (): Promise<boolean> => (await mentions(service.database, marks)).length === 0;
/** A file that stops arriving after its first bytes until the test lets it go on. Without a length unless one is said. */
async function arriving(agent: TestAgent, bytes: Buffer, says: { length?: boolean } = {}): Promise<{ rest: (more?: Buffer) => void; status: Promise<number> }> {
  const before = await rows('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [agent.workspaceId]);
  const url = (await ok<{ files: { url: string }[] }>(agent, 'upload_prepare', { fileNames: ['arriving.jpg'] })).files[0]?.url ?? '';
  let rest: ((more?: Buffer) => void) | undefined;
  const status = new Promise<number>((resolve, reject) => {
    const request = http.request(url, { method: 'PUT', headers: says.length ? { 'content-length': String(bytes.length) } : { 'transfer-encoding': 'chunked' } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.on('error', reject);
    request.write(bytes.subarray(0, 1_000));
    rest = (more = bytes.subarray(1_000)) => { request.end(more); };
  });
  await soon(() => rows('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [agent.workspaceId]), (count) => count > before);
  return { rest: (more) => { rest?.(more); }, status };
}

test('from the first sign-in to nothing: agree, start a trial, connect, fill the storage, cancel, take a copy, close', async () => {
  const one = await customer();
  const { browser, agent, plan, userId, email, workspaceId } = one;
  const customerId = plan.customer;
  assert.equal(await rows('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1 AND "agreedTo" IS NOT NULL AND "agreedAt" IS NOT NULL', [userId]), 1);
  const session = (await browser.request('GET', '/v1/account/session')).body;
  assert.deepEqual([session.accountPage, session.planPage], [true, true]);

  const mara = await define(agent, 'Mara Quendolin');
  const saved = await save(agent, 'face.jpg', { characters: [{ characterId: mara.characterId, role: 'primary_identity' }] });
  const face = (await readFile(fixture('face.jpg'))).length;
  assert.equal((await planOf(one)).storage.usedBytes, face);
  // Room for exactly one more of the same.
  await holds(workspaceId, TRIAL - face);
  await save(agent, 'face.jpg', { characters: [{ characterId: mara.characterId, role: 'secondary_context' }] });
  assert.equal((await planOf(one)).storage.usedBytes, TRIAL);
  const full = await agent.op('upload_prepare', { fileNames: ['more.jpg'] });
  assert.deepEqual([full.status, full.error.code], [409, 'storage_full']);
  assert.equal((await agent.op('library_search')).status, 200, 'everything else goes on');
  // Two mails were due at once and one is sent, at the regular look, which is an hour away in these tests, or right after a start.
  await finishedBy(() => Promise.resolve(cloud.stripe.mails.some((mail) => mail.to.includes(email))));
  assert.deepEqual(cloud.stripe.mails.filter((mail) => mail.to.includes(email)).map((mail) => mail.subject), ['Your Model Me storage is 95% full']);

  // Cancelled in the portal at Stripe: it runs to its end and is not charged.
  plan.cancel_at_period_end = true;
  assert.equal(await cloud.stripe.tell(service.baseUrl, cloud.stripe.message('customer.subscription.updated', customerId)), 200);
  await soon(async () => (await planOf(one)).plan, (now) => now?.endsAt !== null);

  const copy = (await browser.request('POST', '/v1/account/export', { workspaceId })).body as unknown as { fileCount: number; parts: { url: string }[] };
  assert.equal(copy.fileCount, 2);
  for (const part of copy.parts) {
    const response = await fetch(part.url);
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength > 2 * face);
  }
  assert.equal((await agent.download(saved.referenceId)).status, 200);

  const shown = (await shownTo(browser)) as Planned;
  assert.equal(shown.plan, 'trial');
  const from = cloud.stripe.requests.length;
  assert.deepEqual((await press(browser, shown.seen)).body, { finished: true });
  assert.ok(asks(from).includes('DELETE /v1/subscriptions'));
  assert.equal(plan.status, 'canceled');
  assert.deepEqual(await isReachable(one), [false, 401]);
  assert.deepEqual(await mentions(service.database, [email, userId, workspaceId, agent.agentId, customerId, plan.id, 'quendolin']), []);
  assert.deepEqual([...cloud.s3.objects.keys()].filter((key) => key.includes(workspaceId)), []);

  // A late message about them brings nothing back.
  assert.equal(await cloud.stripe.tell(service.baseUrl, cloud.stripe.message('customer.subscription.deleted', customerId)), 200);
  assert.deepEqual(await mentions(service.database, [userId, customerId]), []);
});

test('the page says trial or plan and only for the whole account, and a press on what was shown before it changed does nothing', async () => {
  const none = await somebodyAt(service, cloud.providers);
  assert.equal('plan' in (await shownTo(none.browser)), false);

  const one = await customer();
  assert.equal('plan' in (await shownTo(one.browser, one.workspaceId)), false);
  const before = (await shownTo(one.browser)) as Planned;
  assert.equal(before.plan, 'trial');
  Object.assign(one.plan, { status: 'active' });
  await cloud.stripe.tell(service.baseUrl, cloud.stripe.message('customer.subscription.updated', one.plan.customer));
  await soon(() => planOf(one), (now) => now.plan?.state === 'running');
  assert.equal(errorIn(await press(one.browser, before.seen)), 'closing_changed');
  assert.equal(one.plan.status, 'active', 'nobody was asked to end anything');
  const now = (await shownTo(one.browser)) as Planned;
  assert.equal(now.plan, 'plan');
  assert.deepEqual((await press(one.browser, now.seen)).body, { finished: true });
  assert.equal(one.plan.status, 'canceled');
});

test('deleting one workspace frees its storage and leaves the plan alone, without a word to Stripe', async () => {
  const one = await customer();
  const second = await secondWorkspace(one);
  await save(one.agent, 'face.jpg');
  await save(second, 'side.png');
  const side = (await readFile(fixture('side.png'))).length;
  await holds(one.workspaceId, TRIAL - side);
  assert.equal((await second.op('upload_prepare', { fileNames: ['a.jpg'] })).error.code, 'storage_full');
  const from = cloud.stripe.requests.length;
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser, one.workspaceId)).seen, one.workspaceId)).body, { finished: true });
  assert.equal(cloud.stripe.requests.length, from);
  const { plan, storage } = await planOf(one);
  assert.deepEqual([plan?.state, one.plan.status, storage.usedBytes], ['trial', 'trialing', side]);
  await save(second, 'face.jpg');
});

/** The files people saved, without the small copies, which are made on their own time. */
const originals = (): number => [...cloud.s3.objects.keys()].filter((key) => !/\.(?:tiny|small|large)$/.test(key)).length;

test('Stripe is down during the closing: the person is out at once, nothing is erased, and it is done as soon as Stripe answers', async () => {
  const one = await customer();
  await save(one.agent, 'face.jpg');
  const objects = originals();
  await service.database.query("INSERT INTO model_me.storage_notices (id, user_id, limit_bytes, percent, used_bytes, mail, attempts, first_try_at) VALUES (md5($1), $1, $2, 80, 1, 'waiting', 1, now())", [one.userId, TRIAL]);
  cloud.stripe.state.mode = 'down';
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
  assert.deepEqual(await isReachable(one), [false, 401]);
  const upload = await one.agent.op('upload_prepare', { fileNames: ['a.jpg'] });
  assert.equal(upload.status, 401);
  assert.deepEqual([one.plan.status, originals(), await rows('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])], ['trialing', objects, 1]);
  assert.match(service.logs.join('\n'), /closing_step_failed[^\n]*end_subscription/);
  assert.doesNotMatch(service.logs.join('\n'), /canary-stripe-text/);

  const pool = new pg.Pool({ connectionString: service.appUrl, max: 2 });
  const storage = createStorage({ pool, limitOf });
  // Whoever still asks for this workspace is not told that a plan would help, and nothing of it is counted.
  assert.equal(await storage.mayUpload(one.workspaceId, 1), null);
  assert.equal((await storage.state(one.userId)).usedBytes, 0);
  // Somebody who is leaving gets no mail about storage any more, also not one that could not be sent before.
  const sent: string[] = [];
  await sendNotices({ pool, logger: createLogger('info', () => undefined), send: ({ to }) => { sent.push(to); return Promise.resolve(); }, state: (id) => storage.state(id), planPage: 'https://www.example.test/plan' });
  assert.equal(sent.includes(one.email), false);
  await pool.end();

  // The regular look does not find it erased or give the person a plan back meanwhile, and a new start goes on with it.
  let stop = await startedAgain();
  await stop();
  assert.equal(await rows('SELECT 1 FROM model_me.closings WHERE user_id = $1', [one.userId]), 2);
  cloud.stripe.state.mode = 'up';
  stop = await startedAgain();
  await soon(() => rows('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [one.userId]), (count) => count === 0);
  await stop();
  assert.equal(one.plan.status, 'canceled');
  assert.deepEqual(await mentions(service.database, [one.email, one.userId, one.workspaceId]), []);
  assert.equal(originals(), objects - 1);
  assert.deepEqual([...cloud.s3.objects.keys()].filter((key) => key.includes(one.workspaceId)), [], 'the small copies are gone too');
});

test('the plan ends before the first record or file goes', async () => {
  const one = await customer();
  await save(one.agent, 'face.jpg');
  const [objects, seen] = [originals(), [] as number[][]];
  cloud.stripe.state.before = async () => { seen.push([originals(), await rows('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])]); };
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: true });
  assert.ok(seen.length >= 3);
  for (const now of seen) assert.deepEqual(now, [objects, 1]);
});

test('a page at Stripe that is still open takes no card after the closing', async () => {
  const one = await somebodyAt(service, cloud.providers);
  const { offer } = await planOf(one);
  const page = await one.browser.request('POST', '/v1/account/plan/start', { every: 'year', trialEndsAt: offer?.trialEndsAt });
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: true });
  assert.throws(() => cloud.stripe.pay(page.body.url as string), /closed/);
});

test('a file that is arriving while the account is closed: no space stays held, it is refused at its end or as soon as it needs more, and nothing is left', async () => {
  const photo = await readFile(fixture('face.jpg'));
  for (const more of [undefined, Buffer.alloc(66 * 1024 ** 2, 7)]) {
    const one = await customer();
    const file = await arriving(one.agent, photo);
    assert.equal(await rows('SELECT 1 FROM model_me.storage_reserved WHERE workspace_id = $1', [one.workspaceId]), 1);
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false }, 'its file may still be stored');
    assert.equal(one.plan.status, 'canceled', 'the plan does not wait for that');
    file.rest(more && Buffer.concat([photo.subarray(1_000), more]));
    assert.equal(await file.status, 410);
    assert.equal(await rows('SELECT 1 FROM model_me.storage_reserved WHERE workspace_id = $1', [one.workspaceId]), 0);
    await finishedBy(nothingLeft([one.userId, one.workspaceId]));
    assert.deepEqual([...cloud.s3.objects.keys()].filter((key) => key.includes(one.workspaceId)), []);
  }
});

test('an upload has the workspace first and then the storage: a press comes after it and is not in its way', async () => {
  const one = await customer();
  // Both wait: the upload for the storage of the person, holding the workspace, and the press for the workspace.
  const [sent, closed] = await inOrder(
    service.database,
    [`SELECT pg_advisory_xact_lock(hashtextextended('model_me.storage:' || $1, 0))`, one.userId],
    async () => one.agent.upload(await readFile(fixture('face.jpg'))),
    async () => press(one.browser, (await shownTo(one.browser)).seen),
  );
  // Nothing was recorded, so the press goes ahead, and the file finds out at its end.
  assert.deepEqual([sent.status, closed.status], [410, 200]);
  await finishedBy(nothingLeft([one.userId, one.workspaceId]));
});

test('a file that fails while its workspace is being deleted: neither waits for the other for ever', async () => {
  const one = await customer();
  const second = await secondWorkspace(one);
  const file = await arriving(one.agent, await readFile(fixture('face.jpg')));
  // What a failed upload does, step by step: the place in the upload first, and then the file.
  const failing = new pg.Client({ connectionString: service.database.connectionString });
  await failing.connect();
  await failing.query('BEGIN');
  await failing.query("UPDATE model_me.upload_files SET refused = 'interrupted' WHERE workspace_id = $1", [one.workspaceId]);
  const closing = shownTo(one.browser, one.workspaceId).then((shown) => press(one.browser, shown.seen, one.workspaceId));
  await soon(() => rows(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`), (count) => count > 0);
  await failing.query('UPDATE model_me.media SET created_by = created_by WHERE workspace_id = $1', [one.workspaceId]);
  await failing.query('COMMIT');
  await failing.end();
  assert.equal((await closing).status, 200);
  file.rest();
  assert.equal(await file.status, 410);
  await finishedBy(nothingLeft([one.workspaceId]));
  assert.doesNotMatch(service.logs.join('\n'), /40P01/, 'the database did not have to end one of them');
  await save(second, 'face.jpg');
});

test('uploads, saves, a deletion, one workspace deleted and an account closed side by side: every answer is a known one, every count is right', { timeout: 120_000 }, async () => {
  const known = new Set(['storage_full', 'workspace_deleted', 'file_address_gone', 'unauthenticated', 'not_found', 'closing_changed', 'media_not_found']);
  const photo = await readFile(fixture('face.jpg'));
  const deadlocks = async (): Promise<number> => Number((await service.database.query<{ n: string }>('SELECT deadlocks AS n FROM pg_stat_database WHERE datname = current_database()'))[0]?.n);
  const before = await deadlocks();
  for (let round = 0; round < 6; round += 1) {
    const [one, other] = [await customer(), await customer()];
    const second = await secondWorkspace(one);
    const mara = await define(one.agent, 'Mara');
    const gone = await save(one.agent, 'side.png', { characters: [{ characterId: mara.characterId, role: 'primary_identity' }] });
    const link = await ok<Waiting>(one.agent, 'library_remove', { mutationKey: one.agent.nextKey(), references: [gone.referenceId] }).catch(() => undefined);
    const store = async (agent: TestAgent): Promise<string> => {
      const sent = await agent.upload(photo, {}, 'photo.jpg');
      if (sent.status !== 201) return errorIn(sent) ?? `status ${sent.status}`;
      const kept = await agent.op<SaveAnswer>('reference_save', { mutationKey: agent.nextKey(), upload: sent.upload, files: [{ name: 'photo.jpg', origin: 'captured' }] });
      return kept.ok ? 'saved' : kept.error.code;
    };
    const later = (work: () => Promise<string>): Promise<string> => new Promise((resolve) => setTimeout(resolve, 20 * round)).then(work);
    const close = async (who: Somebody, workspaceId?: string): Promise<string> => {
      for (;;) {
        const shown = await shownTo(who.browser, workspaceId);
        const answer = await press(who.browser, shown.seen, workspaceId);
        if (errorIn(answer) !== 'closing_changed') return errorIn(answer) ?? 'closed';
      }
    };
    const browser: Browser = Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => one.browser.request(method, path, body), { cookie: one.browser.cookie });
    const answers = await Promise.all([
      ...Array.from({ length: 4 }, () => [store(one.agent), store(second), store(other.agent)]).flat(),
      ...(link ? [later(async () => errorIn(await pressed(browser, link.approvalUrl)) ?? 'pressed')] : []),
      later(() => close(one, one.workspaceId)),
      later(() => close(other)),
    ]);
    assert.deepEqual(answers.filter((answer) => !['saved', 'closed', 'pressed'].includes(answer) && !known.has(answer)), [], `round ${round}: ${answers.join(' ')}`);
    assert.equal(answers.filter((answer) => answer === 'closed').length, 2);
    // Of the workspace that stays every file was kept.
    assert.equal(await rows("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND status = 'ready'", [second.workspaceId]), 4);
    assert.equal((await planOf(one)).storage.usedBytes, 4 * photo.length);
    assert.deepEqual([other.plan.status, one.plan.status], ['canceled', 'trialing']);
  }
  await finishedBy(async () => (await rows('SELECT 1 FROM model_me.closings')) === 0);
  assert.deepEqual(await miscounted().then((all) => (all as { counted: string; stored: string }[]).filter((item) => Number(item.stored) > 0 && Number(item.counted) < TRIAL / 2)), []);
  assert.deepEqual([await rows('SELECT 1 FROM model_me.storage_reserved'), await deadlocks() - before], [0, 0]);
  assert.doesNotMatch(service.logs.join('\n'), /40P01|"sqlState":"23/);
});

test('blocked: nobody gets in and the plan ends; let in again, everything is there and the account can be closed', async () => {
  const one = await customer();
  const said = await command('block', one.email, 'fraud');
  // The command ends the plan at Stripe itself.
  assert.match(said.join('\n'), /^Blocked\.[\s\S]*Plan: Stripe confirmed on /);
  assert.deepEqual([(await one.browser.session()).signedIn, (await one.agent.op('library_search')).error.code], [false, 'account_blocked']);
  assert.equal((await one.agent.op('upload_prepare', { fileNames: ['a.jpg'] })).error.code, 'account_blocked');
  // They cannot get in to close it either.
  assert.match(await one.browser.signIn('google', 'approve', AGREED), /account_blocked/);
  assert.equal(errorIn(await press(one.browser, 'x')), 'unauthenticated');
  assert.equal(one.plan.status, 'canceled');

  await command('unblock', one.email);
  const again = visitorTo(service, cloud.providers);
  assert.equal(await again.signIn('google', 'approve', AGREED), '/library');
  const shown = (await shownTo(again)) as Planned;
  assert.equal('plan' in shown, false);
  assert.deepEqual((await press(again, shown.seen)).body, { finished: true });
  assert.deepEqual(await mentions(service.database, [one.email, one.userId, one.workspaceId, one.plan.customer]), []);
});

test('Community: the same person from sign-up to nothing, not a word of a plan, no limit, and nobody is called', async () => {
  const asked = cloud.stripe.requests.length + cloud.stripe.mails.length;
  // The settings of Cloud lie about and are not used.
  const community = await startTestService({ ...OPEN_ENV, ...cloud.stripe.env });
  try {
    const one = await somebodyAt(community, cloud.providers);
    const userId = await idOf(community, one.email);
    const session = (await one.browser.request('GET', '/v1/account/session')).body;
    assert.deepEqual([session.accountPage, 'planPage' in session], [true, false]);
    await save(one.agent, 'face.jpg');
    await community.database.query('UPDATE model_me.storage_used SET bytes = 9e15::bigint WHERE workspace_id = $1', [one.workspaceId]);
    await save(one.agent, 'side.png');
    const lines: string[] = [];
    const run = (...args: string[]): Promise<number> => runAccountCommand(args, community.env, (line) => lines.push(line), createLogger('info', () => undefined));
    await run('block', one.email, 'other');
    assert.equal(lines.length, 1);
    await run('unblock', one.email);
    assert.equal(await one.browser.signIn('google', 'approve', AGREED), '/library');
    const shown = (await shownTo(one.browser)) as Planned;
    assert.equal('plan' in shown, false);
    assert.deepEqual((await press(one.browser, shown.seen)).body, { finished: true });
    assert.deepEqual(await mentions(community.database, [one.email, userId, one.workspaceId]), []);
    assert.doesNotMatch(community.logs.join('\n'), /billing|storage\.|end_subscription/);
  } finally {
    await community.stop();
  }
  assert.equal(cloud.stripe.requests.length + cloud.stripe.mails.length, asked);
});

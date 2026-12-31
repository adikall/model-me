import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { createClosings } from '../../src/account/close.ts';
import { loadConfig } from '../../src/config/index.ts';
import { createLogger } from '../../src/logger.ts';
import { startRuntime } from '../../src/runtime.ts';
import { agentProgram, connectAgent } from '../support/agent-client.ts';
import { gitHubPerson, googlePerson, startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { until } from '../support/board-files.ts';
import { AGREED, errorIn, idOf, mentions, OPEN_ENV, press, shownTo, somebodyAt } from '../support/closing.ts';
import type { Entry, Shown, Somebody } from '../support/closing.ts';
import { agentWithKey, appEnv, createLibraryDatabase, fixture, OWNER, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { createTestDatabase } from '../support/postgres.ts';
import type { TestDatabase } from '../support/postgres.ts';
import { callbackOf, SITE, visitorTo } from '../support/visitor.ts';

let providers: FakeProviders;
let cloud: TestService;
/** What the other lanes will bring: here they only write down that they were asked, and fail when told to. */
const outside: { steps: string[]; entries: Entry[]; fail: 'step' | 'log' | null } = { steps: [], entries: [], fail: null };
before(async () => {
  providers = await startFakeProviders();
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  cloud = await startTestService(OPEN_ENV, undefined, undefined, undefined, {
    steps: [{ name: 'subscription', run: (userId) => {
      if (outside.fail === 'step') return Promise.reject(new Error('canary-secret of a provider'));
      outside.steps.push(userId);
      return Promise.resolve();
    } }],
    removalLog: { record: (entry) => {
      if (outside.fail === 'log') return Promise.reject(new Error('canary-secret of a disk'));
      outside.entries.push(entry);
      return Promise.resolve();
    } },
  });
});
after(async () => {
  await cloud.stop();
  await providers.close();
});

async function save(agent: TestAgent, characterId: string, file = 'side.png'): Promise<string> {
  const { upload, files } = await agent.sent(file, { characters: [{ characterId, role: 'primary_identity' }] });
  const saved = await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), upload, files });
  assert.ok(saved.ok, JSON.stringify(saved));
  return saved.result.files[0]?.referenceId ?? '';
}
const define = async (agent: TestAgent, name: string): Promise<string> =>
  (await agent.op<{ character: { characterId: string } }>('character_define', { mutationKey: agent.nextKey(), name })).result.character.characterId;

/** Everything there is, as one value. */
async function everything(database: Pick<TestDatabase, 'query'>, except: readonly string[] = []): Promise<Record<string, string>> {
  const tables = await database.query<{ name: string }>(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('model_me', 'model_me_auth') ORDER BY 1`);
  const all: Record<string, string> = {};
  for (const { name } of tables) if (!except.includes(name)) all[name] = (await database.query<{ d: string }>(`SELECT count(*) || ' ' || md5(coalesce(string_agg(t::text, '|' ORDER BY t::text), '')) AS d FROM ${name} t`))[0]?.d ?? '';
  return all;
}

const somebody = (service: Pick<TestService, 'baseUrl'>, name?: string): Promise<Somebody> => somebodyAt(service, providers, name);

/** Another process with the same settings, or this one five minutes later. Returns the stored files it deleted. */
async function sweepLater(): Promise<string[]> {
  const pool = new pg.Pool({ connectionString: cloud.appUrl, max: 2 });
  const removed: string[] = [];
  await createClosings({
    pool,
    logger: createLogger('debug', () => undefined),
    store: { remove: (_workspace, media) => { removed.push(media); return Promise.resolve(); } },
    steps: [{ name: 'subscription', run: () => Promise.resolve() }],
    removalLog: { record: () => Promise.resolve() },
  }).sweep();
  await pool.end();
  return removed;
}

test('Community, one workspace: shown by name, nothing when something changed since, then exactly that, files included', async () => {
  // A database and a disk, and nothing else set but the page itself.
  const service = await startTestService({ ACCOUNT_PAGE: 'on' });
  const targets = new Set<string>();
  // eslint-disable-next-line @typescript-eslint/unbound-method -- put back below, and always called with its socket
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function record(this: net.Socket, ...args: unknown[]) {
    const [first, host] = args.flat() as [{ host?: string; port?: number | string } | number, string?];
    targets.add(typeof first === 'object' ? `${first.host ?? 'localhost'}:${first.port ?? ''}` : `${typeof host === 'string' ? host : 'localhost'}:${first}`);
    return Reflect.apply(connect, this, args) as net.Socket;
  };
  try {
    const owner: Browser = await signIn(service);
    const make = async (name: string): Promise<{ workspaceId: string; agent: TestAgent }> => {
      const workspaceId = (await owner('POST', '/v1/workspaces', { name })).body.workspaceId as string;
      const made = (await owner('POST', '/v1/agents', { workspaceId, name: `Agent in ${name}` })).body as { agentId: string; key: string };
      return { workspaceId, agent: agentWithKey(service.baseUrl, made.key, made.agentId, workspaceId) };
    };
    const [going, staying] = [await make('Going'), await make('Staying')];
    assert.equal('signUp' in (await owner('GET', '/v1/account/session')).body, false);
    const mina = await define(going.agent, 'Mina');
    await save(going.agent, mina);
    const kept = await save(staying.agent, await define(staying.agent, 'Stays'));

    const { body } = await owner('POST', '/v1/account/closing', { workspaceId: going.workspaceId });
    const shown = body as unknown as Shown;
    assert.deepEqual(shown.workspaces.map(({ sizeBytes, ...rest }) => ({ ...rest, some: sizeBytes > 0 })), [{ workspaceId: going.workspaceId, name: 'Going', characters: ['Mina'], characterCount: 1, scenes: [], sceneCount: 0, projects: [], projectCount: 0, fileCount: 1, agents: ['Agent in Going'], some: true }]);
    const answer = (seen: string) => owner('POST', '/v1/account/closing/answer', { workspaceId: going.workspaceId, seen });

    // Everything that could have changed in the meantime stops it, and nothing of it is touched.
    let seen = shown.seen;
    const again = async () => ((await owner('POST', '/v1/account/closing', { workspaceId: going.workspaceId })).body as unknown as Shown).seen;
    const more = await save(going.agent, mina, 'face.jpg');
    const changes: (() => Promise<{ status: number } | string | undefined>)[] = [
      () => Promise.resolve(undefined),
      () => going.agent.op('reference_correct', { mutationKey: going.agent.nextKey(), files: [{ referenceId: more, expectedVersion: 1, description: 'Corrected.' }] }),
      () => define(going.agent, 'Another'),
      () => owner('POST', '/v1/agents', { workspaceId: going.workspaceId, name: 'Second agent' }),
    ];
    for (const change of changes) {
      const changed = await change();
      if (typeof changed === 'object') assert.equal(changed.status, 200);
      // The small pictures are made on their own time, and note that on the file.
      await until('the small pictures are made', async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE media_type = 'image' AND status = 'ready' AND picture = 'not_yet'")).length === 0);
      const untouched = await everything(service.database, ['model_me_auth.session']);
      const refused = await answer(seen);
      assert.deepEqual([refused.status, errorIn(refused)], [409, 'closing_changed']);
      assert.deepEqual(await everything(service.database, ['model_me_auth.session']), untouched);
      seen = await again();
    }

    // Pressed twice at once, and once more afterwards.
    const both = await Promise.all([answer(seen), answer(seen)]);
    assert.deepEqual(both.map(({ status, body: said }) => [status, said]), [[200, { finished: true }], [200, { finished: true }]]);
    assert.equal(errorIn(await answer(seen)), 'not_found');
    assert.deepEqual(await mentions(service.database, [going.workspaceId, mina]), []);
    assert.equal((await going.agent.op('library_search')).error.code, 'unauthenticated');
    assert.equal((await staying.agent.download(kept)).status, 200);
    assert.equal((await readdir(service.mediaRoot, { recursive: true })).filter((name) => name.includes(going.workspaceId) && name.includes('mh_')).length, 0, 'the files are off the disk');

    // The one owner may close their account as well. The installation is then as new, and a code opens it again.
    const last = (await owner('POST', '/v1/account/closing', {})).body as unknown as Shown;
    assert.deepEqual((await owner('POST', '/v1/account/closing/answer', { seen: last.seen })).body, { finished: true });
    assert.deepEqual(await mentions(service.database, [OWNER.email, staying.workspaceId]), []);
    const fresh = await signIn(service);
    assert.deepEqual((await fresh('GET', '/v1/account/session')).body.workspaces, []);

    const allowed = [new URL(service.appUrl), new URL(service.database.connectionString), new URL(service.baseUrl)].map((url) => `${url.hostname}:${url.port}`);
    assert.ok(targets.size > 0);
    assert.deepEqual([...targets].filter((target) => !allowed.includes(target.replace('localhost', '127.0.0.1')) && !allowed.includes(target)), [], 'its database and its own address: nobody else was called');
    assert.doesNotMatch(service.logs.join(''), /owner-canary|Mina|Going/);
  } finally {
    net.Socket.prototype.connect = connect;
    await service.stop();
  }
});

test('closing an account: a fresh sign-in first, then everything of the person goes, and of nobody else', async () => {
  const one = await somebody(cloud);
  const other = await somebody(cloud);
  const userId = await idOf(cloud, one.email);
  const program = agentProgram(cloud, SITE);
  await connectAgent(program, one.browser);
  const second = (await one.browser.request('POST', '/v1/workspaces', { name: 'Second place' })).body.workspaceId as string;
  const mina = await define(one.agent, 'Mina');
  const reference = await save(one.agent, mina);
  await save(other.agent, await define(other.agent, 'Of the other'));
  await one.browser.request('POST', '/v1/account/export', { workspaceId: one.workspaceId });
  await one.agent.op('library_remove', { mutationKey: one.agent.nextKey(), references: [{ referenceId: reference, expectedVersion: 1 }] });
  providers.people.github = gitHubPerson(one.email);
  const phone = visitorTo(cloud, providers);
  assert.equal(await phone.signIn('github'), '/library');

  const shown = await shownTo(one.browser);
  assert.deepEqual([shown.email, shown.signedInRecently, shown.workspaces.map((item) => item.name), shown.workspaces[0]?.characters, shown.workspaces[0]?.agents.length], [one.email, true, ['My characters', 'Second place'], ['Mina'], 2]);
  await cloud.database.query(`UPDATE model_me_auth."session" SET "createdAt" = now() - interval '11 minutes' WHERE "userId" = $1`, [userId]);
  assert.equal((await shownTo(one.browser)).signedInRecently, false);
  const stale = await press(one.browser, shown.seen);
  assert.deepEqual([stale.status, errorIn(stale)], [403, 'sign_in_again']);
  // An agent has no way in here, with a key or with a token.
  for (const path of ['/v1/account/closing', '/v1/account/closing/answer', '/v1/account/export']) {
    for (const token of [one.agent.key, program.token()]) {
      const refused = await fetch(`${cloud.baseUrl}${path}`, { method: 'POST', headers: { origin: SITE, authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ seen: shown.seen, workspaceId: one.workspaceId }) });
      assert.equal(refused.status, 401, path);
    }
  }
  providers.people.google = googlePerson(one.email);
  assert.equal(await one.browser.signIn('google', 'approve', { closing: true }), '/account?close=account', 'back to where the person was');

  const marks = [one.email, userId, one.workspaceId, second, mina, reference];
  assert.ok((await mentions(cloud.database, marks)).length >= 12);
  const theirs = await cloud.database.query(`SELECT id, version FROM model_me.refs WHERE workspace_id = $1`, [other.workspaceId]);
  outside.entries.length = 0;
  outside.steps.length = 0;
  const done = await press(one.browser, shown.seen);
  assert.deepEqual([done.status, done.body], [200, { finished: true }]);

  assert.deepEqual(await mentions(cloud.database, marks), []);
  assert.deepEqual(outside.steps, [userId]);
  assert.deepEqual(outside.entries.map(({ workspaceId, wholeWorkspace, recordIds, mediaIds }) => [workspaceId, wholeWorkspace, [...recordIds].sort(), mediaIds.length]), [
    [userId, true, [userId], 0],
    [one.workspaceId, true, [mina, reference].sort(), 1], [one.workspaceId, true, [], 0], [second, true, [], 0], [second, true, [], 0],
    [userId, true, [userId], 0],
  ], 'each directly before the first of it goes, and once more directly before the last');
  assert.equal((await one.browser.session()).signedIn, false);
  assert.equal((await phone.session()).signedIn, false);
  assert.equal(errorIn(await press(one.browser, shown.seen)), 'unauthenticated', 'a second press finds nobody');
  assert.equal((await one.agent.op('library_search')).error.code, 'unauthenticated');
  await assert.rejects(program.use(async (client) => client.listTools()));
  assert.deepEqual(await cloud.database.query(`SELECT id, version FROM model_me.refs WHERE workspace_id = $1`, [other.workspaceId]), theirs);
  assert.equal((await other.agent.op('library_search')).ok, true);

  // The address is free again, and whoever comes back starts from nothing and is asked again.
  assert.equal(await one.browser.signIn('google'), '/login?error=terms_not_agreed');
  assert.equal(await one.browser.signIn('google', 'approve', AGREED), '/library');
  assert.notEqual(await idOf(cloud, one.email), userId);
});

test('a step or the removal log that fails stops the erasing: the person is out, everything is still there, and it is done later', async () => {
  for (const fail of ['step', 'log'] as const) {
    const one = await somebody(cloud);
    const userId = await idOf(cloud, one.email);
    const mina = await define(one.agent, 'Mina');
    await save(one.agent, mina);
    outside.fail = fail;
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
    assert.equal((await one.browser.session()).signedIn, false);
    assert.equal((await one.agent.op('library_search')).ok, false);
    providers.people.google = googlePerson(one.email);
    assert.equal(await one.browser.signIn('google', 'approve', AGREED), '/login?error=account_closing');
    const [{ n } = { n: 0 }] = await cloud.database.query<{ n: number }>('SELECT count(*)::int AS n FROM model_me.media WHERE workspace_id = $1', [one.workspaceId]);
    assert.equal(n, 1, 'nothing went');
    outside.fail = null;
    assert.equal((await sweepLater()).length, 1);
    assert.deepEqual(await mentions(cloud.database, [one.email, userId, one.workspaceId, mina]), []);
  }
  assert.match(cloud.logs.join(''), /"event":"account.closing_step_failed","step":"subscription"/);
  assert.doesNotMatch(cloud.logs.join(''), /canary-secret|closer-\d/);
});

test('switched off, which is the default: everything answers as if there were no such page', async () => {
  const service = await startTestService();
  try {
    const owner = await signIn(service);
    const { workspaceId } = (await owner('POST', '/v1/workspaces', { name: 'Stays' })).body as { workspaceId: string };
    const session = (await owner('GET', '/v1/account/session')).body;
    assert.deepEqual(Object.keys(session).sort(), ['agentAddress', 'email', 'firstTime', 'signInWith', 'signedIn', 'workspaces']);
    const before = await everything(service.database, ['model_me_auth.session']);
    const nowhere = await owner('POST', '/v1/account/no-such-route', {});
    const plain = ({ status, body }: typeof nowhere) => [status, { ...body, requestId: '' }];
    for (const [path, body] of [['closing', {}], ['closing', { workspaceId }], ['closing/answer', { seen: 'x' }], ['closing/answer', { workspaceId, seen: 'x' }], ['export', { workspaceId }]] as const) {
      const answer = await owner('POST', `/v1/account/${path}`, body);
      assert.deepEqual([answer.status, errorIn(answer)], [404, 'not_found'], path);
      assert.deepEqual(plain(answer), plain(nowhere), 'and says what every address that is not there says');
    }
    assert.deepEqual(await everything(service.database, ['model_me_auth.session']), before);
  } finally {
    await service.stop();
  }
});

test('switched off while an account is being closed: nobody begins another, and the one that was begun is finished', async () => {
  const one = await somebody(cloud);
  const other = await somebody(cloud);
  const userId = await idOf(cloud, one.email);
  await save(one.agent, await define(one.agent, 'Mina'));
  outside.fail = 'step';
  assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
  outside.fail = null;
  assert.equal((await cloud.database.query('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])).length, 1, 'everything is still there');

  const env = { ...cloud.env, ACCOUNT_PAGE: 'off', SIGN_UP: 'invitation' };
  const config = loadConfig({ ...env, SIGN_IN_EMAILS: [one.email, other.email].join() });
  assert.equal(config.signIn.accountPage, false);
  config.http.port = 0;
  const asked: string[] = [];
  const runtime = await startRuntime(config, createLogger('debug', (line) => cloud.logs.push(line)), undefined, undefined, undefined, {
    steps: [{ name: 'subscription', run: (id) => { asked.push(id); return Promise.resolve(); } }],
    removalLog: { record: () => Promise.resolve() },
  });
  const there = { baseUrl: `http://127.0.0.1:${runtime.port}` };
  try {
    const gone = async () => (await cloud.database.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [userId])).length === 0;
    for (let n = 0; n < 200 && !(await gone()); n += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(await mentions(cloud.database, [one.email, userId, one.workspaceId]), [], 'done at the start, by itself');
    assert.deepEqual(asked, [userId], 'with every step before it');
    // The one who had not pressed yet can no longer, and has everything.
    providers.people.google = googlePerson(other.email);
    const stays = visitorTo(there, providers);
    assert.equal(await stays.signIn('google'), '/library');
    assert.equal('accountPage' in (await stays.session()), false);
    assert.deepEqual([errorIn(await stays.request('POST', '/v1/account/closing', {})), errorIn(await stays.request('POST', '/v1/account/closing/answer', { seen: 'x' }))], ['not_found', 'not_found']);
    assert.equal(errorIn(await stays.request('POST', '/api/auth/sign-in/social', { provider: 'google', closing: true })), 'invalid_input', 'there is no page to come back to');
    assert.equal((await stays.session()).workspaces.length, 1);
  } finally {
    await runtime.stop();
  }
});

test('an upload that is still arriving when its workspace is deleted ends in a refusal and leaves nothing', async () => {
  const one = await somebody(cloud);
  const bytes = await readFile(fixture('side.png'));
  const url = (await one.agent.op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['side.png'] })).result.files[0]?.url ?? '';
  const status = await new Promise<number>((resolve, reject) => {
    const request = http.request(url, { method: 'PUT', headers: { 'content-length': String(bytes.length) } }, (response) => { response.resume(); resolve(response.statusCode ?? 0); });
    request.on('error', reject);
    request.write(bytes.subarray(0, 40));
    void (async () => {
      while ((await cloud.database.query('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])).length === 0) await new Promise((next) => setTimeout(next, 20));
      assert.deepEqual((await press(one.browser, (await shownTo(one.browser, one.workspaceId)).seen, one.workspaceId)).body, { finished: false }, 'a file of it may still be stored');
      request.end(bytes.subarray(40));
    })().catch(reject);
  });
  assert.equal(status, 410);
  await sweepLater();
  assert.deepEqual(await mentions(cloud.database, [one.workspaceId]), []);
  assert.deepEqual((await one.browser.session()).workspaces, [], 'the first workspace is given once, not again');
});

/** Where a process can die: at every statement and at every call outside, before it or right after it. */
interface Mortal { pool: pg.Pool; point: <T>(work: () => Promise<T>) => Promise<T>; count: () => number; bury: () => void }
function mortal(connectionString: string, at: number, side: 'before' | 'after'): Mortal {
  const real = new pg.Pool({ connectionString, max: 4 });
  real.on('error', () => undefined);
  // Once for each connection, however often it is taken out.
  real.on('connect', (client) => { client.on('error', () => undefined); });
  const clients = new Set<pg.PoolClient>();
  let points = 0;
  let dead = false;
  const die = (): never => {
    dead = true;
    // As the end of a process does it: no goodbye, and the server ends what was open.
    for (const client of clients) (client as unknown as { connection: { stream: net.Socket } }).connection.stream.destroy();
    throw new Error('the process is dead');
  };
  const point = async <T>(work: () => Promise<T>): Promise<T> => {
    if (dead) throw new Error('the process is dead');
    points += 1;
    const here = points === at;
    if (here && side === 'before') die();
    const result = await work();
    if (here) die();
    return result;
  };
  const connect = async (): Promise<pg.PoolClient> => {
    if (dead) throw new Error('the process is dead');
    const client = await real.connect();
    clients.add(client);
    return new Proxy(client, {
      get: (target, name) => {
        if (name === 'query') return (sql: string, params?: unknown[]) => point(() => target.query(sql, params));
        if (name === 'release') return (broken?: boolean) => { clients.delete(target); target.release(broken ?? dead); };
        const value: unknown = Reflect.get(target, name);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  const pool = {
    options: real.options,
    connect,
    query: async (sql: string, params?: unknown[]) => {
      const client = await connect();
      try { return await client.query(sql, params); } finally { client.release(); }
    },
  } as unknown as pg.Pool;
  // Not waited for: a connection that was cut never says that it ended.
  return { pool, point, count: () => points, bury: () => { void real.end().catch(() => undefined); } };
}

test('a crash between every two steps of closing: whoever finds it finishes it, in the right order, and nothing is left or lost', { timeout: 120_000 }, async (t) => {
  // One person with everything, and somebody else, in a database that is copied for every crash.
  const { database: seed } = await createLibraryDatabase();
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as net.AddressInfo;
  probe.close();
  const config = loadConfig({ ...cloud.env, ...appEnv(seed), PORT: String(port) });
  const runtime = await startRuntime(config, createLogger('error', () => undefined));
  const there = { baseUrl: `http://127.0.0.1:${runtime.port}` };
  let one: Somebody;
  let other: Somebody;
  let userId = '';
  const marks: string[] = [];
  try {
    [one, other] = [await somebody(there, 'crash-one'), await somebody(there, 'crash-other')];
    await connectAgent(agentProgram(there, SITE), one.browser);
    const mina = await define(one.agent, 'Mina');
    marks.push(one.email, one.workspaceId, mina, await save(one.agent, mina), await save(one.agent, mina, 'face.jpg'));
    await one.browser.request('POST', '/v1/workspaces', { name: 'Second place' });
    await save(other.agent, await define(other.agent, 'Of the other'));
    await one.browser.request('POST', '/v1/account/export', { workspaceId: one.workspaceId });
  } finally {
    await runtime.stop();
  }

  const tables = ['model_me.refs', 'model_me.characters', 'model_me.media', 'model_me.workspaces', 'model_me_auth."user"', 'model_me_auth.session', 'model_me.agents', 'model_me.agent_keys', 'model_me_auth.account'];
  /** Closes the account in a copy, dying at the given point, and returns how many points there were. */
  const crash = async (at: number, side: 'before' | 'after'): Promise<number> => {
    const database = await createTestDatabase(seed);
    const appUrl = appEnv(database).APP_DATABASE_URL;
    const where = `died ${side} point ${at}`;
    try {
      userId ||= (await database.query<{ id: string }>('SELECT "id" FROM model_me_auth."user" WHERE "email" = $1', [one.email]))[0]?.id ?? '';
      const files = new Set((await database.query<{ id: string }>('SELECT id FROM model_me.media WHERE workspace_id = $1', [one.workspaceId])).map((row) => row.id));
      const counts = async (): Promise<number[]> => Promise.all(tables.map(async (table) => (await database.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${table}`))[0]?.n ?? -1));
      const complete = await counts();
      const journal: string[] = [];
      const entries = new Map<string, Entry[]>();
      const world = (point: Mortal['point']) => ({
        logger: createLogger('error', () => undefined),
        steps: ['first', 'second'].map((name) => ({ name, run: (id: string) => point(async () => {
          assert.equal(id, userId);
          assert.deepEqual(await counts(), complete, `${where}: a step runs while everything is there`);
          journal.push(name);
        }) })),
        removalLog: { record: (entry: Entry) => point(() => {
          const before = entries.get(entry.removalId) ?? [];
          const same = before.find((item) => item.mediaIds.length > 0);
          if (entry.mediaIds.length > 0 && same) assert.deepEqual(entry, same, `${where}: the same entry again says the same, its time included`);
          assert.ok(before.every((item) => item.at <= entry.at), `${where}: no entry goes back in time`);
          entries.set(entry.removalId, [...before, entry]);
          journal.push('log');
          return Promise.resolve();
        }) },
        store: { remove: (workspaceId: string, mediaId: string) => point(() => {
          assert.ok([...entries.values()].flat().some((entry) => entry.workspaceId === workspaceId && entry.mediaIds.includes(mediaId)), `${where}: no file goes before the log has it`);
          files.delete(mediaId);
          journal.push('file');
          return Promise.resolve();
        }) },
      });

      const first = mortal(appUrl, at, side);
      const doomed = createClosings({ pool: first.pool, ...world(first.point) });
      const pressed = await (async () => doomed.begin(userId, (await doomed.show(userId))?.seen ?? ''))().catch(() => 'dead' as const);
      if (pressed === 'begun') await doomed.finish(userId);
      const points = first.count();
      first.bury();

      const pool = new pg.Pool({ connectionString: appUrl, max: 4 });
      const next = createClosings({ pool, ...world((work) => work()) });
      try {
        const left = await database.query<{ busy: boolean }>('SELECT coalesce(working_until > now(), false) AS busy FROM model_me.closings');
        const gone = (await database.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = $1', [userId])).length === 0;
        if (left.length === 0 && !gone) {
          assert.equal(pressed, 'dead');
          assert.deepEqual(await counts(), complete, `${where}: before the press counts, nothing happened`);
          assert.equal(await next.begin(userId, (await next.show(userId))?.seen ?? ''), 'begun');
        } else if (left.some((row) => row.busy)) {
          const length = journal.length;
          await next.sweep();
          assert.equal(journal.length, length, `${where}: somebody else may still be at it, so nobody takes it over yet`);
          await database.query("UPDATE model_me.closings SET working_until = now() - interval '1 second' WHERE working_until IS NOT NULL");
        }
        await next.sweep();
      } finally {
        await pool.end();
      }
      assert.deepEqual(await mentions(database, [...marks, userId]), [], where);
      assert.equal(files.size, 0, `${where}: every stored file went`);
      assert.equal(entries.size, 3, `${where}: one removal for the person and one for each workspace`);
      assert.ok([...entries.values()].every((item) => item.length >= 2), `${where}: each before the first and before the last`);
      assert.equal([...entries.values()].flat().sort((a, b) => a.at.getTime() - b.at.getTime()).at(-1)?.workspaceId, userId, where);
      assert.ok([...entries.values()].flat().some((entry) => entry.workspaceId === userId && entry.recordIds.join() === userId), where);
      assert.ok(journal.indexOf('second') > journal.indexOf('first') && journal.indexOf('log') > journal.indexOf('second') && journal.indexOf('file') > journal.indexOf('log'), `${where}: ${journal.join()}`);
      assert.equal((await database.query('SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [other.workspaceId])).length, 1, `${where}: the other person’s things`);
      return points;
    } finally {
      await database.drop();
    }
  };

  try {
    const points = await crash(Infinity, 'before');
    assert.ok(points > 40, String(points));
    t.diagnostic(`${points} points, each before and after`);
    // Each in a database of its own, a few at a time.
    let next = 0;
    await Promise.all(Array.from({ length: 4 }, async () => {
      while (next < points * 2) {
        const at = next;
        next += 1;
        await crash(Math.floor(at / 2) + 1, at % 2 === 0 ? 'before' : 'after');
      }
    }));
  } finally {
    await seed.drop();
  }
});

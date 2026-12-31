import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, rename } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import sharp from 'sharp';
import { runAccountCommand } from '../../src/cli/account-command.ts';
import type { Removal } from '../../src/backup/removal-log.ts';
import { loadConfig, loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { createPictures } from '../../src/media/pictures.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { startRuntime } from '../../src/runtime.ts';
import { define, ok, save } from '../support/asking.ts';
import type { Waiting } from '../support/asking.ts';
import { backupFolder, command, create, emptyTarget, logOf, storedIn } from '../support/backups.ts';
import type { Backups } from '../support/backups.ts';
import { addressesFor, at, drop, pictureOf, put, shown, until } from '../support/board-files.ts';
import { errorIn, idOf, inOrder, mentions, OPEN_ENV, press, shownTo, somebodyAt, writesOf } from '../support/closing.ts';
import type { Somebody } from '../support/closing.ts';
import { soon, startCloud } from '../support/cloud.ts';
import type { PlanAnswer } from '../support/cloud.ts';
import { startFakeProviders } from '../support/fake-providers.ts';
import type { FakeProviders } from '../support/fake-providers.ts';
import { startTestService } from '../support/library.ts';
import type { Browser, TestService } from '../support/library.ts';
import { callbackOf } from '../support/visitor.ts';

/** Where the library page meets plans, the removal log, closing and backups (decisions 0022 to 0028). */
interface BoardFile { referenceId: string; version: number; projectIds: string[]; characters: { characterId: string; main?: true }[] }
interface Project { projectId: string; name: string; version: number }
interface Board { files: BoardFile[]; projects: Project[]; removalsWaiting?: number }

let providers: FakeProviders;
let backups: Backups;
let service: TestService;
before(async () => {
  [providers, backups] = [await startFakeProviders(), await backupFolder()];
  providers.state.redirectUris = new Set([callbackOf('google'), callbackOf('github')]);
  service = await startTestService({ ...OPEN_ENV, ...backups.env });
});
after(async () => {
  await service.stop();
  await providers.close();
  await backups.close();
});

const asBrowser = ({ browser }: Pick<Somebody, 'browser'>): Browser => Object.assign((method: 'GET' | 'POST', path: string, body?: unknown) => browser.request(method, path, body), { cookie: browser.cookie });
let seed = 0;
/** A small photo like no other. */
const photo = (): Promise<Buffer> => {
  seed += 1;
  return sharp({ create: { width: 60, height: 40, channels: 3, background: { r: seed % 256, g: 40, b: 200 } } }).png().toBuffer();
};
const post = async <T>({ browser, workspaceId }: Pick<Somebody, 'browser' | 'workspaceId'>, path: string, body: object = {}): Promise<T> => {
  const answer = await browser.request('POST', `/v1/workspaces/${path}`, { workspaceId, ...body });
  assert.equal(answer.status, 200, `${path}: ${JSON.stringify(answer.body)}`);
  return answer.body as T;
};
const boardOf = async ({ browser, workspaceId }: Pick<Somebody, 'browser' | 'workspaceId'>): Promise<Board> => {
  const { status, body } = await browser.request('GET', `/v1/workspaces/board?workspaceId=${workspaceId}`);
  assert.equal(status, 200, JSON.stringify(body));
  return body as unknown as Board;
};
const upload = async (one: Somebody, projectId?: string): Promise<BoardFile> => (await drop(asBrowser(one), one.workspaceId, 'photo.png', await photo(), projectId)).file as unknown as BoardFile;
const at1 = ({ referenceId, version }: BoardFile) => ({ referenceId, expectedVersion: version });
/** The two steps of the page: what else would change, and the press. */
async function remove(one: Pick<Somebody, 'browser' | 'workspaceId'>, files: BoardFile[]): Promise<{ removed: string[]; waitsForLog?: true }> {
  const { seen } = await post<{ seen: string }>(one, 'files/removal', { files: files.map(at1) });
  return post(one, 'files/remove', { files: files.map(at1), seen });
}
const entriesOf = async (workspaceId: string): Promise<Removal[]> =>
  [...(await logOf(backups, service).readAll()).values()].filter((entry) => entry.workspaceId === workspaceId).sort((a, b) => a.at.getTime() - b.at.getTime());
/** The place of the backups and the log is not there for as long as this takes. */
async function withoutLog<T>(work: () => Promise<T>): Promise<T> {
  await rename(backups.root, `${backups.root}.away`);
  try { return await work(); } finally { await rename(`${backups.root}.away`, backups.root); }
}
/** Another start, which goes on with whatever waits, until this is so. */
async function finishedBy(isDone: () => Promise<boolean>, of = service): Promise<void> {
  const config = loadConfig(of.env);
  config.http.port = 0;
  const { stop } = await startRuntime(config, createLogger('info', (line) => of.logs.push(line)));
  try { await soon(isDone, Boolean, 15_000); } finally { await stop(); }
}
const madeIn = (referenceId: string, of = service): Promise<void> => until('the sizes are made', async () => (await pictureOf(of, referenceId)).picture === 'made');
const storedOf = (workspaceId: string): Promise<string[]> => readdir(join(service.mediaRoot, 'blobs', workspaceId)).catch(() => []);
const accountCommand = async (...args: string[]): Promise<void> => { assert.equal(await runAccountCommand(args, service.env, () => undefined, createLogger('info', () => undefined)), 0); };

test('what a person deletes on the board is in the removal log before the page hears that it is done, a project too', async () => {
  const one = await somebodyAt(service, providers);
  const [first, second] = [await upload(one), await upload(one)];
  assert.equal((await boardOf(one)).removalsWaiting, 0, 'there is a log, and nothing waits for it');
  const { media_id: mediaId } = await pictureOf(service, first.referenceId);
  assert.deepEqual(await remove(one, [first]), { removed: [first.referenceId] });
  const project = await post<Project>(one, 'projects', { name: 'Goes' });
  await post(one, 'files/change', { changes: [{ ...at1(second), projects: { add: [project.projectId] } }] });
  assert.deepEqual(await post(one, 'projects/remove', { projectId: project.projectId, expectedVersion: 1, expectedFiles: 1 }), { projectId: project.projectId });
  assert.deepEqual((await entriesOf(one.workspaceId)).map(({ recordIds, mediaIds, wholeWorkspace }) => [recordIds, mediaIds, wholeWorkspace]), [[[first.referenceId], [mediaId], false], [[project.projectId], [], false]]);
  assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.removal_outbox WHERE workspace_id = $1', [one.workspaceId]), []);
  // Refused, so nothing is written down either.
  const stale = await one.browser.request('POST', '/v1/workspaces/files/remove', { workspaceId: one.workspaceId, files: [at1(second)], seen: 'something else' });
  assert.equal(stale.status, 409);
  assert.equal((await entriesOf(one.workspaceId)).length, 2);
});

test('while the log is away a deletion on the board says that it waits, the board says so until the log has it, and nothing is deleted twice', async () => {
  const one = await somebodyAt(service, providers);
  const [goes, stays] = [await upload(one), await upload(one)];
  const project = await post<Project>(one, 'projects', { name: 'Goes too' });
  const tagOf = async (): Promise<string | null> => (await one.browser.request('GET', `/v1/workspaces/board?workspaceId=${one.workspaceId}`)).headers.get('etag');
  let waiting: string | null = null;
  await withoutLog(async () => {
    assert.deepEqual(await remove(one, [goes]), { removed: [goes.referenceId], waitsForLog: true });
    assert.deepEqual(await post(one, 'projects/remove', { projectId: project.projectId, expectedVersion: 1, expectedFiles: 0 }), { projectId: project.projectId, waitsForLog: true });
    const board = await boardOf(one);
    assert.deepEqual([board.removalsWaiting, board.projects, board.files.map((file) => file.referenceId)], [2, [], [stays.referenceId]]);
    waiting = await tagOf();
    const again = await one.browser.request('POST', '/v1/workspaces/files/remove', { workspaceId: one.workspaceId, files: [at1(goes)], seen: 'x' });
    assert.deepEqual([again.status, errorIn(again)], [404, 'not_found']);
  });
  await finishedBy(async () => (await boardOf(one)).removalsWaiting === 0);
  assert.notEqual(await tagOf(), waiting, 'a page that asks with the old tag hears of it');
  assert.deepEqual((await entriesOf(one.workspaceId)).flatMap((entry) => entry.recordIds).sort(), [goes.referenceId, project.projectId].sort());
});

test('in a library that is being deleted no write of the board is taken or answered as taken, and nothing of it is shown', async () => {
  const one = await somebodyAt(service, providers);
  const second = { ...one, workspaceId: (await one.browser.request('POST', '/v1/workspaces', { name: 'Leaves' })).body.workspaceId as string };
  const file = await upload(second);
  await madeIn(file.referenceId);
  const project = await post<Project>(second, 'projects', { name: 'Inside' });
  const { seen } = await post<{ seen: string }>(second, 'files/removal', { files: [at1(file)] });
  const [given = ''] = await addressesFor(asBrowser(one), second.workspaceId, [{ name: 'late.png', sizeBytes: 9 }]);
  const { workspaceId } = second;
  const rows = () => service.database.query('SELECT r.id, r.version, (SELECT string_agg(p.name, $2) FROM model_me.projects p WHERE p.workspace_id = r.workspace_id) AS projects FROM model_me.refs r WHERE workspace_id = $1', [workspaceId, ',']);
  await withoutLog(async () => {
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser, workspaceId)).seen, workspaceId)).body, { finished: false });
    const before = await rows();
    const calls: [string, object][] = [
      ['files/change', { changes: [{ ...at1(file), origin: 'generated' }] }],
      ['files/removal', { files: [at1(file)] }],
      ['files/remove', { files: [at1(file)], seen }],
      ['projects', { name: 'Late' }],
      ['projects/rename', { projectId: project.projectId, expectedVersion: 1, name: 'Later' }],
      ['projects/remove', { projectId: project.projectId, expectedVersion: 1, expectedFiles: 0 }],
      ['uploads', { files: [{ name: 'a.png', sizeBytes: 5 }] }],
    ];
    for (const [path, body] of calls) {
      const answer = await one.browser.request('POST', `/v1/workspaces/${path}`, { workspaceId, ...body });
      assert.deepEqual([answer.status, errorIn(answer)], [404, 'not_found'], path);
    }
    assert.equal((await one.browser.request('GET', `/v1/workspaces/board?workspaceId=${workspaceId}`)).status, 404);
    for (const what of ['tiny', 'small', 'large', 'original']) assert.equal((await shown(service, asBrowser(one), at(workspaceId, file.referenceId, what))).status, 404, what);
    assert.equal((await put(given, await photo())).status, 410, 'an address from before is worth nothing');
    assert.deepEqual(await rows(), before);
  });
  await finishedBy(async () => (await mentions(service.database, [workspaceId])).length === 0);
  assert.deepEqual(await storedOf(workspaceId), []);
});

test('a write of the board and the press that deletes its library at the same moment: one after the other, whoever is first', async () => {
  const one = await somebodyAt(service, providers);
  const lone = async (): Promise<Somebody & { file: BoardFile }> => {
    const other = { ...one, workspaceId: (await one.browser.request('POST', '/v1/workspaces', { name: 'Leaves' })).body.workspaceId as string };
    return { ...other, file: await upload(other) };
  };
  const writes: ((of: Somebody & { file: BoardFile }) => [string, object])[] = [
    ({ file }) => ['files/change', { changes: [{ ...at1(file), origin: 'generated' }] }],
    () => ['projects', { name: 'Now' }],
    () => ['uploads', { files: [{ name: 'a.png', sizeBytes: 5 }] }],
  ];
  for (const write of writes) {
    const late = await lone();
    const [path, body] = write(late);
    const closes = async (of: Somebody) => press(one.browser, (await shownTo(one.browser, of.workspaceId)).seen, of.workspaceId);
    const { seen } = await shownTo(one.browser, late.workspaceId);
    const [closed, refused] = await inOrder(service.database, writesOf(late.workspaceId), () => press(one.browser, seen, late.workspaceId), () => one.browser.request('POST', `/v1/workspaces/${path}`, { workspaceId: late.workspaceId, ...body }));
    assert.deepEqual([closed.status, refused.status, errorIn(refused)], [200, 404, 'not_found'], path);

    const early = await lone();
    const [, same] = write(early);
    const shownBefore = (await shownTo(one.browser, early.workspaceId)).seen;
    const [written, answer] = await inOrder(service.database, writesOf(early.workspaceId), () => one.browser.request('POST', `/v1/workspaces/${path}`, { workspaceId: early.workspaceId, ...same }), () => press(one.browser, shownBefore, early.workspaceId));
    assert.equal(written.status, 200, path);
    // An address alone changes nothing that was shown.
    assert.deepEqual([answer.status, errorIn(answer)], path === 'uploads' ? [200, undefined] : [409, 'closing_changed'], path);
    if (path !== 'uploads') assert.equal((await closes(early)).status, 200);
  }
});

test('a blocked person, and one whose account is being closed, get no picture and send no file from the next request on, also with an address from before', async () => {
  for (const how of ['blocked', 'closing'] as const) {
    const one = await somebodyAt(service, providers);
    const file = await upload(one);
    await madeIn(file.referenceId);
    const ask = async (what: string): Promise<number> => (await shown(service, asBrowser(one), at(one.workspaceId, file.referenceId, what))).status;
    const [given = '', used = ''] = await addressesFor(asBrowser(one), one.workspaceId, [{ name: 'a.png', sizeBytes: 9 }, { name: 'b.png', sizeBytes: 9 }]);
    assert.deepEqual([await ask('tiny'), await ask('original'), (await put(used, await photo())).status], [200, 200, 201]);
    const kept = (await storedOf(one.workspaceId)).length;
    const shutOut = async (): Promise<void> => {
      for (const what of ['tiny', 'small', 'large', 'original', 'original?download=1']) assert.equal(await ask(what), 401, `${how}: ${what}`);
      assert.equal((await put(given, await photo())).status, 410, how);
      const more = await one.browser.request('POST', '/v1/workspaces/uploads', { workspaceId: one.workspaceId, files: [{ name: 'c.png', sizeBytes: 9 }] });
      assert.equal(more.status, 401);
      assert.ok((await storedOf(one.workspaceId)).length <= kept + 3, 'nothing new but the sizes of what was there');
    };
    if (how === 'blocked') {
      // One that is on its way when the block comes is not kept.
      const bytes = await photo();
      const [slowly = ''] = await addressesFor(asBrowser(one), one.workspaceId, [{ name: 'slow.png', sizeBytes: bytes.length }]);
      let release = (): void => undefined;
      const slow = fetch(slowly, { method: 'PUT', duplex: 'half', body: new ReadableStream<Uint8Array>({ start: (stream) => { stream.enqueue(bytes.subarray(0, 40)); release = () => { stream.enqueue(bytes.subarray(40)); stream.close(); }; } }) });
      await until('it is arriving', async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND status = 'uploading'", [one.workspaceId])).length === 1);
      await accountCommand('block', one.email, 'abuse');
      release();
      assert.equal((await slow).status, 410);
      await shutOut();
      assert.equal((await service.database.query('SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [one.workspaceId])).length, 2);
    } else {
      await withoutLog(async () => {
        assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: false });
        await shutOut();
      });
      await finishedBy(async () => (await mentions(service.database, [one.workspaceId, one.email])).length === 0);
      assert.deepEqual(await storedOf(one.workspaceId), []);
    }
  }
});

test('the small copies of a file are being made while its library is deleted: the file stays until the log has it, and then nothing of either is left', async () => {
  const one = await somebodyAt(service, providers);
  const { referenceId } = await upload(one);
  await madeIn(referenceId);
  const { media_id: mediaId } = await pictureOf(service, referenceId);
  await service.database.query("UPDATE model_me.media SET picture = 'not_yet' WHERE id = $1", [mediaId]);
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  const store = createLocalMediaStore(service.mediaRoot);
  try {
    await withoutLog(async () => {
      let pressed = false;
      const pictures = createPictures({ pool, logger: createLogger('error', () => undefined), store: { ...store, begin: async (...name) => {
        if (!pressed) {
          pressed = true;
          await press(one.browser, (await shownTo(one.browser)).seen);
        }
        return store.begin(...name);
      } } });
      assert.equal(await pictures.now(one.workspaceId, mediaId), 'gone');
      assert.equal(await pictures.now(one.workspaceId, mediaId), 'gone', 'and nothing is made for it any more');
      assert.equal(existsSync(join(service.mediaRoot, 'blobs', one.workspaceId, mediaId)), true, 'the log does not have it yet, so it is still there');
    });
  } finally {
    await pool.end();
  }
  await finishedBy(async () => (await mentions(service.database, [one.workspaceId])).length === 0);
  assert.deepEqual(await storedOf(one.workspaceId), []);
});

test('closing shows the projects by name, one that changes since is a change, and nothing of them is left', async () => {
  const one = await somebodyAt(service, providers);
  const project = await post<Project>(one, 'projects', { name: 'Quendolin Summer' });
  const file = await upload(one, project.projectId);
  const before = await shownTo(one.browser);
  assert.deepEqual([before.workspaces[0]?.projects, before.workspaces[0]?.projectCount], [['Quendolin Summer'], 1]);
  await post(one, 'projects/rename', { projectId: project.projectId, expectedVersion: 1, name: 'Quendolin Winter' });
  assert.equal(errorIn(await press(one.browser, before.seen)), 'closing_changed');
  const now = await shownTo(one.browser);
  assert.deepEqual(now.workspaces[0]?.projects, ['Quendolin Winter']);
  assert.deepEqual((await press(one.browser, now.seen)).body, { finished: true });
  assert.deepEqual(await mentions(service.database, [project.projectId, file.referenceId, 'quendolin']), []);
  assert.ok((await entriesOf(one.workspaceId)).some((entry) => entry.recordIds.includes(project.projectId)));
});

test('a restore brings projects and main files back as they were, takes out what was deleted on the board since, and misses no small copy', { timeout: 120_000 }, async () => {
  const one = await somebodyAt(service, providers);
  const mina = await define(one.agent, 'Mina');
  const face = await save(one.agent, 'face.jpg', { characters: [{ characterId: mina.characterId, role: 'primary_identity', main: true }] });
  const [stays, goes] = [await post<Project>(one, 'projects', { name: 'Stays' }), await post<Project>(one, 'projects', { name: 'Goes' })];
  const [kept, deleted] = [await upload(one, stays.projectId), await upload(one, goes.projectId)];
  await post(one, 'files/change', { changes: [{ ...at1(kept), projects: { add: [goes.projectId] } }] });
  for (const { referenceId } of [kept, deleted]) await madeIn(referenceId);
  const id = await create({ env: { ...service.env, DATABASE_URL: service.database.connectionString } }, backups);
  const checked = await command(['check', id], { ...service.env, DATABASE_URL: service.database.connectionString, ...backups.env });
  assert.equal(checked.code, 0, checked.printed);
  assert.doesNotMatch(checked.printed, /missing/i);

  await remove(one, [(await boardOf(one)).files.find((file) => file.referenceId === deleted.referenceId) ?? assert.fail()]);
  await post(one, 'projects/remove', { projectId: goes.projectId, expectedVersion: 1, expectedFiles: 1 });

  const into = await emptyTarget(service);
  try {
    const answer = await command(['restore', id], { ...into.env, ...backups.env });
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    const of = (database: Pick<TestService['database'], 'query'>) => Promise.all([
      'SELECT id, name, version FROM model_me.projects WHERE workspace_id = $1 ORDER BY id',
      'SELECT project_id, reference_id FROM model_me.project_refs WHERE workspace_id = $1 ORDER BY 1, 2',
      'SELECT id, version FROM model_me.refs WHERE workspace_id = $1 ORDER BY id',
      'SELECT reference_id, character_id, role, main_of FROM model_me.ref_labels WHERE workspace_id = $1 ORDER BY 1, 2',
      'SELECT id, anchor_reference_id, anchor_set_at FROM model_me.scenes WHERE workspace_id = $1 ORDER BY id',
    ].map((sql) => database.query(sql, [one.workspaceId])));
    assert.deepEqual(await of(into.database), await of(service.database), 'the same projects, files, versions and main files as where it was deleted');
    assert.deepEqual(await into.database.query('SELECT reference_id FROM model_me.ref_labels WHERE main_of IS NOT NULL AND workspace_id = $1', [one.workspaceId]), [{ reference_id: face.referenceId }]);
    assert.deepEqual(await into.database.query('SELECT 1 FROM model_me.picture_cleanup'), []);
    assert.deepEqual(await into.database.query("SELECT 1 FROM model_me.media WHERE picture = 'made'"), [], 'they are made again');
    assert.deepEqual(Object.keys(await storedIn(into.mediaRoot)).filter((name) => /\.(tiny|small|large)$/.test(name)), []);
  } finally {
    await into.close();
  }
});

test('from the first file on the board to nothing: full, sorted, some deleted, a backup from before, closed, restored', { timeout: 180_000 }, async () => {
  const cloud = await startCloud(OPEN_ENV);
  const place = cloud.backups ?? assert.fail('no backups');
  const into = await emptyTarget(cloud.service);
  const { service: here } = cloud;
  const planOf = async (one: Somebody, refresh = false) => (await one.browser.request('GET', `/v1/account/plan${refresh ? '?refresh=true' : ''}`)).body as unknown as PlanAnswer;
  try {
    const one = await somebodyAt(here, cloud.providers);
    const userId = await idOf(here, one.email);
    const ask = (sizeBytes: number, more: { name: string; sizeBytes: number }[] = []) => one.browser.request('POST', '/v1/workspaces/uploads', { workspaceId: one.workspaceId, files: [{ name: 'photo.png', sizeBytes }, ...more] });
    const refusedFor = async (code: string): Promise<void> => { const answer = await ask(5); assert.deepEqual([answer.status, errorIn(answer)], [409, code]); };
    await refusedFor('no_plan');
    const project = await post<Project>(one, 'projects', { name: 'Quendolin Harbour' });

    const page = await one.browser.request('POST', '/v1/account/plan/start', { every: 'month', trialEndsAt: (await planOf(one)).offer?.trialEndsAt ?? null });
    const trial = cloud.stripe.pay(page.body.url as string);
    await here.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [userId]);
    assert.equal((await planOf(one, true)).plan?.state, 'trial');

    // Room for exactly the files that follow, all but the last one.
    const files = await Promise.all(Array.from({ length: 5 }, () => photo()));
    const room = files.slice(0, 4).reduce((sum, bytes) => sum + bytes.length, 0);
    const browser = asBrowser(one);
    const sent = [(await drop(browser, one.workspaceId, 'one.png', files[0] ?? Buffer.alloc(0))).file as unknown as BoardFile];
    const limit = (await planOf(one)).storage.limitBytes ?? 0;
    await here.database.query('UPDATE model_me.storage_used SET bytes = $2 WHERE workspace_id = $1', [one.workspaceId, limit - room + (files[0]?.length ?? 0)]);
    const [tooLate = ''] = await addressesFor(browser, one.workspaceId, [{ name: 'late.png', sizeBytes: files[4]?.length ?? 0 }]);
    for (const bytes of files.slice(1, 4)) sent.push((await drop(browser, one.workspaceId, 'more.png', bytes)).file as unknown as BoardFile);
    const { status, body } = await put(tooLate, files[4] ?? Buffer.alloc(0));
    assert.deepEqual([status, body.error?.code], [409, 'storage_full'], 'the address was given out while there was room');
    await refusedFor('storage_full');
    // The small copies of all of them are there and count for nothing.
    for (const { referenceId } of sent) await madeIn(referenceId, here);
    assert.equal((await planOf(one)).storage.usedBytes, limit);
    const elsewhere = await one.browser.request('POST', '/v1/workspaces/uploads', { workspaceId: 'wsp_00000000000000000000000000', files: [{ name: 'a.png', sizeBytes: 5 }] });
    assert.equal(elsewhere.status, 404, 'a library that is not theirs is not there, full or not');

    // Everything else goes on: sorting, downloading, deleting.
    await post(one, 'files/change', { changes: sent.map((file) => ({ ...at1(file), projects: { add: [project.projectId] } })) });
    assert.equal((await shown(here, browser, at(one.workspaceId, sent[0]?.referenceId ?? '', 'original?download=1'))).status, 200);
    const id = await create({ env: { ...here.env, DATABASE_URL: here.database.connectionString } }, place);
    const inBackup = (await boardOf(one)).files;
    assert.equal(inBackup.length, 4);
    assert.deepEqual(await remove(one, inBackup.slice(0, 2)), { removed: inBackup.slice(0, 2).map((file) => file.referenceId) });
    assert.equal((await ask(5)).status, 200, 'deleting makes room at once');
    // Without a plan everything but uploading goes on.
    Object.assign(trial, { status: 'canceled', ended_at: Math.floor(Date.now() / 1_000) });
    await here.database.query('UPDATE model_me.billing_customers SET check_at = now() WHERE user_id = $1', [userId]);
    await planOf(one, true);
    await refusedFor('no_plan');
    const [third] = (await boardOf(one)).files;
    assert.deepEqual(await remove(one, [third ?? assert.fail()]), { removed: [third?.referenceId] });
    await post(one, 'projects/rename', { projectId: project.projectId, expectedVersion: 1, name: 'Quendolin Pier' });

    // An agent asks for the last one, and the person presses on the other page: both ways lead into one log.
    const [last = assert.fail()] = (await boardOf(one)).files;
    const asked = await ok<Waiting>(one.agent, 'library_remove', { references: [at1(last)], mutationKey: one.agent.nextKey() });
    assert.equal(asked.outcome, 'needs_approval');
    const marks = [one.email, userId, one.workspaceId, project.projectId, 'quendolin', ...sent.map((file) => file.referenceId)];
    assert.deepEqual((await press(one.browser, (await shownTo(one.browser)).seen)).body, { finished: true });
    assert.deepEqual(await mentions(here.database, marks), []);
    assert.deepEqual([...cloud.s3.objects.keys()].filter((key) => key.includes(one.workspaceId)), [], 'no file and no small copy');

    const env: NodeJS.ProcessEnv = { ...here.env, ...into.env, MEDIA_STORE: 'local' };
    const answer = await command(['restore', id], env);
    assert.equal(answer.code, 0, answer.printed + answer.logs);
    assert.deepEqual(await mentions(into.database, marks), []);
    assert.deepEqual(Object.keys(await storedIn(into.mediaRoot)), []);
  } finally {
    await into.close();
    await cloud.stop();
  }
});

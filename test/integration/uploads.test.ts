import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { promisify } from 'node:util';
import type pg from 'pg';
import { denyAllAuthenticator } from '../../src/auth/principal.ts';
import { loadSetupConfig } from '../../src/config/index.ts';
import { buildContract } from '../../src/contract/build.ts';
import { createPool } from '../../src/db/pool.ts';
import { createApp } from '../../src/http/app.ts';
import { sweepUploads } from '../../src/library/uploads.ts';
import { createLogger, silentLogger } from '../../src/logger.ts';
import { createFileRoutes } from '../../src/media/routes.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { noUsage } from '../../src/monitoring/usage.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { correct, define, find, ok, pressed, recordsOf, refusal, shoot, viaMcp } from '../support/asking.ts';
import type { SaveAnswer, Saved, Waiting } from '../support/asking.ts';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

/** Many files in one go (AGE-176): one upload, one command, one save of all of them or none. */
interface Prepared { upload: string; command: string; files: { name: string; url: string }[]; expiresAt: string; nextStep: string }

let service: TestService;
let browser: Browser;
let pool: pg.Pool;
let face: Buffer;
const folders: string[] = [];
before(async () => {
  service = await startTestService();
  browser = await signIn(service);
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  face = await readFile(fixture('face.jpg'));
});
after(async () => {
  await pool.end();
  await service.stop();
  for (const folder of folders) await rm(folder, { recursive: true, force: true });
});

const lone = async (name: string): Promise<TestAgent> => createAgent(service, browser, await createWorkspace(browser, name));
const freshFolder = async (): Promise<string> => {
  const folder = await mkdtemp(join(tmpdir(), 'model-me-uploads-'));
  folders.push(folder);
  return folder;
};
const prepare = (who: TestAgent, fileNames: string[], more: object = {}): Promise<Prepared> => ok<Prepared>(who, 'upload_prepare', { fileNames, ...more });
const put = async (url: string | undefined, body = face): Promise<number> => {
  const response = await fetch(url ?? '', { method: 'PUT', body });
  await response.arrayBuffer();
  return response.status;
};
/** Sends the same picture under every name. */
const send = async (who: TestAgent, fileNames: string[]): Promise<Prepared> => {
  const prepared = await prepare(who, fileNames);
  for (const file of prepared.files) assert.equal(await put(file.url), 201);
  return prepared;
};
const numbered = (count: number): string[] => Array.from({ length: count }, (_, index) => `photo ${String(index + 1).padStart(2, '0')}.jpg`);
const called = (names: string[], fields: (index: number) => object = () => ({})): object[] => names.map((name, index) => ({ name, origin: 'captured', ...fields(index) }));
const run = (shell: string, args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> =>
  promisify(execFile)(shell, args, { cwd }).then(({ stdout, stderr }) => ({ code: 0, stdout, stderr }), (error: unknown) => error as { code: number; stdout: string; stderr: string });
/** One rejected call: its code, and for each fault where it is and what it says. */
const faults = async (who: TestAgent, call: object): Promise<{ code: string; at: string[]; said: string }> => {
  const { status, error } = await who.op('reference_save', call);
  assert.notEqual(status, 200);
  return { code: error.code, at: (error.issues ?? []).map((issue) => issue.path), said: (error.issues ?? []).map((issue) => issue.message).join('\n') };
};

test('twenty files are prepared, sent and saved in one call each, and every one is found with what was said about it', async () => {
  const who = await lone('Twenty');
  const [mina, tom] = [await define(who, 'Mina'), await define(who, 'Tom')];
  const names = numbered(20);
  const { upload } = await send(who, names);
  const answer = await ok<SaveAnswer>(who, 'reference_save', {
    mutationKey: who.nextKey(), upload,
    files: called(names, (index) => ({
      description: `picture number${String(index + 1)}x`, characters: index % 2 === 0 ? [{ characterId: mina.characterId, role: 'primary_identity' }] : [{ characterId: tom.characterId }],
    })),
  });
  assert.deepEqual([answer.outcome, answer.files.length, answer.replayed], ['saved', 20, false]);
  assert.deepEqual(answer.files.map((file) => file.defaultedRoles), names.map((_, index) => (index % 2 === 0 ? [] : [tom.characterId])));
  assert.match(answer.notice ?? '', /secondary_context.*reference_correct/);
  assert.deepEqual(answer.files.map((file) => file.name), names);
  const nameless = answer.files.map((file) => ({ ...file, name: undefined }));
  assert.doesNotMatch(JSON.stringify({ ...answer, files: nameless }), /photo|picture|Mina|Tom/, 'no other word that anybody wrote');
  for (const [index, name] of names.entries()) {
    const { references } = await find(who, { query: `number${String(index + 1)}x` });
    assert.deepEqual(references.map((item) => [item.referenceId, item.fileName, item.characters.map((person) => person.name)]), [[answer.files[index]?.referenceId, name, [index % 2 === 0 ? 'Mina' : 'Tom']]]);
  }
  assert.deepEqual((await find(who, { limit: 20 })).references.map((item) => item.fileName), [...names].reverse(), 'newest first is the list backwards');
});

test('the answer to a prepared upload: one id, a line and an address for each name, no name in an address, and how long a file waits', async () => {
  const who = await lone('Prepared');
  const names = ['Mina Park.jpg', 'voice.mp3'];
  const prepared = await prepare(who, names);
  assert.match(prepared.upload, /^upl_[0-9a-z]{26}$/);
  assert.deepEqual(prepared.files.map((file) => file.name), names);
  assert.equal(new Set(prepared.files.map((file) => file.url)).size, 2);
  const lines = prepared.command.split('\n');
  assert.equal(lines.length, 2);
  for (const [index, line] of lines.entries()) {
    assert.ok(line.startsWith('curl ') && line.includes(names[index] ?? '') && line.endsWith(` "${prepared.files[index]?.url ?? ''}"`), line);
    assert.match(prepared.files[index]?.url ?? '', /^http:\/\/127\.0\.0\.1:\d+\/v1\/files\/once\/[A-Za-z0-9_-]{43}$/);
  }
  assert.match(prepared.nextStep, /waits 24 hours to be saved/);
  const twenty = await prepare(who, Array.from({ length: 20 }, (_, index) => `IMG_20${String(index + 10)}.jpg`));
  assert.ok(twenty.command.length < 4_000, `${String(twenty.command.length)} characters`);

  assert.deepEqual(await refusal(who, 'upload_prepare', { fileNames: ['a.jpg', 'b.jpg', 'a.jpg', 'Zo\u00eb.jpg', 'Zoe\u0308.jpg'] }), [400, 'invalid_input', ['fileNames.2', 'fileNames.4']], 'the same name twice, in one encoding or two');
  for (const bad of ['a/b.jpg', 'C:\\a.jpg', '..', '.', '', 'a\nb.jpg', 'a\rb.jpg', 'a\u2028b.jpg', 'a\u0000b', 'x'.repeat(256)]) {
    const [, code, at] = await refusal(who, 'upload_prepare', { fileNames: ['fine.jpg', bad] });
    assert.deepEqual([code, [...new Set(at)]], ['invalid_input', ['fileNames.1']], JSON.stringify(bad));
  }
  assert.deepEqual(await refusal(who, 'upload_prepare', { fileNames: numbered(21) }), [400, 'invalid_input', ['fileNames']]);
  assert.deepEqual(await refusal(who, 'upload_prepare', { fileNames: ['a"b.jpg'], windows: true }), [400, 'invalid_input', ['fileNames.0']]);
  assert.ok((await prepare(who, ['a.jpg'], { windows: true })).command.startsWith('curl.exe '));
});

test('one save is all or nothing, and the answer names every wrong entry of twenty at once', async () => {
  const who = await lone('Wrong entries');
  const mina = await define(who, 'Mina');
  const names = numbered(20);
  const prepared = await prepare(who, names);
  const refused = Buffer.from('words, not a picture. '.repeat(20));
  for (const [index, file] of prepared.files.entries()) {
    if (index === 3) assert.equal(await put(file.url, refused), 415);
    else if (index !== 5) assert.equal(await put(file.url), 201);
  }
  const good = called(names, () => ({ characters: [{ characterId: mina.characterId }] }));
  const nobody = 'chr_00000000000000000000000000';
  const files = good.with(1, { ...good[1], name: 'photo 2.jpg' }).with(7, { ...good[7], characters: [{ characterId: mina.characterId }, { characterId: nobody }] })
    .with(9, { ...good[9], sceneId: 'scn_00000000000000000000000000' }).with(11, { ...good[10] }).with(13, { ...good[13], characters: [{ characterId: mina.characterId }, { characterId: mina.characterId }] });
  const call = { mutationKey: who.nextKey(), upload: prepared.upload, files };
  const wrong = await faults(who, call);
  assert.equal(wrong.code, 'invalid_input');
  assert.deepEqual(wrong.at, ['files.1.name', 'files.3.name', 'files.5.name', 'files.7.characters.1.characterId', 'files.9.sceneId', 'files.11.name', 'files.13.characters.1.characterId']);
  for (const said of [/photo 2\.jpg was never named/, /photo 04\.jpg was not kept\. The file is not one of the supported formats/, /photo 06\.jpg did not arrive/, /photo 08\.jpg: no such character/, /photo 10\.jpg: no such scene/, /photo 11\.jpg is listed more than once/, /photo 14\.jpg: the same character/]) assert.match(wrong.said, said);
  assert.deepEqual((await find(who)).references, [], 'nothing was saved');
  assert.deepEqual(((await viaMcp(service, who, 'reference_save', call)) as { error: { issues: { path: string }[] } }).error.issues.map((issue) => issue.path), wrong.at, 'nor over the other transport');
  assert.deepEqual((await find(who)).references, []);
  assert.deepEqual((await find(who)).references, []);
  // One kind of fault keeps its own code.
  assert.equal((await faults(who, { ...call, files: [good[3], good[5]] })).code, 'media_not_ready');
  assert.equal((await faults(who, { ...call, files: [{ ...good[0], name: 'other.jpg' }] })).code, 'not_found');

  // Only what failed is sent again, to the same upload, with a name put right beside it; then the same key works.
  const again = await prepare(who, ['photo 04.jpg', 'photo 06.jpg', 'extra.jpg'], { upload: prepared.upload });
  assert.equal(again.upload, prepared.upload);
  assert.equal(await put(prepared.files[5]?.url), 410, 'the new address took the place of the unused one');
  for (const file of again.files) assert.equal(await put(file.url), 201);
  assert.deepEqual(await refusal(who, 'upload_prepare', { upload: prepared.upload, fileNames: ['photo 01.jpg', 'new.jpg'] }), [400, 'invalid_input', ['fileNames.0']], 'it arrived already');
  const saved = await ok<SaveAnswer>(who, 'reference_save', { ...call, files: good });
  assert.equal(saved.files.length, 20);
  // The rest of the upload is saved by a later call, and what is saved is not saved twice.
  const rest = { ...call, mutationKey: who.nextKey(), files: called(['extra.jpg']) };
  const twice = await faults(who, { ...rest, files: [...called(['extra.jpg']), good[0]] });
  assert.deepEqual([twice.code, twice.at], ['media_already_saved', ['files.1.name']]);
  assert.ok(twice.said.includes(saved.files[0]?.referenceId ?? '-'), 'and says as what');
  assert.equal((await ok<SaveAnswer>(who, 'reference_save', rest)).files.length, 1);
  assert.equal((await find(who, { limit: 50 })).references.length, 21);
});

test('the same save sent again, while the first is still running and after it, saves once and answers the same', async () => {
  const who = await lone('Again');
  const names = numbered(20);
  const { upload } = await send(who, names);
  const call = { mutationKey: who.nextKey(), upload, files: called(names) };
  // Each id stands beside the name its file was sent by.
  const answers = await Promise.all(Array.from({ length: 4 }, () => ok<SaveAnswer>(who, 'reference_save', call)));
  answers.push(await ok<SaveAnswer>(who, 'reference_save', call));
  assert.equal(answers.filter((answer) => !answer.replayed).length, 1);
  for (const answer of answers) assert.deepEqual(answer.files, answers[0]?.files);
  assert.deepEqual(answers[0]?.files.map((file) => file.name), names);
  const byId = new Map((await find(who, { limit: 50 })).references.map((item) => [item.referenceId, item.fileName]));
  for (const file of answers[0].files) assert.equal(byId.get(file.referenceId), file.name);
  assert.equal(byId.size, 20);
  assert.deepEqual(await refusal(who, 'reference_save', { ...call, files: called(names.slice(1)) }), [409, 'mutation_key_reused', []]);
  // Two different calls for the same files at once: one saves them, the other hears that they are saved.
  const more = await send(who, ['one.jpg', 'two.jpg']);
  const both = await Promise.all([0, 1].map(() => who.op('reference_save', { mutationKey: who.nextKey(), upload: more.upload, files: called(['one.jpg', 'two.jpg']) })));
  assert.deepEqual(both.map((answer) => answer.status).sort(), [200, 409]);
});

test('trap 1: the last file of the list is the latest frame of its scene, also when many are saved within one millisecond', async (t) => {
  const who = await lone('Order');
  const mina = await define(who, 'Mina');
  const names = numbered(20);
  for (let round = 0; round < 12; round += 1) {
    const place = await shoot(who, `Shoot ${String(round)}`);
    const { upload } = await send(who, names);
    // The clock stands still while they are saved, as it does for the service on a fast computer. The service runs in this process.
    const moment = Date.now();
    const clock = t.mock.method(Date, 'now', () => moment);
    const { files } = await ok<SaveAnswer>(who, 'reference_save', { mutationKey: who.nextKey(), upload, files: called(names, () => ({ sceneId: place.sceneId, characters: [{ characterId: mina.characterId }] })) });
    clock.mock.restore();
    // The first ten characters of the random part are the millisecond.
    assert.equal(new Set(files.map((file) => file.referenceId.slice(4, 14))).size, 1, 'all ids share a millisecond, which is what this is about');
    const listed = (await find(who, { sceneId: place.sceneId, limit: 50 })).references;
    assert.deepEqual(listed.map((item) => item.referenceId), files.map((file) => file.referenceId).reverse());
    const { scene } = await ok<{ scene: { previousFrame: Saved } }>(who, 'reference_retrieve', { characters: [{ by: 'id', characterId: mina.characterId }], intent: { kind: 'continue_scene', sceneId: place.sceneId } });
    assert.equal(scene.previousFrame.fileName, names.at(-1));
  }
});

const everything = async (): Promise<string> => {
  const tables = await service.database.query<{ name: string }>("SELECT format('%I.%I', table_schema, table_name) AS name FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema') AND table_type = 'BASE TABLE'");
  const rows = await Promise.all(tables.map(({ name }) => service.database.query<{ t: string | null }>(`SELECT string_agg(x::text, ' ') AS t FROM ${name} x`)));
  return rows.map(([row]) => row?.t ?? '').join(' ');
};

test('trap 2: once saved, a name stands only in the reference, so a correction and a removal really take it away', async () => {
  const who = await lone('Old words');
  const names = ['quendolin-one.jpg', 'quendolin-two.jpg', 'quendolin-left.jpg'];
  const { upload } = await send(who, names);
  const call = { mutationKey: who.nextKey(), upload, files: called(names.slice(0, 2)) };
  const first = await ok<SaveAnswer>(who, 'reference_save', call);
  const { files } = first;
  assert.deepEqual(files.map((file) => file.name), names.slice(0, 2));
  assert.equal((await everything()).split('quendolin').length - 1, 3, 'two references, and one name that is still waiting');
  await correct(who, files[0] ?? assert.fail(), { fileName: 'plain.jpg' });
  const again = await ok<SaveAnswer>(who, 'reference_save', call);
  assert.deepEqual(again, { ...first, replayed: true }, 'the names come from the call itself, not from anything that was kept');
  assert.ok(!(await everything()).includes('quendolin-one'));
  // By its new name it is known as saved; the old one is not known at all.
  assert.equal((await faults(who, { ...call, mutationKey: who.nextKey(), files: called(['quendolin-one.jpg']) })).code, 'not_found');
  assert.equal((await faults(who, { ...call, mutationKey: who.nextKey(), files: called(['plain.jpg']) })).code, 'media_already_saved');
});

test('trap 3: when one file of a save was removed, the same save sent again brings nothing back and does not claim it', async () => {
  const who = await lone('Partly removed');
  const { upload } = await send(who, ['stays.jpg', 'goes.jpg']);
  const call = { mutationKey: who.nextKey(), upload, files: called(['stays.jpg', 'goes.jpg']) };
  const { files } = await ok<SaveAnswer>(who, 'reference_save', call);
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', { references: [{ referenceId: files[1]?.referenceId, expectedVersion: 1 }], mutationKey: who.nextKey() });
  assert.equal((await pressed(browser, approvalUrl)).status, 200);
  assert.deepEqual(await refusal(who, 'reference_save', call), [409, 'already_done', []]);
  assert.deepEqual((await find(who)).references.map((item) => item.fileName), ['stays.jpg']);
  assert.ok(!(await everything()).includes('goes.jpg'));
  const anew = await faults(who, { ...call, mutationKey: who.nextKey() });
  assert.deepEqual([anew.code, anew.at], ['invalid_input', ['files.0.name', 'files.1.name']]);
});

test('an address takes its one file once; another workspace and a made-up id know nothing of an upload, and another agent of the workspace can finish it', async () => {
  const who = await lone('Mine');
  const stranger = await lone('Theirs');
  const colleague = await createAgent(service, browser, who.workspaceId, 'colleague');
  const { upload, files } = await prepare(who, ['a.jpg', 'b.jpg']);
  assert.deepEqual([await put(files[0]?.url), await put(files[0]?.url)], [201, 410]);
  for (const id of [upload, 'upl_00000000000000000000000000']) {
    assert.deepEqual(await refusal(stranger, 'reference_save', { mutationKey: stranger.nextKey(), upload: id, files: called(['a.jpg']) }), [404, 'not_found', ['upload']]);
    assert.deepEqual(await refusal(stranger, 'upload_prepare', { upload: id, fileNames: ['b.jpg'] }), [404, 'not_found', ['upload']]);
  }
  assert.equal((await ok<SaveAnswer>(colleague, 'reference_save', { mutationKey: colleague.nextKey(), upload, files: called(['a.jpg']) })).files.length, 1);
});

test('the same file sent twice at once: whichever is told 201 can be saved', async () => {
  const who = await lone('At once');
  for (let round = 0; round < 5; round += 1) {
    const first = await prepare(who, ['a.jpg']);
    const { port, pathname } = new URL(first.files[0]?.url ?? '');
    // The first is still arriving when a second address is asked for.
    const slow = http.request({ host: '127.0.0.1', port, path: pathname, method: 'PUT', headers: { 'content-length': face.length } });
    const answered = new Promise<number>((resolve, reject) => { slow.on('response', (response) => { response.resume(); resolve(response.statusCode ?? 0); }).on('error', reject); });
    slow.write(face.subarray(0, 1_000));
    for (let tries = 0; tries < 200; tries += 1) {
      if ((await service.database.query("SELECT 1 FROM model_me.media WHERE status = 'uploading' AND workspace_id = $1", [who.workspaceId])).length > 0) break;
      await wait(5);
    }
    const second = await prepare(who, ['a.jpg'], { upload: first.upload });
    slow.end(face.subarray(1_000));
    assert.deepEqual((await Promise.all([answered, put(second.files[0]?.url)])).sort(), [201, 410]);
    assert.equal((await ok<SaveAnswer>(who, 'reference_save', { mutationKey: who.nextKey(), upload: first.upload, files: called(['a.jpg']) })).files.length, 1);
  }
});

test('while one file is arriving the other addresses of its upload do not run out; what ran out stays out, and none outlasts the upload', async () => {
  const who = await lone('Slow');
  // The same routes over the same database, looking after the others every few milliseconds instead of every minute.
  const server = http.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const ready = () => Promise.resolve({ database: 'ok', schema: 'current', media: 'ok' } as const);
  const registry = buildRegistry({ version: 'test', edition: 'community', readiness: ready, pool });
  const { app, close } = createApp({
    http: { allowedHosts: ['127.0.0.1'], allowedOrigins: ['127.0.0.1'], maxBodyBytes: 65_536 },
    version: 'test', registry, authenticator: denyAllAuthenticator, logger: silentLogger, readiness: ready, contract: buildContract(registry),
    files: (authenticate) => createFileRoutes({ pool, store: createLocalMediaStore(service.mediaRoot), logger: silentLogger, usage: noUsage, admitted: () => true, pictures: { soon: () => undefined }, removeFiles: () => undefined, browserOrigins: [], maxUploadBytes: 1_000_000, idleTimeoutMs: 10_000, active: new Set(), abandonAfterMs: 86_400_000, keepWaitingEveryMs: 10 }, authenticate),
  });
  server.on('request', (req, res) => { app(req, res); });
  try {
    const { upload, files } = await prepare(who, ['first.jpg', 'last.jpg', 'late.jpg']);
    const other = await prepare(who, ['elsewhere.jpg']);
    const left = async (id: string): Promise<Record<number, number>> =>
      Object.fromEntries((await service.database.query<{ p: number; s: number }>('SELECT upload_position AS p, extract(epoch FROM expires_at - now())::float8 AS s FROM model_me.file_addresses WHERE upload_id = $1', [id])).map((row) => [row.p, row.s]));
    const setLeft = (seconds: number, position: number) =>
      service.database.query("UPDATE model_me.file_addresses SET expires_at = now() + $1 * interval '1 second' WHERE workspace_id = $2 AND upload_position = $3", [seconds, who.workspaceId, position]);
    const request = http.request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, path: new URL(files[0]?.url ?? '').pathname, method: 'PUT', headers: { 'content-length': face.length } });
    const answered = new Promise<number>((resolve, reject) => { request.on('response', (response) => { response.resume(); resolve(response.statusCode ?? 0); }).on('error', reject); });
    await setLeft(-1, 3);
    request.write(face.subarray(0, 1_000));
    for (let tries = 0; tries < 200 && 1 in (await left(upload)); tries += 1) await wait(5);
    await service.database.query("UPDATE model_me.file_addresses SET expires_at = now() + interval '30 seconds' WHERE workspace_id = $1 AND upload_position <> 3", [who.workspaceId]);
    await wait(100);
    const during = await left(upload);
    assert.ok((during[2] ?? 0) > 590 && (during[2] ?? 0) <= 600, 'ten minutes from now');
    assert.ok((during[3] ?? 0) < 0, 'that one had run out');
    assert.ok(((await left(other.upload))[1] ?? 0) < 31, 'another upload is not concerned');
    await service.database.query("UPDATE model_me.upload_files SET expires_at = now() + interval '60 seconds' WHERE upload_id = $1", [upload]);
    await wait(100);
    assert.ok(((await left(upload))[2] ?? 0) <= 60, 'never longer than the upload');
    request.end(face.subarray(1_000));
    assert.equal(await answered, 201);
    assert.equal(await put(files[1]?.url), 201);
    assert.equal(await put(files[2]?.url), 410);
  } finally {
    await close();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
  }
});

test('an upload that is over is gone with its names, and the cleanup sees nothing of the others', async () => {
  const who = await lone('Over');
  const kept = await prepare(who, ['kept-canary.jpg']);
  const over = await prepare(who, ['over-canary.jpg']);
  await service.database.query("UPDATE model_me.upload_files SET expires_at = now() - interval '1 second' WHERE upload_id = $1", [over.upload]);
  assert.deepEqual(await refusal(who, 'reference_save', { mutationKey: who.nextKey(), upload: over.upload, files: called(['over-canary.jpg']) }), [404, 'not_found', ['upload']]);
  assert.deepEqual((await pool.query<{ name: string }>('SELECT name FROM model_me.upload_files')).rows.map((row) => row.name), ['over-canary.jpg'], 'acting for nobody, only what is over');
  const stranger = await lone('Looks on');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("SELECT set_config('model_me.workspace_id', $1, true)", [stranger.workspaceId]);
    assert.deepEqual((await client.query('SELECT 1 FROM model_me.upload_files')).rows, [], 'nor does another workspace');
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  await sweepUploads(pool);
  const left = await everything();
  assert.deepEqual([left.includes('over-canary'), left.includes('kept-canary')], [false, true]);
  assert.equal(await put(over.files[0]?.url), 410);
  assert.equal(await put(kept.files[0]?.url), 201);
});

test('the largest list with long descriptions fits, and one that does not is told to send fewer', async () => {
  const who = await lone('Large');
  const mina = await define(who, 'Mina');
  const names = numbered(20);
  const { upload } = await send(who, names);
  const tags = Array.from({ length: 6 }, (_, index) => ({ category: `category ${String(index)}`, value: `a value of a usual length ${String(index)}` }));
  const call = { mutationKey: who.nextKey(), upload, files: called(names, () => ({ description: 'd'.repeat(1_000), tags, characters: [{ characterId: mina.characterId, role: 'primary_identity', tags: [...tags, ...tags.map((tag) => ({ ...tag, value: `${tag.value} more` }))] }] })) };
  const size = JSON.stringify(call).length;
  assert.ok(size > 45_000 && size < 65_536, String(size));
  const tooMuch = { ...call, files: called(names, () => ({ description: '\u00e9'.repeat(1_000), tags: [...tags, ...tags], characters: [{ characterId: mina.characterId, tags: [...tags, ...tags] }] })) };
  assert.ok(Buffer.byteLength(JSON.stringify(tooMuch)) > 65_536);
  const { status, error } = await who.op('reference_save', tooMuch);
  assert.deepEqual([status, error.code], [413, 'payload_too_large']);
  assert.match((error as unknown as { message: string }).message, /send fewer/);
  await assert.rejects(viaMcp(service, who, 'reference_save', tooMuch), /send fewer/, 'an MCP client shows it, too');
  assert.equal((await ok<SaveAnswer>(who, 'reference_save', call)).files.length, 20);
});

/** Names that would break out of a careless command, each of them possible on Linux and macOS. */
const HOSTILE = [
  "it's Mina's.jpg", 'say "hi".jpg', '`touch broken`.jpg', '$(touch broken).jpg', '$HOME ${HOME}.jpg', '100% %{http_code} %%.jpg', '-o broken.jpg', '--config.jpg', ' spaces at both ends ',
  'a;b&c|d>e<f.jpg', "';touch broken;'.jpg", "\u2019;touch broken;\u2018.jpg", '[1-3]{a,b}*?.jpg', '!important!!.jpg', '~root #hash.jpg', '@file.jpg', 'Zoe\u0308 \u7f8e\u5948 \ud83c\udfac.jpg', "'''.jpg",
];

/** Runs a prepared command over files of these names, one of them missing and one no picture, and checks every line. */
async function throughAShell(who: TestAgent, runIt: (command: string, folder: string) => Promise<{ stdout: string; stderr: string }>, names: string[], more: object = {}): Promise<void> {
  const folder = await freshFolder();
  for (const name of names) await copyFile(fixture('face.jpg'), join(folder, name));
  await writeFile(join(folder, 'broken.png'), 'words, not a picture. '.repeat(20));
  const all = [...names.slice(0, 2), 'broken.png', 'missing.jpg', ...names.slice(2)];
  assert.ok(all.length <= 20);
  const { upload, command } = await prepare(who, all, more);
  const { stdout, stderr } = await runIt(command, folder);
  const lines = stdout.replaceAll('\r', '').split('\n').filter((line) => line !== '');
  assert.equal(lines.length, all.length, stdout);
  for (const [index, name] of all.entries()) {
    const status = name === 'broken.png' ? '415' : name === 'missing.jpg' ? '000' : '201';
    assert.ok(lines[index]?.endsWith(`: ${status} ${name}`), `${name}: ${lines[index] ?? ''}`);
  }
  assert.match(lines[2] ?? '', /unsupported_file_type/);
  assert.match(stderr, /missing\.jpg/);
  await assert.rejects(readFile(join(folder, 'broken')), 'nothing broke out');
  // Only the failed ones again, and then all of them are saved by the names they have.
  await copyFile(fixture('side.png'), join(folder, 'broken.png'));
  await copyFile(fixture('face.jpg'), join(folder, 'missing.jpg'));
  const again = await prepare(who, ['broken.png', 'missing.jpg'], { upload, ...more });
  assert.equal((await runIt(again.command, folder)).stdout.match(/: 201 /g)?.length, 2);
  const { files } = await ok<SaveAnswer>(who, 'reference_save', { mutationKey: who.nextKey(), upload, files: called(all) });
  assert.deepEqual((await recordsOf(who, files.map((file) => file.referenceId))).map((item) => item.fileName), all);
}

/** Asked without waiting: the runner would take a pause between two tests for the end of the file. */
const without = (shell: string): string | false => (spawnSync(shell, ['-c', 'exit 0']).status === 0 ? false : `${shell} is not on this machine`);

for (const shell of ['bash', 'sh']) {
  test(`the real command in ${shell}: hostile names arrive as they are, and a broken file and a missing one stop nobody`, async () => {
    const who = await lone(`Shell ${shell}`);
    await throughAShell(who, (command, folder) => run(shell, ['-c', command], folder), HOSTILE);
  });
}

for (const [shell, args] of [['zsh', ['-f', '-c']], ['pwsh', ['-NoProfile', '-NonInteractive', '-Command']]] as const) {
  test(`the real command in ${shell}`, { skip: without(shell) }, async () => {
    const who = await lone(`Shell ${shell}`);
    await throughAShell(who, (command, folder) => run(shell, [...args, command], folder), HOSTILE);
  });
}

test('the command for Windows, with arguments passed on the way Windows PowerShell 5.1 does it', { skip: without('pwsh') }, async () => {
  const who = await lone('Windows');
  const legacy = "$PSNativeCommandArgumentPassing = 'Legacy'\nSet-Alias curl.exe curl\n";
  // What a Windows file name can hold.
  const names = HOSTILE.filter((name) => !/[<>:"|?*]/.test(name));
  assert.ok(names.length >= 10);
  await throughAShell(who, (command, folder) => run('pwsh', ['-NoProfile', '-NonInteractive', '-Command', legacy + command], folder), names, { windows: true });
});

test('a path can be put in place of ./', async () => {
  const who = await lone('Path');
  const folder = await freshFolder();
  await mkdir(join(folder, 'from here'));
  await copyFile(fixture('face.jpg'), join(folder, 'from here', 'a b.jpg'));
  const { command } = await prepare(who, ['a b.jpg']);
  const { code, stdout } = await run('sh', ['-c', command.replace('./', `'${folder}/from here'/`)], '/');
  assert.deepEqual([code, /: 201 a b\.jpg\n$/.test(stdout)], [0, true], stdout);
});

test('no name, upload id or address is in the log', () => {
  const log = service.logs.join('');
  assert.match(log, /"operation":"upload_prepare"/);
  assert.doesNotMatch(log, /upl_|photo \d|\.jpg|quendolin|canary|files\/once\/(?!:address)|operation.internal_error/);
});

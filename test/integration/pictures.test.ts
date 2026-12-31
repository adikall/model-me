import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readdir, readFile, unlink } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import express from 'express';
import type pg from 'pg';
import sharp from 'sharp';
import { createPictureRoutes } from '../../src/account/picture-routes.ts';
import type { OwnerSessions } from '../../src/auth/owner-session.ts';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { ClassifiedError } from '../../src/diagnostics.ts';
import { createLogger } from '../../src/logger.ts';
import { createPictures } from '../../src/media/pictures.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { OperationError } from '../../src/ops/errors.ts';
import { save } from '../support/asking.ts';
import { addressesFor, at, drop, nothingStays, pictureOf, put, shown, until } from '../support/board-files.ts';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { held, photo, upright } from '../support/photos.ts';

/** The files of a library in the browser of the person who has it (decision 0023). */
let service: TestService;
let person: Browser;
let who: TestAgent;
let pool: pg.Pool;
let store: MediaStore;
const quiet = createLogger('error', () => undefined);
before(async () => {
  service = await startTestService();
  person = await signIn(service);
  who = await lone('Board');
  pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, quiet);
  store = createLocalMediaStore(service.mediaRoot);
});
after(async () => {
  await pool.end();
  await service.stop();
});
const lone = async (name: string): Promise<TestAgent> => createAgent(service, person, await createWorkspace(person, name));
const SIZES = ['tiny', 'small', 'large'] as const;
const names = (workspaceId = who.workspaceId): Promise<string[]> => readdir(join(service.mediaRoot, 'blobs', workspaceId));
const ask = (referenceId: string, what: string, init?: Parameters<typeof shown>[3], workspaceId = who.workspaceId) => shown(service, person, at(workspaceId, referenceId, what), init);
const made = (referenceId: string): Promise<void> => until('the sizes are made', async () => (await pictureOf(service, referenceId)).picture === 'made');
let seed = 0;
/** A small photo like no other. */
const another = async (width = 90, height = 60): Promise<Buffer> => {
  seed += 1;
  return sharp({ create: { width, height, channels: 3, background: { r: seed % 256, g: 40, b: 200 } } }).png().toBuffer();
};
/** As it was before there were small pictures, or as an agent's file is before anybody looked. */
const forget = async (referenceId: string): Promise<string> => {
  const { media_id: mediaId } = await pictureOf(service, referenceId);
  await service.database.query("UPDATE model_me.media SET picture = 'not_yet', colour = NULL, hue = NULL WHERE id = $1", [mediaId]);
  for (const size of SIZES) await unlink(join(service.mediaRoot, 'blobs', who.workspaceId, `${mediaId}.${size}`)).catch(() => undefined);
  return mediaId;
};

test('a photo a person sends is in the library the moment it arrived, and its three sizes follow by themselves', async () => {
  const bytes = await held(6);
  const { alreadyThere, file } = await drop(person, who.workspaceId, 'IMG_2041.jpg', bytes);
  assert.equal(alreadyThere, false);
  assert.deepEqual([file.fileName, file.origin, file.description, file.projectIds, file.width, file.height, file.picture], ['IMG_2041.jpg', 'unknown', '', [], 300, 400, 'not_yet']);
  await made(file.referenceId);
  const row = await pictureOf(service, file.referenceId);
  assert.ok(row.colour !== null && row.hue !== null && Math.abs(row.hue - 230) < 12, JSON.stringify(row));
  for (const [size, shape] of [['tiny', [72, 96]], ['small', [300, 400]], ['large', [300, 400]]] as const) {
    const answer = await ask(file.referenceId, size);
    assert.equal(answer.status, 200);
    const { format, width, height } = await sharp(answer.bytes).metadata();
    assert.deepEqual([format, width, height], ['webp', ...shape]);
    assert.deepEqual(
      ['content-type', 'cache-control', 'cdn-cache-control', 'etag', 'x-content-type-options', 'cross-origin-resource-policy', 'set-cookie', 'access-control-allow-origin'].map((name) => answer.headers.get(name)),
      ['image/webp', 'private, max-age=86400', 'no-store', '"1"', 'nosniff', 'same-origin', null, null],
    );
    const again = await ask(file.referenceId, size, { headers: { 'if-none-match': '"1"' } });
    assert.deepEqual([again.status, again.bytes.length, again.headers.get('cache-control'), again.headers.get('cdn-cache-control'), again.headers.get('etag')], [304, 0, 'private, max-age=86400', 'no-store', '"1"']);
    const reloaded = await ask(file.referenceId, size, { headers: { 'if-none-match': '"1"', 'cache-control': 'no-cache' } });
    assert.equal(reloaded.status, 200, 'cache: reload really asks');
  }
});

test('the original comes as it is, by ranges too, runs nothing, and is downloaded under its name', async () => {
  const clip = await readFile(fixture('clip.mp4'));
  const saved = await save(who, 'clip.mp4', { description: 'Mina waves' });
  const whole = await ask(saved.referenceId, 'original');
  assert.deepEqual([whole.status, whole.bytes.equals(clip)], [200, true]);
  assert.deepEqual(
    ['content-type', 'cache-control', 'cdn-cache-control', 'etag', 'accept-ranges', 'content-security-policy', 'x-content-type-options', 'cross-origin-resource-policy', 'content-disposition'].map((name) => whole.headers.get(name)),
    ['video/mp4', 'private, no-cache', 'no-store', '"1"', 'bytes', "default-src 'none'; sandbox", 'nosniff', 'same-origin', 'inline'],
  );
  const part = await ask(saved.referenceId, 'original', { headers: { range: 'bytes=100-199' } });
  assert.deepEqual([part.status, part.headers.get('content-range'), part.bytes.equals(clip.subarray(100, 200)), part.headers.get('cdn-cache-control')], [206, `bytes 100-199/${String(clip.length)}`, true, 'no-store']);
  const beyond = await ask(saved.referenceId, 'original', { headers: { range: 'bytes=99999999-' } });
  assert.deepEqual([beyond.status, beyond.code, beyond.headers.get('cache-control')], [416, 'range_not_satisfiable', 'no-store']);
  const again = await ask(saved.referenceId, 'original', { headers: { 'if-none-match': '"1"' } });
  assert.deepEqual([again.status, again.bytes.length, again.headers.get('cache-control')], [304, 0, 'private, no-cache']);
  const head = await ask(saved.referenceId, 'original', { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('content-length')], [200, String(clip.length)]);
  const kept = await ask(saved.referenceId, 'original?download=1');
  assert.match(kept.headers.get('content-disposition') ?? '', /^attachment; filename="[^"]+\.mp4"$/);
});

test('whoever may not see a file learns nothing about it: signed out, elsewhere, another person, a file that is not there', async () => {
  const theirs = await lone('Of somebody else');
  const hidden = await save(theirs, 'face.jpg');
  await made(hidden.referenceId);
  await service.database.query(`INSERT INTO model_me_auth."user" ("id", "name", "email", "emailVerified", "createdAt", "updatedAt") VALUES ('other-person', 'Other', 'other@example.test', true, now(), now())`);
  await service.database.query("UPDATE model_me.workspaces SET owner_user_id = 'other-person' WHERE id = $1", [theirs.workspaceId]);
  const mine = await drop(person, who.workspaceId, 'mine.png', await another());
  await made(mine.file.referenceId);
  const missing = `ref_${'0'.repeat(26)}`;
  for (const what of [...SIZES, 'original']) {
    const refusals = await Promise.all([
      ask(hidden.referenceId, what, {}, theirs.workspaceId),
      ask(hidden.referenceId, what),
      ask(mine.file.referenceId, what, {}, theirs.workspaceId),
      ask(missing, what),
      ask('ref_x', what),
      ask(hidden.referenceId, what, { headers: { 'if-none-match': '"1"' } }, theirs.workspaceId),
    ]);
    for (const refused of refusals) {
      assert.deepEqual([refused.status, refused.code, refused.headers.get('cache-control'), refused.headers.get('cdn-cache-control'), refused.headers.get('etag')], [404, 'not_found', 'no-store', 'no-store', null]);
    }
    const out = await shown(service, null, at(who.workspaceId, mine.file.referenceId, what), { headers: { 'if-none-match': '"1"' } });
    assert.deepEqual([out.status, out.code, out.headers.get('cache-control')], [401, 'unauthenticated', 'no-store'], 'asked before a 304, too');
    const forged = await shown(service, null, at(who.workspaceId, mine.file.referenceId, what), { headers: { cookie: person.cookie().replace(/\.[^.;]{6}/, '.AAAAAA') } });
    assert.equal(forged.status, 401, 'a cookie this service did not sign');
    for (const headers of [{ origin: 'https://elsewhere.example' }, { 'sec-fetch-site': 'cross-site' }]) {
      assert.deepEqual([(await ask(mine.file.referenceId, what, { headers })).code], ['origin_not_allowed']);
    }
    const agent = await shown(service, null, at(who.workspaceId, mine.file.referenceId, what), { headers: { authorization: `Bearer ${who.key}` } });
    assert.equal(agent.status, 401, 'an agent has its own ways');
    assert.equal((await ask(mine.file.referenceId, what, { method: 'POST' })).status, 405);
  }
  const still = await ask(hidden.referenceId, 'still', { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: await upright() }, theirs.workspaceId);
  assert.equal(still.status, 404);
  assert.equal((await person('POST', '/v1/workspaces/uploads', { workspaceId: theirs.workspaceId, files: [{ name: 'a.jpg', sizeBytes: 5 }] })).status, 404);
  await service.database.query('DELETE FROM model_me.refs WHERE id = $1', [mine.file.referenceId]);
  const gone = await ask(mine.file.referenceId, 'small', { headers: { 'if-none-match': '"1"' } });
  assert.deepEqual([gone.status, gone.headers.get('cache-control')], [404, 'no-store'], 'a deleted file is not "still the same"');
});

test('a file from before gets its sizes when somebody asks, once for all who ask at once, and its measure is put right', async () => {
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'old.jpg', await held(8, await upright(303, 404)));
  await made(referenceId);
  const mediaId = await forget(referenceId);
  await service.database.query('UPDATE model_me.media SET width = 404, height = 303 WHERE id = $1', [mediaId]);
  const answers = await Promise.all([...SIZES, ...SIZES].map((size) => ask(referenceId, size)));
  assert.deepEqual(answers.map((answer) => answer.status), [200, 200, 200, 200, 200, 200]);
  const row = await pictureOf(service, referenceId);
  assert.deepEqual([row.picture, row.width, row.height], ['made', 303, 404]);
  // Lost by the storage: made once more.
  await unlink(join(service.mediaRoot, 'blobs', who.workspaceId, `${mediaId}.small`));
  assert.equal((await ask(referenceId, 'small')).status, 200);
});

test('sound has no picture, a damaged photo has none either, and neither is tried again', async () => {
  const voice = await save(who, 'voice.mp3');
  assert.equal((await pictureOf(service, voice.referenceId)).picture, 'none');
  const sent = await drop(person, who.workspaceId, 'voice.wav', await readFile(fixture('voice.wav')));
  assert.equal(sent.file.picture, 'none');
  const good = await held(1);
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'cut.jpg', good.subarray(0, good.length / 2));
  await until('it is given up', async () => (await pictureOf(service, referenceId)).picture === 'none');
  for (const id of [voice.referenceId, referenceId]) {
    const answer = await ask(id, 'small');
    assert.deepEqual([answer.status, answer.headers.get('cache-control')], [404, 'no-store']);
    assert.equal((await ask(id, 'original')).status, 200, 'the file itself is there');
  }
});

test('a video has a picture when a browser has sent a still of it, in every format, and only one', async () => {
  const mp4 = await readFile(fixture('clip.mp4'));
  const m4v = Buffer.from(mp4);
  m4v.write('M4V ', 8, 'latin1');
  const videos = { 'clip.mp4': mp4, 'clip.mov': await readFile(fixture('clip.mov')), 'clip.webm': await readFile(fixture('clip.webm')), 'clip.m4v': m4v };
  const still = await sharp(await upright(200, 300)).webp().toBuffer();
  for (const [name, bytes] of Object.entries(videos)) {
    const { file } = await drop(person, who.workspaceId, name, bytes);
    const { referenceId } = file;
    assert.equal(file.picture, 'not_yet');
    assert.equal((await ask(referenceId, 'small')).status, 404, 'the server cannot look into a video');
    const send = (body: Buffer, type = 'image/webp') => ask(referenceId, 'still', { method: 'PUT', headers: { 'content-type': type }, body });
    assert.deepEqual((await send(Buffer.from('no picture'))).code, 'unsupported_file_type');
    assert.deepEqual((await send(still, 'text/html')).code, 'unsupported_file_type');
    assert.equal((await pictureOf(service, referenceId)).picture, 'not_yet', 'one bad frame says nothing about the video');
    const answer = await send(still);
    assert.deepEqual([answer.status, answer.bytes.length, answer.headers.get('cdn-cache-control')], [204, 0, 'no-store']);
    const row = await pictureOf(service, referenceId);
    assert.equal(row.picture, 'made');
    // Stored lying, seen standing: turned. A WebM says nothing about its size here, and a still is no measure.
    if (file.width !== null && file.height !== null) assert.deepEqual([row.width, row.height], [Math.min(file.width, file.height), Math.max(file.width, file.height)], name);
    const first = await ask(referenceId, 'small');
    assert.equal((await send(await sharp(await upright(300, 200)).jpeg().toBuffer(), 'image/jpeg')).status, 204);
    assert.ok((await ask(referenceId, 'small')).bytes.equals(first.bytes), 'the second one changes nothing');
  }
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'photo.png', await another());
  await made(referenceId);
  const before = (await ask(referenceId, 'small')).bytes;
  assert.equal((await ask(referenceId, 'still', { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: still })).status, 204);
  assert.ok((await ask(referenceId, 'small')).bytes.equals(before), 'nor anything about a photo');
  const large = await ask(referenceId, 'still', { method: 'PUT', headers: { 'content-type': 'image/webp' }, body: Buffer.alloc(4 * 1024 * 1024 + 1) });
  assert.deepEqual([large.status, large.code], [413, 'payload_too_large']);
});

test('a still is read only once the session and the file are known', async () => {
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'clip.webm', await readFile(fixture('clip.webm')));
  /** Says that 4 MB are coming, sends one byte of them, and takes the answer that comes all the same. */
  const promised = (cookie: string, id: string): Promise<number | undefined> => new Promise((resolve, reject) => {
    const request = http.request(`${service.baseUrl}${at(who.workspaceId, id, 'still')}`, {
      method: 'PUT',
      headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'image/webp', 'content-length': String(4 * 1024 * 1024), cookie },
      signal: AbortSignal.timeout(5_000),
    }, (response) => {
      resolve(response.statusCode);
      request.destroy();
    });
    request.on('error', reject);
    request.write('R');
  });
  assert.equal(await promised('', referenceId), 401);
  assert.equal(await promised(person.cookie(), `ref_${'0'.repeat(26)}`), 404);
  await assert.rejects(promised(person.cookie(), referenceId), { name: 'AbortError' }, 'for its own file the service waits for the rest');
});

test('the same bytes are one file, sent again or twice at once, and join the project; two files of one name are two', async () => {
  const lib = await lone('Twice');
  const project = `prj_${'1'.repeat(26)}`;
  await service.database.query('INSERT INTO model_me.projects (workspace_id, id, name) VALUES ($1, $2, $3)', [lib.workspaceId, project, 'Spring']);
  const bytes = await another();
  const first = await drop(person, lib.workspaceId, 'a.png', bytes);
  const again = await drop(person, lib.workspaceId, 'b.png', bytes, project);
  assert.deepEqual([first.alreadyThere, again.alreadyThere, again.file.referenceId, again.file.fileName, again.file.projectIds], [false, true, first.file.referenceId, 'a.png', [project]]);
  const twin = await another();
  const urls = await addressesFor(person, lib.workspaceId, Array.from({ length: 6 }, (_, index) => ({ name: `twin-${String(index)}.png`, sizeBytes: twin.length })), project);
  const answers = await Promise.all(urls.map((url) => put(url, twin)));
  assert.deepEqual(answers.map((answer) => answer.status), [201, 201, 201, 201, 201, 201]);
  assert.equal(new Set(answers.map((answer) => answer.body.file.referenceId)).size, 1);
  assert.equal(answers.filter((answer) => !answer.body.alreadyThere).length, 1);
  await drop(person, lib.workspaceId, 'a.png', await another(), project);
  assert.equal((await service.database.query('SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [lib.workspaceId])).length, 3);
  assert.equal((await service.database.query('SELECT 1 FROM model_me.media WHERE workspace_id = $1', [lib.workspaceId])).length, 3);
  await until('the spare ones are deleted', async () => (await names(lib.workspaceId)).filter((name) => !name.includes('.')).length === 3);
  // A project that goes meanwhile does not keep the file out.
  const [late = ''] = await addressesFor(person, lib.workspaceId, [{ name: 'late.png', sizeBytes: 9 }], project);
  await service.database.query('DELETE FROM model_me.project_refs WHERE project_id = $1', [project]);
  await service.database.query('DELETE FROM model_me.projects WHERE id = $1', [project]);
  const kept = await put(late, await another());
  assert.deepEqual([kept.status, kept.body.file.projectIds], [201, []]);
  // Nor does one that went before the addresses were asked for. One of somebody else and one that never was are answered alike.
  const theirs = await lone('Not theirs');
  const foreign = `prj_${'2'.repeat(26)}`;
  await service.database.query('INSERT INTO model_me.projects (workspace_id, id, name) VALUES ($1, $2, $3)', [theirs.workspaceId, foreign, 'Theirs']);
  for (const id of [project, foreign, `prj_${'3'.repeat(26)}`]) {
    const { status, body } = await person('POST', '/v1/workspaces/uploads', { workspaceId: lib.workspaceId, projectId: id, files: [{ name: 'gone.png', sizeBytes: 9 }] });
    assert.equal(status, 200, JSON.stringify(body));
    const saved = await put((body.files as { url: string }[])[0]?.url ?? '', await another());
    assert.deepEqual([saved.status, saved.body.file.projectIds], [201, []]);
  }
  assert.equal((await service.database.query('SELECT 1 FROM model_me.project_refs WHERE project_id = $1', [foreign])).length, 0);
});

test('an upload address is on the name of the service that the page was opened at, and on no other', async () => {
  const lib = await lone('Two names');
  const ask = async (headers: Record<string, string>) => {
    const response = await fetch(`${service.baseUrl}/v1/workspaces/uploads`, { method: 'POST', headers: { 'content-type': 'application/json', cookie: person.cookie(), ...headers }, body: JSON.stringify({ workspaceId: lib.workspaceId, files: [{ name: 'a.png', sizeBytes: 9 }] }) });
    const body = (await response.json()) as { files?: { url: string }[] };
    return response.status === 200 ? new URL(body.files?.[0]?.url ?? '').origin : response.status;
  };
  const alias = service.baseUrl.replace('127.0.0.1', 'localhost');
  assert.equal(await ask({ origin: service.baseUrl }), service.baseUrl);
  assert.equal(await ask({ origin: alias }), alias);
  // What only the name in the request says, and nobody has set, counts for nothing.
  assert.equal(await ask({ 'sec-fetch-site': 'same-origin', 'x-forwarded-host': 'elsewhere.example' }), service.baseUrl);
  for (const origin of ['http://elsewhere.example', alias.replace(/\d+$/, '1')]) assert.equal(await ask({ origin }), 403);
});

test('an upload address: the website’s origin only, once, and it ends with the session and with the library', async () => {
  const lib = await lone('Addresses');
  const [url = '', second = ''] = await addressesFor(person, lib.workspaceId, [{ name: 'a.png', sizeBytes: 9 }, { name: 'b.png', sizeBytes: 9 }]);
  const preflight = (origin: string) => fetch(url, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'PUT', 'access-control-request-headers': 'content-type' } });
  const own = await preflight(service.baseUrl);
  assert.deepEqual(
    [own.status, ...['access-control-allow-origin', 'access-control-allow-methods', 'access-control-allow-headers', 'access-control-allow-credentials', 'vary'].map((name) => own.headers.get(name))],
    [204, service.baseUrl, 'PUT', 'Content-Type', null, 'Origin'],
  );
  assert.equal((await preflight('https://elsewhere.example')).headers.get('access-control-allow-origin'), null);
  const sent = await put(url, await another(), { origin: service.baseUrl });
  assert.deepEqual([sent.status, sent.headers.get('access-control-allow-origin'), sent.headers.get('access-control-allow-credentials')], [201, service.baseUrl, null]);
  const reused = await put(url, await another(), { origin: service.baseUrl });
  assert.deepEqual([reused.status, reused.body.error?.code, reused.headers.get('access-control-allow-origin')], [410, 'file_address_gone', service.baseUrl], 'the page can read the refusal');
  const wrong = await put(second, Buffer.from('plain text, whatever its name says'));
  assert.deepEqual([wrong.status, wrong.body.error?.code], [415, 'unsupported_file_type']);

  const visitor = await signIn(service);
  const [left = '', during = ''] = await addressesFor(visitor, lib.workspaceId, [{ name: 'c.png', sizeBytes: 9 }, { name: 'd.png', sizeBytes: 9 }]);
  // One is under way when the session ends: checked again before it is saved.
  const bytes = await another();
  let release = (): void => undefined;
  const slow = fetch(during, { method: 'PUT', duplex: 'half', body: new ReadableStream<Uint8Array>({ start: (stream) => { stream.enqueue(bytes.subarray(0, 60)); release = () => { stream.enqueue(bytes.subarray(60)); stream.close(); }; } }) });
  await until('it is arriving', async () => (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND status = 'uploading'", [lib.workspaceId])).length === 1);
  const out = await visitor('POST', '/v1/account/sign-out');
  assert.deepEqual([out.status, out.headers.get('clear-site-data')], [200, '"cache"']);
  release();
  assert.equal((await slow).status, 410);
  assert.equal((await put(left, await another())).status, 410);
  assert.deepEqual(await service.database.query("SELECT 1 FROM model_me.file_addresses WHERE upload_id IN (SELECT upload_id FROM model_me.upload_files WHERE name IN ('c.png', 'd.png'))"), []);
  assert.equal((await service.database.query('SELECT 1 FROM model_me.refs WHERE workspace_id = $1', [lib.workspaceId])).length, 1);

  const [orphan = ''] = await addressesFor(person, lib.workspaceId, [{ name: 'e.png', sizeBytes: 9 }]);
  await service.database.query("UPDATE model_me.workspaces SET owner_user_id = (SELECT \"id\" FROM model_me_auth.\"user\" WHERE \"email\" = 'other@example.test') WHERE id = $1", [lib.workspaceId]);
  assert.equal((await put(orphan, await another())).status, 410, 'the library is somebody else’s now');
});

test('files that are too large are named one by one before anything is sent, and a wrong request gives no address', async () => {
  const tooMuch = 10 ** 13;
  const { status, body } = await person('POST', '/v1/workspaces/uploads', { workspaceId: who.workspaceId, files: [{ name: 'ok.jpg', sizeBytes: 5 }, { name: 'film.mov', sizeBytes: tooMuch }, { name: 'other.mov', sizeBytes: tooMuch }] });
  assert.equal(status, 413);
  const { code, issues } = body.error as { code: string; issues: { path: string }[] };
  assert.deepEqual([code, issues.map((issue) => issue.path)], ['payload_too_large', ['files.1.sizeBytes', 'files.2.sizeBytes']]);
  for (const files of [[], [{ name: 'a/b.jpg', sizeBytes: 5 }], [{ name: 'a.jpg', sizeBytes: 0 }], Array.from({ length: 51 }, () => ({ name: 'a.jpg', sizeBytes: 5 }))]) {
    assert.equal((await person('POST', '/v1/workspaces/uploads', { workspaceId: who.workspaceId, files })).status, 400);
  }
});

test('nothing of a file stays when it goes while its sizes are being made', async () => {
  await nothingStays(service, store, person, who, names, another);
});

test('two are made at a time, somebody who waits goes first, and nobody waits longer than the limit', async () => {
  const lib = await lone('Queue');
  const ids: string[] = [];
  for (let index = 0; index < 5; index += 1) {
    const { file: { referenceId } } = await drop(person, lib.workspaceId, `${String(index)}.png`, await another());
    await made(referenceId);
    ids.push((await pictureOf(service, referenceId)).media_id);
  }
  await service.database.query("UPDATE model_me.media SET picture = 'not_yet' WHERE workspace_id = $1", [lib.workspaceId]);
  const order: string[] = [];
  const gates: (() => void)[] = [];
  const slow: MediaStore = {
    ...store,
    read: async (workspace, name) => {
      order.push(name);
      await new Promise<void>((resolve) => { gates.push(resolve); });
      return store.read(workspace, name);
    },
  };
  const pictures = createPictures({ pool, store: slow, logger: quiet, waitMs: 300 });
  const [a = '', b = '', c = '', d = '', e = ''] = ids;
  for (const id of [a, b, c, d]) pictures.soon(lib.workspaceId, id);
  await until('two have begun', () => Promise.resolve(order.length === 2));
  const wanted = pictures.now(lib.workspaceId, e);
  const same = pictures.now(lib.workspaceId, e);
  await assert.rejects(wanted, (error) => error instanceof OperationError && error.code === 'service_unavailable');
  await assert.rejects(same);
  assert.deepEqual(order.toSorted(), [a, b].toSorted());
  gates[0]?.();
  await until('the next one has begun', () => Promise.resolve(order.length === 3));
  assert.deepEqual(order.slice(2), [e], 'before those nobody waits for');
  gates.splice(1).forEach((open) => { open(); });
  await until('the rest has begun', () => { gates.splice(0).forEach((open) => { open(); }); return Promise.resolve(order.length === 5); });
  gates.splice(0).forEach((open) => { open(); });
  await until('all are made', async () => {
    gates.splice(0).forEach((open) => { open(); });
    return (await service.database.query("SELECT 1 FROM model_me.media WHERE workspace_id = $1 AND picture = 'made'", [lib.workspaceId])).length === 5;
  });
  assert.deepEqual([order.length, new Set(order).size], [5, 5], 'each once');
  await pictures.close(1000);
  await assert.rejects(pictures.now(lib.workspaceId, a));
});

test('waiting in vain is a warning and no error, and a storage or a database that fails is an error, also when nobody waits for it any more', async () => {
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'waited.png', await another());
  await made(referenceId);
  const mediaId = await forget(referenceId);
  const [session] = await service.database.query<{ token: string }>('SELECT "token" FROM model_me_auth."session" WHERE "expiresAt" > now() ORDER BY "createdAt" DESC LIMIT 1');
  const sessions = { tokenOf: () => Promise.resolve(session?.token ?? null) } as unknown as OwnerSessions;
  const lines: { level: string; event: string; reason?: string }[] = [];
  const logger = createLogger('info', (line) => lines.push(JSON.parse(line) as (typeof lines)[number]));
  const answered = async (read: MediaStore['read'], from = pool, closed = false): Promise<unknown[]> => {
    lines.length = 0;
    const pictures = createPictures({ pool: from, store: { ...store, read }, logger, waitMs: 300 });
    if (closed) await pictures.close(0);
    const app = express();
    app.use((_req, res, next) => {
      res.locals.context = { requestId: 'req_test', principal: null, operations: new Set() };
      next();
    });
    app.use(createPictureRoutes({ pool, sessions, store, pictures, logger, admitted: () => true, publicUrl: service.baseUrl, ownOrigins: [], browserOrigins: [], maxBodyBytes: 1000, maxUploadBytes: 1000, uploadsWaitMs: 1000 }));
    const server = app.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const response = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}${at(who.workspaceId, referenceId, 'small')}`, { headers: { 'sec-fetch-site': 'same-origin' } });
      return [response.status, ...lines.map(({ level, event, reason }) => [level, event, reason])];
    } finally {
      server.close();
    }
  };
  const refused = (): Promise<never> => Promise.reject(new ClassifiedError('storage_refused'));
  const gate = Promise.withResolvers<never>();
  assert.deepEqual(await answered(() => gate.promise), [503, ['warn', 'pictures.busy', undefined]]);
  gate.reject(new ClassifiedError('storage_timeout'));
  await until('the storage has given up', () => Promise.resolve(lines.length === 2));
  assert.deepEqual([lines[1]?.level, lines[1]?.event, lines[1]?.reason], ['error', 'pictures.failed', 'storage_timeout']);
  assert.deepEqual(await answered(refused, pool, true), [503], 'a service that is closing');
  assert.deepEqual(await answered(refused), [503, ['error', 'pictures.failed', 'storage_refused']]);
  const ended = createPool(loadSetupConfig({ APP_DATABASE_URL: 'postgresql://model_me_app:none@127.0.0.1:1/none' }).database, quiet);
  assert.deepEqual(await answered(refused, ended), [503, ['error', 'pictures.failed', 'ECONNREFUSED']]);
  await ended.end();
  assert.equal((await pictureOf(service, referenceId)).media_id, mediaId);
  assert.equal((await ask(referenceId, 'small')).status, 200, 'and nothing of this marks the file');
});

test('the log names no file', async () => {
  const { file: { referenceId } } = await drop(person, who.workspaceId, 'counted.jpg', await photo(800, 600));
  await made(referenceId);
  const logged = service.logs.length;
  assert.equal((await ask(referenceId, 'small')).status, 200);
  const lines = service.logs.slice(logged).join('');
  assert.match(lines, /"route":"\/v1\/workspaces\/:workspaceId\/files\/:referenceId\/small"/);
  assert.ok(!lines.includes(referenceId) && !lines.includes('counted'));
});

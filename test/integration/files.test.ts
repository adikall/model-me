import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runFileCommand } from '../../src/cli/file-command.ts';
import { loadSetupConfig } from '../../src/config/index.ts';
import { createPool } from '../../src/db/pool.ts';
import { createLogger } from '../../src/logger.ts';
import { sweepAbandonedUploads } from '../../src/media/routes.ts';
import { createLocalMediaStore } from '../../src/media/store.ts';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';

let service: TestService;
let agent: TestAgent;
let other: TestAgent;
let scratch: string;
let browser: Awaited<ReturnType<typeof signIn>>;

const sha256 = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const filesUnder = async (dir: string): Promise<string[]> =>
  (await readdir(dir, { recursive: true, withFileTypes: true }).catch(() => [])).filter((entry) => entry.isFile()).map((entry) => entry.name);
const mediaRows = () => service.database.query<{ id: string; status: string }>('SELECT id, status FROM model_me.media ORDER BY created_at');
type Sent = Awaited<ReturnType<TestAgent['sent']>>;
const save = async (who: TestAgent, sent: Sent): Promise<string> => {
  const saved = await who.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: who.nextKey(), ...sent });
  assert.equal(saved.status, 200, JSON.stringify(saved.error));
  return saved.result.files[0]?.referenceId ?? assert.fail();
};
/** The stored file behind an upload of one. Its id is known to the service only. */
const storedAs = async (upload: string): Promise<string> =>
  (await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.upload_files WHERE upload_id = $1', [upload]))[0]?.media_id ?? assert.fail();

const addressFor = async (who: TestAgent): Promise<string> => (await who.op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['file'] })).result.files[0]?.url ?? assert.fail();

before(async () => {
  service = await startTestService({ MAX_UPLOAD_BYTES: '65536' });
  browser = await signIn(service);
  agent = await createAgent(service, browser, await createWorkspace(browser, 'A'), 'a');
  other = await createAgent(service, browser, await createWorkspace(browser, 'B'), 'b');
  scratch = await mkdtemp(join(tmpdir(), 'model-me-files-'));
});
after(async () => {
  await service.stop();
  await rm(scratch, { recursive: true, force: true });
});

test('every supported format is recognised from its content, with size, SHA-256 and what can be cheaply measured', async () => {
  const expected: Record<string, [string, string, number | null, number | null, boolean]> = {
    'face.jpg': ['image', 'jpeg', 320, 400, false],
    'side.png': ['image', 'png', 240, 320, false],
    'still.webp': ['image', 'webp', 160, 120, false],
    'clip.mp4': ['video', 'mp4', 160, 120, true],
    'clip.mov': ['video', 'mov', 160, 120, true],
    'clip.webm': ['video', 'webm', null, null, false],
    'voice.wav': ['audio', 'wav', null, null, true],
    'voice.mp3': ['audio', 'mp3', null, null, false],
    'voice.m4a': ['audio', 'm4a', null, null, true],
  };
  for (const [name, [mediaType, format, width, height, hasDuration]] of Object.entries(expected)) {
    const bytes = await readFile(fixture(name));
    // The client says nothing true about the type: the content type is generic and so is the name.
    const { status, body, upload } = await agent.upload(bytes, { 'content-type': 'text/plain' });
    assert.equal(status, 201, name);
    assert.deepEqual([body.mediaType, body.format, body.sizeBytes, body.width, body.height], [mediaType, format, bytes.length, width, height], name);
    assert.equal(typeof body.durationMs === 'number' && body.durationMs > 0, hasDuration, `${name}: duration`);
    assert.deepEqual(Object.keys(body).sort(), ['durationMs', 'format', 'height', 'mediaType', 'sizeBytes', 'width'], 'no path, link, id or name in the answer');
    const row = await service.database.query<{ status: string; sha: string; size: string }>("SELECT status, encode(sha256, 'hex') AS sha, size_bytes::text AS size FROM model_me.media WHERE id = $1", [await storedAs(upload)]);
    assert.deepEqual(row, [{ status: 'ready', sha: sha256(bytes), size: String(bytes.length) }], name);
  }
});

test('a file is judged by what it contains: a wrong name or type header changes nothing, and unsupported content is refused and leaves nothing', async () => {
  const before = (await mediaRows()).length;
  const blobsBefore = (await filesUnder(service.mediaRoot)).length;
  for (const [label, bytes] of [
    ['text', Buffer.from('just some words, long enough to be sniffed properly. '.repeat(4))],
    ['json', await readFile(new URL('../../package.json', import.meta.url))],
    ['html pretending', Buffer.from(`<html><body>${'x'.repeat(200)}</body></html>`)],
    ['gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(200)])],
    ['pdf', Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(200)])],
    ['executable', Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(200)])],
    ['svg', Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg">${' '.repeat(200)}</svg>`)],
    ['one byte', Buffer.from('x')],
  ] as const) {
    const refused = await agent.upload(bytes, { 'content-type': 'image/png' });
    assert.deepEqual([refused.status, (refused.body.error as { code: string }).code], [415, 'unsupported_file_type'], label);
  }
  assert.equal((await mediaRows()).length, before, 'no row is left behind');
  assert.equal((await filesUnder(service.mediaRoot)).length, blobsBefore, 'no file is left behind');
});

test('an upload is refused when its announced checksum, length or size limit does not hold', async () => {
  const bytes = await readFile(fixture('side.png'));
  const before = (await mediaRows()).length;
  const post = async (headers: Record<string, string>, body: Buffer | ReadableStream<Uint8Array> = bytes) =>
    fetch(await addressFor(agent), { method: 'PUT', headers, body, ...(body instanceof Buffer ? {} : { duplex: 'half' }) });
  const codeOf = async (response: Response): Promise<[number, string]> => [response.status, ((await response.json()) as { error: { code: string } }).error.code];

  assert.deepEqual(await codeOf(await post({ 'x-content-sha256': 'not-a-hash' })), [400, 'invalid_request']);
  const wrong = await post({ 'x-content-sha256': sha256(Buffer.from('something else')) });
  assert.deepEqual(await codeOf(wrong), [422, 'checksum_mismatch']);
  assert.equal(wrong.headers.get('retry-after'), '5', 'a damaged transfer is worth sending again');
  // One flipped byte in transit.
  const damaged = Buffer.from(bytes);
  damaged[damaged.length - 5] = (damaged[damaged.length - 5] ?? 0) ^ 0xff;
  assert.deepEqual(await codeOf(await post({ 'x-content-sha256': sha256(bytes) }, damaged)), [422, 'checksum_mismatch']);

  // Over the limit: refused from the announced length, before the body is read...
  const big = Buffer.concat([await readFile(fixture('face.jpg')), Buffer.alloc(70_000)]);
  assert.deepEqual(await codeOf(await post({ 'x-content-sha256': sha256(big) }, big)), [413, 'payload_too_large']);
  // ...and when no length is announced, as soon as the bytes received pass it.
  const chunked = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < big.length; offset += 8_192) controller.enqueue(big.subarray(offset, offset + 8_192));
      controller.close();
    },
  });
  // The refusal itself must arrive: a dropped connection would tell the caller nothing.
  assert.deepEqual(await codeOf(await post({ 'x-content-sha256': sha256(big) }, chunked)), [413, 'payload_too_large']);
  // The same when far more than the limit is still on its way.
  const huge = Buffer.concat([await readFile(fixture('face.jpg')), Buffer.alloc(6 * 1024 * 1024)]);
  const flood = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < huge.length; offset += 65_536) controller.enqueue(huge.subarray(offset, offset + 65_536));
      controller.close();
    },
  });
  assert.deepEqual(await codeOf(await post({ 'x-content-sha256': sha256(huge) }, flood)), [413, 'payload_too_large']);
  assert.equal((await post({ 'x-content-sha256': sha256(Buffer.alloc(0)) }, Buffer.alloc(0))).status, 400, 'an empty file');

  assert.equal((await mediaRows()).length, before, 'nothing refused became a row');
  assert.deepEqual((await filesUnder(join(service.mediaRoot, 'uploads'))), [], 'nothing refused left a partial file');
  assert.equal((await fetch(`${service.baseUrl}/v1/files`, { method: 'POST', body: bytes, headers: { authorization: `Bearer ${agent.key}`, 'x-content-sha256': sha256(bytes) } })).status, 404, 'a file has no other way in than its address');
});

test('an upload that stops half way is unusable while it lasts and leaves nothing when the connection goes', async () => {
  const bytes = await readFile(fixture('face.jpg'));
  const before = (await mediaRows()).length;
  const prepared = (await agent.op<{ upload: string; files: { url: string }[] }>('upload_prepare', { fileNames: ['face.jpg'] })).result;
  const socket = net.connect(Number(new URL(service.baseUrl).port), '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  socket.write(
    `PUT ${new URL(prepared.files[0]?.url ?? '').pathname} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/octet-stream\r\nContent-Length: ${bytes.length}\r\nX-Content-SHA256: ${sha256(bytes)}\r\n\r\n`,
  );
  socket.write(bytes.subarray(0, Math.floor(bytes.length / 2)));
  // While it is in flight there is a row, marked as not usable, and no operation saves it.
  let inFlight: { id: string; status: string } | undefined;
  for (let waited = 0; waited < 2_000 && !inFlight; waited += 20) {
    inFlight = (await mediaRows()).at(before);
    if (!inFlight) await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(inFlight?.status, 'uploading');
  const early = await agent.op('reference_save', { mutationKey: agent.nextKey(), upload: prepared.upload, files: [{ name: 'face.jpg', origin: 'captured' }] });
  assert.deepEqual([early.status, early.error.code], [409, 'media_not_ready']);
  assert.match(early.error.issues?.[0]?.message ?? '', /face\.jpg is still arriving/);
  assert.equal((await filesUnder(join(service.mediaRoot, 'uploads'))).length, 1);
  assert.ok(!(await filesUnder(join(service.mediaRoot, 'blobs'))).includes(inFlight.id), 'not readable as a stored file');

  socket.destroy();
  for (let waited = 0; waited < 3_000 && (await mediaRows()).length > before; waited += 20) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await mediaRows()).length, before, 'the row is gone');
  assert.deepEqual(await filesUnder(join(service.mediaRoot, 'uploads')), [], 'the partial file is gone');
  const after = await agent.op('reference_save', { mutationKey: agent.nextKey(), upload: prepared.upload, files: [{ name: 'face.jpg', origin: 'captured' }] });
  assert.match(after.error.issues?.[0]?.message ?? '', /face\.jpg was not kept\. The transfer broke off/);
});

test('downloads return the exact bytes with their checksum, and serve single byte ranges', async () => {
  const bytes = await readFile(fixture('clip.mp4'));
  const referenceId = await save(agent, await agent.sent('clip.mp4'));
  const whole = await agent.download(referenceId);
  assert.equal(whole.status, 200);
  assert.deepEqual(Buffer.from(await whole.arrayBuffer()), bytes);
  assert.deepEqual(
    [whole.headers.get('content-type'), whole.headers.get('content-length'), whole.headers.get('accept-ranges'), whole.headers.get('x-content-sha256'), whole.headers.get('cache-control')],
    ['video/mp4', String(bytes.length), 'bytes', sha256(bytes), 'no-store'],
  );
  assert.equal(whole.headers.get('content-disposition'), `attachment; filename="${referenceId}.mp4"`, 'named by reference id, never by anything a user typed');
  assert.equal(whole.headers.get('x-content-type-options'), 'nosniff');

  const size = bytes.length;
  for (const [header, start, end] of [
    ['bytes=0-0', 0, 0],
    ['bytes=10-99', 10, 99],
    [`bytes=${size - 1}-`, size - 1, size - 1],
    ['bytes=100-', 100, size - 1],
    ['bytes=-64', size - 64, size - 1],
    [`bytes=0-${size + 500}`, 0, size - 1],
  ] as const) {
    const part = await agent.download(referenceId, { range: header });
    assert.equal(part.status, 206, header);
    assert.equal(part.headers.get('content-range'), `bytes ${start}-${end}/${size}`, header);
    assert.equal(part.headers.get('content-length'), String(end - start + 1), header);
    assert.deepEqual(Buffer.from(await part.arrayBuffer()), bytes.subarray(start, end + 1), header);
  }
  for (const header of [`bytes=${size}-`, 'bytes=5-2', 'bytes=-0', 'bytes=-', 'items=0-5', 'bytes=abc']) {
    const refused = await agent.download(referenceId, { range: header });
    assert.equal(refused.status, 416, header);
    assert.equal(refused.headers.get('content-range'), `bytes */${size}`, header);
    assert.equal(((await refused.json()) as { error: { code: string } }).error.code, 'range_not_satisfiable');
  }
  assert.equal((await agent.download(referenceId, { range: 'bytes=0-1,5-6' })).status, 200, 'several ranges: the whole file, as the standard allows');
  const head = await fetch(`${service.baseUrl}/v1/files/references/${referenceId}`, { method: 'HEAD', headers: { authorization: `Bearer ${agent.key}` } });
  assert.deepEqual([head.status, head.headers.get('content-length')], [200, String(size)]);
});

test('a download leaves no warning in the log of the process', async () => {
  const warnings: string[] = [];
  const note = (warning: Error): void => { warnings.push(warning.name); };
  process.on('warning', note);
  const referenceId = await save(agent, await agent.sent('face.jpg'));
  for (const headers of [{}, { range: 'bytes=0-9' }] as Record<string, string>[]) assert.ok((await agent.download(referenceId, headers)).status < 300);
  await new Promise((resolve) => setImmediate(resolve));
  process.off('warning', note);
  assert.deepEqual(warnings, []);
});

test('a file can be fetched only as a saved reference of the caller’s own workspace', async () => {
  const sent = await agent.sent('side.png');
  const handle = await storedAs(sent.upload);
  // An uploaded but unsaved file has no address at all.
  assert.equal((await fetch(`${service.baseUrl}/v1/files/references/${handle}`, { headers: { authorization: `Bearer ${agent.key}` } })).status, 404);
  assert.equal((await fetch(`${service.baseUrl}/v1/files/${handle}`, { headers: { authorization: `Bearer ${agent.key}` } })).status, 404);
  const referenceId = await save(agent, sent);
  assert.equal((await agent.download(referenceId)).status, 200);
  assert.equal((await other.download(referenceId)).status, 404, 'another workspace');
  assert.equal((await fetch(`${service.baseUrl}/v1/files/references/${referenceId}`)).status, 401, 'no key');
  assert.equal((await fetch(`${service.baseUrl}/v1/files/references/${referenceId}?key=${agent.key}`)).status, 401, 'a key in the address is not a credential');
  for (const id of ['ref_00000000000000000000000000', 'ref_..%2F..%2Fetc%2Fpasswd', '..%2F..%2Fblobs', 'ref_' + 'Z'.repeat(26)]) {
    assert.equal((await fetch(`${service.baseUrl}/v1/files/references/${id}`, { headers: { authorization: `Bearer ${agent.key}` } })).status, 404, id);
  }
  // A file is saved once; it cannot become two references.
  const again = await agent.op('reference_save', { mutationKey: agent.nextKey(), ...sent });
  assert.deepEqual([again.status, again.error.code], [409, 'media_already_saved']);
  // On disk, files sit under opaque names in a directory per workspace.
  const stored = await readdir(join(service.mediaRoot, 'blobs', agent.workspaceId));
  assert.ok(stored.includes(handle) && stored.every((name) => /^mh_[A-Za-z0-9_-]{24}(\.(tiny|small|large))?$/.test(name)));
  assert.equal((await stat(join(service.mediaRoot, 'blobs', agent.workspaceId, handle))).mode & 0o077, 0, 'readable by the service user only');
});

test('abandoned uploads are cleaned up: never-finished rows, finished files nobody saved, and stray partial files; saved and recent ones stay', async () => {
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  const store = createLocalMediaStore(service.mediaRoot);
  const lines: string[] = [];
  const sweep = (olderThanMs: number, active: string[] = []) =>
    sweepAbandonedUploads({ pool, store, logger: createLogger('info', (line) => lines.push(line)), active: new Set(active), olderThanMs });
  try {
    const saved = await agent.sent('face.jpg');
    await save(agent, saved);
    const savedHandle = await storedAs(saved.upload);
    const unsaved = await storedAs((await agent.sent('voice.wav')).upload);
    const recent = await storedAs((await agent.sent('voice.mp3')).upload);
    const inFlight = 'mh_inflightinflightinflight';
    await service.database.query("INSERT INTO model_me.media (workspace_id, id, status, created_by, created_at) VALUES ($1, 'mh_neverfinishedneverfinis', 'uploading', $2, now() - interval '2 days'), ($1, $3, 'uploading', $2, now() - interval '2 days')", [agent.workspaceId, agent.agentId, inFlight]);
    await service.database.query("INSERT INTO model_me.media_cleanup (workspace_id, media_id) VALUES ($1, 'mh_neverfinishedneverfinis'), ($1, $2)", [agent.workspaceId, inFlight]);
    await service.database.query("UPDATE model_me.media SET created_at = now() - interval '2 days', completed_at = now() - interval '2 days' WHERE id = ANY($1)", [[savedHandle, unsaved]]);
    // Earlier tests left uploads of their own; this one is about the five handles named here.
    await service.database.query('DELETE FROM model_me.media_cleanup WHERE media_id <> ALL($1)', [[savedHandle, unsaved, recent, inFlight, 'mh_neverfinishedneverfinis']]);
    await service.database.query("UPDATE model_me.media_cleanup SET created_at = now() - interval '2 days' WHERE media_id <> $1", [recent]);
    const stray = join(service.mediaRoot, 'uploads', `${agent.workspaceId}.mh_straystraystraystraystra.part`);
    await writeFile(stray, 'partial');
    const { utimes } = await import('node:fs/promises');
    const old = new Date(Date.now() - 2 * 86_400_000);
    await utimes(stray, old, old);

    const removed = await sweep(86_400_000, [inFlight]);
    assert.equal(removed, 3, 'the unfinished row, the unsaved file and the stray partial file');
    const left = (await service.database.query<{ id: string }>('SELECT id FROM model_me.media WHERE id = ANY($1) ORDER BY id', [[savedHandle, unsaved, recent, inFlight, 'mh_neverfinishedneverfinis']])).map((row) => row.id).sort();
    assert.deepEqual(left, [savedHandle, recent, inFlight].sort(), 'saved, recent and in-flight uploads are untouched');
    const blobs = await readdir(join(service.mediaRoot, 'blobs', agent.workspaceId));
    assert.ok(blobs.includes(savedHandle) && blobs.includes(recent) && !blobs.includes(unsaved));
    assert.equal(await stat(stray).then(() => true, () => false), false);
    assert.match(lines.join(''), /"event":"files.abandoned_uploads_removed","count":3/);
    assert.equal(await sweep(86_400_000, [inFlight]), 0, 'a second pass finds nothing');
    assert.deepEqual(
      (await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.media_cleanup WHERE workspace_id = $1', [agent.workspaceId])).map((row) => row.media_id).sort(),
      [recent, inFlight].sort(),
      'only what is still waiting stays on the cleanup list: a saved file is taken off it',
    );
    // The made-up in-flight upload belongs to this test only.
    await service.database.query('DELETE FROM model_me.media_cleanup WHERE media_id = $1', [inFlight]);
    await service.database.query('DELETE FROM model_me.media WHERE id = $1', [inFlight]);
  } finally {
    await pool.end();
  }
});

test('the file command uploads and downloads with the key from the environment or a private file, and never from its arguments', async () => {
  const out: string[] = [];
  const err: string[] = [];
  const run = (argv: string[], env: NodeJS.ProcessEnv) => {
    out.length = 0;
    err.length = 0;
    return runFileCommand(argv, { env: { HOME: scratch, ...env }, out: (line) => out.push(line), err: (line) => err.push(line) });
  };
  const env = { MODEL_ME_URL: service.baseUrl, MODEL_ME_KEY: agent.key };

  // A file far over the limit is refused from its announced size, and the command hears why
  // even though it had only begun to send.
  const oversized = join(scratch, 'oversized.jpg');
  await writeFile(oversized, Buffer.concat([await readFile(fixture('face.jpg')), Buffer.alloc(14 * 1024 * 1024)]));
  assert.equal(await run(['upload', oversized], env), 1);
  assert.match(err.join('\n'), /payload_too_large: /);

  assert.equal(await run(['upload', fixture('still.webp')], env), 0);
  assert.equal(out[0], 'arrived still.webp');
  assert.match(out[1] ?? '', /^upload upl_[0-9a-z]{26}$/, 'the upload id comes last');
  const upload = out[1]?.slice(7) ?? '';
  const referenceId = await save(agent, { upload, files: [{ name: 'still.webp', origin: 'captured' }] });
  // Several at once: what fails is named, the others arrive, and a second try goes to the same upload.
  await writeFile(join(scratch, 'notes.jpg'), 'words, not a picture. '.repeat(20));
  assert.equal(await run(['upload', join(scratch, 'notes.jpg'), join(scratch, 'nowhere.png'), fixture('face.jpg'), fixture('side.png')], env), 1);
  assert.deepEqual(out.slice(0, 2), ['arrived face.jpg', 'arrived side.png']);
  assert.match(err.join('\n'), /^model-me-file: nowhere\.png: No such file[^]*model-me-file: notes\.jpg: unsupported_file_type: /);
  const several = out[2]?.slice(7) ?? '';
  assert.equal(await run(['upload', '--to', several, fixture('voice.wav')], env), 0);
  assert.equal(out[1], `upload ${several}`);
  assert.equal(await run(['upload', '--to', several, fixture('voice.wav')], env), 1);
  assert.match(err.join('\n'), /voice\.wav arrived already/);
  const target = join(scratch, 'out.webp');
  assert.equal(await run(['download', referenceId, target], env), 0);
  assert.deepEqual(await readFile(target), await readFile(fixture('still.webp')));
  assert.equal((await stat(target)).mode & 0o077, 0, 'written private to the user');
  assert.equal(await run(['download', referenceId, target], env), 1, 'does not overwrite');
  assert.match(err.join('\n'), /already exists/);
  assert.equal(await run(['download', referenceId, target, '--force'], env), 0);

  // The key is refused on the command line, in every spelling, before anything is sent.
  for (const argv of [['upload', fixture('still.webp'), '--key', agent.key], ['upload', agent.key], ['--token=abc', 'upload', fixture('still.webp')], ['download', referenceId, target, '-key', 'x']]) {
    assert.equal(await run(argv, env), 2, argv.join(' '));
    assert.match(err.join('\n'), /must not be passed as an argument/);
  }

  // A private configuration file works; one that others can read is refused.
  const config = join(scratch, 'config.json');
  await writeFile(config, JSON.stringify({ url: service.baseUrl, key: agent.key }), { mode: 0o600 });
  assert.equal(await run(['upload', fixture('still.webp')], { MODEL_ME_CONFIG: config }), 0);
  await writeFile(join(scratch, 'open.json'), JSON.stringify({ url: service.baseUrl, key: agent.key }), { mode: 0o644 });
  assert.equal(await run(['upload', fixture('still.webp')], { MODEL_ME_CONFIG: join(scratch, 'open.json') }), 1);
  assert.match(err.join('\n'), /chmod 600/);

  // Failures are the service's own code and fixed message; nothing secret is printed.
  assert.equal(await run(['download', 'ref_00000000000000000000000000', join(scratch, 'none')], env), 1);
  assert.match(err.join('\n'), /^model-me-file: not_found: /);
  assert.equal(await run(['upload', fixture('still.webp')], { ...env, MODEL_ME_KEY: `mmk_${'B'.repeat(43)}` }), 1);
  assert.match(err.join('\n'), /^model-me-file: unauthenticated: /);
  assert.equal(await run(['upload', join(scratch, 'missing.png')], env), 1);
  assert.equal(await run(['upload', fixture('still.webp')], {}), 1);
  assert.match(err.join('\n'), /MODEL_ME_URL/);
  assert.equal(await run(['upload', fixture('still.webp')], { ...env, MODEL_ME_URL: 'http://127.0.0.1:1' }), 1);
  assert.match(err.join('\n'), /Could not complete the transfer/);
  assert.equal(await run([], env), 2);
  assert.ok(!err.join('\n').includes(agent.key) && !out.join('\n').includes(agent.key));
  assert.deepEqual((await readdir(scratch)).filter((name) => name.includes('.part-')), [], 'no partial download is left behind');
});

test('nothing about a file reaches the log: no handle, reference id, key, name, checksum or path', () => {
  const log = service.logs.join('');
  assert.match(log, /"route":"\/v1\/files\/once\/:address"/);
  assert.match(log, /"route":"\/v1\/files\/references\/:referenceId"/);
  assert.doesNotMatch(log, /mh_[A-Za-z0-9_-]{24}|ref_[0-9a-z]{26}|mmk_|blobs|uploads\/|\.part|face\.jpg|[0-9a-f]{64}|upl_[0-9a-z]{26}/);
});

test('abandoned uploads are removed even after the last key of their workspace was revoked', async () => {
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  const store = createLocalMediaStore(service.mediaRoot);
  try {
    const workspaceId = await createWorkspace(browser, 'Left behind');
    const lone = await createAgent(service, browser, workspaceId, 'only agent');
    const unsaved = await storedAs((await lone.sent('side.png')).upload);
    const kept = await save(lone, await lone.sent('face.jpg'));
    assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: lone.agentId })).status, 200);
    assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.agent_keys WHERE workspace_id = $1', [workspaceId]), [], 'no key points at the workspace any more');
    await service.database.query("UPDATE model_me.media_cleanup SET created_at = now() - interval '2 days' WHERE workspace_id = $1", [workspaceId]);

    const removed = await sweepAbandonedUploads({ pool, store, logger: createLogger('error', () => undefined), active: new Set(), olderThanMs: 86_400_000 });
    assert.equal(removed, 1);
    assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.media WHERE id = $1', [unsaved]), [], 'the row is gone');
    assert.deepEqual([...new Set((await readdir(join(service.mediaRoot, 'blobs', workspaceId))).map((name) => name.split('.')[0]))], [(await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs WHERE id = $1', [kept]))[0]?.media_id], 'the file is gone and the saved one stays');
  } finally {
    await pool.end();
  }
});

test('a stored file whose deletion fails is not forgotten: a later sweep deletes it', async () => {
  const pool = createPool(loadSetupConfig({ APP_DATABASE_URL: service.appUrl }).database, createLogger('error', () => undefined));
  const real = createLocalMediaStore(service.mediaRoot);
  let failing = true;
  const store = { ...real, remove: (workspaceId: string, mediaId: string) => (failing ? Promise.reject(new Error('storage-text-sentinel')) : real.remove(workspaceId, mediaId)) };
  const lines: string[] = [];
  const sweep = () => sweepAbandonedUploads({ pool, store, logger: createLogger('info', (line) => lines.push(line)), active: new Set(), olderThanMs: 86_400_000 });
  try {
    const sent = await agent.sent('still.webp');
    const unsaved = await storedAs(sent.upload);
    await service.database.query("UPDATE model_me.media_cleanup SET created_at = now() - interval '2 days' WHERE media_id = $1", [unsaved]);
    const blob = join(service.mediaRoot, 'blobs', agent.workspaceId, unsaved);

    assert.equal(await sweep(), 0, 'nothing counts as removed while the file is still there');
    assert.equal(await stat(blob).then(() => true, () => false), true);
    assert.match(lines.join(''), /"event":"files.cleanup_incomplete","count":1/);
    assert.doesNotMatch(lines.join(''), /sentinel|mh_|wsp_/, 'the log names no file, workspace or storage text');
    // Whatever happened to its row, it can no longer be saved, and the file is still on the list.
    const late = await agent.op('reference_save', { mutationKey: agent.nextKey(), ...sent });
    assert.deepEqual([late.status, late.error.code], [409, 'media_not_ready']);
    assert.equal((await service.database.query('SELECT 1 FROM model_me.media_cleanup WHERE media_id = $1', [unsaved])).length, 1);

    failing = false;
    assert.equal(await sweep(), 1, 'the next sweep finishes the job');
    assert.equal(await stat(blob).then(() => true, () => false), false);
    assert.equal((await service.database.query('SELECT 1 FROM model_me.media_cleanup WHERE media_id = $1', [unsaved])).length, 0);
  } finally {
    await pool.end();
  }
});

test('a recording without a picture is audio, whatever container a phone or a browser wrote it in', async () => {
  for (const [name, format, contentType] of [['voice-only.mp4', 'm4a', 'audio/mp4'], ['voice-only.mov', 'm4a', 'audio/mp4'], ['voice-only.webm', 'webm', 'audio/webm']] as const) {
    const { body, upload } = await agent.upload(await readFile(fixture(name)), {}, name);
    assert.deepEqual([body.mediaType, body.format, body.width, body.height], ['audio', format, null, null], name);
    const referenceId = await save(agent, { upload, files: [{ name, origin: 'captured' }] });
    const found = await agent.op<{ references: { referenceId: string }[] }>('library_search', { mediaType: 'audio', limit: 1 });
    assert.equal(found.result.references[0]?.referenceId, referenceId);
    const response = await agent.download(referenceId);
    assert.equal(response.headers.get('content-type'), contentType, name);
    await response.arrayBuffer();
  }
});

test('a picture that claims an absurd size is kept, and its size is reported as not known', async () => {
  for (const width of [0xffffffff, 0x7fffffff]) {
    const bytes = Buffer.from(await readFile(fixture('side.png')));
    bytes.writeUInt32BE(width, 16);
    const { status, body } = await agent.upload(bytes);
    assert.deepEqual([status, body.width, body.height], [201, null, null]);
  }
});

test('two downloads to the same new path cannot replace each other, and a bad local path is not blamed on the service', async () => {
  const referenceId = await save(agent, await agent.sent('face.jpg'));
  const run = async (path: string): Promise<{ code: number; err: string }> => {
    const err: string[] = [];
    const code = await runFileCommand(['download', referenceId, path], { env: { HOME: scratch, MODEL_ME_URL: service.baseUrl, MODEL_ME_KEY: agent.key }, out: () => undefined, err: (line) => err.push(line) });
    return { code, err: err.join('') };
  };
  const folder = await mkdtemp(join(scratch, 'same-'));
  const results = await Promise.all(Array.from({ length: 4 }, () => run(join(folder, 'one.jpg'))));
  assert.equal(results.filter((result) => result.code === 0).length, 1);
  for (const result of results.filter((item) => item.code !== 0)) assert.match(result.err, /A file already exists at that path/);
  assert.deepEqual(await readdir(folder), ['one.jpg'], 'no temporary file is left');
  assert.equal(sha256(await readFile(join(folder, 'one.jpg'))), sha256(await readFile(fixture('face.jpg'))));

  const nowhere = await run(join(folder, 'missing', 'one.jpg'));
  assert.equal(nowhere.code, 1);
  assert.match(nowhere.err, /local path/);
  assert.doesNotMatch(nowhere.err, /Check the address/);
});

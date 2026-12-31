import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { once } from 'node:events';
import { finished } from 'node:stream/promises';
import { after, before, test } from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { loadConfig } from '../../src/config/index.ts';
import { diagnose } from '../../src/diagnostics.ts';
import { createS3Client, createS3MediaStore } from '../../src/media/s3-store.ts';
import type { S3StoreOptions } from '../../src/media/s3-store.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { runAcceptance } from '../acceptance/flow.ts';
import { ok, save } from '../support/asking.ts';
import { at, drop, nothingStays, shown } from '../support/board-files.ts';
import { createAgent, createWorkspace, signIn, startTestService } from '../support/library.ts';
import { photo } from '../support/photos.ts';

/**
 * The private object store, against a disposable S3-compatible server (`npm run test:s3`).
 * Like the PostgreSQL tests, these fail loudly rather than skip when the server is missing.
 */
function settings(): S3StoreOptions {
  const { TEST_S3_ENDPOINT: endpoint, TEST_S3_ACCESS_KEY_ID: accessKeyId, TEST_S3_SECRET_ACCESS_KEY: secretAccessKey, TEST_S3_REGION: region } = process.env;
  if (!endpoint || !accessKeyId || !secretAccessKey) throw new Error('TEST_S3_ENDPOINT is not set. Run `npm run test:s3`.');
  return { endpoint, accessKeyId, secretAccessKey, region: region ?? 'us-east-1', bucket: `mm-test-${randomBytes(6).toString('hex')}`, partSizeBytes: 5 * 1024 * 1024 };
}

const options = settings();
const client = createS3Client(options);
let store: MediaStore;
const WS = 'wsp_01jf8zq3m5n7p9r2s4t6v8w0aa';

const put = async (target: MediaStore, mediaId: string, bytes: Buffer, chunk = 256 * 1024): Promise<void> => {
  const pending = await target.begin(WS, mediaId);
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    if (!pending.writable.write(bytes.subarray(offset, offset + chunk))) await once(pending.writable, 'drain');
  }
  pending.writable.end();
  await finished(pending.writable);
  await pending.commit();
};
const get = async (mediaId: string, range?: { start: number; end: number }): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of (await store.read(WS, mediaId, range)) as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks);
};
const objectKeys = async (): Promise<string[]> => [...(await client.send('GET', '', { 'list-type': '2' })).body.toString('utf8').matchAll(/<Key>([^<]+)<\/Key>/g)].map((match) => match[1] ?? '').sort();
const unfinishedUploads = async (): Promise<number> => [...(await client.send('GET', '', { uploads: '' })).body.toString('utf8').matchAll(/<UploadId>/g)].length;
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');

before(async () => {
  assert.equal((await client.send('PUT', '')).status, 200, 'create the disposable bucket');
  store = createS3MediaStore(options);
});
after(async () => {
  for (const key of await objectKeys()) await client.send('DELETE', key);
  await client.send('DELETE', '');
});

test('the store is usable when the bucket answers, and not when the bucket, the credentials or the endpoint are wrong', async () => {
  assert.equal(await store.usable(), true);
  assert.equal(await createS3MediaStore({ ...options, bucket: 'mm-test-no-such-bucket' }).usable(), false);
  assert.equal(await createS3MediaStore({ ...options, secretAccessKey: 'wrong-secret-sentinel' }).usable(), false);
  assert.equal(await createS3MediaStore({ ...options, endpoint: 'http://127.0.0.1:1', idleTimeoutMs: 500 }).usable(), false);
});

test('a small file is stored whole at commit and read back exactly, in full and by range', async () => {
  const bytes = randomBytes(300_000);
  const pending = await store.begin(WS, 'mh_small');
  pending.writable.end(bytes);
  await finished(pending.writable);
  assert.deepEqual(await objectKeys(), [], 'nothing is readable before commit');
  await assert.rejects(store.read(WS, 'mh_small'));
  await pending.commit();
  assert.deepEqual(await objectKeys(), [`${WS}/mh_small`]);
  assert.equal(sha(await get('mh_small')), sha(bytes));
  assert.deepEqual(await get('mh_small', { start: 0, end: 0 }), bytes.subarray(0, 1));
  assert.deepEqual(await get('mh_small', { start: 1_000, end: 4_999 }), bytes.subarray(1_000, 5_000));
  assert.deepEqual(await get('mh_small', { start: bytes.length - 10, end: bytes.length - 1 }), bytes.subarray(-10));
});

test('a file larger than one part streams as a multipart upload that only commit completes', async () => {
  const bytes = randomBytes(12 * 1024 * 1024 + 12_345); // three parts: 5 MiB, 5 MiB and the rest
  const pending = await store.begin(WS, 'mh_large');
  // Chunks that never line up with a part boundary, as a request body arrives.
  for (let offset = 0; offset < bytes.length; offset += 250_001) {
    if (!pending.writable.write(bytes.subarray(offset, offset + 250_001))) await once(pending.writable, 'drain');
  }
  pending.writable.end();
  await finished(pending.writable);
  assert.equal(await unfinishedUploads(), 1, 'received, but not yet an object');
  // The sizes the storage server recorded: equal parts, then the remainder.
  const uploadId = /<UploadId>([^<]+)</.exec((await client.send('GET', '', { uploads: '' })).body.toString('utf8'))?.[1] ?? '';
  const listed = (await client.send('GET', `${WS}/mh_large`, { uploadId })).body.toString('utf8');
  assert.deepEqual([...listed.matchAll(/<Size>(\d+)<\/Size>/g)].map((match) => Number(match[1])), [5 * 1024 * 1024, 5 * 1024 * 1024, 2 * 1024 * 1024 + 12_345]);
  assert.ok(!(await objectKeys()).includes(`${WS}/mh_large`));
  await pending.commit();
  assert.equal(await unfinishedUploads(), 0);
  const stored = await get('mh_large');
  assert.equal(stored.length, bytes.length);
  assert.equal(sha(stored), sha(bytes));
  const middle = { start: 5 * 1024 * 1024 - 100, end: 5 * 1024 * 1024 + 99 }; // across a part boundary
  assert.deepEqual(await get('mh_large', middle), bytes.subarray(middle.start, middle.end + 1));
});

test('an upload that is abandoned leaves no object and no unfinished upload, small or large, and abort is safe to repeat', async () => {
  const before = await objectKeys();
  const small = await store.begin(WS, 'mh_abandoned_small');
  small.writable.write(randomBytes(10_000));
  await small.abort();
  await small.abort();
  const large = await store.begin(WS, 'mh_abandoned_large');
  const part = randomBytes(1024 * 1024);
  for (let sent = 0; sent < 6; sent += 1) if (!large.writable.write(part)) await once(large.writable, 'drain');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(await unfinishedUploads(), 1, 'the first part was sent');
  large.writable.on('error', () => undefined);
  await large.abort();
  assert.equal(await unfinishedUploads(), 0);
  assert.deepEqual(await objectKeys(), before);
  await assert.rejects(store.read(WS, 'mh_abandoned_large'));
});

test('sweep withdraws the unfinished uploads a crashed process left behind, and only old ones', async () => {
  // What a process that died mid-upload leaves: a started multipart upload nobody will finish.
  const key = `${WS}/mh_${'crashed0'.repeat(3)}`;
  const started = await client.send('POST', key, { uploads: '' });
  assert.equal(started.status, 200);
  await client.send('PUT', key, { partNumber: '1', uploadId: /<UploadId>([^<]+)</.exec(started.body.toString('utf8'))?.[1] ?? '' }, randomBytes(1024));
  assert.equal(await unfinishedUploads(), 1);
  assert.equal(await store.sweep(60 * 60_000, new Set()), 0, 'not old enough yet');
  assert.equal(await unfinishedUploads(), 1);
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  assert.equal(await store.sweep(1_000, new Set()), 1);
  assert.equal(await unfinishedUploads(), 0);
  assert.ok(!(await objectKeys()).includes(key));
});

test('remove deletes the object and does not mind one that is already gone; keys cannot leave the bucket’s own namespace', async () => {
  await put(store, 'mh_removed', randomBytes(2_000));
  await store.remove(WS, 'mh_removed');
  await assert.rejects(store.read(WS, 'mh_removed'));
  await store.remove(WS, 'mh_removed');
  // A bucket that is not there says nothing about the file.
  await assert.rejects(createS3MediaStore({ ...options, bucket: 'mm-test-no-such-bucket' }).remove(WS, 'mh_removed'));
  for (const [workspace, media] of [['..', 'mh_x'], [WS, '../other'], [WS, 'a/b'], ['', 'mh_x'], [WS, 'mh_x?uploads']] as const) {
    await assert.rejects(async () => store.begin(workspace, media), /unsafe storage key/);
    await assert.rejects(async () => store.read(workspace, media), /unsafe storage key/);
  }
});

test('the bucket is private: without a signature nothing is readable, and the store never makes a link', async () => {
  await put(store, 'mh_private', randomBytes(2_000));
  const unsigned = await fetch(`${options.endpoint}/${options.bucket}/${WS}/mh_private`);
  assert.equal(unsigned.status, 403);
  assert.equal((await fetch(`${options.endpoint}/${options.bucket}?list-type=2`)).status, 403);
  // A failure carries nothing from the storage service and nothing secret: only a fixed word.
  const wrong = createS3MediaStore({ ...options, secretAccessKey: 'wrong-secret-sentinel' });
  const failure = await wrong.read(WS, 'mh_private').then(() => undefined, (error: unknown) => error);
  assert.ok(failure instanceof Error);
  assert.deepEqual(diagnose(failure), { reason: 'storage_refused' });
  assert.doesNotMatch(`${failure.message} ${failure.stack ?? ''}`, /sentinel|SignatureDoesNotMatch|<Error>|AccessDenied/);
});

test('the whole acceptance walk-through passes with files in the private store, and nothing is written to local disk', async () => {
  const env = {
    MEDIA_STORE: 's3',
    S3_ENDPOINT: options.endpoint,
    S3_BUCKET: options.bucket,
    S3_REGION: options.region,
    S3_ACCESS_KEY_ID: options.accessKeyId,
    S3_SECRET_ACCESS_KEY: options.secretAccessKey,
  };
  assert.equal(loadConfig({ APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1/x', AUTH_SECRET: 'x'.repeat(32), ...env }).media.store.kind, 's3');
  const before = await objectKeys();
  const service = await startTestService(env);
  try {
    assert.deepEqual(await (await fetch(`${service.baseUrl}/readyz`)).json(), { status: 'ready', checks: { database: 'ok', schema: 'current', media: 'ok' } });
    await runAcceptance({ baseUrl: service.baseUrl, setupCommand: service.setupCommand });
    // The walk-through ends with a removal, whose stored file goes right after the answer.
    let added: string[] = [];
    for (let tries = 0; tries < 50 && added.length !== 5; tries += 1) {
      if (tries > 0) await wait(100);
      added = (await objectKeys()).filter((key) => !before.includes(key) && !/\.(tiny|small|large)$/.test(key));
    }
    assert.equal(added.length, 5, 'the six saved files without the removed one, and nothing for the refused upload');
    assert.ok(added.every((key) => /^wsp_[0-9a-z]{26}\/mh_[A-Za-z0-9_-]{24}$/.test(key)), 'objects are named by workspace and opaque handle only');
    assert.equal(await unfinishedUploads(), 0);
    assert.deepEqual(await readdir(service.mediaRoot, { recursive: true }).catch(() => []), [], 'no file on local disk');
    const log = service.logs.join('');
    assert.match(log, /"event":"server.listening".*"mediaStore":"s3"/);
    assert.ok(!log.includes(options.secretAccessKey) && !log.includes(options.accessKeyId) && !log.includes(options.bucket), 'no storage credential or bucket name in the log');
  } finally {
    await service.stop();
  }
});

test('an export from the private store: every file, and a note for one the store no longer has', async () => {
  const service = await startTestService({
    MEDIA_STORE: 's3', S3_ENDPOINT: options.endpoint, S3_BUCKET: options.bucket, S3_REGION: options.region, S3_ACCESS_KEY_ID: options.accessKeyId, S3_SECRET_ACCESS_KEY: options.secretAccessKey,
  });
  const folder = await mkdtemp(join(tmpdir(), 'model-me-export-'));
  try {
    const browser = await signIn(service);
    const who = await createAgent(service, browser, await createWorkspace(browser, 'Export'));
    const [first, gone, last] = [await save(who, 'face.jpg'), await save(who, 'side.png'), await save(who, 'clip.mp4')];
    const [row] = await service.database.query<{ media_id: string }>('SELECT media_id FROM model_me.refs WHERE id = $1', [gone.referenceId]);
    await store.remove(who.workspaceId, row?.media_id ?? '');
    const { parts } = await ok<{ parts: { command: string; fileName: string }[] }>(who, 'library_export');
    // Not the synchronous kind: the service answers from this very process.
    for (const part of parts) await promisify(execFile)('sh', ['-c', `${part.command} && tar -xf ${part.fileName}`], { cwd: folder });
    const library = JSON.parse(await readFile(join(folder, 'model-me-library', 'library.json'), 'utf8')) as { references: { referenceId: string; file: string; sha256: string }[] };
    assert.deepEqual(library.references.map((item) => item.referenceId), [first, gone, last].map((item) => item.referenceId));
    for (const item of library.references.filter((one) => one.referenceId !== gone.referenceId)) assert.equal(sha(await readFile(join(folder, 'model-me-library', item.file))), item.sha256);
    assert.ok((await readFile(join(folder, 'model-me-library', 'missing-files-1-of-1.txt'), 'utf8')).includes(gone.referenceId));
  } finally {
    await rm(folder, { recursive: true, force: true });
    await service.stop();
  }
});

test('with the store unreachable the service reports not ready instead of falling back to local disk', async () => {
  const service = await startTestService({
    MEDIA_STORE: 's3',
    S3_ENDPOINT: 'http://127.0.0.1:1',
    S3_BUCKET: options.bucket,
    S3_REGION: options.region,
    S3_ACCESS_KEY_ID: options.accessKeyId,
    S3_SECRET_ACCESS_KEY: options.secretAccessKey,
  });
  try {
    const ready = await fetch(`${service.baseUrl}/readyz`);
    assert.equal(ready.status, 503);
    assert.deepEqual(((await ready.json()) as { checks: unknown }).checks, { database: 'ok', schema: 'current', media: 'unavailable' });
  } finally {
    await service.stop();
  }
});

test('small pictures in the private store: made, shown, and gone with their file, also when it goes while they are made', async () => {
  const service = await startTestService({
    MEDIA_STORE: 's3', S3_ENDPOINT: options.endpoint, S3_BUCKET: options.bucket, S3_REGION: options.region, S3_ACCESS_KEY_ID: options.accessKeyId, S3_SECRET_ACCESS_KEY: options.secretAccessKey,
  });
  try {
    const browser = await signIn(service);
    const who = await createAgent(service, browser, await createWorkspace(browser, 'Pictures'));
    const names = async (): Promise<string[]> => (await objectKeys()).filter((key) => key.startsWith(who.workspaceId));
    const bytes = await photo(1700, 900, 1);
    const { file: { referenceId } } = await drop(browser, who.workspaceId, 'a.jpg', bytes);
    const large = await shown(service, browser, at(who.workspaceId, referenceId, 'large'));
    assert.deepEqual([large.status, large.headers.get('content-type')], [200, 'image/webp']);
    const part = await shown(service, browser, at(who.workspaceId, referenceId, 'original'), { headers: { range: 'bytes=5-104' } });
    assert.deepEqual([part.status, part.bytes.equals(bytes.subarray(5, 105))], [206, true]);
    assert.equal((await names()).length, 4);
    let seed = 1;
    await nothingStays(service, store, browser, who, names, () => photo(120, 80, (seed += 40)));
    assert.equal(await unfinishedUploads(), 0);
  } finally {
    await service.stop();
  }
});

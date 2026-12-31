import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { runFileCommand } from '../../src/cli/file-command.ts';
import { startFakeS3 } from '../support/fake-s3.ts';
import type { FakeS3 } from '../support/fake-s3.ts';
import { createAgent, createLibraryDatabase, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';
import { addressesFor, at, put, shown } from '../support/board-files.ts';
import { startPostgresProxy } from '../support/postgres-proxy.ts';

/**
 * An agent uploads with nobody watching, so an upload must either work or say plainly why it
 * did not. These are the refusals and failures that happen while the body is still arriving.
 */
let local: TestService;
let localAgent: TestAgent;
let hosted: TestService;
let hostedAgent: TestAgent;
let s3: FakeS3;
let scratch: string;

const IDLE_MS = 1_000;
const mediaCount = async (service: TestService): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.media')).length;

before(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'model-me-upload-failures-'));
  local = await startTestService();
  const browser = await signIn(local);
  localAgent = await createAgent(local, browser, await createWorkspace(browser, 'A'), 'a');

  s3 = await startFakeS3();
  hosted = await startTestService({ MEDIA_STORE: 's3', S3_ENDPOINT: s3.endpoint, S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret', REQUEST_TIMEOUT_MS: String(IDLE_MS) });
  const hostedBrowser = await signIn(hosted);
  hostedAgent = await createAgent(hosted, hostedBrowser, await createWorkspace(hostedBrowser, 'A'), 'a');
});
after(async () => {
  await local.stop();
  await hosted.stop();
  await s3.close();
  await rm(scratch, { recursive: true, force: true });
});

const command = async (service: TestService, agent: TestAgent, argv: string[]): Promise<{ code: number; out: string[]; err: string[] }> => {
  const out: string[] = [];
  const err: string[] = [];
  const code = await runFileCommand(argv, { env: { HOME: scratch, MODEL_ME_URL: service.baseUrl, MODEL_ME_KEY: agent.key }, out: (line) => out.push(line), err: (line) => err.push(line) });
  return { code, out, err };
};

/** A real photo's first bytes, then padding: recognised as a JPEG, as large as asked. */
const photoOf = async (bytes: number): Promise<Buffer> => {
  const head = await readFile(fixture('face.jpg'));
  return Buffer.concat([head, Buffer.alloc(bytes - head.length, 7)]);
};

const addressFor = async (who: TestAgent): Promise<string> => (await who.op<{ files: { url: string }[] }>('upload_prepare', { fileNames: ['file'] })).result.files[0]?.url ?? assert.fail();

/** Sends a body the way a network does, a piece at a time, and reports what came back. */
async function sendSlowly(agent: TestAgent, body: Buffer, pauseMs: number): Promise<{ status: number; code: string; ms: number } | { dropped: true; ms: number }> {
  const address = await addressFor(agent);
  const started = Date.now();
  return new Promise((resolve) => {
    const request = http.request(address, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'content-length': body.length, 'x-content-sha256': createHash('sha256').update(body).digest('hex') },
    });
    let answered = false;
    let timer: NodeJS.Timeout | undefined;
    request.on('response', (response) => {
      answered = true;
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        clearTimeout(timer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: { code?: string } };
        resolve({ status: response.statusCode ?? 0, code: parsed.error?.code ?? '', ms: Date.now() - started });
        request.destroy();
      });
    });
    request.on('error', () => {
      clearTimeout(timer);
      if (!answered) resolve({ dropped: true, ms: Date.now() - started });
    });
    let offset = 0;
    const next = (): void => {
      if (request.destroyed) return;
      if (offset >= body.length) {
        request.end();
        return;
      }
      request.write(body.subarray(offset, offset + 65_536));
      offset += 65_536;
      timer = setTimeout(next, pauseMs);
    };
    next();
  });
}

for (const megabytes of [1, 14]) {
  test(`the file command is told a ${megabytes} MiB file is not a supported type, not that the service is down`, async () => {
    const path = join(scratch, `notes-${megabytes}.txt`);
    await writeFile(path, Buffer.alloc(megabytes * 1024 * 1024, 'plain text, not media. '));
    const before = await mediaCount(local);
    const ran = await command(local, localAgent, ['upload', path]);
    assert.equal(ran.code, 1);
    assert.doesNotMatch(ran.out.join('\n'), /arrived/);
    assert.match(ran.err.join('\n'), /^model-me-file: notes-\d+\.txt: unsupported_file_type: /);
    assert.doesNotMatch(ran.err.join('\n'), /Check the address/);
    assert.equal(await mediaCount(local), before, 'nothing was kept');
  });
}

test('a storage failure that lands between two chunks ends the upload promptly, with an answer, a log line and nothing left behind', async () => {
  const logged = hosted.logs.length;
  // The first part is refused at once, while the client is still sending a piece every 2 ms.
  s3.fail((method, query) => method === 'PUT' && query.has('partNumber'));
  const aborted = s3.aborted;
  const outcome = await sendSlowly(hostedAgent, await photoOf(40 * 1024 * 1024), 2);
  assert.deepEqual('dropped' in outcome ? outcome : [outcome.status, outcome.code], [503, 'service_unavailable']);
  assert.ok(outcome.ms < 4 * IDLE_MS, `answered in ${outcome.ms} ms`);
  assert.equal(await mediaCount(hosted), 0, 'the row is gone');
  assert.equal(s3.aborted, aborted + 1, 'the unfinished upload was withdrawn from storage');
  const lines = hosted.logs.slice(logged).join('');
  assert.match(lines, /"event":"files.upload_failed".*"reason":"storage_refused"/);
  assert.doesNotMatch(lines, /storage-text-sentinel|ServiceUnavailable/, 'nothing the storage service said is logged');
});

test('a storage failure that lands while the upload is waiting for storage does the same', async () => {
  const logged = hosted.logs.length;
  // Storage takes its time to refuse, and the client sends as fast as it can, so the handler is
  // waiting for room in the store when the failure arrives.
  s3.fail((method, query) => method === 'PUT' && query.has('partNumber'), { delayMs: 300 });
  const aborted = s3.aborted;
  const outcome = await sendSlowly(hostedAgent, await photoOf(40 * 1024 * 1024), 0);
  assert.deepEqual('dropped' in outcome ? outcome : [outcome.status, outcome.code], [503, 'service_unavailable']);
  assert.ok(outcome.ms < 4 * IDLE_MS, `answered in ${outcome.ms} ms`);
  assert.equal(await mediaCount(hosted), 0);
  assert.equal(s3.aborted, aborted + 1);
  assert.match(hosted.logs.slice(logged).join(''), /"event":"files.upload_failed".*"reason":"storage_refused"/);
});

test('the file command reports a storage failure as the retryable error it is', async () => {
  s3.fail((method, query) => method === 'PUT' && query.has('partNumber'));
  const path = join(scratch, 'large-photo.jpg');
  await writeFile(path, await photoOf(12 * 1024 * 1024));
  const ran = await command(hosted, hostedAgent, ['upload', path]);
  assert.equal(ran.code, 1);
  assert.match(ran.err.join('\n'), /^model-me-file: large-photo\.jpg: service_unavailable: /);
  assert.equal(await mediaCount(hosted), 0);
});

test('after those failures the same service still takes an upload, so no connection was left stuck', async () => {
  s3.fail(() => false);
  const path = join(scratch, 'good-photo.jpg');
  const bytes = await photoOf(11 * 1024 * 1024 + 17);
  await writeFile(path, bytes);
  const ran = await command(hosted, hostedAgent, ['upload', path]);
  assert.equal(ran.code, 0, ran.err.join('\n'));
  assert.equal(ran.out[0], 'arrived good-photo.jpg');
  assert.ok(s3.completed?.equals(bytes), 'the bytes stored are the bytes sent');
  assert.deepEqual(s3.partSizes.slice(-2), [8 * 1024 * 1024, 3 * 1024 * 1024 + 17], 'default part size, then the remainder');
});

const smallPhoto = (): Promise<Buffer> => readFile(fixture('face.jpg'));
const listed = async (service: TestService): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.media_cleanup')).length;
const isRetryable = (answer: { status: number; headers: Headers; body: Record<string, unknown> }, what: string): void => {
  const { code, retryable } = answer.body.error as { code: string; retryable: boolean };
  assert.deepEqual([answer.status, code, retryable, answer.headers.get('retry-after')], [503, 'service_unavailable', true, '5'], what);
};
const send = async (agent: TestAgent, body: Buffer): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> => {
  const response = await fetch(await addressFor(agent), {
    method: 'PUT',
    headers: { 'x-content-sha256': createHash('sha256').update(body).digest('hex') },
    body,
  });
  return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, unknown> };
};
const fetched = async (agent: TestAgent, referenceId: string): Promise<{ status: number; headers: Headers; body: Record<string, unknown> }> => {
  const response = await agent.download(referenceId);
  return { status: response.status, headers: response.headers, body: (await response.json()) as Record<string, unknown> };
};
const saved = async (agent: TestAgent, name: string): Promise<string> =>
  (await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), ...(await agent.sent(name)) })).result.files[0]?.referenceId ?? assert.fail();

test('a small upload is a retryable failure when the bucket refuses it or cannot be reached, with one log line and nothing cleanup cannot find', async () => {
  s3.fail((method, query) => method === 'PUT' && !query.has('partNumber'));
  const rows = await mediaCount(hosted);
  const logged = hosted.logs.length;
  isRetryable(await send(hostedAgent, await smallPhoto()), 'refused at commit');
  s3.fail(() => false);
  assert.equal(await mediaCount(hosted), rows);
  const lines = hosted.logs.slice(logged).filter((line) => !/http\.request|pictures\./.test(line));
  assert.equal(lines.length, 1);
  assert.match(lines[0] ?? '', /"event":"files.upload_failed".*"reason":"storage_refused"/);

  const away = await startTestService({ MEDIA_STORE: 's3', S3_ENDPOINT: 'http://127.0.0.1:1', S3_BUCKET: 'private-files', S3_ACCESS_KEY_ID: 'id', S3_SECRET_ACCESS_KEY: 'secret' });
  try {
    const browser = await signIn(away);
    const agent = await createAgent(away, browser, await createWorkspace(browser, 'A'));
    isRetryable(await send(agent, await smallPhoto()), 'unreachable');
    assert.equal(await mediaCount(away), 0);
    assert.equal(await listed(away), 1, 'whether the file was stored is not known, so cleanup will look');
  } finally {
    await away.stop();
  }
});

test('a local folder that cannot be written is a retryable failure and leaves nothing behind', async () => {
  const uploads = join(local.mediaRoot, 'uploads');
  await rm(uploads, { recursive: true, force: true });
  await writeFile(uploads, 'a file where the folder should be');
  const rows = await mediaCount(local);
  const entries = await listed(local);
  isRetryable(await send(localAgent, await smallPhoto()), 'begin');
  await rm(uploads);
  const blobs = join(local.mediaRoot, 'blobs');
  await rm(blobs, { recursive: true, force: true });
  await writeFile(blobs, 'x');
  isRetryable(await send(localAgent, await smallPhoto()), 'commit');
  await rm(blobs);
  isRetryable(await send(localAgent, await smallPhoto()), 'the disk is away: its folder is never made anew');
  await mkdir(blobs);
  assert.deepEqual([await mediaCount(local), await listed(local)], [rows, entries + 1]);
  assert.deepEqual(await readdir(uploads), []);
  assert.equal((await send(localAgent, await smallPhoto())).status, 201);
});

test('a download is a retryable failure while storage refuses, and an internal one only when the saved file is gone', async () => {
  s3.fail(() => false);
  const remote = await saved(hostedAgent, 'face.jpg');
  s3.fail((method, query) => method === 'GET' && query.size === 0);
  isRetryable(await fetched(hostedAgent, remote), 's3 refuses');
  s3.fail((method, query) => method === 'GET' && query.size === 0, { status: 404, code: 'NoSuchBucket' });
  isRetryable(await fetched(hostedAgent, remote), 's3 has no such bucket');
  s3.fail((method, query) => method === 'GET' && query.size === 0, { status: 404, code: 'NoSuchKey' });
  const gone = await fetched(hostedAgent, remote);
  assert.deepEqual([gone.status, (gone.body.error as { code: string }).code], [500, 'internal']);
  assert.match(hosted.logs.join(''), /"event":"files.download_failed".*"reason":"stored_file_missing"/);
  s3.fail(() => false);

  const here = await saved(localAgent, 'face.jpg');
  const blobs = join(local.mediaRoot, 'blobs');
  await rename(blobs, `${blobs}-away`);
  isRetryable(await fetched(localAgent, here), 'the disk is not there');
  await rename(`${blobs}-away`, blobs);
  await rm(join(blobs, localAgent.workspaceId), { recursive: true });
  assert.equal((await fetched(localAgent, here)).status, 500);
  assert.match(local.logs.join(''), /"event":"files.download_failed".*"reason":"stored_file_missing"/);
});

test('when the answer to the last commit is lost, the file stays: it is complete, and an agent can save it', async () => {
  const { database, appUrl } = await createLibraryDatabase();
  await database.drop();
  const proxy = await startPostgresProxy(appUrl);
  const service = await startTestService({}, proxy.through);
  try {
    const browser = await signIn(service);
    const agent = await createAgent(service, browser, await createWorkspace(browser, 'A'));
    proxy.loseCommitAfter("status = 'ready', media_type");
    isRetryable(await send(agent, await smallPhoto()), 'commit answer lost');
    assert.equal(await listed(service), 1, 'cleanup knows it, should nobody save it');
    const { upload_id: upload } = (await service.database.query<{ upload_id: string }>('SELECT upload_id FROM model_me.upload_files'))[0] ?? assert.fail();
    const saved = await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), upload, files: [{ name: 'file', origin: 'captured' }] });
    assert.equal(saved.status, 200, JSON.stringify(saved.error));
    const back = await agent.download(saved.result.files[0]?.referenceId ?? '');
    assert.deepEqual(Buffer.from(await back.arrayBuffer()), await smallPhoto());
    assert.match(service.logs.join(''), /"event":"files.upload_failed".*"reason":"(?:connection_terminated|ECONNRESET)"/);
  } finally {
    await service.stop();
    await proxy.close();
  }
});

test('a person whose answer was lost sends the file again and has it once', async () => {
  const { database, appUrl } = await createLibraryDatabase();
  await database.drop();
  const proxy = await startPostgresProxy(appUrl);
  const service = await startTestService({}, proxy.through);
  try {
    const browser = await signIn(service);
    const workspaceId = await createWorkspace(browser, 'A');
    const photo = await smallPhoto();
    const [url = '', next = ''] = await addressesFor(browser, workspaceId, ['one.jpg', 'one.jpg'].map((name) => ({ name, sizeBytes: photo.length })));
    proxy.loseCommitAfter("status = 'ready', media_type");
    assert.equal((await put(url, photo)).status, 503);
    const again = await put(next, photo);
    assert.deepEqual([again.status, again.body.alreadyThere], [201, true]);
    const original = await shown(service, browser, at(workspaceId, again.body.file.referenceId, 'original'));
    assert.ok(original.bytes.equals(photo), 'the stored file was not deleted');
  } finally {
    await service.stop();
    await proxy.close();
  }
});

test('the file command ends a transfer that stopped moving, and says that trying again is safe', { timeout: 10_000 }, async () => {
  const silent = http.createServer(() => undefined);
  await new Promise<void>((resolve) => silent.listen(0, '127.0.0.1', resolve));
  const { port } = silent.address() as { port: number };
  try {
    for (const argv of [['upload', fixture('face.jpg')], ['download', `ref_${'0'.repeat(26)}`, join(scratch, 'never.jpg')]]) {
      const err: string[] = [];
      const code = await runFileCommand(argv, { env: { HOME: scratch, MODEL_ME_URL: `http://127.0.0.1:${port}`, MODEL_ME_KEY: 'mmk_x' }, out: () => undefined, err: (line) => err.push(line), stallTimeoutMs: 200 });
      assert.equal(code, 1);
      assert.match(err.join(''), /stopped making progress.*Trying again is safe/);
    }
  } finally {
    silent.closeAllConnections();
    silent.close();
  }
});

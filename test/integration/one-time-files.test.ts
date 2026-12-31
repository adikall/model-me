import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, rm, readdir } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';

let service: TestService;
let browser: Browser;
let agent: TestAgent;
let other: TestAgent;
let reader: TestAgent;
let folder: string;
let face: Buffer;
before(async () => {
  service = await startTestService({ MAX_UPLOAD_BYTES: '65536' });
  browser = await signIn(service);
  const workspaceId = await createWorkspace(browser, 'A');
  agent = await createAgent(service, browser, workspaceId, 'a');
  reader = await createAgent(service, browser, workspaceId, 'reader', ['library:read']);
  other = await createAgent(service, browser, await createWorkspace(browser, 'B'), 'b');
  folder = await mkdtemp(join(tmpdir(), 'model-me-curl-'));
  face = await readFile(fixture('face.jpg'));
});
after(async () => {
  await service.stop();
  await rm(folder, { recursive: true, force: true });
});

/** Runs a returned command in a shell, as an agent does. */
const shell = async (command: string): Promise<{ code: number; stdout: string }> =>
  promisify(execFile)('sh', ['-c', command], { cwd: folder }).then(({ stdout }) => ({ code: 0, stdout }), (error: unknown) => error as { code: number; stdout: string });
/** An upload of one file. */
const prepareUpload = async (who = agent) => {
  const { result, error } = await who.op<{ upload: string; files: { url: string }[]; command: string; expiresAt: string }>('upload_prepare', { fileNames: ['face.jpg'] });
  if (!(result as object | undefined)) assert.fail(error.code);
  return { ...result, url: result.files[0]?.url ?? '' };
};
const prepareDownload = async (referenceId: string, who = agent) => {
  const answer = await who.op<{ command: string; files: { url: string; fileName: string; sha256: string; sizeBytes: number }[] }>('download_prepare', { referenceIds: [referenceId] });
  return answer.result.files[0] ?? assert.fail(JSON.stringify(answer.error));
};
const put = async (url: string, body: Buffer, headers: Record<string, string> = {}): Promise<{ status: number; code?: string }> => {
  const response = await fetch(url, { method: 'PUT', body, headers });
  const said = (await response.json()) as { error?: { code: string } };
  return { status: response.status, ...(said.error ? { code: said.error.code } : {}) };
};
const GONE = { status: 410, code: 'file_address_gone' };
const save = async (who = agent): Promise<string> =>
  (await who.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: who.nextKey(), ...(await who.sent('face.jpg')) })).result.files[0]?.referenceId ?? assert.fail();
const media = async (): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.media')).length;
const late = (): Promise<unknown> => service.database.query("UPDATE model_me.file_addresses SET expires_at = now() - interval '1 second'");

test('the commands work as they are returned: a photo in, saved, and out again, over MCP', async () => {
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode: 'auto' } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${agent.key}` } } }));
  // A name a shell or curl could trip over.
  await copyFile(fixture('face.jpg'), join(folder, 'my face [1] {a}.jpg'));
  const prepared = (await client.callTool({ name: 'upload_prepare', arguments: { fileNames: ['my face [1] {a}.jpg'] } })).structuredContent as { upload: string; files: { url: string }[]; command: string; expiresAt: string };
  assert.ok(prepared.files[0]?.url.startsWith(`${service.baseUrl}/v1/files/once/`));
  const lasts = new Date(prepared.expiresAt).getTime() - Date.now();
  assert.ok(lasts > 9.5 * 60_000 && lasts <= 10 * 60_000 + 1_000, String(lasts));
  const sent = await shell(prepared.command);
  assert.equal(sent.code, 0, sent.stdout);
  assert.match(sent.stdout, /^\{.*\}: 201 my face \[1\] \{a\}\.jpg\n$/);
  const saved = (await client.callTool({ name: 'reference_save', arguments: { mutationKey: agent.nextKey(), upload: prepared.upload, files: [{ name: 'my face [1] {a}.jpg', origin: 'captured' }] } })).structuredContent as { files: { referenceId: string }[] };
  const referenceId = saved.files[0]?.referenceId ?? assert.fail();
  const { command, files } = (await client.callTool({ name: 'download_prepare', arguments: { referenceIds: [referenceId] } })).structuredContent as { command: string; files: { fileName: string; sha256: string; sizeBytes: number }[] };
  const [file] = files;
  assert.ok(file);
  assert.deepEqual(await shell(command), { code: 0, stdout: `200 ${file.fileName} ${String(face.length)}\n` });
  const got = await readFile(join(folder, file.fileName));
  assert.deepEqual(got, face);
  assert.deepEqual([createHash('sha256').update(got).digest('hex'), got.length], [file.sha256, file.sizeBytes]);
  // The command again: it says so with its exit code and leaves no error page in the file.
  await rm(join(folder, file.fileName));
  assert.notEqual((await shell(command)).code, 0);
  await assert.rejects(readFile(join(folder, file.fileName)));
  const again = await shell(prepared.command);
  assert.notEqual(again.code, 0);
  assert.match(again.stdout, /file_address_gone/, 'an upload says why');
  await client.close();
});

/** Three files at once, one of them with a used address: `runIt` is a shell with the real curl. */
async function threeAtOnce(runIt: (command: string, cwd: string) => Promise<{ stdout: string; stderr: string }>, windows: boolean): Promise<void> {
  const originals = new Map<string, Buffer>();
  for (const name of ['face.jpg', 'side.png', 'still.webp']) {
    const { files } = (await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), ...(await agent.sent(name)) })).result;
    originals.set(files[0]?.referenceId ?? '', await readFile(fixture(name)));
  }
  const { command, files } = (await agent.op<{ command: string; files: { referenceId: string; url: string; fileName: string; sizeBytes: number }[] }>('download_prepare', { referenceIds: [...originals.keys()], windows })).result;
  const lines = command.split('\n');
  assert.equal(lines.length, 3, 'a line for each');
  for (const [index, line] of lines.entries()) assert.ok(line.startsWith(windows ? 'curl.exe ' : 'curl ') && line.endsWith(` "${files[index]?.url ?? ''}"`), line);
  await (await fetch(files[1]?.url ?? '')).arrayBuffer();
  const here = await mkdtemp(join(folder, 'three-'));
  const { stdout, stderr } = await runIt(command, here);
  const said = stdout.replaceAll('\r', '').trimEnd().split('\n');
  assert.equal(said.length, 3, stdout);
  for (const [index, { referenceId, fileName, sizeBytes }] of files.entries()) {
    if (index === 1) {
      assert.ok(said[index]?.startsWith(`410 ${fileName} `), said[index]);
      continue;
    }
    assert.equal(said[index], `200 ${fileName} ${String(sizeBytes)}`);
    assert.deepEqual(await readFile(join(here, fileName)), originals.get(referenceId));
  }
  assert.match(stderr, /410/);
  assert.deepEqual((await readdir(here)).sort(), [files[0], files[2]].map((file) => file?.fileName).sort(), 'and no error page in a file');
}
const inShell = (program: string, args: string[]) => (command: string, cwd: string): Promise<{ stdout: string; stderr: string }> =>
  promisify(execFile)(program, [...args, command], { cwd }).catch((error: unknown) => error as { stdout: string; stderr: string });

test('one command fetches three files, and the one whose address was used is named and stops nobody', async () => {
  await threeAtOnce(inShell('sh', ['-c']), false);
});
const withoutPwsh = spawnSync('pwsh', ['-c', 'exit 0']).status === 0 ? false : 'pwsh is not on this machine';
for (const passing of ['Standard', 'Legacy']) {
  test(`the same for Windows, in PowerShell with ${passing} passing of arguments`, { skip: withoutPwsh }, async () => {
    // Legacy is the way of Windows PowerShell 5.1. Only Windows has a curl.exe.
    const first = `$PSNativeCommandArgumentPassing = '${passing}'\nSet-Alias curl.exe curl\n`;
    await threeAtOnce((command, cwd) => inShell('pwsh', ['-NoProfile', '-NonInteractive', '-Command'])(first + command, cwd), true);
  });
}

test('an upload address takes one file, once: not a second, not two at once', async () => {
  const { url } = await prepareUpload();
  const both = await Promise.all([put(url, face), put(url, face)]);
  assert.deepEqual(both.map((item) => item.status).sort(), [201, 410]);
  assert.deepEqual(await put(url, face), GONE);
});

test('too late, disconnected or made up: the same answer, and nothing is stored', async () => {
  const before = await media();
  const old = await prepareUpload();
  const saved = await save();
  const oldDownload = await prepareDownload(saved);
  await late();
  assert.deepEqual(await put(old.url, face), GONE);
  assert.equal((await fetch(oldDownload.url)).status, 410);
  assert.deepEqual(await put(`${service.baseUrl}/v1/files/once/${'A'.repeat(43)}`, face), GONE);
  assert.deepEqual(await put(`${service.baseUrl}/v1/files/once/short`, face), GONE);

  const gone = await createAgent(service, browser, agent.workspaceId, 'gone');
  const [upload, download] = [await prepareUpload(gone), await prepareDownload(saved, gone)];
  // Even if the addresses outlived it, the agent itself is asked about.
  await service.database.query('UPDATE model_me.agents SET revoked_at = now() WHERE id = $1', [gone.agentId]);
  assert.deepEqual(await put(upload.url, face), GONE);
  assert.equal((await fetch(download.url)).status, 410);
  const listed = await createAgent(service, browser, agent.workspaceId, 'listed');
  await prepareUpload(listed);
  assert.equal((await browser('POST', '/v1/agents/revoke', { agentId: listed.agentId })).status, 200);
  assert.deepEqual(await service.database.query('SELECT 1 FROM model_me.file_addresses WHERE agent_id = $1', [listed.agentId]), []);
  assert.equal(await media(), before + 1);
});

test('disconnected while the file is arriving: it is not kept', async () => {
  const going = await createAgent(service, browser, agent.workspaceId, 'going');
  const { url } = await prepareUpload(going);
  const { port, pathname } = new URL(url);
  const socket = net.connect(Number(port), '127.0.0.1');
  const answer = new Promise<string>((resolve) => { let text = ''; socket.on('data', (chunk) => { text += chunk.toString(); }).on('close', () => { resolve(text); }); });
  socket.write(`PUT ${pathname} HTTP/1.1\r\nhost: 127.0.0.1:${port}\r\nconnection: close\r\ncontent-length: ${face.length}\r\n\r\n`);
  socket.write(face.subarray(0, 1_000));
  const arriving = () => service.database.query('SELECT 1 FROM model_me.media WHERE created_by = $1', [going.agentId]);
  for (let tries = 0; tries < 200 && (await arriving()).length === 0; tries += 1) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal((await arriving()).length, 1);
  await browser('POST', '/v1/agents/revoke', { agentId: going.agentId });
  socket.write(face.subarray(1_000));
  assert.match(await answer, /^HTTP\/1\.1 410 /);
  assert.deepEqual(await arriving(), []);
});

test('the same limits as everywhere: too large, the wrong type, a wrong checksum, nothing at all', async () => {
  const before = await media();
  const { url } = await prepareUpload();
  const large = Buffer.concat([face, Buffer.alloc(70_000)]);
  assert.deepEqual(await put(url, large), { status: 413, code: 'payload_too_large' });
  // What can be told before the first byte does not use the address up.
  assert.equal((await put(url, face, { 'x-content-sha256': createHash('sha256').update(face).digest('hex') })).status, 201);
  const chunked = async (body: Buffer): Promise<number> => {
    const stream = new ReadableStream<Uint8Array>({ start(controller) { for (let at = 0; at < body.length; at += 8_192) controller.enqueue(body.subarray(at, at + 8_192)); controller.close(); } });
    return (await fetch((await prepareUpload()).url, { method: 'PUT', body: stream, duplex: 'half' })).status;
  };
  assert.equal(await chunked(large), 413);
  assert.equal(await chunked(Buffer.alloc(0)), 400);
  const wrong = (await prepareUpload()).url;
  assert.deepEqual(await put(wrong, Buffer.from('<html>'.repeat(200)), { 'content-type': 'image/jpeg' }), { status: 415, code: 'unsupported_file_type' });
  assert.deepEqual(await put(wrong, face), GONE, 'one try, one address');
  assert.deepEqual(await put((await prepareUpload()).url, face, { 'x-content-sha256': '0'.repeat(64) }), { status: 422, code: 'checksum_mismatch' });
  assert.equal(await media(), before + 1);
});

test('a download address gives its one file once; the headers may be asked for before', async () => {
  const saved = await save();
  const { url } = await prepareDownload(saved);
  for (let times = 0; times < 2; times += 1) {
    const head = await fetch(url, { method: 'HEAD' });
    assert.deepEqual([head.status, head.headers.get('content-length')], [200, String(face.length)]);
  }
  assert.equal((await fetch(url, { headers: { range: 'bytes=999999999-' } })).status, 416, 'nor does a range that is none');
  const got = await fetch(url);
  assert.equal(got.status, 200);
  assert.match(got.headers.get('cache-control') ?? '', /no-store/);
  assert.deepEqual(Buffer.from(await got.arrayBuffer()), face);
  for (const method of ['GET', 'HEAD']) assert.equal((await fetch(url, { method })).status, 410);
  const both = (await prepareDownload(saved)).url;
  assert.deepEqual((await Promise.all([fetch(both), fetch(both)])).map((item) => item.status).sort(), [200, 410]);
  // An address is good for the one thing it was made for.
  const { url: down } = await prepareDownload(saved);
  assert.deepEqual(await put(down, face), { status: 405, code: 'method_not_allowed' });
  assert.equal((await fetch((await prepareUpload()).url)).status, 405);
  assert.equal((await fetch(down)).status, 200, 'and asking wrongly does not use it up');
});

test('another workspace, a missing reference, the same one twice, and an agent that may only read', async () => {
  const saved = await save();
  for (const [who, ids, code] of [[other, [saved], 'not_found'], [agent, [saved, `ref_${'0'.repeat(26)}`], 'not_found'], [agent, [saved, saved], 'invalid_input']] as const) {
    assert.equal((await who.op('download_prepare', { referenceIds: ids })).error.code, code);
  }
  assert.equal((await reader.op('upload_prepare', { fileNames: ['face.jpg'] })).error.code, 'forbidden');
  assert.equal((await fetch((await prepareDownload(saved, reader)).url)).status, 200);
  // The upload belongs to the workspace of the agent that asked.
  assert.equal((await agent.op('reference_save', { mutationKey: agent.nextKey(), ...(await other.sent('face.jpg')) })).error.code, 'not_found');
  // A permission taken away since then counts.
  const upload = await prepareUpload(other);
  await service.database.query("UPDATE model_me.agents SET scopes = ARRAY['library:read'] WHERE id = $1", [other.agentId]);
  assert.deepEqual(await put(upload.url, face), GONE);
});

test('kept only as a hash, never in the log, and swept', async () => {
  const { url } = await prepareUpload();
  const token = url.slice(url.lastIndexOf('/') + 1);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  const dump = JSON.stringify(await service.database.query("SELECT encode(token_hash, 'hex') AS hash, encode(token_hash, 'escape') AS raw, workspace_id, agent_id FROM model_me.file_addresses"));
  assert.ok(!dump.includes(token));
  assert.ok(dump.includes(createHash('sha256').update(token).digest('hex')));
  await put(url, face);
  const log = service.logs.join('\n');
  assert.ok(!log.includes(token));
  assert.doesNotMatch(log, /files\/once\/(?!:address)/);
  assert.match(log, /\/v1\/files\/once\/:address/);
});

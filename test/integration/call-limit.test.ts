import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { promisify } from 'node:util';
import { runFileCommand } from '../../src/cli/file-command.ts';
import { saveFiles } from '../support/honest-job.ts';
import { createAgent, createWorkspace, fixture, signIn, startTestService } from '../support/library.ts';
import type { Browser, TestAgent, TestService } from '../support/library.ts';
import { startRecorder } from '../support/recorder.ts';
import type { Recorder } from '../support/recorder.ts';

/** The limit with the real service: its files, its database and what it reports. A clock of our own stands in for the minute. */
const LIMIT = 20;
let time = 0;
let recorder: Recorder;
let service: TestService;
let browser: Browser;
let workspaceId: string;
let face: Buffer;
let folder: string;
before(async () => {
  recorder = await startRecorder();
  service = await startTestService({ ...recorder.env, AGENT_CALLS_PER_MINUTE: String(LIMIT) }, undefined, undefined, () => time);
  browser = await signIn(service);
  workspaceId = await createWorkspace(browser, 'Canary workspace');
  face = await readFile(fixture('face.jpg'));
  folder = await mkdtemp(join(tmpdir(), 'model-me-limit-'));
});
let stopping: Promise<void> | undefined;
const stop = (): Promise<void> => (stopping ??= service.stop());
after(async () => {
  await stop();
  await recorder.close();
  await rm(folder, { recursive: true, force: true });
});

const minute = (): void => { time += 60_000; };
const newAgent = (name: string): Promise<TestAgent> => createAgent(service, browser, workspaceId, name);
interface Refusal { error: { code: string; retryAfterSeconds: number; nextStep: string } }
const assertRefused = async (response: Response): Promise<void> => {
  const { error } = (await response.json()) as Refusal;
  assert.deepEqual([response.status, error.code, error.retryAfterSeconds, response.headers.get('retry-after')], [429, 'rate_limited', 60, '60']);
  assert.match(error.nextStep, /^Nothing was done, .*file address .* not used up\..* 60 more seconds/);
};
/** Calls until the service refuses. */
const useUp = async (agent: TestAgent): Promise<void> => {
  let calls = 0;
  while ((await agent.op('service_status')).status === 200) assert.ok((calls += 1) <= LIMIT, 'there is a limit');
};
interface Prepared { upload: string; url: string; command: string; files: { name: string; url: string }[] }
const prepared = async (agent: TestAgent, fileNames: string[], more: object = {}): Promise<Prepared> => {
  const { status, result } = await agent.op<Omit<Prepared, 'url'>>('upload_prepare', { fileNames, ...more });
  assert.equal(status, 200);
  return { ...result, url: result.files[0]?.url ?? '' };
};
const saved = async (agent: TestAgent, call: object): Promise<string[]> => {
  const { status, result } = await agent.op<{ files: { referenceId: string }[] }>('reference_save', { mutationKey: agent.nextKey(), ...call });
  assert.equal(status, 200);
  return result.files.map((file) => file.referenceId);
};
/** What an agent sees that runs a command in the folder of its files, whether or not all of it worked. */
const printedBy = (command: string): Promise<string> => promisify(execFile)('sh', ['-c', command], { cwd: folder }).then(({ stdout }) => stdout, (error: unknown) => (error as { stdout: string }).stdout);
const references = async (): Promise<number> => (await service.database.query('SELECT 1 FROM model_me.refs')).length;

test('a save that was refused, sent again later with the same mutationKey, is saved once', async () => {
  const agent = await newAgent('saver');
  const save = { mutationKey: 'canary:save:0001', ...(await agent.sent('face.jpg')) };
  await useUp(agent);
  const saved = await references();
  assert.equal((await agent.op('reference_save', save)).status, 429);
  assert.equal(await references(), saved);
  minute();
  const first = await agent.op<{ replayed: boolean }>('reference_save', save);
  assert.deepEqual([first.status, first.result.replayed], [200, false]);
  assert.equal((await agent.op<{ replayed: boolean }>('reference_save', save)).result.replayed, true);
  assert.equal(await references(), saved + 1);
});

test('a one-time address counts for its agent, says how long to wait when it is refused, and works afterwards', async () => {
  const agent = await newAgent('courier');
  const { upload, url, command } = await prepared(agent, ['face.jpg']);
  const spare = (await prepared(agent, ['face.jpg'])).url;
  await useUp(agent);
  // Twice: the second time it is known without the database.
  for (let index = 0; index < 2; index += 1) await assertRefused(await fetch(url, { method: 'PUT', body: face }));
  // What an agent sees that runs the command it was given.
  await copyFile(fixture('face.jpg'), join(folder, 'face.jpg'));
  assert.match(await printedBy(command), /60 more seconds/);
  minute();
  const sent = await fetch(url, { method: 'PUT', body: face });
  assert.equal(sent.status, 201);
  await sent.arrayBuffer();
  assert.equal((await fetch(url, { method: 'PUT', body: face })).status, 410, 'once');

  const [referenceId] = await saved(agent, { upload, files: [{ name: 'face.jpg', origin: 'captured' }] });
  const { files } = (await agent.op<{ files: { url: string }[] }>('download_prepare', { referenceIds: [referenceId] })).result;
  const from = files[0]?.url ?? '';
  // The transfers themselves count: nothing but addresses is used here until the limit.
  let calls = 0;
  while ((await fetch(from, { method: 'HEAD' })).status === 200) assert.ok((calls += 1) <= LIMIT);
  await assertRefused(await fetch(from));
  await assertRefused(await fetch(spare, { method: 'PUT', body: face }));
  assert.equal((await agent.op('service_status')).status, 429);
  minute();
  assert.deepEqual(Buffer.from(await (await fetch(from)).arrayBuffer()), face);
  assert.equal((await fetch(from)).status, 410);
});

test('the limit in the middle of a command: some files arrive, every other line says which file waits and how long, and the same upload is completed after it', async () => {
  minute();
  const agent = await newAgent('halfway');
  const names = ['one.jpg', 'two two.jpg', 'three.jpg', 'four.jpg', 'five 100%.jpg', 'six.jpg'];
  for (const name of names) await copyFile(fixture('face.jpg'), join(folder, name));
  const { upload, command } = await prepared(agent, names);
  // One call was the preparation. Three more are left for the six files.
  for (let calls = 1; calls < LIMIT - 3; calls += 1) assert.equal((await agent.op('service_status')).status, 200);
  const lines = (await printedBy(command)).trimEnd().split('\n');
  assert.equal(lines.length, 6, 'one line for each file');
  for (const [index, name] of names.entries()) {
    const line = lines[index] ?? '';
    assert.ok(line.endsWith(`: ${index < 3 ? '201' : '429'} ${name}`), line);
    if (index >= 3) assert.match(line, /"rate_limited".*file address .* not used up.* 60 more seconds/);
  }
  // Again too soon: refused in the same way, and still not used up.
  const [, , , four = '', five = ''] = command.split('\n');
  assert.match(await printedBy(four), /60 more seconds.*: 429 four\.jpg\n$/);
  minute();
  // Two of the same lines, and a new command for the third name.
  assert.match(await printedBy(`${four}\n${five}`), /^\{.*\}: 201 four\.jpg\n\{.*\}: 201 five 100%\.jpg\n$/);
  const rest = await prepared(agent, ['six.jpg'], { upload });
  assert.equal(rest.upload, upload);
  assert.match(await printedBy(rest.command), /: 201 six\.jpg\n$/);
  const before = await references();
  assert.equal((await saved(agent, { upload, files: names.map((name) => ({ name, origin: 'captured' })) })).length, 6);
  assert.equal(await references(), before + 6);
  minute();
});

test('the file routes that take a credential, and the file command', async () => {
  const agent = await newAgent('files');
  const [referenceId = ''] = await saved(agent, await agent.sent('face.jpg'));
  await useUp(agent);
  await assertRefused(await agent.download(referenceId));
  assert.equal((await agent.upload(face)).status, 429);
  const said: string[] = [];
  const env = { MODEL_ME_URL: service.baseUrl, MODEL_ME_KEY: agent.key };
  assert.equal(await runFileCommand(['upload', fixture('face.jpg')], { env, out: () => undefined, err: (line) => said.push(line) }), 1);
  assert.match(said.join('\n'), /rate_limited: .* 60 more seconds/);
  minute();
  assert.equal((await agent.download(referenceId)).status, 200);
});

test('an upload that has begun is finished, also when its agent reaches the limit meanwhile', async () => {
  const agent = await newAgent('slow');
  const { url } = await prepared(agent, ['face.jpg']);
  const outgoing = http.request(url, { method: 'PUT', headers: { 'content-length': face.length } });
  const answered = new Promise<http.IncomingMessage>((resolve, reject) => { outgoing.on('response', resolve).on('error', reject); });
  outgoing.write(face.subarray(0, 100));
  // It has begun once the service has a row for it.
  while ((await service.database.query("SELECT 1 FROM model_me.media WHERE status = 'uploading'")).length === 0) await new Promise((resolve) => setTimeout(resolve, 10));
  await useUp(agent);
  outgoing.end(face.subarray(100));
  const response = await answered;
  response.resume();
  assert.equal(response.statusCode, 201);
  assert.equal((await agent.op('service_status')).status, 429, 'and the limit still holds');
  minute();
});

test('PostHog gets one count for a flood, not one for each call, and Sentry nothing', async () => {
  const agent = await newAgent('Canary flood');
  await useUp(agent);
  for (let index = 0; index < 100; index += 1) await agent.op('library_search', { query: 'canary' });
  const isOf = (line: string): boolean => line.includes('agents.limit_reached');
  const lines = service.logs.filter(isOf);
  await stop();
  const reached = recorder.events().filter((item) => item.event === 'limit_reached');
  assert.equal(reached.length, lines.length, 'as many as the log has lines');
  const last = reached.at(-1);
  assert.equal(reached.filter((item) => item.properties.agent === last?.properties.agent).length, 1);
  assert.deepEqual(Object.keys(last?.properties ?? {}).sort(), ['$geoip_disable', '$ip', '$process_person_profile', 'agent', 'limit']);
  assert.equal(recorder.events().filter((item) => item.properties.error_code === 'rate_limited').length, 0);
  assert.equal(recorder.reports().length, 0);
  for (const line of [...lines, ...recorder.requests.map(({ body }) => body)]) assert.ok(!/canary|agt_|wsp_|mmk_/i.test(line), line);
});

test('the largest honest job, 200 files saved by five helpers of one agent in uploads of twenty, is not refused once at the limit it ships with', async () => {
  const other = await startTestService();
  try {
    const owner = await signIn(other);
    const agent = await createAgent(other, owner, await createWorkspace(owner, 'Studio'));
    const { ms, ...job } = await saveFiles(other.baseUrl, agent, { files: 200, helpers: 5 });
    // Ten uploads of 22 calls, and two calls of each helper to begin with. Decision 0018 names the number.
    assert.deepEqual(job, { saved: 200, refused: 0, calls: 230 }, `in ${String(ms)} ms`);
    assert.equal(other.logs.filter((line) => line.includes('limit_reached') || line.includes('"status":429')).length, 0);
  } finally {
    await other.stop();
  }
});

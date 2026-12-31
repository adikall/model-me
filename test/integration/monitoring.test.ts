import assert from 'node:assert/strict';
import { chmod, mkdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import pg from 'pg';
import { runAcceptance } from '../acceptance/flow.ts';
import { drop } from '../support/board-files.ts';
import { upright } from '../support/photos.ts';
import { startRecorder } from '../support/recorder.ts';
import type { PostHogEvent, Recorder } from '../support/recorder.ts';
import { browserFor, createAgent, createWorkspace, OWNER, signIn, startTestService } from '../support/library.ts';
import type { TestAgent, TestService } from '../support/library.ts';

/** Every event and every field there is. Anything else that is sent fails these tests. */
const CONSTANT = ['$geoip_disable', '$ip', '$process_person_profile'];
const EVENTS: Record<string, string[]> = {
  owner_signed_in: [],
  workspace_created: [],
  agent_created: ['agent'],
  agent_revoked: ['agent'],
  operation_completed: ['agent', 'duration_ms', 'empty', 'error_code', 'ok', 'operation', 'replayed', 'transport'],
  limit_reached: ['agent', 'limit'],
  file_uploaded: ['agent', 'error_code', 'media_type', 'ok', 'size_band'],
  file_downloaded: ['agent', 'media_type', 'ok', 'saved_age', 'saved_by'],
};
const REPORT = ['environment', 'event_id', 'exception', 'fingerprint', 'level', 'platform', 'release', 'sdk', 'tags', 'timestamp'];
const PRIVATE = /canary|mina|studio|saver|finder|outsider|rooftop|cream|dusk|portrait|side profile|french|english|shoulder|\.jpg|\.png|\.mp4|\.wav|\.webp|mmk_|mh_|(?:wsp|agt|ref|chr|scn)_[0-9a-z]{26}|[0-9A-Z]{5}(?:-[0-9A-Z]{5}){3}|session_token|cookie|bearer|postgres|select |insert |\/tmp\/|\/home\/|127\.0\.0\.1|localhost/i;

let recorder: Recorder;
let service: TestService;
let writer: TestAgent;
let reader: TestAgent;
before(async () => {
  recorder = await startRecorder();
  service = await startTestService(recorder.env);
});
after(async () => { await recorder.close(); });

/** Runs one statement as the owner of the tables. */
async function asTableOwner(sql: string): Promise<void> {
  const client = new pg.Client({ connectionString: service.database.connectionString });
  await client.connect();
  await client.query(sql);
  await client.end();
}

test('a whole library walk-through, with private values in everything a person or an agent supplies, and with errors', async () => {
  await runAcceptance({ baseUrl: service.baseUrl, setupCommand: service.setupCommand, owner: OWNER });

  const owner = await signIn(service);
  const workspaceId = await createWorkspace(owner, 'Canary workspace');
  writer = await createAgent(service, owner, workspaceId, 'Canary writer');
  reader = await createAgent(service, owner, workspaceId, 'Canary reader', ['library:read']);
  const mutationKey = 'canary:mutation:0001';
  const define = { mutationKey, name: 'Canary Person', aliases: ['Canary Alias'] };
  const first = await writer.op<{ character: { characterId: string } }>('character_define', define);
  assert.equal((await writer.op('character_define', define)).status, 200);
  const { characterId } = first.result.character;
  assert.equal((await writer.op('character_define', { mutationKey, name: 'Canary Other' })).error.code, 'mutation_key_reused');
  const { scene } = (await writer.op<{ scene: { sceneId: string } }>('scene_define', { mutationKey: writer.nextKey(), name: 'Canary Scene' })).result;
  const saved = await writer.op<{ files: { referenceId: string }[] }>('reference_save', {
    mutationKey: writer.nextKey(),
    ...(await writer.sent('face.jpg', {
      fileName: 'canary name.jpg',
      description: 'Canary description',
      tags: [{ category: 'canary category', value: 'canary value' }],
      characters: [{ characterId, role: 'primary_identity', tags: [{ category: 'canary', value: 'canary' }] }],
      sceneId: scene.sceneId,
    })),
  });
  const referenceId = saved.result.files[0]?.referenceId ?? assert.fail();

  await reader.op('library_search', { query: 'canary-nothing-here' });
  await reader.op('library_search', { query: 'canary' });
  await reader.op('reference_retrieve', { characters: [{ by: 'name', name: 'Canary Nobody' }], intent: { kind: 'new_scene' } });
  await reader.op('canary_operation', { canary: 'canary' });
  await reader.op('library_search', { canary: 'canary' });
  assert.equal((await reader.op('character_define', { ...define, mutationKey: 'canary:mutation:0002' })).error.code, 'forbidden');
  assert.equal((await reader.upload(Buffer.from('canary bytes'))).status, 403);
  assert.equal((await writer.upload(Buffer.from('canary bytes that are not media'))).status, 415);
  await fetch(`${service.baseUrl}/canary?canary=canary`, { headers: { 'x-canary': 'canary', 'x-request-id': 'canary-request-id', referer: 'http://canary.example/canary' } });

  // Whole downloads by the agent that saved the file and by the other one, three days later, and parts that are not counted.
  await (await writer.download(referenceId)).arrayBuffer();
  await asTableOwner(`UPDATE model_me.refs SET created_at = now() - interval '3 days' WHERE id = '${referenceId}'`);
  await (await reader.download(referenceId)).arrayBuffer();
  for (const range of ['bytes=0-9', 'bytes=10-']) await (await reader.download(referenceId, { range })).arrayBuffer();

  // Faults of ours, each with private values around it.
  await rm(join(service.mediaRoot, 'blobs'), { recursive: true, force: true }).catch(() => undefined);
  await rm(service.mediaRoot, { recursive: true, force: true });
  assert.ok((await reader.download(referenceId)).status >= 500);
  await chmod(join(service.mediaRoot, '..'), 0o500);
  assert.ok((await writer.upload(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]))).status >= 400);
  await chmod(join(service.mediaRoot, '..'), 0o700);
  // The disk is back. Until then the service takes nothing, and never makes the folder of all files anew.
  await mkdir(join(service.mediaRoot, 'blobs'), { recursive: true });
  await asTableOwner('ALTER TABLE model_me.scenes RENAME COLUMN name TO canary_column');
  assert.equal((await reader.op('library_search', { query: 'canary' })).status, 500);
  await asTableOwner('ALTER TABLE model_me.scenes RENAME COLUMN canary_column TO name');
  await asTableOwner('ALTER TABLE model_me.workspaces RENAME COLUMN name TO canary_column');
  assert.equal((await owner('POST', '/v1/workspaces', { name: 'Canary broken' }, { 'x-request-id': 'canary-request-id' })).status, 500);
  await asTableOwner('ALTER TABLE model_me.workspaces RENAME COLUMN canary_column TO name');

  await owner('POST', '/v1/agents/revoke', { agentId: reader.agentId });
  await owner('POST', '/v1/agents/revoke', { agentId: reader.agentId });
  await drop(owner, writer.workspaceId, 'canary.png', await upright());
  // An agent in a loop, past the limit the service ships with.
  const looping = JSON.stringify(Array.from({ length: 100 }, (_, id) => ({ jsonrpc: '2.0', id, method: 'ping' })));
  const headers = { authorization: `Bearer ${writer.key}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  let last = 200;
  for (let index = 0; index < 15; index += 1) last = (await fetch(`${service.baseUrl}/mcp`, { method: 'POST', headers, body: looping })).status;
  assert.equal(last, 429);
  await browserFor(service.baseUrl)('POST', '/v1/account/setup', { setupCode: 'CANAR-YCODE-CANAR-YCODE', ...OWNER });
  await browserFor(service.baseUrl)('POST', '/api/auth/sign-in/email', { ...OWNER, password: 'a wrong canary password' });
  await service.stop();
});

test('none of it was sent, in a body or in a header', () => {
  assert.ok(recorder.requests.length > 5);
  for (const { body, headers } of recorder.requests) {
    // The recorder's own address stands in for the provider's in the Host header.
    const { host, ...rest } = headers;
    assert.ok(host);
    const leak = PRIVATE.exec(body) ?? PRIVATE.exec(JSON.stringify(rest));
    assert.equal(leak, null, `${leak?.[0] ?? ''} in ${body}`);
    for (const secret of [writer.key, reader.key, service.env.AUTH_SECRET ?? '-']) assert.ok(!body.includes(secret));
    assert.deepEqual(Object.keys(rest).filter((name) => !['connection', 'content-length', 'content-type', 'user-agent', 'x-sentry-auth'].includes(name)), []);
  }
});

test('only the listed events and fields exist, and every value is a number, a yes or no, or one of a few words', () => {
  const events = recorder.events();
  assert.deepEqual([...new Set(events.map((item) => item.event))].sort(), Object.keys(EVENTS).sort(), 'and each of them happened');
  for (const item of events) {
    assert.deepEqual(Object.keys(item).sort(), ['distinct_id', 'event', 'properties', 'timestamp']);
    assert.match(item.distinct_id, /^(?:[0-9a-f]{32}|no_workspace)$/);
    const { properties } = item;
    assert.deepEqual(Object.keys(properties).filter((name) => !EVENTS[item.event]?.includes(name)).sort(), CONSTANT, item.event);
    assert.deepEqual([properties.$geoip_disable, properties.$ip, properties.$process_person_profile], [true, '0.0.0.0', false]);
    for (const [name, value] of Object.entries(properties)) {
      if (typeof value === 'string' && !name.startsWith('$')) assert.match(value, name === 'agent' ? /^[0-9a-f]{32}$/ : /^[a-z0-9_]{1,40}$/, name);
    }
  }
  const reports = recorder.reports();
  assert.ok(reports.length >= 4);
  for (const report of reports) {
    assert.deepEqual(Object.keys(report).sort(), REPORT);
    for (const name of Object.keys(report.tags as object)) assert.ok(['operation', 'reason', 'request_id', 'version'].includes(name), name);
    const { values } = report.exception as { values: { type: string; value: string; stacktrace?: { frames: object[] } }[] };
    assert.equal(values.length, 1);
    for (const value of values) {
      assert.ok(Object.keys(value).every((name) => ['stacktrace', 'type', 'value'].includes(name)));
      for (const frame of value.stacktrace?.frames ?? []) {
        assert.ok(Object.keys(frame).every((name) => ['filename', 'function', 'in_app', 'lineno'].includes(name)));
        assert.match((frame as { filename: string }).filename, /^src\//);
      }
    }
  }
});

const sentBy = (event: string, match: Partial<PostHogEvent['properties']> = {}): PostHogEvent[] =>
  recorder.events().filter((item) => item.event === event && Object.entries(match).every(([name, value]) => item.properties[name] === value));

test('the events answer what they are for: repeats, empty searches, and a saved character used again later', () => {
  assert.equal(sentBy('operation_completed', { operation: 'character_define', replayed: true, ok: true }).length, 1);
  assert.equal(sentBy('operation_completed', { operation: 'character_define', error_code: 'mutation_key_reused', ok: false }).length, 1);
  assert.equal(sentBy('operation_completed', { operation: 'unknown', error_code: 'unknown_operation' }).length, 1);
  assert.ok(sentBy('operation_completed', { operation: 'library_search', empty: true, transport: 'rest' }).length >= 1);
  assert.ok(sentBy('operation_completed', { operation: 'library_search', empty: false, transport: 'mcp' }).length >= 1);
  assert.ok(sentBy('operation_completed', { operation: 'reference_retrieve', empty: true }).length >= 1);
  assert.ok(sentBy('operation_completed', { operation: 'library_search', error_code: 'internal' }).length === 1);
  assert.ok(!sentBy('operation_completed', { operation: 'character_define' }).some((item) => 'empty' in item.properties));

  assert.ok(sentBy('file_uploaded', { ok: true, media_type: 'image', size_band: 'under_1_mb' }).length >= 1);
  assert.ok(sentBy('file_uploaded', { ok: false, error_code: 'unsupported_file_type' }).length >= 1);
  const byPerson = sentBy('file_uploaded').filter((item) => !('agent' in item.properties));
  assert.deepEqual(byPerson.map(({ properties }) => [properties.ok, properties.media_type, properties.size_band]), [[true, 'image', 'under_1_mb']], 'a file a person sent has no agent');
  assert.equal(sentBy('operation_completed', { operation: 'upload_prepare', ok: false, error_code: 'forbidden' }).length, 1);

  const [created] = sentBy('agent_revoked').slice(-1);
  assert.ok(created);
  const inWorkspace = sentBy('file_downloaded').filter((item) => item.distinct_id === created.distinct_id);
  assert.deepEqual(
    inWorkspace.map(({ properties }) => [properties.ok, properties.media_type, properties.saved_by, properties.saved_age]),
    [
      [true, 'image', 'same_agent', 'under_1_hour'],
      [true, 'image', 'another_agent', 'under_7_days'],
      [false, 'image', 'another_agent', 'under_7_days'],
    ],
    'one event for each whole download, none for a range',
  );
  assert.deepEqual(sentBy('limit_reached').map(({ properties }) => properties.limit), ['agent'], 'one for the whole loop');
  assert.equal(sentBy('agent_revoked').length, 3, 'revoking twice is one revocation');
  assert.equal(sentBy('owner_signed_in').length, 3, 'a wrong code or a wrong password is not a sign-in');

  const groups = recorder.reports().map((report) => (report.fingerprint as string[]).join(' '));
  for (const group of ['operation.internal_error 42703', 'http.unhandled_error 42703']) assert.ok(groups.includes(group), `${group} in ${groups.join(', ')}`);
  assert.ok(groups.some((group) => group.startsWith('files.download_failed ')), groups.join(', '));
  assert.ok(groups.some((group) => group.startsWith('files.upload_failed ')), groups.join(', '));
});

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? 0;
async function latency(at: TestService): Promise<number> {
  const agent = await createAgent(at, await signIn(at), await createWorkspace(await signIn(at), 'Timing'));
  const times: number[] = [];
  for (let index = 0; index < 60; index += 1) {
    const started = performance.now();
    assert.equal((await agent.op('library_search', {})).status, 200);
    times.push(performance.now() - started);
  }
  return median(times);
}

test('a provider that refuses, stalls or cannot be reached changes no answer, adds no delay and does not hold up shutdown', { timeout: 120_000 }, async () => {
  const plain = await startTestService();
  const usual = await latency(plain);
  await plain.stop();
  for (const mode of ['refuse', 'stall', 'unreachable'] as const) {
    const provider = await startRecorder(mode === 'unreachable' ? 'accept' : mode);
    if (mode === 'unreachable') await provider.close();
    const affected = await startTestService(provider.env);
    await runAcceptance({ baseUrl: affected.baseUrl, setupCommand: affected.setupCommand, owner: OWNER });
    const now = await latency(affected);
    assert.ok(now < usual + 25, `${mode}: ${now.toFixed(1)} ms against ${usual.toFixed(1)} ms`);
    const stopping = performance.now();
    await affected.stop();
    const took = performance.now() - stopping;
    // Two seconds for the reports; the rest is the test's own clean-up of its database.
    assert.ok(took < 3_500, `${mode}: stopped in ${took.toFixed(0)} ms`);
    const notices = affected.logs.filter((line) => line.includes('monitoring.delivery_failed') && line.includes('posthog'));
    assert.equal(notices.length, 1, `${mode}: one notice, however many deliveries failed`);
    if (mode !== 'unreachable') await provider.close();
  }
});

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { afterEach, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createCallLimit } from '../../src/auth/call-limit.ts';
import type { Authenticator } from '../../src/auth/principal.ts';
import { CONTRACT_PATH } from '../../src/contract/build.ts';
import type { Usage } from '../../src/monitoring/usage.ts';
import { guardedMutation, guardedProbe, postJson, rawRequest, startTestApp } from '../support/app.ts';
import type { TestApp, TestAppOptions } from '../support/app.ts';

const SCOPES = ['library:read', 'library:write'];
const LIMIT = 10;

/** `Bearer <agent>@<workspace>` is that agent. Counts how often it was asked, because asking is what costs the database. */
function agents(): Authenticator & { asked: number } {
  const authenticator = {
    asked: 0,
    authenticate: (request: Parameters<Authenticator['authenticate']>[0]) => {
      authenticator.asked += 1;
      const [, id, workspaceId] = /^Bearer (\w+)@(\w+)$/.exec(request.headers.authorization ?? '') ?? [];
      return Promise.resolve(id === undefined || workspaceId === undefined ? null : { id, workspaceId, scopes: SCOPES });
    },
  };
  return authenticator;
}

let app: TestApp | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function start(options: TestAppOptions = {}) {
  let time = 5_000;
  const authenticator = agents();
  const events: { event: string; who: unknown; fields: unknown }[] = [];
  const usage: Usage = { record: (event, who, fields) => { events.push({ event, who, fields }); }, close: () => Promise.resolve() };
  app = await startTestApp({ authenticator, extraOperations: [guardedProbe, guardedMutation], callLimit: { agentCallsPerMinute: LIMIT, now: () => time }, usage, ...options });
  const { baseUrl, logs, port } = app;
  const as = (agent: string) => ({ authorization: `Bearer ${agent}` });
  const rest = async (agent: string, name = 'test_guarded_probe') => {
    const response = await postJson(baseUrl, `/v1/ops/${name}`, { marker: 'x' }, as(agent));
    return { status: response.status, headers: response.headers, body: (await response.json()) as { ok: boolean; error?: Record<string, unknown>; result?: Record<string, unknown> } };
  };
  const mcp = async (agent: string, body: unknown) => {
    const response = await postJson(baseUrl, '/mcp', body, { ...as(agent), accept: 'application/json, text/event-stream' });
    const text = await response.text();
    // Older versions of the protocol are answered as events: one for each message of a batch.
    const events = [...text.matchAll(/^data: (.+)$/gm)].map(([, data]) => JSON.parse(data ?? '') as unknown);
    const said = events.length === 0 && text !== '' ? (JSON.parse(text) as unknown) : Array.isArray(body) ? events : events[0];
    return { status: response.status, headers: response.headers, body: said };
  };
  const use = async (agent: string, calls: number): Promise<void> => {
    for (let index = 0; index < calls; index += 1) assert.equal((await rest(agent)).status, 200, `call ${index + 1} of ${agent}`);
  };
  const lines = (event: string) => logs.map((line) => JSON.parse(line) as Record<string, unknown>).filter((line) => line.event === event);
  return { baseUrl, port, authenticator, events, rest, mcp, use, lines, as, pass: (ms: number) => { time += ms; } };
}

const nextStep = (seconds: number): string =>
  `Nothing was done, and a mutationKey or a file address in this call is not used up. Every call is refused for ${seconds} more seconds: wait that long, then send the same call again.`;
const refusal = (seconds: number) => ({ code: 'rate_limited', message: 'Too many requests. Retry after the indicated delay.', retryable: true, retryAfterSeconds: seconds, nextStep: nextStep(seconds) });
const toolCall = (id: number, name = 'test_guarded_probe') => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: { marker: 'x' } } });

test('over REST an agent past its limit gets 429 and the seconds to wait, another one of its workspace works on, and the minute ends it', async () => {
  const { rest, use, pass } = await start();
  await use('a@w', LIMIT);
  pass(17_500);
  const refused = await rest('a@w');
  assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '43']);
  assert.deepEqual(refused.body.error, refusal(43));
  const { envelope } = JSON.parse(await readFile(CONTRACT_PATH, 'utf8')) as { envelope: { failure: { properties: { error: { properties: object } } } } };
  for (const field of Object.keys(refusal(43))) assert.ok(field in envelope.failure.properties.error.properties, `${field} is in the contract`);
  assert.equal((await rest('b@w')).status, 200);
  pass(42_000);
  assert.equal((await rest('a@w')).body.error?.retryAfterSeconds, 1, 'a refused call does not make the wait longer');
  pass(500);
  await use('a@w', LIMIT);
  assert.equal((await rest('a@w')).status, 429);
});

test('a refused call runs nothing, whatever it asks for', async () => {
  const { rest, use } = await start();
  const before = (await rest('b@w', 'test_guarded_mutation')).body.result?.count as number;
  await use('a@w', LIMIT);
  for (const name of ['test_guarded_mutation', 'service_status', 'no_such_operation']) assert.equal((await rest('a@w', name)).status, 429, name);
  assert.equal((await rest('b@w', 'test_guarded_mutation')).body.result?.count, before + 1);
});

test('a workspace has a limit of three agents’ worth, and it holds for an agent that did little itself', async () => {
  const { rest, use, pass } = await start();
  for (const agent of ['a@w', 'b@w', 'c@w']) await use(agent, LIMIT);
  const refused = await rest('d@w');
  assert.deepEqual([refused.status, refused.body.error], [429, refusal(60)]);
  assert.equal((await rest('z@other')).status, 200, 'another workspace does not notice');
  pass(60_000);
  await use('d@w', LIMIT);
});

for (const mode of ['legacy', 'auto'] as const) {
  test(`over MCP (${mode}) the refusal is the tool's own answer, and the same client goes on after the wait`, async () => {
    const { baseUrl, as, rest, pass } = await start();
    const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: as('a@w') } }));
    const call = () => client.callTool({ name: 'test_guarded_probe', arguments: { marker: 'x' } });
    assert.notEqual((await call()).isError, true);
    while ((await rest('a@w')).status === 200);
    pass(20_000);
    const refused = await call();
    assert.equal(refused.isError, true);
    const [content] = refused.content as { type: string; text: string }[];
    const { requestId, ...said } = JSON.parse(content?.text ?? '') as Record<string, unknown>;
    assert.equal(typeof requestId, 'string');
    assert.deepEqual(said, { ok: false, error: refusal(40) });
    pass(40_000);
    assert.notEqual((await call()).isError, true);
    await client.close();
  });
}

test('any other MCP request counts too, and is refused as a JSON-RPC error with 429', async () => {
  const { mcp, use, pass, baseUrl, as } = await start();
  await use('a@w', LIMIT - 1);
  assert.equal((await mcp('a@w', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 200);
  pass(10_000);
  const expected = (id: unknown) => ({ jsonrpc: '2.0', id, error: { code: -32_000, message: `Too many requests. ${nextStep(50)}`, data: { code: 'rate_limited', retryAfterSeconds: 50 } } });
  for (const [body, id] of [[{ jsonrpc: '2.0', id: 'list-2', method: 'tools/list' }, 'list-2'], [{ jsonrpc: '2.0', id: 3, method: 'initialize', params: {} }, 3], [{ jsonrpc: '2.0', method: 'notifications/initialized' }, null], [{ jsonrpc: '2.0', id: { no: 'id' }, method: 'tools/list' }, null]] as const) {
    const refused = await mcp('a@w', body);
    assert.deepEqual([refused.status, refused.headers.get('retry-after')], [429, '50']);
    assert.deepEqual(refused.body, expected(id));
  }
  assert.equal((await fetch(`${baseUrl}/mcp`, { headers: as('a@w') })).status, 429);
  const client = new Client({ name: 'test', version: '1' });
  await assert.rejects(client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: as('a@w') } })), /50 more seconds/);
});

test('every message of a batch counts, and a batch is refused as a whole', async () => {
  const { mcp, rest } = await start();
  const first = await mcp('a@w', Array.from({ length: LIMIT }, (_, id) => toolCall(id)));
  assert.equal((first.body as { result: { isError?: boolean } }[]).filter(({ result }) => result.isError !== true).length, LIMIT);
  assert.equal((await rest('a@w')).status, 429);
  const refused = await mcp('a@w', [toolCall(1), { jsonrpc: '2.0', id: 2, method: 'tools/list' }, toolCall(3, 'test_guarded_mutation')]);
  const answers = new Map((refused.body as { id: number; result?: { isError: boolean; content: { text: string }[] }; error?: { data: unknown } }[]).map((answer) => [answer.id, answer]));
  for (const id of [1, 3]) assert.deepEqual((JSON.parse(answers.get(id)?.result?.content[0]?.text ?? '') as { error: unknown }).error, refusal(60));
  assert.deepEqual(answers.get(2)?.error?.data, { code: 'rate_limited', retryAfterSeconds: 60 });
});

test('MCP and REST share one count', async () => {
  const { mcp, rest, use } = await start();
  await use('a@w', LIMIT - 2);
  for (const id of [1, 2]) assert.equal((await mcp('a@w', toolCall(id))).status, 200);
  assert.equal((await rest('a@w')).status, 429);
});

test('once an agent was refused, its credential is refused without asking who it is, and is asked for again after the wait', async () => {
  const { rest, mcp, use, pass, authenticator } = await start();
  await use('a@w', LIMIT);
  await rest('a@w');
  const { asked } = authenticator;
  for (let index = 0; index < 20; index += 1) assert.equal((await rest('a@w')).status, 429);
  assert.equal((await mcp('a@w', toolCall(1))).status, 200);
  assert.equal(authenticator.asked, asked);
  pass(60_000);
  assert.equal((await rest('a@w')).status, 200);
  assert.equal(authenticator.asked, asked + 1);
});

test('without a good credential nothing is counted here', async () => {
  const { rest, baseUrl } = await start();
  for (let index = 0; index < LIMIT * 4; index += 1) {
    assert.equal((await rest('nobody')).status, 401);
    assert.equal((await postJson(baseUrl, '/v1/ops/service_status', {})).status, 200);
  }
});

test('a flood is one line in the log and one count for each agent and minute, neither an error nor about a person', async () => {
  const { rest, mcp, use, pass, events, lines } = await start();
  await use('a@w', LIMIT);
  const flood = async (): Promise<void> => {
    for (let index = 0; index < 30; index += 1) await rest('a@w');
    await mcp('a@w', Array.from({ length: 50 }, (_, id) => toolCall(id)));
    await mcp('a@w', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  };
  await flood();
  const reached = lines('agents.limit_reached');
  assert.equal(reached.length, 1);
  assert.deepEqual(Object.keys(reached[0] ?? {}).sort(), ['event', 'level', 'limit', 'requestId', 'time']);
  assert.deepEqual([reached[0]?.level, reached[0]?.limit], ['info', 'agent']);
  assert.equal(lines('http.request').length, LIMIT + 1, 'the first refusal has its access line, the others have none');
  const counted = () => events.filter(({ event }) => event === 'limit_reached');
  assert.deepEqual(counted(), [{ event: 'limit_reached', who: { workspaceId: 'w', agentId: 'a' }, fields: { limit: 'agent' } }]);
  assert.equal(events.length, LIMIT + 1, 'and a refused call is not an operation that failed');

  pass(60_000);
  await use('a@w', LIMIT);
  await flood();
  assert.deepEqual([lines('agents.limit_reached').length, counted().length], [2, 2]);

  // All of the workspace: each of its agents is told once.
  pass(60_000);
  for (const agent of ['a@w', 'b@w', 'c@w']) await use(agent, LIMIT);
  for (let index = 0; index < 5; index += 1) for (const agent of ['d@w', 'e@w']) await rest(agent);
  assert.deepEqual(counted().slice(2).map(({ who, fields }) => [who, fields]), ['d', 'e'].map((agentId) => [{ workspaceId: 'w', agentId }, { limit: 'workspace' }]));
});

test('the tables stay bounded however many agents and credentials there are', () => {
  const limit = createCallLimit({ agentCallsPerMinute: 1, now: () => 0, maxKnown: 50 });
  for (let index = 0; index < 500; index += 1) {
    const caller = { id: `a${index}`, workspaceId: `w${index}` };
    assert.equal(limit.count(caller, `key${index}`), undefined);
    assert.equal(limit.count(caller, `key${index}`)?.seconds, 60);
  }
  assert.ok(Object.values(limit.sizes()).every((size) => size === 50), JSON.stringify(limit.sizes()));
  assert.equal(limit.known('key0'), undefined, 'the oldest went first');
  assert.equal(limit.known('key499')?.seconds, 60);
});

test('a browser on a listed origin may read how long to wait', async () => {
  const { use, port, as } = await start();
  await use('a@w', LIMIT);
  const refused = await rawRequest(port, { method: 'POST', path: '/v1/ops/test_guarded_probe', headers: { ...as('a@w'), origin: 'http://localhost', 'content-type': 'application/json' }, body: '{"marker":"x"}' });
  assert.deepEqual([refused.status, refused.headers['access-control-allow-origin'], refused.headers['retry-after']], [429, 'http://localhost', '60']);
});

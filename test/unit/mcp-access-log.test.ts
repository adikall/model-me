import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { guardedMutation, guardedProbe, injectedPrincipal, startTestApp, withoutScopes } from '../support/app.ts';
import type { TestApp } from '../support/app.ts';

/**
 * The access log must say which operation an MCP tool call ran, exactly as it does for
 * REST, and must say it from the registry's vocabulary only. The sentinels below are
 * synthetic; none is a real secret.
 */
const LEAK = /sentinel|hunter2|Bearer|cookie/i;

interface AccessLine {
  requestId: string;
  method: string;
  route: string;
  status: number;
  operation?: string;
  operations?: string[];
}

function accessLines(app: TestApp): AccessLine[] {
  return app.logs.filter((line) => line.includes('"event":"http.request"')).map((line) => JSON.parse(line) as AccessLine);
}

function byRequestId(app: TestApp, requestId: string): AccessLine {
  const found = accessLines(app).filter((line) => line.requestId === requestId);
  assert.equal(found.length, 1, `expected exactly one access line for ${requestId}`);
  return found[0] as AccessLine;
}

const call = (id: number, name: unknown, args: unknown = {}) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });

async function rpc(app: TestApp, requestId: string, message: unknown, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const response = await fetch(`${app.baseUrl}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-request-id': requestId, ...headers },
    body: JSON.stringify(message),
  });
  return { status: response.status, text: await response.text() };
}

const principal = injectedPrincipal({ id: 'user-a', workspaceId: 'wsp_test', scopes: ['library:read', 'library:write'] });

test('an MCP tool call is recorded with the registered operation it ran, like the REST call', async () => {
  const app = await startTestApp({ authenticator: principal });
  try {
    const mcp = await rpc(app, 'access-mcp-0001', call(1, 'service_status'));
    assert.equal(mcp.status, 200);
    assert.match(mcp.text, /"structuredContent"/);
    await fetch(`${app.baseUrl}/v1/ops/service_status`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'access-rest-0001' }, body: '{}' });

    const viaMcp = byRequestId(app, 'access-mcp-0001');
    const viaRest = byRequestId(app, 'access-rest-0001');
    assert.deepEqual([viaMcp.route, viaMcp.method, viaMcp.status, viaMcp.operation], ['/mcp', 'POST', 200, 'service_status']);
    assert.equal(viaRest.operation, viaMcp.operation);
  } finally {
    await app.close();
  }
});

test('a genuine MCP client session is recorded: the tool call by operation, discovery and listing without one', async () => {
  const app = await startTestApp({ authenticator: principal });
  try {
    const client = new Client({ name: 'access-log-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`)));
    await client.listTools();
    const before = accessLines(app).length;
    assert.ok(before > 0);
    assert.ok(accessLines(app).every((line) => line.operation === undefined && line.operations === undefined), 'discovery and listing named an operation');
    await client.callTool({ name: 'service_status', arguments: {} });
    await client.close();
    const after = accessLines(app).slice(before).filter((line) => line.operation !== undefined);
    assert.deepEqual(after.map((line) => [line.route, line.operation]), [['/mcp', 'service_status']]);
  } finally {
    await app.close();
  }
});

test('a denied call to a registered operation is recorded by name, exactly as REST records it', async () => {
  const app = await startTestApp({ authenticator: withoutScopes, extraOperations: [guardedProbe] });
  try {
    const mcp = await rpc(app, 'access-mcp-0002', call(1, 'test_guarded_probe', { marker: 'argument-sentinel' }));
    assert.match(mcp.text, /forbidden/);
    await fetch(`${app.baseUrl}/v1/ops/test_guarded_probe`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'access-rest-0002' }, body: '{"marker":"argument-sentinel"}' });
    assert.equal(byRequestId(app, 'access-mcp-0002').operation, 'test_guarded_probe');
    assert.equal(byRequestId(app, 'access-rest-0002').operation, 'test_guarded_probe');
    assert.ok(!LEAK.test(app.logs.join('')));
  } finally {
    await app.close();
  }
});

test('nothing a caller sends is recorded: unknown, planned and malformed tool names, arguments, headers', async () => {
  const app = await startTestApp({ authenticator: principal, extraOperations: [guardedProbe] });
  try {
    const hostile: [string, unknown][] = [
      ['access-neg-0001', call(1, 'private_tool_sentinel')],
      ['access-neg-0002', call(2, 'reference_save', { upload: 'handle-sentinel' })],
      ['access-neg-0003', call(3, 'service_status\n"operation":"forged-sentinel"')],
      ['access-neg-0004', call(4, { name: 'object-sentinel' })],
      ['access-neg-0005', call(5, '__proto__')],
      ['access-neg-0006', call(6, 'SERVICE_STATUS')],
      ['access-neg-0007', { jsonrpc: '2.0', id: 7, method: 'tools/list', params: { cursor: 'cursor-sentinel' } }],
      ['access-neg-0008', { jsonrpc: '2.0', id: 8, method: 'method/sentinel', params: { name: 'service_status' } }],
      ['access-neg-0009', { jsonrpc: '2.0', method: 'notifications/initialized' }],
      ['access-neg-0010', { jsonrpc: '2.0', id: 10, method: 'ping' }],
    ];
    for (const [requestId, message] of hostile) {
      await rpc(app, requestId, message, { authorization: 'Bearer header-sentinel', cookie: 'session=cookie-sentinel' });
      const line = byRequestId(app, requestId);
      assert.equal(line.operation, undefined, `${requestId} recorded an operation`);
      assert.equal(line.operations, undefined, `${requestId} recorded operations`);
      assert.equal(line.route, '/mcp');
    }
    // A body that is not JSON-RPC at all, and a GET, are also recorded without an operation.
    await fetch(`${app.baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-request-id': 'access-neg-0011' }, body: '{"name":"service_status"}' });
    await fetch(`${app.baseUrl}/mcp`, { headers: { 'x-request-id': 'access-neg-0012' } });
    assert.equal(byRequestId(app, 'access-neg-0011').operation, undefined);
    assert.equal(byRequestId(app, 'access-neg-0012').operation, undefined);

    // A valid call with private arguments records the name and nothing of the payload.
    const ok = await rpc(app, 'access-neg-0013', call(13, 'test_guarded_probe', { marker: 'argument-sentinel' }), { authorization: 'Bearer header-sentinel' });
    assert.match(ok.text, /argument-sentinel/);
    assert.equal(byRequestId(app, 'access-neg-0013').operation, 'test_guarded_probe');

    const text = app.logs.join('');
    assert.ok(!LEAK.test(text), `caller text reached the log:\n${text}`);
    const names = new Set(accessLines(app).flatMap((line) => [line.operation, ...(line.operations ?? [])]).filter((name) => name !== undefined));
    assert.deepEqual([...names], ['test_guarded_probe']);
  } finally {
    await app.close();
  }
});

test('concurrent MCP requests never record each other’s operation', async () => {
  const app = await startTestApp({ authenticator: principal, extraOperations: [guardedProbe, guardedMutation] });
  try {
    const plan = Array.from({ length: 90 }, (_, index) => {
      const requestId = `access-conc-${String(index).padStart(4, '0')}`;
      const kind = index % 5;
      if (kind === 0) return { requestId, message: call(index, 'service_status'), expected: 'service_status' };
      if (kind === 1) return { requestId, message: call(index, 'test_guarded_probe', { marker: `m${String(index)}` }), expected: 'test_guarded_probe' };
      if (kind === 2) return { requestId, message: call(index, 'test_guarded_mutation', { marker: `m${String(index)}` }), expected: 'test_guarded_mutation' };
      if (kind === 3) return { requestId, message: call(index, 'not_registered'), expected: undefined };
      return { requestId, message: { jsonrpc: '2.0', id: index, method: 'tools/list' }, expected: undefined };
    });
    await Promise.all(plan.map(({ requestId, message }) => rpc(app, requestId, message)));
    for (const { requestId, expected } of plan) {
      const line = byRequestId(app, requestId);
      assert.equal(line.operation, expected, `${requestId} was recorded with the wrong operation`);
      assert.equal(line.operations, undefined);
    }
  } finally {
    await app.close();
  }
});

test('one request carrying several tool calls records each distinct registered operation, and only those', async () => {
  const app = await startTestApp({ authenticator: principal, extraOperations: [guardedProbe] });
  try {
    const mixed = await rpc(app, 'access-batch-0001', [
      call(1, 'test_guarded_probe', { marker: 'a' }),
      call(2, 'service_status'),
      call(3, 'batch_name_sentinel'),
      call(4, 'service_status'),
    ]);
    const repeated = await rpc(app, 'access-batch-0002', [call(1, 'service_status'), call(2, 'service_status')]);
    assert.equal(mixed.status, 200);
    assert.equal(repeated.status, 200);
    const line = byRequestId(app, 'access-batch-0001');
    assert.equal(line.operation, undefined);
    assert.deepEqual(line.operations, ['service_status', 'test_guarded_probe']);
    assert.equal(byRequestId(app, 'access-batch-0002').operation, 'service_status');
    assert.equal(byRequestId(app, 'access-batch-0002').operations, undefined);
    assert.ok(!LEAK.test(app.logs.join('')));
  } finally {
    await app.close();
  }
});

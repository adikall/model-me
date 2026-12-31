import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { CLIENT_CAPABILITIES_META_KEY, CLIENT_INFO_META_KEY, PROTOCOL_VERSION_META_KEY } from '@modelcontextprotocol/server';
import * as z from 'zod';
import { buildContract } from '../../src/contract/build.ts';
import { MCP_PROTOCOL_VERSIONS } from '../../src/http/mcp.ts';
import { createRegistry } from '../../src/ops/registry.ts';
import { explodingProbe, guardedMutation, guardedProbe, injectedPrincipal, postJson, rawRequest, startTestApp, withoutScopes } from '../support/app.ts';
import type { TestApp } from '../support/app.ts';

let app: TestApp;
let anonymous: TestApp;
let authorized: TestApp;
let writer: TestApp;
let readerOnly: TestApp;
before(async () => {
  writer = await startTestApp({
    extraOperations: [guardedProbe, guardedMutation],
    authenticator: injectedPrincipal({ id: 'prn_writer', workspaceId: 'wsp_test', scopes: ['library:read', 'library:write'] }),
  });
  readerOnly = await startTestApp({
    extraOperations: [guardedProbe, guardedMutation],
    authenticator: injectedPrincipal({ id: 'prn_reader', workspaceId: 'wsp_test', scopes: ['library:read'] }),
  });
  app = await startTestApp({ extraOperations: [guardedProbe, explodingProbe], authenticator: withoutScopes });
  anonymous = await startTestApp({ extraOperations: [guardedProbe] });
  authorized = await startTestApp({
    extraOperations: [guardedProbe],
    authenticator: injectedPrincipal({ id: 'prn_harness', workspaceId: 'wsp_test', scopes: ['library:read'] }),
  });
});
after(async () => {
  await app.close();
  await anonymous.close();
  await authorized.close();
  await writer.close();
  await readerOnly.close();
});

type Mode = 'legacy' | 'auto';

async function withClient<T>(baseUrl: string, mode: Mode, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'model-me-test-client', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function textOf(result: { content?: unknown }): string {
  const first = (result.content as { type: string; text?: string }[] | undefined)?.[0];
  assert.equal(first?.type, 'text');
  return first.text ?? '';
}

/** Drops the per-request id so results from two transports can be compared. */
function withoutRequestId(value: unknown): unknown {
  const rest = { ...(value as Record<string, unknown>) };
  delete rest.requestId;
  return rest;
}

for (const mode of ['legacy', 'auto'] as const) {
  test(`[${mode}] a genuine MCP client lists service_status with the registry's schemas`, async () => {
    const tools = await withClient(app.baseUrl, mode, (client) => client.listTools());
    const tool = tools.tools.find((candidate) => candidate.name === 'service_status');
    assert.ok(tool);
    assert.deepEqual(tool.inputSchema, z.toJSONSchema(z.strictObject({})));
    assert.equal(tool.outputSchema?.type, 'object');
    assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });

  test(`[${mode}] service_status returns the same result over MCP and REST`, async () => {
    const viaMcp = await withClient(app.baseUrl, mode, (client) => client.callTool({ name: 'service_status', arguments: {} }));
    const viaRest = (await (await postJson(app.baseUrl, '/v1/ops/service_status', {})).json()) as { result: unknown };
    assert.notEqual(viaMcp.isError, true);
    assert.deepEqual(viaMcp.structuredContent, viaRest.result);
    assert.deepEqual(JSON.parse(textOf(viaMcp)), viaRest.result);
  });

  test(`[${mode}] invalid input fails identically over MCP and REST`, async () => {
    const viaMcp = await withClient(app.baseUrl, mode, (client) => client.callTool({ name: 'service_status', arguments: { surprise: 1 } }));
    const viaRest = await postJson(app.baseUrl, '/v1/ops/service_status', { surprise: 1 });
    assert.equal(viaMcp.isError, true);
    const mcpBody = JSON.parse(textOf(viaMcp)) as { error: { code: string } };
    assert.equal(mcpBody.error.code, 'invalid_input');
    assert.deepEqual(withoutRequestId(mcpBody), withoutRequestId(await viaRest.json()));
  });

  test(`[${mode}] a protected operation is denied identically over MCP and REST`, async () => {
    const viaMcp = await withClient(app.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_probe', arguments: { marker: 'm' } }));
    const viaRest = await postJson(app.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'm' });
    assert.equal(viaRest.status, 403);
    assert.equal(viaMcp.isError, true);
    assert.equal(viaMcp.structuredContent, undefined);
    assert.deepEqual(withoutRequestId(JSON.parse(textOf(viaMcp))), withoutRequestId(await viaRest.json()));
  });

  test(`[${mode}] an injected authorized principal (test harness) is honoured identically over MCP and REST`, async () => {
    const viaMcp = await withClient(authorized.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_probe', arguments: { marker: 'm' } }));
    const viaRest = (await (await postJson(authorized.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'm' })).json()) as { result: unknown };
    assert.notEqual(viaMcp.isError, true);
    assert.deepEqual(viaMcp.structuredContent, { marker: 'm', actor: 'prn_harness' });
    assert.deepEqual(viaMcp.structuredContent, viaRest.result);
  });

  test(`[${mode}] an unknown tool fails with the same code as the REST transport`, async () => {
    const viaMcp = await withClient(app.baseUrl, mode, (client) => client.callTool({ name: 'does_not_exist', arguments: {} }));
    const viaRest = await postJson(app.baseUrl, '/v1/ops/does_not_exist', {});
    assert.equal(viaMcp.isError, true);
    assert.deepEqual(withoutRequestId(JSON.parse(textOf(viaMcp))), withoutRequestId(await viaRest.json()));
  });

  test(`[${mode}] an unexpected failure is generic over MCP too`, async () => {
    const viaMcp = await withClient(app.baseUrl, mode, (client) => client.callTool({ name: 'test_exploding_probe', arguments: {} }));
    assert.equal(viaMcp.isError, true);
    const text = textOf(viaMcp);
    assert.equal((JSON.parse(text) as { error: { code: string } }).error.code, 'internal');
    assert.ok(!/ECONNREFUSED|hunter2|10\.9\.8\.7/.test(text));
  });
}

test('the modern client really negotiates the 2026-07-28 era and the legacy client the 2025 era', async () => {
  assert.equal(await withClient(app.baseUrl, 'auto', (client) => Promise.resolve(client.getProtocolEra())), 'modern');
  assert.equal(await withClient(app.baseUrl, 'legacy', (client) => Promise.resolve(client.getProtocolEra())), 'legacy');
});

test('the MCP endpoint enforces the Host and Origin allowlists', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const badHost = await rawRequest(app.port, { method: 'POST', path: '/mcp', headers: { ...headers, host: 'evil.example' }, body });
  assert.equal(badHost.status, 403);
  const badOrigin = await rawRequest(app.port, { method: 'POST', path: '/mcp', headers: { ...headers, origin: 'https://evil.example' }, body });
  assert.equal(badOrigin.status, 403);
});

test('without a valid credential every request to the MCP endpoint is 401, as the standard failure', async () => {
  for (const [method, message] of [['POST', { jsonrpc: '2.0', id: 1, method: 'tools/list' }], ['POST', { not: 'a message' }], ['GET', undefined], ['DELETE', undefined]] as const) {
    const response = await fetch(`${anonymous.baseUrl}/mcp`, { method, headers: { 'content-type': 'application/json' }, ...(message ? { body: JSON.stringify(message) } : {}) });
    assert.equal(response.status, 401);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'unauthenticated');
    assert.equal(response.headers.get('www-authenticate'), 'Bearer', 'with keys only there is nowhere to send anybody');
  }
});

test('the MCP endpoint bounds request bodies', async () => {
  const response = await postJson(app.baseUrl, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { pad: 'x'.repeat(100_000) } }, {
    accept: 'application/json, text/event-stream',
  });
  assert.equal(response.status, 413);
});

test('the MCP endpoint keeps no session state, so a client survives a server restart', async () => {
  const response = await fetch(`${app.baseUrl}/mcp`, { method: 'GET', headers: { accept: 'text/event-stream' } });
  assert.equal(response.status, 405);
});

test('read-only and idempotent hints come from the operation’s declared effect, not from whether it is public', async () => {
  const tools = (await withClient(writer.baseUrl, 'auto', (client) => client.listTools())).tools;
  const annotations = (name: string) => tools.find((tool) => tool.name === name)?.annotations;
  // A protected read is still a read.
  assert.deepEqual(annotations('test_guarded_probe'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(annotations('test_guarded_mutation'), { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false });
  assert.deepEqual(annotations('service_status'), { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
});

test('the contract’s mutation flag comes from the same declared effect', () => {
  const contract = buildContract(createRegistry([guardedProbe, guardedMutation]));
  const flags = Object.fromEntries(contract.operations.filter((operation) => operation.status === 'implemented').map((operation) => [operation.name, operation.mutation]));
  assert.deepEqual(flags, { test_guarded_probe: false, test_guarded_mutation: true });
});

for (const mode of ['legacy', 'auto'] as const) {
  test(`[${mode}] an authorized read and an authorized mutation (test harness) behave the same over MCP and REST`, async () => {
    const readMcp = await withClient(writer.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_probe', arguments: { marker: 'r' } }));
    const readRest = (await (await postJson(writer.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'r' })).json()) as { result: unknown };
    assert.deepEqual(readMcp.structuredContent, readRest.result);

    const writeRest = (await (await postJson(writer.baseUrl, '/v1/ops/test_guarded_mutation', { marker: 'w' })).json()) as { ok: boolean; result: { marker: string; count: number } };
    const writeMcp = await withClient(writer.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_mutation', arguments: { marker: 'w' } }));
    assert.equal(writeRest.ok, true);
    assert.notEqual(writeMcp.isError, true);
    const viaMcp = writeMcp.structuredContent as { marker: string; count: number };
    assert.equal(viaMcp.marker, writeRest.result.marker);
    assert.equal(viaMcp.count, writeRest.result.count + 1, 'each transport performed exactly one mutation');
  });

  test(`[${mode}] a principal with only the read scope is forbidden the mutation identically over MCP and REST`, async () => {
    const viaRest = await postJson(readerOnly.baseUrl, '/v1/ops/test_guarded_mutation', { marker: 'w' });
    const viaMcp = await withClient(readerOnly.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_mutation', arguments: { marker: 'w' } }));
    assert.equal(viaRest.status, 403);
    assert.equal(viaMcp.isError, true);
    assert.deepEqual(withoutRequestId(JSON.parse(textOf(viaMcp))), withoutRequestId(await viaRest.json()));
    const read = await withClient(readerOnly.baseUrl, mode, (client) => client.callTool({ name: 'test_guarded_probe', arguments: { marker: 'r' } }));
    assert.notEqual(read.isError, true);
  });
}

test('the contract advertises exactly the MCP protocol versions this endpoint negotiates, including 2026-07-28', async () => {
  const advertised = buildContract(createRegistry([])).transports.mcp.protocolVersions;
  assert.deepEqual(advertised, [...MCP_PROTOCOL_VERSIONS.modern, ...MCP_PROTOCOL_VERSIONS.legacy]);
  assert.ok(advertised.includes('2026-07-28'));
  const headers = { accept: 'application/json, text/event-stream' };

  // A genuine client lands on advertised versions in both negotiation styles.
  const modern = await withClient(app.baseUrl, 'auto', (client) => Promise.resolve(client.getNegotiatedProtocolVersion()));
  const legacy = await withClient(app.baseUrl, 'legacy', (client) => Promise.resolve(client.getNegotiatedProtocolVersion()));
  assert.equal(modern, MCP_PROTOCOL_VERSIONS.modern[0]);
  assert.equal(legacy, MCP_PROTOCOL_VERSIONS.legacy[0]);

  // Every legacy version listed is accepted by `initialize`; an unlisted one is not echoed back.
  const initialize = async (protocolVersion: string): Promise<string> => {
    const response = await postJson(app.baseUrl, '/mcp', {
      jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'probe', version: '0' } },
    }, headers);
    const text = await response.text();
    return (JSON.parse(text.slice(text.indexOf('{'))) as { result: { protocolVersion: string } }).result.protocolVersion;
  };
  for (const version of MCP_PROTOCOL_VERSIONS.legacy) assert.equal(await initialize(version), version);
  assert.equal(await initialize('2099-01-01'), MCP_PROTOCOL_VERSIONS.legacy[0]);
  assert.equal(await initialize('2026-07-28'), MCP_PROTOCOL_VERSIONS.legacy[0], 'modern revisions are not negotiated through initialize');

  // The endpoint itself names the modern revisions it serves when asked for one it does not.
  const refused = await postJson(app.baseUrl, '/mcp', {
    jsonrpc: '2.0',
    id: 1,
    method: 'server/discover',
    params: { _meta: { [PROTOCOL_VERSION_META_KEY]: '2099-01-01', [CLIENT_INFO_META_KEY]: { name: 'probe', version: '0' }, [CLIENT_CAPABILITIES_META_KEY]: {} } },
  }, { ...headers, 'mcp-protocol-version': '2099-01-01' });
  const body = (await refused.json()) as { error: { data: { supported: string[] } } };
  assert.deepEqual(body.error.data.supported, MCP_PROTOCOL_VERSIONS.modern, 'the modern list in src/http/mcp.ts must match the SDK');
});

// Exercises a running Model Me instance over both transports and checks that they agree.
// usage: MODEL_ME_KEY=<agent key> node scripts/smoke-client.mjs <loopbackBaseUrl> [ready|not-ready] [publicHost]
//
// With a publicHost the client behaves like one reaching the service through a reverse
// proxy: its requests carry that Host, while the connection still goes to the loopback
// port. fetch and the MCP client do not let a caller set Host, so the name is resolved to
// loopback for this process instead; nothing outside this process is changed.
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const loopbackUrl = process.argv[2];
const expectReady = (process.argv[3] ?? 'ready') === 'ready';
const publicHost = process.argv[4];
const key = process.env.MODEL_ME_KEY;
if (!loopbackUrl || !key) {
  console.error('usage: MODEL_ME_KEY=<agent key> smoke-client.mjs <loopbackBaseUrl> [ready|not-ready] [publicHost]');
  process.exit(2);
}

let baseUrl = loopbackUrl;
if (publicHost && net.isIP(publicHost) === 0 && publicHost !== 'localhost') {
  const url = new URL(loopbackUrl);
  const loopback = url.hostname;
  url.hostname = publicHost;
  baseUrl = url.origin;
  const lookup = dns.lookup;
  dns.lookup = (hostname, options, callback) => {
    if (hostname !== publicHost) return lookup(hostname, options, callback);
    const done = typeof options === 'function' ? options : callback;
    const all = typeof options === 'object' && options !== null && options.all === true;
    process.nextTick(() => (all ? done(null, [{ address: loopback, family: 4 }]) : done(null, loopback, 4)));
    return {};
  };
}

const rest = await fetch(`${baseUrl}/v1/ops/service_status`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-request-id': 'compose-smoke-0001' },
  body: '{}',
});
assert.equal(rest.status, 200, 'REST status code');
assert.equal(rest.headers.get('x-request-id'), 'compose-smoke-0001', 'request id echo');
const restBody = await rest.json();
assert.equal(restBody.ok, true);
assert.equal(restBody.result.ready, expectReady, 'REST ready flag');

// Without a credential the MCP endpoint answers nothing, whatever is asked.
const listing = { method: 'POST', body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) };
const anonymous = await fetch(`${baseUrl}/mcp`, { ...listing, headers: { 'content-type': 'application/json' } });
assert.equal(anonymous.status, 401, 'MCP without a credential');
assert.match(anonymous.headers.get('www-authenticate') ?? '', /^Bearer/);

const authorization = `Bearer ${key}`;
const results = {};
if (!expectReady) {
  // A key cannot be checked while the database is away: try again later, not "wrong key".
  const waiting = await fetch(`${baseUrl}/mcp`, { ...listing, headers: { 'content-type': 'application/json', authorization } });
  assert.equal(waiting.status, 503, 'MCP with a key while the database is away');
}
for (const mode of expectReady ? ['legacy', 'auto'] : []) {
  const client = new Client({ name: 'model-me-compose-smoke', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { requestInit: { headers: { authorization } } }));
  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map((tool) => tool.name), restBody.result.operations.implemented, `${mode}: the tools are the implemented operations`);
  assert.ok(restBody.result.operations.implemented.includes('library_search'));
  const call = await client.callTool({ name: 'service_status', arguments: {} });
  assert.notEqual(call.isError, true, `${mode}: tool call failed`);
  assert.deepEqual(call.structuredContent, { ...restBody.result, authenticated: true, scopes: ['library:read', 'library:write'] }, `${mode}: MCP and REST results differ`);
  const unknown = await client.callTool({ name: 'no_such_operation', arguments: {} });
  assert.equal(unknown.isError, true, `${mode}: an operation that does not exist must not be callable`);
  const searched = await client.callTool({ name: 'library_search', arguments: {} });
  assert.notEqual(searched.isError, true, `${mode}: a library operation with a key`);
  results[mode] = client.getProtocolEra();
  await client.close();
}
if (expectReady) assert.equal(results.auto, 'modern');

const contract = await (await fetch(`${baseUrl}/v1/contract`)).json();
assert.equal(contract.contractVersion, restBody.result.contractVersion);

console.log(
  JSON.stringify({
    ok: true,
    ready: restBody.result.ready,
    database: restBody.result.database,
    schema: restBody.result.schema,
    version: restBody.result.version,
    contractVersion: contract.contractVersion,
    mcpEras: results,
  }),
);

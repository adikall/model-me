import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import net from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createPool } from '../../src/db/pool.ts';
import { diagnose } from '../../src/diagnostics.ts';
import { createLogger } from '../../src/logger.ts';
import { explodingProbe, postJson, rawRequest, startTestApp, withoutScopes } from '../support/app.ts';
import { startFakePostgres } from '../support/fake-postgres.ts';

/**
 * Every test here drives a real failure path with synthetic private values planted where a
 * leak would come from, then reads the captured log lines. None of the values is a real
 * secret.
 */
const SENTINEL = /sentinel|hunter2|10\.9\.8\.7|ECONNREFUSED 1|address already in use|\bat \S+ \(|node:internal|\.ts:\d+/;

function assertClean(text: string): void {
  assert.ok(!SENTINEL.test(text), `private or free text reached the log:\n${text}`);
}

test('an operation that throws driver-like text is logged as a fixed diagnostic, over REST and MCP', async () => {
  const app = await startTestApp({ extraOperations: [explodingProbe], authenticator: withoutScopes });
  try {
    assert.equal((await postJson(app.baseUrl, '/v1/ops/test_exploding_probe', {})).status, 500);
    const client = new Client({ name: 'log-test', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`)));
    await client.callTool({ name: 'test_exploding_probe', arguments: {} });
    await client.close();
    const text = app.logs.join('');
    assert.equal(text.match(/"event":"operation.internal_error"/g)?.length, 2);
    assert.match(text, /"operation":"test_exploding_probe","transport":"rest","reason":"unclassified"/);
    assert.match(text, /"operation":"test_exploding_probe","transport":"mcp","reason":"unclassified"/);
    assertClean(text);
  } finally {
    await app.close();
  }
});

test('a failure outside any operation is logged without the thrown text, headers, body or path', async () => {
  const app = await startTestApp({
    authenticator: { authenticate: () => Promise.reject(new Error('authenticator private-sentinel /etc/private/path-sentinel')) },
  });
  try {
    const response = await postJson(app.baseUrl, '/v1/ops/service_status', { note: 'body-sentinel' }, {
      authorization: 'Bearer header-sentinel',
      cookie: 'session=cookie-sentinel',
      'x-request-id': 'correlate-0001',
    });
    assert.equal(response.status, 500);
    const text = app.logs.join('');
    assert.match(text, /"event":"http.unhandled_error","requestId":"correlate-0001","reason":"unclassified"/);
    assertClean(text);
  } finally {
    await app.close();
  }
});

test('the access log names the route, never the raw path, query, headers or body', async () => {
  const app = await startTestApp();
  try {
    await fetch(`${app.baseUrl}/private-path-sentinel/a?token=query-sentinel`);
    await postJson(app.baseUrl, '/v1/ops/private_op_sentinel?key=query-sentinel', { secret: 'body-sentinel' }, { authorization: 'Bearer header-sentinel' });
    await postJson(app.baseUrl, '/v1/ops/service_status', {}, { 'x-request-id': 'correlate-0002' });
    await rawRequest(app.port, { path: '/healthz', headers: { host: 'host-sentinel.example' } });
    await rawRequest(app.port, { path: '/healthz', headers: { origin: 'https://origin-sentinel.example' } });
    const lines = app.logs.filter((line) => line.includes('"event":"http.request"')).map((line) => JSON.parse(line) as Record<string, unknown>);
    assert.deepEqual(lines.map((line) => [line.route, line.status]), [
      ['unmatched', 404],
      ['/v1/ops/:name', 404],
      ['/v1/ops/:name', 200],
      ['rejected', 403],
      ['rejected', 403],
    ]);
    assert.deepEqual(
      lines.map((line) => line.operation),
      [undefined, undefined, 'service_status', undefined, undefined],
      'only the name of a registered operation is logged; an unregistered name is caller text',
    );
    assert.deepEqual(lines.map((line) => line.requestId === 'correlate-0002'), [false, false, true, false, false]);
    for (const line of lines) assert.equal(line.path, undefined);
    assertClean(app.logs.join(''));
  } finally {
    await app.close();
  }
});

test('malformed and hostile MCP traffic is logged without its content', async () => {
  const app = await startTestApp();
  try {
    const headers = { accept: 'application/json, text/event-stream', 'mcp-protocol-version': 'version-sentinel', 'mcp-session-id': 'session-sentinel' };
    await postJson(app.baseUrl, '/mcp', '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tool-sentinel"', headers);
    await postJson(app.baseUrl, '/mcp', { jsonrpc: '2.0', id: 1, method: 'method-sentinel/x', params: { a: 'param-sentinel' } }, headers);
    await postJson(app.baseUrl, '/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'tool-sentinel', arguments: { a: 'arg-sentinel' } } }, {
      accept: 'application/json, text/event-stream',
    });
    await postJson(app.baseUrl, '/mcp', [{ nonsense: 'batch-sentinel' }], { accept: 'application/json, text/event-stream' });
    assertClean(app.logs.join(''));
  } finally {
    await app.close();
  }
});

test('a pooled connection dropped by the server is logged as a fixed diagnostic', async () => {
  const fake = await startFakePostgres('empty');
  const logs: string[] = [];
  const pool = createPool(
    { connection: { connectionString: fake.url }, poolMax: 2, connectionTimeoutMs: 1_000, idleTimeoutMs: 10_000, statementTimeoutMs: 5_000, migrationStatementTimeoutMs: 5_000 },
    createLogger('debug', (line) => logs.push(line)),
  );
  try {
    await pool.query('SELECT 1');
    fake.dropAll();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const text = logs.join('');
    assert.match(text, /"event":"db.idle_client_error","reason":"(connection_terminated|ECONNRESET)"/);
    assertClean(text);
    assert.ok(!text.includes(String(fake.port)) && !/fake_user|fake_db|127\.0\.0\.1/.test(text), text);
  } finally {
    await pool.end();
    await fake.close();
  }
});

function runServer(env: Record<string, string>, nodeArgs: string[] = []): Promise<{ code: number | null; output: string; kill: () => void }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, 'src/server.ts'], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, output, kill: () => undefined });
    });
  });
}

test('startup failures are logged by code: a busy port and a missing media parent leak no address or path', { timeout: 15_000 }, async () => {
  const blocker = net.createServer();
  await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  const { port } = blocker.address() as net.AddressInfo;
  try {
    const run = await runServer({
      PORT: String(port),
      APP_DATABASE_URL: 'postgres://model_me_app:database-password-sentinel@127.0.0.1:1/db',
      AUTH_SECRET: 'auth-secret-sentinel-0123456789abcdef',
      MEDIA_ROOT: '/nonexistent-parent-sentinel/media',
    });
    assert.equal(run.code, 1);
    assert.match(run.output, /"event":"media.root_unavailable","reason":"ENOENT"/);
    assert.match(run.output, /"event":"server.start_failed","reason":"EADDRINUSE"/);
    assertClean(run.output);
    assert.ok(!run.output.includes(`:${port}`), run.output);
  } finally {
    await new Promise<void>((resolve) => blocker.close(() => { resolve(); }));
  }
});

test('an uncaught throw inside the running server is logged as a fixed diagnostic and exits 1, with no stack trace', { timeout: 15_000 }, async () => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise<void>((resolve) => probe.close(() => { resolve(); }));
  const run = await runServer(
    { PORT: String(port), APP_DATABASE_URL: 'postgres://model_me_app:database-password-sentinel@127.0.0.1:1/db', AUTH_SECRET: 'auth-secret-sentinel-0123456789abcdef', MEDIA_ROOT: '/tmp' },
    ['--import', './test/support/throw-later.ts'],
  );
  assert.equal(run.code, 1);
  assert.match(run.output, /"event":"process.fatal","kind":"uncaught_exception","reason":"unclassified"/);
  assertClean(run.output);
});

test('diagnose keeps only allowlisted codes and never text from the thrown value', () => {
  const hostile = Object.assign(new Error('message-sentinel'), { code: 'CODE_SENTINEL', detail: 'detail-sentinel', name: 'name-sentinel' });
  assert.deepEqual(diagnose(hostile), { reason: 'unclassified' });
  assert.deepEqual(diagnose(Object.assign(new Error('x'), { code: '42P01' })), { reason: 'unclassified' }, 'a SQLSTATE-shaped code on a non-driver error is not trusted');
  assert.deepEqual(diagnose(Object.assign(new Error('connect ECONNREFUSED 10.9.8.7:5432'), { code: 'ECONNREFUSED' })), { reason: 'ECONNREFUSED' });
  assert.deepEqual(diagnose('string-sentinel'), { reason: 'unclassified' });
  assert.deepEqual(diagnose({ code: 'ENOENT', path: '/path-sentinel' }), { reason: 'unclassified' });
  assert.deepEqual(diagnose(null), { reason: 'unclassified' });
  assert.deepEqual(diagnose(new Error('Connection terminated unexpectedly')), { reason: 'connection_terminated' });
});

test('no source file passes thrown text, names or stacks to the logger', async () => {
  const offenders: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      // The optional error report reads a stack to reduce it to our own files and lines; monitoring.test.ts holds it to that.
      else if (path !== join('src', 'monitoring', 'errors.ts') && /describeError|errorMessage|errorName|\.stack\b|String\(error\)|console\./.test(await readFile(path, 'utf8'))) offenders.push(path);
    }
  };
  await walk('src');
  assert.deepEqual(offenders, []);
});

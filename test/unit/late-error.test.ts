import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { test } from 'node:test';

/**
 * Runs the real application in its own process under production settings and reads every
 * byte that process prints, on stdout and on stderr. The failures are synthetic and carry a
 * made-up sentinel; nothing here is a real secret.
 */
const LEAK = /sentinel|hunter2|10\.9\.8\.7|ECONNREFUSED|postgres:|\bat \S+ \(|\bat async\b|node:internal|node_modules|\.ts:\d+|Error:/;

interface Exchange {
  status: number;
  body: string;
  /** False when the connection was torn down before the response was complete. */
  complete: boolean;
}

function send(port: number, path: string, headers: Record<string, string>, body: string): Promise<Exchange> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, method: 'POST', path, agent: false, headers: { 'content-type': 'application/json', ...headers } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('error', () => undefined);
        response.on('close', () => {
          resolve({ status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8'), complete: response.complete });
        });
      },
    );
    request.setTimeout(4_000, () => { request.destroy(new Error('the server left the response hanging')); });
    request.on('error', reject);
    request.end(body);
  });
}

const MCP_CALL = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'service_status', arguments: {} } });
const MCP_HEADERS = { accept: 'application/json, text/event-stream' };

test('a failure after the response has started ends it without leaking to stdout, stderr or the client, and shutdown is clean', { timeout: 30_000 }, async () => {
  const child = spawn(process.execPath, ['test/support/late-error-server.ts'], {
    env: { PATH: process.env.PATH ?? '', NODE_ENV: 'production' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => { resolve(code); }));
  const killer = setTimeout(() => child.kill('SIGKILL'), 25_000);
  try {
    const port = await new Promise<number>((resolve, reject) => {
      const poll = setInterval(() => {
        const match = /"event":"server.listening","port":(\d+),"env":"production"/.exec(stdout);
        if (match) {
          clearInterval(poll);
          resolve(Number(match[1]));
        }
      }, 20);
      void exited.then(() => {
        clearInterval(poll);
        reject(new Error(`the server exited before listening:\n${stdout}${stderr}`));
      });
    });

    // After headers: REST and MCP. The response cannot be completed or replaced, so it is cut short.
    for (const [path, headers, body] of [
      ['/v1/ops/service_status', {}, '{}'],
      ['/mcp', MCP_HEADERS, MCP_CALL],
    ] as const) {
      const late = await send(port, path, { ...headers, 'x-test-fail': 'late', 'x-request-id': 'late-error-0001' }, body);
      assert.equal(late.complete, false, `${path}: the unfinished response was not terminated`);
      assert.ok('{"partial":'.startsWith(late.body), `${path}: something was sent after the partial response: ${late.body}`);
    }

    // After the response was already complete: nothing further is sent and nothing is torn down.
    const ended = await send(port, '/v1/ops/service_status', { 'x-test-fail': 'late-ended', 'x-request-id': 'late-error-0002' }, '{}');
    assert.deepEqual(ended, { status: 200, body: '{"complete":true}', complete: true });

    // Before headers: the fixed, sanitized failure.
    for (const [path, headers, body] of [
      ['/v1/ops/service_status', {}, '{}'],
      ['/mcp', MCP_HEADERS, MCP_CALL],
    ] as const) {
      const early = await send(port, path, { ...headers, 'x-test-fail': 'early', 'x-request-id': 'late-error-0003' }, body);
      assert.equal(early.status, 500);
      assert.equal(early.complete, true);
      assert.deepEqual(JSON.parse(early.body), {
        ok: false,
        error: { code: 'internal', message: 'The operation failed unexpectedly.', retryable: false },
        requestId: 'late-error-0003',
      });
    }

    // The process is still serving.
    const healthy = await send(port, '/v1/ops/service_status', {}, '{}');
    assert.equal(healthy.status, 200);
    assert.equal(healthy.complete, true);

    child.kill('SIGTERM');
    assert.equal(await exited, 0, `shutdown did not complete cleanly:\n${stdout}${stderr}`);

    assert.equal(stderr, '', `the process wrote to stderr:\n${stderr}`);
    assert.ok(!LEAK.test(stdout), `private or free text reached stdout:\n${stdout}`);
    for (const line of stdout.trimEnd().split('\n')) JSON.parse(line);

    // Bounded diagnostics: each failure is recorded once, by fixed vocabulary.
    const events = stdout.trimEnd().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
    const failures = events.filter((event) => event.event === 'http.unhandled_error');
    assert.deepEqual(
      failures.map((event) => [event.requestId, event.reason]),
      [
        ['late-error-0001', 'unclassified'],
        ['late-error-0001', 'unclassified'],
        ['late-error-0002', 'unclassified'],
        ['late-error-0003', 'unclassified'],
        ['late-error-0003', 'unclassified'],
      ],
    );
    const access = events.filter((event) => event.event === 'http.request');
    assert.deepEqual(
      access.map((event) => [event.route, event.status, event.incomplete]),
      [
        ['/v1/ops/:name', 200, true],
        ['/mcp', 200, true],
        ['/v1/ops/:name', 200, undefined],
        ['/v1/ops/:name', 500, undefined],
        ['/mcp', 500, undefined],
        ['/v1/ops/:name', 200, undefined],
      ],
    );
    assert.ok(events.some((event) => event.event === 'server.stopped'));
  } finally {
    clearTimeout(killer);
    child.kill('SIGKILL');
  }
});

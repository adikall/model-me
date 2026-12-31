import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { FILE_STEPS } from '../../src/library/operations.ts';
import { explodingProbe, guardedProbe, injectedPrincipal, postJson, rawRequest, startTestApp } from '../support/app.ts';
import type { TestApp } from '../support/app.ts';

let app: TestApp;
before(async () => {
  app = await startTestApp({ extraOperations: [guardedProbe, explodingProbe], maxBodyBytes: 2_048 });
});
after(() => app.close());

interface Envelope {
  ok: boolean;
  operation?: string;
  requestId: string;
  result?: Record<string, unknown>;
  error?: { code: string; message: string; retryable: boolean; issues?: { path: string; message: string }[] };
}
const json = async (response: Response) => (await response.json()) as Envelope;

test('service_status succeeds over REST with the documented envelope', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/service_status', {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type') ?? '', /^application\/json/);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(response.headers.get('x-powered-by'), null);
  const body = await json(response);
  assert.equal(body.ok, true);
  assert.equal(body.operation, 'service_status');
  assert.equal(body.requestId, response.headers.get('x-request-id'));
  assert.deepEqual(body.result, {
    service: 'model-me-core',
    version: '0.0.0-test',
    contractVersion: '0.0.0-test',
    edition: 'community',
    ready: true,
    database: 'ok',
    schema: 'current',
    media: 'ok',
    authentication: 'agent_key',
    authenticated: false,
    scopes: [],
    files: FILE_STEPS,
    operations: { implemented: ['service_status'], planned: [] },
  });
});

test('a well-formed inbound request id is echoed; a malformed one is replaced', async () => {
  const kept = await postJson(app.baseUrl, '/v1/ops/service_status', {}, { 'x-request-id': 'agent-run-0001' });
  assert.equal(kept.headers.get('x-request-id'), 'agent-run-0001');
  assert.equal((await json(kept)).requestId, 'agent-run-0001');

  const replaced = await postJson(app.baseUrl, '/v1/ops/service_status', {}, { 'x-request-id': 'bad id\twith <junk>' });
  const id = replaced.headers.get('x-request-id') ?? '';
  assert.match(id, /^[0-9a-f-]{36}$/);
});

test('invalid operation input is a 400 with issue paths and no echo of the values', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/service_status', { surprise: 'SENTINEL-VALUE' });
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.ok(!text.includes('SENTINEL-VALUE'));
  const body = JSON.parse(text) as Envelope;
  assert.deepEqual(body.error, {
    code: 'invalid_input',
    message: 'The operation input is invalid.',
    retryable: false,
    issues: [{ path: '', message: 'Unrecognized field.' }],
  });
  assert.equal(body.operation, 'service_status');
  assert.ok(body.requestId);
});

test('unknown and malformed operation names are 404 unknown_operation', async () => {
  for (const name of ['does_not_exist', 'Bad.Name', 'x'.repeat(200), '..%2f..%2fetc']) {
    const response = await postJson(app.baseUrl, `/v1/ops/${name}`, {});
    assert.equal(response.status, 404, name);
    assert.equal((await json(response)).error?.code, 'unknown_operation', name);
  }
});

test('malformed JSON is a 400 invalid_request without parser detail', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/service_status', '{"broken": SENTINEL');
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.equal((JSON.parse(text) as Envelope).error?.code, 'invalid_request');
  assert.ok(!/SENTINEL|Unexpected token|at JSON|node_modules/.test(text));
});

test('a non-JSON content type is a 415', async () => {
  const response = await fetch(`${app.baseUrl}/v1/ops/service_status`, { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{}' });
  assert.equal(response.status, 415);
  assert.equal((await json(response)).error?.code, 'unsupported_media_type');
});

test('a request body over the configured bound is a 413', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/service_status', { pad: 'x'.repeat(4_096) });
  assert.equal(response.status, 413);
  assert.equal((await json(response)).error?.code, 'payload_too_large');
});

test('a JSON body that is not an object is invalid input', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/service_status', [1, 2, 3]);
  assert.equal(response.status, 400);
  assert.equal((await json(response)).error?.code, 'invalid_input');
});

test('operations accept POST only', async () => {
  const response = await fetch(`${app.baseUrl}/v1/ops/service_status`);
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'POST, OPTIONS');
  assert.equal((await json(response)).error?.code, 'method_not_allowed');
});

test('unknown routes are a sanitized 404', async () => {
  const response = await fetch(`${app.baseUrl}/admin`);
  assert.equal(response.status, 404);
  assert.equal((await json(response)).error?.code, 'not_found');
});

test('a Host header outside the allowlist is refused before anything else runs', async () => {
  const response = await rawRequest(app.port, {
    method: 'POST',
    path: '/v1/ops/service_status',
    headers: { host: 'evil.example', 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(response.status, 403);
  assert.equal((JSON.parse(response.body) as Envelope).error?.code, 'host_not_allowed');
  const health = await rawRequest(app.port, { path: '/healthz', headers: { host: 'evil.example' } });
  assert.equal(health.status, 403);
});

test('a browser Origin outside the allowlist is refused; allowed or absent origins pass', async () => {
  const refused = await postJson(app.baseUrl, '/v1/ops/service_status', {}, { origin: 'https://evil.example' });
  assert.equal(refused.status, 403);
  assert.equal((await json(refused)).error?.code, 'origin_not_allowed');
  assert.equal(refused.headers.get('access-control-allow-origin'), null);

  const allowed = await postJson(app.baseUrl, '/v1/ops/service_status', {}, { origin: 'http://localhost:5173' });
  assert.equal(allowed.status, 200);
  const garbage = await postJson(app.baseUrl, '/v1/ops/service_status', {}, { origin: 'null' });
  assert.equal(garbage.status, 403);
});

test('a protected operation is denied to anonymous callers, before input validation', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/test_guarded_probe', { not: 'valid' });
  assert.equal(response.status, 401);
  assert.equal((await json(response)).error?.code, 'unauthenticated');
});

test('credentials in a request do not authenticate anyone in this build', async () => {
  for (const authorization of ['Bearer admin', 'Bearer test', 'Basic YWRtaW46YWRtaW4=']) {
    const response = await postJson(app.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'm' }, { authorization });
    assert.equal(response.status, 401, authorization);
  }
});

test('an unexpected failure is a generic 500 and its detail stays out of the response', async () => {
  const response = await postJson(app.baseUrl, '/v1/ops/test_exploding_probe', {});
  assert.equal(response.status, 500);
  const text = await response.text();
  assert.deepEqual((JSON.parse(text) as Envelope).error, {
    code: 'internal',
    message: 'The operation failed unexpectedly.',
    retryable: false,
  });
  assert.ok(!/ECONNREFUSED|10\.9\.8\.7|hunter2|postgres:/.test(text));
  const logged = app.logs.join('');
  assert.match(logged, /"event":"operation.internal_error"/);
  assert.ok(!logged.includes('hunter2-sentinel'), 'credentials must be redacted from logs');
});

test('request logs carry the request id and route but never headers or bodies', async () => {
  await postJson(app.baseUrl, '/v1/ops/service_status', { secretish: 'BODY-SENTINEL' }, { authorization: 'Bearer HEADER-SENTINEL', 'x-request-id': 'log-check-0001' });
  const logged = app.logs.join('');
  assert.match(logged, /"requestId":"log-check-0001"/);
  assert.ok(!logged.includes('BODY-SENTINEL'));
  assert.ok(!logged.includes('HEADER-SENTINEL'));
});

test('the contract document is served as JSON', async () => {
  const response = await fetch(`${app.baseUrl}/v1/contract`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { contractVersion: '0.0.0-test' });
});

test('with an injected authorized principal (test harness) the protected operation runs', async () => {
  const authorized = await startTestApp({
    extraOperations: [guardedProbe],
    authenticator: injectedPrincipal({ id: 'prn_harness', workspaceId: 'wsp_test', scopes: ['library:read'] }),
  });
  try {
    const ok = await postJson(authorized.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'm1' });
    assert.equal(ok.status, 200);
    assert.deepEqual((await json(ok)).result, { marker: 'm1', actor: 'prn_harness' });
  } finally {
    await authorized.close();
  }
  const wrongScope = await startTestApp({
    extraOperations: [guardedProbe],
    authenticator: injectedPrincipal({ id: 'prn_harness', workspaceId: 'wsp_test', scopes: ['library:write'] }),
  });
  try {
    const forbidden = await postJson(wrongScope.baseUrl, '/v1/ops/test_guarded_probe', { marker: 'm1' });
    assert.equal(forbidden.status, 403);
    assert.equal((await json(forbidden)).error?.code, 'forbidden');
  } finally {
    await wrongScope.close();
  }
});

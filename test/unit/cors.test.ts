import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { rawRequest, startTestApp } from '../support/app.ts';
import type { RawResponse, TestApp } from '../support/app.ts';

/**
 * A separate browser frontend (its own origin) may call the REST routes, and only those,
 * when its hostname is explicitly listed in ALLOWED_ORIGINS. Nothing else is relaxed.
 */
const FRONTEND = 'https://app.example.test';
const STRANGER = 'https://evil.example.test';

let app: TestApp;
let defaults: TestApp;
before(async () => {
  app = await startTestApp({ allowedOrigins: ['app.example.test'] });
  defaults = await startTestApp();
});
after(async () => {
  await app.close();
  await defaults.close();
});

const JSON_HEADERS = { 'content-type': 'application/json' };
const post = (target: TestApp, path: string, headers: Record<string, string> = {}): Promise<RawResponse> =>
  rawRequest(target.port, { method: 'POST', path, headers: { ...JSON_HEADERS, ...headers }, body: '{}' });
const preflight = (target: TestApp, path: string, origin: string, method = 'POST', requestHeaders = 'content-type, x-request-id'): Promise<RawResponse> =>
  rawRequest(target.port, {
    method: 'OPTIONS',
    path,
    headers: { origin, 'access-control-request-method': method, 'access-control-request-headers': requestHeaders },
  });
const vary = (response: RawResponse): string[] =>
  (response.headers.vary ?? '').split(',').map((item) => item.trim().toLowerCase()).filter((item) => item !== '').sort();

function assertNoCors(response: RawResponse): void {
  for (const name of Object.keys(response.headers)) assert.ok(!name.startsWith('access-control-'), `unexpected ${name}`);
}

test('preflight from a listed origin is answered for the operation route with the exact origin, methods and headers', async () => {
  const response = await preflight(app, '/v1/ops/service_status', FRONTEND);
  assert.equal(response.status, 204);
  assert.equal(response.body, '');
  assert.equal(response.headers['access-control-allow-origin'], FRONTEND);
  assert.equal(response.headers['access-control-allow-methods'], 'POST');
  assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, X-Request-Id');
  assert.equal(response.headers['access-control-max-age'], '600');
  assert.equal(response.headers['access-control-allow-credentials'], undefined, 'credentials are never allowed cross-origin');
  assert.deepEqual(vary(response), ['access-control-request-headers', 'access-control-request-method', 'origin']);
});

test('the actual cross-origin call carries the exact origin, exposes the request id and varies on Origin', async () => {
  const response = await post(app, '/v1/ops/service_status', { origin: FRONTEND, 'x-request-id': 'browser-call-0001' });
  assert.equal(response.status, 200);
  assert.equal((JSON.parse(response.body) as { ok: boolean }).ok, true);
  assert.equal(response.headers['access-control-allow-origin'], FRONTEND);
  assert.equal(response.headers['access-control-expose-headers'], 'X-Request-Id, Retry-After');
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
  assert.deepEqual(vary(response), ['origin']);
});

test('error responses to a listed origin are readable by the browser too', async () => {
  const response = await post(app, '/v1/ops/reference_retrieve', { origin: FRONTEND });
  assert.equal(response.status, 404);
  assert.equal(response.headers['access-control-allow-origin'], FRONTEND);
});

test('an unlisted origin is refused for both the preflight and the call, with no CORS headers', async () => {
  for (const response of [await preflight(app, '/v1/ops/service_status', STRANGER), await post(app, '/v1/ops/service_status', { origin: STRANGER })]) {
    assert.equal(response.status, 403);
    assert.equal((JSON.parse(response.body) as { error: { code: string } }).error.code, 'origin_not_allowed');
    assertNoCors(response);
  }
  const nullOrigin = await post(app, '/v1/ops/service_status', { origin: 'null' });
  assert.equal(nullOrigin.status, 403);
  assertNoCors(nullOrigin);
});

test('the allowlist is never widened: no wildcard, and a lookalike host does not match', async () => {
  for (const origin of ['https://app.example.test.evil.test', 'https://xapp.example.test', 'https://example.test']) {
    const response = await preflight(app, '/v1/ops/service_status', origin);
    assert.equal(response.status, 403, origin);
    assertNoCors(response);
  }
  assert.notEqual((await preflight(app, '/v1/ops/service_status', FRONTEND)).headers['access-control-allow-origin'], '*');
});

test('a caller without an Origin (an agent, curl, a server) is unaffected and gets no CORS headers', async () => {
  const response = await post(app, '/v1/ops/service_status');
  assert.equal(response.status, 200);
  assertNoCors(response);
  assert.deepEqual(vary(response), ['origin'], 'the response still varies on Origin so a shared cache cannot mix the two');
});

test('a same-origin browser call works with the default configuration', async () => {
  const origin = `http://127.0.0.1:${defaults.port}`;
  const response = await post(defaults, '/v1/ops/service_status', { origin });
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], origin);
  assert.equal(response.headers['access-control-allow-credentials'], undefined);
});

test('a preflight asking for another method or header is not granted it', async () => {
  const response = await preflight(app, '/v1/ops/service_status', FRONTEND, 'DELETE', 'authorization, cookie, x-custom');
  assert.equal(response.headers['access-control-allow-methods'], 'POST');
  assert.equal(response.headers['access-control-allow-headers'], 'Content-Type, X-Request-Id');
});

test('the contract document is readable cross-origin by a listed origin, with GET only', async () => {
  const pre = await preflight(app, '/v1/contract', FRONTEND, 'GET', 'x-request-id');
  assert.equal(pre.status, 204);
  assert.equal(pre.headers['access-control-allow-methods'], 'GET');
  const response = await rawRequest(app.port, { path: '/v1/contract', headers: { origin: FRONTEND } });
  assert.equal(response.status, 200);
  assert.equal(response.headers['access-control-allow-origin'], FRONTEND);
  assert.deepEqual(vary(response), ['origin']);
});

test('MCP is not exposed to browsers on other origins: no CORS headers on preflight or call', async () => {
  const pre = await preflight(app, '/mcp', FRONTEND);
  assertNoCors(pre);
  assert.notEqual(pre.status, 204);
  const call = await rawRequest(app.port, {
    method: 'POST',
    path: '/mcp',
    headers: { ...JSON_HEADERS, accept: 'application/json, text/event-stream', origin: FRONTEND },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assertNoCors(call);
  const denied = await rawRequest(app.port, {
    method: 'POST',
    path: '/mcp',
    headers: { ...JSON_HEADERS, accept: 'application/json, text/event-stream', origin: STRANGER },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(denied.status, 403);
});

test('health and readiness are not CORS routes', async () => {
  for (const path of ['/healthz', '/readyz', '/nowhere']) {
    assertNoCors(await rawRequest(app.port, { path, headers: { origin: FRONTEND } }));
    assertNoCors(await preflight(app, path, FRONTEND, 'GET'));
  }
});

test('the Host allowlist still applies to a preflight', async () => {
  const response = await rawRequest(app.port, {
    method: 'OPTIONS',
    path: '/v1/ops/service_status',
    headers: { host: 'evil.example.test', origin: FRONTEND, 'access-control-request-method': 'POST' },
  });
  assert.equal(response.status, 403);
  assertNoCors(response);
});

test('an OPTIONS request that is not a preflight is still method_not_allowed', async () => {
  const response = await rawRequest(app.port, { method: 'OPTIONS', path: '/v1/ops/service_status' });
  assert.equal(response.status, 405);
  assert.equal(response.headers.allow, 'POST, OPTIONS');
});

test('malformed percent-encoding in the path is a safe 400, not a 500', async () => {
  for (const path of ['/v1/ops/%E0%A4%A', '/v1/ops/%zz', '/v1/ops/%']) {
    const response = await rawRequest(app.port, { method: 'POST', path, headers: JSON_HEADERS, body: '{}' });
    assert.equal(response.status, 400, path);
    const body = JSON.parse(response.body) as { ok: boolean; error: { code: string; message: string } };
    assert.deepEqual({ ok: body.ok, code: body.error.code }, { ok: false, code: 'invalid_request' });
    assert.ok(!/decode|URI|param/i.test(response.body), response.body);
  }
  assert.ok(!app.logs.join('').includes('http.unhandled_error'), 'a caller mistake is not an internal error');
});

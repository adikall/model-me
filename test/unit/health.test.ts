import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Readiness } from '../../src/http/readiness.ts';
import { postJson, startTestApp } from '../support/app.ts';

async function withApp(readiness: Readiness | Error, run: (baseUrl: string, logs: string[]) => Promise<void>): Promise<void> {
  const app = await startTestApp({
    readiness: () => (readiness instanceof Error ? Promise.reject(readiness) : Promise.resolve(readiness)),
  });
  try {
    await run(app.baseUrl, app.logs);
  } finally {
    await app.close();
  }
}

test('healthz reports liveness without consulting the database', async () => {
  await withApp(new Error('must not be called'), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/healthz`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ok' });
  });
});

test('readyz is 200 only when the database, schema and media volume are all usable', async () => {
  await withApp({ database: 'ok', schema: 'current', media: 'ok' }, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/readyz`);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { status: 'ready', checks: { database: 'ok', schema: 'current', media: 'ok' } });
  });
});

for (const [name, readiness] of [
  ['the database is unavailable', { database: 'unavailable', schema: 'unknown', media: 'ok' }],
  ['the schema is behind', { database: 'ok', schema: 'behind', media: 'ok' }],
  ['the schema is uninitialized', { database: 'ok', schema: 'uninitialized', media: 'ok' }],
  ['the schema is ahead of this build', { database: 'ok', schema: 'ahead', media: 'ok' }],
  ['the media volume is unavailable', { database: 'ok', schema: 'current', media: 'unavailable' }],
] as const) {
  test(`readyz is a retryable 503 when ${name}`, async () => {
    await withApp(readiness, async (baseUrl) => {
      const response = await fetch(`${baseUrl}/readyz`);
      assert.equal(response.status, 503);
      assert.equal(response.headers.get('retry-after'), '5');
      assert.deepEqual(await response.json(), { status: 'not_ready', checks: readiness });
    });
  });
}

test('a failing readiness probe is reported as not ready, without diagnostics', async () => {
  await withApp(new Error('connect ECONNREFUSED 10.9.8.7:5432 postgres://u:pw-sentinel@db/x'), async (baseUrl, logs) => {
    const response = await fetch(`${baseUrl}/readyz`);
    assert.equal(response.status, 503);
    const text = await response.text();
    assert.deepEqual(JSON.parse(text), { status: 'not_ready', checks: { database: 'unavailable', schema: 'unknown', media: 'unavailable' } });
    assert.ok(!/ECONNREFUSED|10\.9\.8\.7|sentinel/.test(text));
    assert.ok(!logs.join('').includes('pw-sentinel'));
  });
});

test('service_status still answers when the database is down, and says so', async () => {
  await withApp({ database: 'unavailable', schema: 'unknown', media: 'ok' }, async (baseUrl) => {
    const response = await postJson(baseUrl, '/v1/ops/service_status', {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as { result: Record<string, unknown> };
    assert.equal(body.result.ready, false);
    assert.equal(body.result.database, 'unavailable');
    assert.equal(body.result.schema, 'unknown');
  });
});

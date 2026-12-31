import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import type pg from 'pg';
import { createPool } from '../../src/db/pool.ts';
import { createReadinessProbe, drainingReadiness, NOT_READY } from '../../src/http/readiness.ts';
import { createLogger } from '../../src/logger.ts';
import { startTestApp } from '../support/app.ts';
import { startFakePostgres } from '../support/fake-postgres.ts';
import type { FakePostgres } from '../support/fake-postgres.ts';

const NO_MIGRATIONS = { versioned: [], repeatable: [] };
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

let dir: string;
let fake: FakePostgres;
let pool: pg.Pool;
let logs: string[];

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'mm-ready-'));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
beforeEach(async () => {
  fake = await startFakePostgres('empty');
  logs = [];
});
afterEach(async () => {
  await pool.end().catch(() => undefined);
  await fake.close();
});

function probe(options: { ttlMs?: number; timeoutMs?: number; connectionTimeoutMs?: number; mediaRoot?: string } = {}) {
  const logger = createLogger('debug', (line) => logs.push(line));
  pool = createPool(
    {
      connection: { connectionString: fake.url },
      poolMax: 4,
      connectionTimeoutMs: options.connectionTimeoutMs ?? 2_000,
      idleTimeoutMs: 10_000,
      statementTimeoutMs: 15_000,
      migrationStatementTimeoutMs: 15_000,
    },
    logger,
  );
  return createReadinessProbe({
    pool,
    migrations: NO_MIGRATIONS,
    mediaRoot: options.mediaRoot ?? dir,
    logger,
    ttlMs: options.ttlMs ?? 50,
    timeoutMs: options.timeoutMs ?? 2_000,
  });
}

test('callers arriving during a slow probe share it, even when it outlasts the TTL', { timeout: 5_000 }, async () => {
  fake.delayMs = 300;
  const ready = probe({ ttlMs: 50 });
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < 5; i += 1) {
    calls.push(ready());
    await sleep(55); // each call starts after the previous TTL window would have ended
  }
  const results = await Promise.all(calls);
  for (const result of results) assert.deepEqual(result, { database: 'ok', schema: 'current', media: 'ok' });
  assert.equal(fake.queries, 1, 'one database probe for all five callers');
  assert.equal(fake.maxConcurrentQueries, 1);
});

test('the TTL starts when the probe settles, not when it started', { timeout: 5_000 }, async () => {
  fake.delayMs = 200;
  const ready = probe({ ttlMs: 150 });
  await ready();
  await ready(); // 200 ms after the start, but inside the TTL that began at settlement
  assert.equal(fake.queries, 1);
  await sleep(200);
  await ready();
  assert.equal(fake.queries, 2, 'a new probe runs once the TTL after settlement has passed');
});

test('a stalled database is reported unavailable within the probe timeout and its connection is destroyed', { timeout: 5_000 }, async () => {
  fake.mode = 'stall-query';
  const ready = probe({ ttlMs: 20, timeoutMs: 200 });
  const started = Date.now();
  assert.deepEqual(await ready(), { database: 'unavailable', schema: 'unknown', media: 'ok' });
  assert.ok(Date.now() - started < 1_500, `waited ${Date.now() - started} ms`);
  await sleep(100);
  assert.equal(fake.open(), 0, 'the stalled query was abandoned by closing its connection, not left running');
  assert.equal(pool.totalCount, 0);
});

test('repeated probes against a stalled database never hold more than one connection', { timeout: 8_000 }, async () => {
  fake.mode = 'stall-query';
  const ready = probe({ ttlMs: 10, timeoutMs: 150 });
  let peak = 0;
  const watch = setInterval(() => (peak = Math.max(peak, fake.open(), pool.totalCount)), 5);
  const calls: Promise<unknown>[] = [];
  for (let i = 0; i < 40; i += 1) {
    calls.push(ready());
    await sleep(20);
  }
  await Promise.all(calls);
  clearInterval(watch);
  assert.ok(peak <= 1, `peak concurrent connections was ${peak}`);
  assert.equal(fake.maxConcurrentQueries, 1);
  assert.equal(pool.waitingCount, 0);
});

test('a database that never completes the connection is bounded too', { timeout: 5_000 }, async () => {
  fake.mode = 'stall-connect';
  const ready = probe({ ttlMs: 10, timeoutMs: 200, connectionTimeoutMs: 300 });
  const started = Date.now();
  const results = await Promise.all([ready(), ready(), ready()]);
  assert.ok(Date.now() - started < 1_500);
  for (const result of results) assert.deepEqual(result, { database: 'unavailable', schema: 'unknown', media: 'ok' });
  assert.equal(fake.connections, 1);
  await sleep(400);
  assert.equal(fake.open(), 0);
});

test('readiness recovers after a failure once the database answers again', { timeout: 5_000 }, async () => {
  fake.mode = 'stall-query';
  const ready = probe({ ttlMs: 20, timeoutMs: 150 });
  assert.equal((await ready()).database, 'unavailable');
  fake.mode = 'drop-on-query';
  await sleep(40);
  assert.equal((await ready()).database, 'unavailable');
  fake.mode = 'empty';
  await sleep(40);
  assert.deepEqual(await ready(), { database: 'ok', schema: 'current', media: 'ok' });
});

test('the media root must be a usable directory; a file in its place is not ready', async () => {
  const file = join(dir, 'not-a-directory');
  await writeFile(file, 'x');
  assert.equal((await probe({ mediaRoot: file })()).media, 'unavailable');
  await pool.end();
  assert.equal((await probe({ mediaRoot: join(dir, 'missing') })()).media, 'unavailable');
  await pool.end();
  assert.equal((await probe({ mediaRoot: dir })()).media, 'ok');
});

for (const mode of ['reject', 'error-on-query'] as const) {
  test(`a database failure (${mode}) is logged as a fixed diagnostic with nothing from the driver error`, { timeout: 5_000 }, async () => {
    fake.mode = mode;
    fake.sqlState = mode === 'reject' ? '28P01' : '42501';
    fake.errorText = 'password authentication failed for user "private_user_sentinel" at /var/private/path-sentinel';
    assert.equal((await probe()()).database, 'unavailable');
    const text = logs.join('');
    assert.match(text, /"event":"readiness.database_unavailable"/);
    assert.match(text, new RegExp(`"sqlState":"${fake.sqlState}"`));
    assert.ok(!/sentinel|password authentication|127\.0\.0\.1|fake_user|fake_db/.test(text), text);
    assert.ok(!text.includes(String(fake.port)), text);
  });
}

test('an unreachable database is logged by system error code only', { timeout: 5_000 }, async () => {
  const port = fake.port;
  await fake.close();
  assert.equal((await probe()()).database, 'unavailable');
  const text = logs.join('');
  assert.match(text, /"event":"readiness.database_unavailable","reason":"ECONNREFUSED"/);
  assert.ok(!/sentinel|127\.0\.0\.1|connect /.test(text) && !text.includes(String(port)), text);
});

test('while draining, readyz and service_status agree that the service is not ready, over REST and MCP', async () => {
  let draining = false;
  const readiness = drainingReadiness(() => Promise.resolve({ database: 'ok', schema: 'current', media: 'ok' }), () => draining);
  const app = await startTestApp({ readiness });
  pool = { end: () => Promise.resolve() } as unknown as pg.Pool;
  try {
    const status = async () =>
      ((await (await fetch(`${app.baseUrl}/v1/ops/service_status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json()) as {
        result: { ready: boolean; database: string; schema: string; media: string };
      }).result;
    assert.equal((await fetch(`${app.baseUrl}/readyz`)).status, 200);
    assert.equal((await status()).ready, true);

    draining = true;
    const readyz = await fetch(`${app.baseUrl}/readyz`);
    assert.equal(readyz.status, 503);
    const checks = ((await readyz.json()) as { checks: unknown }).checks;
    assert.deepEqual(checks, NOT_READY);
    const viaStatus = await status();
    assert.equal(viaStatus.ready, false);
    assert.deepEqual({ database: viaStatus.database, schema: viaStatus.schema, media: viaStatus.media }, checks);
  } finally {
    await app.close();
  }
});

test('storage that never answers delays nobody: one check, ended at the limit, and the database is still reported', { timeout: 10_000 }, async () => {
  probe(); // the pool
  const signals: AbortSignal[] = [];
  const ready = createReadinessProbe({
    pool,
    migrations: NO_MIGRATIONS,
    mediaRoot: dir,
    media: (signal) => {
      signals.push(signal);
      return new Promise((resolve) => { signal.addEventListener('abort', () => { resolve(false); }); });
    },
    logger: createLogger('error', () => undefined),
    ttlMs: 5_000,
    timeoutMs: 300,
  });
  const started = Date.now();
  const results = await Promise.all(Array.from({ length: 5 }, () => ready()));
  assert.ok(Date.now() - started < 1_000, `answered in ${Date.now() - started} ms`);
  for (const result of results) assert.deepEqual(result, { database: 'ok', schema: 'current', media: 'unavailable' });
  await sleep(50);
  assert.deepEqual(signals.map((signal) => signal.aborted), [true]);
});

test('while nobody uses the database its last good answer counts for an hour at most, and somebody who comes, or a bad answer, ends that', { timeout: 5_000 }, async (t) => {
  let ahead = 0;
  const real = performance.now.bind(performance);
  t.mock.method(performance, 'now', () => real() + ahead);
  let asked = performance.now();
  const logger = createLogger('error', () => undefined);
  pool = createPool({ connection: { connectionString: fake.url }, poolMax: 4, connectionTimeoutMs: 500, idleTimeoutMs: 10_000, statementTimeoutMs: 15_000, migrationStatementTimeoutMs: 15_000 }, logger);
  let media = true;
  const ready = createReadinessProbe({ pool, migrations: NO_MIGRATIONS, mediaRoot: dir, media: () => Promise.resolve(media), logger, ttlMs: 50, timeoutMs: 1_000, lastAsked: () => asked });
  const good = { database: 'ok', schema: 'current', media: 'ok' };
  const later = async (minutes: number) => { ahead += minutes * 60_000; return ready(); };
  assert.deepEqual(await ready(), good);
  // Asked a moment ago, so it is awake and is asked again.
  ahead += 100;
  await ready();
  assert.equal(fake.queries, 2);
  for (let n = 0; n < 50; n += 1) assert.deepEqual(await later(1), good);
  assert.equal(fake.queries, 2, 'left alone');
  media = false;
  assert.equal((await later(1)).media, 'unavailable', 'the files are looked at each time');
  media = true;
  await later(15);
  assert.equal(fake.queries, 3, 'after an hour');
  await later(5);
  assert.equal(fake.queries, 3);
  asked = performance.now();
  await later(2);
  assert.equal(fake.queries, 4, 'somebody was there since');
  await fake.close();
  asked = performance.now();
  assert.equal((await later(2)).database, 'unavailable');
  assert.equal((await later(5)).database, 'unavailable', 'a bad answer is never kept');
});

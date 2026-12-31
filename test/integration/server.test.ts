import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, before, beforeEach, test } from 'node:test';
import { runHealthcheck } from '../../src/cli/healthcheck-command.ts';
import { loadMigrations, migrate } from '../../src/db/migrations.ts';
import { rawRequest } from '../support/app.ts';
import { appEnv, ensureAppRole } from '../support/library.ts';
import { createTestDatabase, SECRET_SENTINEL, UNREACHABLE_APP_DATABASE_URL } from '../support/postgres.ts';
import type { TestDatabase } from '../support/postgres.ts';

/** Starts the real server entry point as a separate process, exactly as production does. */
interface Running {
  baseUrl: string;
  output: () => string;
  stop: (signal?: NodeJS.Signals) => Promise<number | null>;
  exited: Promise<number | null>;
}

let db: TestDatabase;
let mediaRoot: string;
const children: ChildProcess[] = [];

// The service connects as the application role, which the migrations create for the whole server.
before(ensureAppRole);
beforeEach(async () => {
  db = await createTestDatabase();
  mediaRoot = await mkdtemp(join(tmpdir(), 'mm-media-'));
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await db.drop();
  await rm(mediaRoot, { recursive: true, force: true });
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => { resolve(port); });
    });
  });
}

async function startServer(env: Record<string, string>, probeHost = '127.0.0.1'): Promise<Running> {
  const port = await freePort();
  const child = spawn(process.execPath, ['src/server.ts'], {
    env: { PATH: process.env.PATH ?? '', PORT: String(port), MEDIA_ROOT: mediaRoot, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => { resolve(code); }));

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 10_000;
  for (;;) {
    if (child.exitCode !== null) break;
    if (await rawRequest(port, { path: '/healthz', headers: { host: probeHost } }).then((response) => response.status === 200, () => false)) break;
    if (Date.now() > deadline) throw new Error(`server did not start:\n${output}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return {
    baseUrl,
    output: () => output,
    exited,
    stop: (signal = 'SIGTERM') => {
      child.kill(signal);
      return exited;
    },
  };
}

const status = async (baseUrl: string) =>
  ((await (
    await fetch(`${baseUrl}/v1/ops/service_status`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
  ).json()) as { result: Record<string, unknown> }).result;

test('with a migrated database the server is ready, serves status over REST, and asks for a credential over MCP', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const server = await startServer({ ...appEnv(db) });

  const ready = await fetch(`${server.baseUrl}/readyz`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: 'ready', checks: { database: 'ok', schema: 'current', media: 'ok' } });

  const viaRest = await status(server.baseUrl);
  assert.equal(viaRest.ready, true);
  assert.equal(viaRest.edition, 'community');

  const viaMcp = await fetch(`${server.baseUrl}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
  assert.equal(viaMcp.status, 401);

  assert.equal(await server.stop(), 0);
});

test('the server never migrates on its own: an unmigrated database is simply not ready', async () => {
  const server = await startServer({ ...appEnv(db) });
  const ready = await fetch(`${server.baseUrl}/readyz`);
  assert.equal(ready.status, 503);
  assert.deepEqual(await ready.json(), { status: 'not_ready', checks: { database: 'ok', schema: 'uninitialized', media: 'ok' } });
  assert.deepEqual(await db.query("SELECT to_regnamespace('model_me')::text AS s"), [{ s: null }]);
  assert.equal((await status(server.baseUrl)).schema, 'uninitialized');
  await server.stop();
});

test('readiness follows the schema: it turns ready once migrations are applied', async () => {
  const server = await startServer({ ...appEnv(db) });
  assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 503);
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  await new Promise((resolve) => setTimeout(resolve, 1_100)); // readiness is cached for one second
  assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);
  await server.stop();
});

test('with the database unreachable the server stays up, reports not ready and leaks nothing', async () => {
  const server = await startServer({ ...appEnv(db), APP_DATABASE_URL: UNREACHABLE_APP_DATABASE_URL, DB_CONNECTION_TIMEOUT_MS: '500' });
  assert.equal((await fetch(`${server.baseUrl}/healthz`)).status, 200);

  const ready = await fetch(`${server.baseUrl}/readyz`);
  const readyText = await ready.text();
  assert.equal(ready.status, 503);
  assert.equal(ready.headers.get('retry-after'), '5');
  assert.deepEqual(JSON.parse(readyText), { status: 'not_ready', checks: { database: 'unavailable', schema: 'unknown', media: 'ok' } });

  const viaRest = await status(server.baseUrl);
  assert.equal(viaRest.ready, false);
  assert.equal(viaRest.database, 'unavailable');

  await server.stop();
  for (const text of [readyText, JSON.stringify(viaRest)]) {
    assert.ok(!/ECONNREFUSED|127\.0\.0\.1:1\b|postgres:|stack|at /.test(text), `diagnostics in response: ${text}`);
  }
  assert.ok(!server.output().includes(SECRET_SENTINEL), 'the database password must never be logged');
  assert.match(server.output(), /"event":"readiness.database_unavailable"/);
});

test('an unusable media directory makes the server not ready', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const server = await startServer({ ...appEnv(db), MEDIA_ROOT: '/proc/model-me-cannot-exist' });
  const ready = await fetch(`${server.baseUrl}/readyz`);
  assert.equal(ready.status, 503);
  assert.deepEqual(((await ready.json()) as { checks: unknown }).checks, { database: 'ok', schema: 'current', media: 'unavailable' });
  await server.stop();
});

test('SIGTERM and SIGINT shut down gracefully with exit code 0', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    const server = await startServer({ ...appEnv(db) });
    // Hold a keep-alive connection open; shutdown must not wait for idle sockets.
    const idle = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
    await new Promise((resolve) => idle.once('connect', resolve));
    assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);
    const started = Date.now();
    assert.equal(await server.stop(signal), 0, signal);
    assert.ok(Date.now() - started < 5_000, 'shutdown must be prompt');
    idle.destroy();
    assert.match(server.output(), /"event":"server.stopping"/);
    assert.match(server.output(), /"event":"server.stopped"/);
    assert.equal((await db.query("SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'model-me-core'"))[0]?.n, 0, 'pool must be drained');
  }
});

test('missing configuration stops startup and names only the settings', async () => {
  const server = await startServer({});
  assert.equal(await server.exited, 1);
  assert.match(server.output(), /"event":"server.config_invalid"/);
  assert.match(server.output(), /APP_DATABASE_URL or DB_HOST, DB_NAME, DB_APP_PASSWORD_FILE/);
  assert.match(server.output(), /AUTH_SECRET or AUTH_SECRET_FILE/);
});

test('cloud edition refuses to start while a setting is missing, and with a live key nobody approved', async () => {
  const incomplete = await startServer({ ...appEnv(db), MODEL_ME_EDITION: 'cloud' });
  assert.equal(await incomplete.exited, 1);
  assert.match(incomplete.output(), /STRIPE_SECRET_KEY or STRIPE_SECRET_KEY_FILE/);

  const live = await startServer({ ...appEnv(db), MODEL_ME_EDITION: 'cloud', STRIPE_SECRET_KEY: 'sk_live_placeholder0000' });
  assert.equal(await live.exited, 1);
  assert.match(live.output(), /STRIPE_LIVE_PAYMENTS/);
  assert.doesNotMatch(live.output(), /sk_live/);
});

test('the server listens on loopback unless told otherwise', async () => {
  const server = await startServer({ ...appEnv(db) });
  assert.match(server.output(), /"event":"server.listening","host":"127\.0\.0\.1"/);
  await server.stop();
});

test('a request in flight at SIGTERM is answered in full; readyz and service_status both report not ready; exit code 0', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const server = await startServer({ ...appEnv(db) });
  assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);
  assert.equal((await status(server.baseUrl)).ready, true);

  const socket = net.connect(Number(new URL(server.baseUrl).port), '127.0.0.1');
  await new Promise((resolve) => socket.once('connect', resolve));
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  const closed = new Promise<void>((resolve) => socket.once('close', () => { resolve(); }));
  // The request is in flight: headers and half of a two-byte body have arrived.
  socket.write('POST /v1/ops/service_status HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{');
  await new Promise((resolve) => setTimeout(resolve, 150));

  const started = Date.now();
  const exited = server.stop('SIGTERM');
  while (!server.output().includes('"event":"server.stopping"')) await new Promise((resolve) => setTimeout(resolve, 10));
  // Finish the request during the drain, and pipeline a readiness probe behind it.
  socket.write('}GET /readyz HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n');
  await closed;
  assert.equal(await exited, 0);
  assert.ok(Date.now() - started < 5_000, 'the drain ends when the last response is written, not at the grace deadline');

  const text = Buffer.concat(chunks).toString('utf8');
  const [first = '', second = ''] = text.split(/(?=HTTP\/1\.1 503)/);
  assert.match(first, /^HTTP\/1\.1 200 OK/);
  const statusBody = JSON.parse(first.slice(first.indexOf('\r\n\r\n') + 4)) as { result: Record<string, unknown> };
  assert.equal(statusBody.result.ready, false, 'service_status must not claim readiness while draining');
  assert.match(second, /^HTTP\/1\.1 503/);
  assert.match(second, /connection: close/i);
  const readyBody = JSON.parse(second.slice(second.indexOf('\r\n\r\n') + 4)) as { status: string; checks: Record<string, unknown> };
  assert.equal(readyBody.status, 'not_ready');
  assert.deepEqual(
    { database: statusBody.result.database, schema: statusBody.result.schema, media: statusBody.result.media },
    readyBody.checks,
    'both views of readiness agree',
  );
  assert.doesNotMatch(server.output(), /grace_period_elapsed|process\.fatal/);
});

test('a media root that is a file, not a directory, makes the server not ready', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const file = join(mediaRoot, 'a-file');
  await writeFile(file, 'x');
  const server = await startServer({ ...appEnv(db), MEDIA_ROOT: file });
  const ready = await fetch(`${server.baseUrl}/readyz`);
  assert.equal(ready.status, 503);
  assert.deepEqual(((await ready.json()) as { checks: unknown }).checks, { database: 'ok', schema: 'current', media: 'unavailable' });
  await server.stop();
});

test('a pooled connection killed by the database is logged by SQLSTATE only and the server recovers', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const server = await startServer({ ...appEnv(db) });
  assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200);
  await db.query("SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = 'model-me-core' AND datname = current_database()");
  await new Promise((resolve) => setTimeout(resolve, 1_200));
  assert.equal((await fetch(`${server.baseUrl}/readyz`)).status, 200, 'a new connection is opened');
  assert.equal(await server.stop(), 0);
  assert.match(server.output(), /"event":"db.idle_client_error","sqlState":"57P01"/);
  assert.doesNotMatch(server.output(), /terminating connection|administrator command|process\.fatal/);
});

// ── Behind a reverse proxy: ALLOWED_HOSTS names the public host and excludes loopback ──────
const PROXY_HOSTS = 'models.example.test,alt.example.test';

test('with the default hosts the container health probe succeeds', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const server = await startServer({ ...appEnv(db) });
  const port = new URL(server.baseUrl).port;
  assert.equal(await runHealthcheck({ PORT: port }), 0);
  await server.stop();
});

test('with custom hosts that exclude loopback the health probe still succeeds, and the allowlist is not weakened', async () => {
  await migrate({ connectionString: db.connectionString }, await loadMigrations());
  const env = { ...appEnv(db), HOST: '0.0.0.0', ALLOWED_HOSTS: PROXY_HOSTS, PUBLIC_URL: 'https://models.example.test' };
  const server = await startServer(env, 'models.example.test');
  const port = Number(new URL(server.baseUrl).port);

  // The probe the container runs, as its own process with the container's environment.
  const probe = spawn(process.execPath, ['src/cli/healthcheck.ts'], { env: { PATH: process.env.PATH ?? '', ...env, PORT: String(port), MEDIA_ROOT: mediaRoot }, stdio: ['ignore', 'pipe', 'pipe'] });
  let printed = '';
  probe.stdout.on('data', (chunk: Buffer) => (printed += chunk.toString()));
  probe.stderr.on('data', (chunk: Buffer) => (printed += chunk.toString()));
  assert.equal(await new Promise((resolve) => probe.once('exit', resolve)), 0);
  assert.equal(printed, '');

  // What the old probe did: loopback with a loopback Host. It is refused, as it should be.
  for (const host of [`127.0.0.1:${port}`, 'localhost', '[::1]', 'evil.example.test']) {
    const refused = await rawRequest(port, { path: '/readyz', headers: { host } });
    assert.equal(refused.status, 403, host);
    assert.equal((JSON.parse(refused.body) as { error: { code: string } }).error.code, 'host_not_allowed');
    assert.equal((await rawRequest(port, { path: '/healthz', headers: { host } })).status, 403, `healthz as ${host}`);
  }
  // Every configured host is served, with or without a port.
  for (const host of ['models.example.test', 'alt.example.test', 'alt.example.test:443', 'MODELS.example.test']) {
    assert.equal((await rawRequest(port, { path: '/readyz', headers: { host } })).status, 200, host);
  }
  // Origin protection is unchanged: the default origins are the allowed hosts.
  const origin = (value: string) => rawRequest(port, { path: '/healthz', headers: { host: 'models.example.test', origin: value } });
  assert.equal((await origin('https://models.example.test')).status, 200);
  assert.equal((await origin('https://evil.example.test')).status, 403);
  assert.equal((await origin(`http://127.0.0.1:${port}`)).status, 403);
  await server.stop();
});

test('the health probe reports failure when the service is not ready, unreachable or misconfigured', async () => {
  const server = await startServer({ ...appEnv(db) }); // not migrated: not ready
  const port = new URL(server.baseUrl).port;
  assert.equal(await runHealthcheck({ PORT: port }), 1);
  await server.stop();
  assert.equal(await runHealthcheck({ PORT: port }), 1, 'nothing is listening');
  assert.equal(await runHealthcheck({ PORT: 'not-a-port' }), 1, 'invalid configuration');
  assert.equal(await runHealthcheck({ PORT: port, HOST: '0.0.0.0' }), 1, 'no allowed host to probe as');
});

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type pg from 'pg';
import { ConfigError, loadConfig, loadErrorReporting } from '../../src/config/index.ts';
import type { SentrySettings } from '../../src/config/monitoring.ts';
import { ClassifiedError } from '../../src/diagnostics.ts';
import { createApp } from '../../src/http/app.ts';
import { issuedRequestIds } from '../../src/http/context.ts';
import { createLogger } from '../../src/logger.ts';
import { createFileRoutes } from '../../src/media/routes.ts';
import type { MediaStore } from '../../src/media/store.ts';
import { createErrorReporter, ownFrames, reportOf } from '../../src/monitoring/errors.ts';
import { createOutbox } from '../../src/monitoring/outbox.ts';
import type { DeliveryFailure } from '../../src/monitoring/outbox.ts';
import { ageBand, createUsage, noUsage, sizeBand } from '../../src/monitoring/usage.ts';
import { createRegistry } from '../../src/ops/registry.ts';
import { startRuntime } from '../../src/runtime.ts';
import { startRecorder } from '../support/recorder.ts';

const BASE = { APP_DATABASE_URL: 'postgres://model_me_app:x@127.0.0.1:9/x', AUTH_SECRET: 'x'.repeat(32) };
const SETTINGS: SentrySettings = { url: 'http://127.0.0.1:9/api/1/envelope/', publicKey: 'placeholder', environment: 'production', release: undefined };

test('monitoring is off unless configured, and empty settings are not settings', () => {
  assert.deepEqual(loadConfig(BASE).monitoring, {});
  assert.deepEqual(loadConfig({ ...BASE, SENTRY_DSN: '', SENTRY_ENVIRONMENT: '', SENTRY_RELEASE: '', POSTHOG_KEY: ' ', POSTHOG_HOST: '' }).monitoring, {});
});

test('the settings become the two addresses, with PostHog’s US address by default', () => {
  const { monitoring } = loadConfig({ ...BASE, SENTRY_DSN: 'https://abc123@o1.ingest.us.sentry.io/42', SENTRY_RELEASE: 'core@1.2.3', POSTHOG_KEY: 'phc_placeholder' });
  assert.deepEqual(monitoring, {
    sentry: { url: 'https://o1.ingest.us.sentry.io/api/42/envelope/', publicKey: 'abc123', environment: 'production', release: 'core@1.2.3' },
    posthog: { url: 'https://us.i.posthog.com/batch/', key: 'phc_placeholder' },
  });
  assert.equal(loadConfig({ ...BASE, SENTRY_DSN: 'https://k@errors.example.com/some/path/7' }).monitoring.sentry?.url, 'https://errors.example.com/some/path/api/7/envelope/');
  assert.equal(loadConfig({ ...BASE, POSTHOG_KEY: 'phc_placeholder', POSTHOG_HOST: 'https://eu.i.posthog.com/' }).monitoring.posthog?.url, 'https://eu.i.posthog.com/batch/');
});

test('a malformed setting refuses to start and is named, never shown', () => {
  const bad: Record<string, string[]> = {
    SENTRY_DSN: ['sentinel', 'https://o1.ingest.sentry.io/42', 'https://sentinel@o1.ingest.sentry.io', 'https://sentinel@o1.ingest.sentry.io/project', 'http://sentinel@o1.ingest.sentry.io/42', 'https://sentinel@o1.ingest.sentry.io/42?x=1'],
    SENTRY_ENVIRONMENT: ['sentinel one', 'a/b', 'None', 'x'.repeat(65)],
    SENTRY_RELEASE: ['sentinel one', '../x'],
    POSTHOG_KEY: ['sentinel', 'phx_sentinelsentinel', 'phc_ sentinel'],
    POSTHOG_HOST: ['sentinel', 'http://sentinel.example', 'https://sentinel.example/path', 'https://u:sentinel@x.example', 'https://sentinel@x.example'],
  };
  for (const [name, values] of Object.entries(bad)) {
    for (const value of values) {
      assert.throws(
        () => loadConfig({ ...BASE, [name]: value }),
        (error: unknown) => {
          assert.ok(error instanceof ConfigError, value);
          assert.deepEqual(error.problems, [name], value);
          assert.ok(!`${error.message}${String(error.stack)}`.includes('sentinel'), value);
          return true;
        },
        `${name}=${value}`,
      );
    }
  }
  assert.equal(loadErrorReporting({ SENTRY_DSN: 'sentinel' }), undefined);
  assert.ok(loadErrorReporting({ SENTRY_DSN: 'https://abc@o1.ingest.sentry.io/42' }), 'known even when everything else is missing, so a failed start can be reported');
});

test('a report holds only the listed fields, and nothing a thrown error says', () => {
  const secret = 'Mina sentinel\n    at sentinel (/home/sentinel/src/x.ts:1:1)\n    at mmk_sentinel (file:///srv/mina.ts:2:2)';
  const cause = Object.assign(new Error(secret, { cause: new Error('sentinel cause') }), { detail: 'sentinel', query: 'select sentinel' });
  issuedRequestIds.add('0b8f9c1e-52a1-4d1f-9d57-0c1b6a4f8a11');
  const report = reportOf({ event: 'operation.internal_error', fields: { requestId: '0b8f9c1e-52a1-4d1f-9d57-0c1b6a4f8a11', operation: 'library_search', transport: 'rest', reason: 'unclassified', hint: 'sentinel' }, cause }, SETTINGS);
  issuedRequestIds.clear();
  assert.ok(!/sentinel|mina|mmk_/i.test(JSON.stringify(report)), JSON.stringify(report));
  assert.deepEqual(Object.keys(report).sort(), ['environment', 'event_id', 'exception', 'fingerprint', 'level', 'platform', 'release', 'sdk', 'tags', 'timestamp']);
  assert.deepEqual(report.fingerprint, ['operation.internal_error', 'unclassified']);
  assert.deepEqual(Object.keys(report.tags as object).sort(), ['operation', 'reason', 'request_id', 'version']);
  assert.match(String(report.release), /^model-me-core@\d/);
  assert.equal(JSON.stringify(report.sdk).includes('"infer_ip":"never"'), true);

  const bySqlState = reportOf({ event: 'files.upload_failed', fields: { sqlState: '57014' }, cause: undefined }, SETTINGS);
  assert.deepEqual(bySqlState.fingerprint, ['files.upload_failed', '57014']);
});

test('a request ID chosen by the caller is not passed on: it could be a name or even a key', () => {
  for (const requestId of ['Mina.Rooftop', `mmk_${'a'.repeat(43)}`, 'mina-face.jpg', '0b8f9c1e-52a1-4d1f-9d57-0c1b6a4f8a11']) {
    assert.ok(!JSON.stringify(reportOf({ event: 'http.unhandled_error', fields: { requestId, reason: 'unclassified' }, cause: undefined }, SETTINGS)).includes(requestId));
  }
});

test('the stack is reduced to function, file in this repository and line, innermost last', () => {
  let thrown: unknown;
  try {
    // Fails inside src/, called from a test file, so both kinds of frame are present.
    createUsage(null as never, 'secret', () => undefined);
  } catch (error) {
    thrown = error;
  }
  const frames = ownFrames(thrown);
  assert.equal(frames.length, 1, 'the test file and node’s own files are left out');
  assert.deepEqual({ ...frames[0], lineno: 0 }, { filename: 'src/monitoring/usage.ts', function: 'createUsage', lineno: 0, in_app: true });
  assert.ok((frames[0]?.lineno ?? 0) > 0);
  assert.deepEqual(ownFrames('text'), []);
  assert.deepEqual(ownFrames(new ClassifiedError('storage_refused')), [], 'made here, in a test file');
  const silent = new Error('');
  silent.stack = `Error\n    at run (file://${process.cwd()}/src/server.ts:3:1)`;
  assert.equal(ownFrames(silent).length, 1, 'an error without a message still has a place');
  const changed = new Error('one');
  changed.message = 'two';
  assert.deepEqual(ownFrames(changed), [], 'without knowing where the message ends, nothing is read');
});

test('bands', () => {
  assert.deepEqual([0, 1024 ** 2, 10 * 1024 ** 2, 100 * 1024 ** 2, 1024 ** 3].map(sizeBand), ['under_1_mb', 'under_10_mb', 'under_100_mb', 'under_1_gb', 'over_1_gb']);
  assert.deepEqual([0, 3_600, 86_400, 7 * 86_400].map(ageBand), ['under_1_hour', 'under_1_day', 'under_7_days', 'older']);
});

test('identifiers are stable, differ by kind and secret, and never contain the id', async () => {
  const recorder = await startRecorder();
  const settings = { url: `${recorder.env.POSTHOG_HOST}/batch/`, key: 'phc_placeholder' };
  const who = { workspaceId: 'wsp_same', agentId: 'wsp_same' };
  for (const secret of ['a'.repeat(32), 'a'.repeat(32), 'b'.repeat(32)]) {
    const usage = createUsage(settings, secret, () => undefined);
    usage.record('agent_created', who, {});
    await usage.close(2_000);
  }
  const [first, again, other] = recorder.events();
  assert.ok(first && again && other);
  assert.equal(first.distinct_id, again.distinct_id);
  assert.notEqual(first.distinct_id, other.distinct_id);
  assert.notEqual(first.distinct_id, first.properties.agent);
  assert.match(first.distinct_id, /^[0-9a-f]{32}$/);
  assert.ok(!recorder.requests.some((item) => item.body.includes('wsp_')));
  await recorder.close();
});

const outboxTo = (url: string, failures: DeliveryFailure[], limit = 10) =>
  createOutbox<string>({ url, headers: {}, encode: (items) => JSON.stringify(items), limit, batch: 2, delayMs: 60_000, onFailure: (failure) => failures.push(failure) });

test('the queue is bounded, drops when full, and failures are noted once an hour at most', async () => {
  const recorder = await startRecorder('stall');
  const failures: DeliveryFailure[] = [];
  const outbox = outboxTo(recorder.env.POSTHOG_HOST, failures);
  const started = performance.now();
  for (let index = 0; index < 5_000; index += 1) outbox.add('x');
  assert.ok(performance.now() - started < 500, 'adding never waits');
  assert.deepEqual(failures, [{ reason: 'queue_full' }]);
  const closing = performance.now();
  await outbox.close(300);
  assert.ok(performance.now() - closing < 1_000, 'closing keeps to its limit while the provider stalls');
  assert.equal(failures.length, 1);
  outbox.add('late');
  await recorder.close();
});

test('a provider that refuses, stalls or is unreachable is noted in fixed words, without its address', async () => {
  const refusing = await startRecorder('refuse');
  const stalling = await startRecorder('stall');
  const gone = await startRecorder();
  await gone.close();
  const seen: DeliveryFailure[] = [];
  for (const { env } of [refusing, stalling, gone]) {
    const outbox = outboxTo(env.POSTHOG_HOST, seen);
    outbox.add('one');
    await outbox.close(300);
  }
  assert.deepEqual(seen, [{ reason: 'refused', status: 503 }, { reason: 'timeout' }, { reason: 'ECONNREFUSED' }]);
  await refusing.close();
  await stalling.close();
});

function runServer(env: Record<string, string>): Promise<{ code: number | null; out: string; ms: number }> {
  return new Promise((resolve) => {
    const started = performance.now();
    const child = spawn(process.execPath, ['src/server.ts'], { env: { PATH: process.env.PATH ?? '', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.on('close', (code) => { resolve({ code, out, ms: performance.now() - started }); });
  });
}

test('a failed start is reported, also when another setting is what is wrong, and never hangs on the provider', { timeout: 30_000 }, async () => {
  const recorder = await startRecorder();
  const invalid = await runServer({ ...recorder.env, AUTH_SECRET: 'short-sentinel' });
  assert.equal(invalid.code, 1);
  const busy = await runServer({ ...BASE, ...recorder.env, MEDIA_ROOT: '/nonexistent/sentinel', PORT: new URL(recorder.env.POSTHOG_HOST).port });
  assert.equal(busy.code, 1);
  const reports = recorder.reports();
  assert.deepEqual(reports.map((report) => report.fingerprint), [['server.config_invalid', 'invalid_configuration'], ['server.start_failed', 'EADDRINUSE']]);
  assert.ok(!recorder.requests.some((item) => /sentinel|model_me_app/.test(item.body)));
  await recorder.close();

  const stalling = await startRecorder('stall');
  const stalled = await runServer({ SENTRY_DSN: stalling.env.SENTRY_DSN });
  assert.equal(stalled.code, 1);
  assert.ok(stalled.ms < 5_000, `${stalled.ms} ms`);
  await stalling.close();
});

const CRASH = `
    import { loadErrorReporting } from './src/config/index.ts';
    import { installFatalHandlers } from './src/fatal.ts';
    import { createLogger } from './src/logger.ts';
    import { createErrorReporter } from './src/monitoring/errors.ts';
    const reporter = createErrorReporter(loadErrorReporting(process.env), () => {});
    installFatalHandlers(createLogger('info', undefined, reporter.report), () => reporter.close(2000));
    setTimeout(() => { throw new Error('sentinel'); }, 1);
    setInterval(() => {}, 1000);`;

test('a crash is reported before the process ends with status 1', { timeout: 30_000 }, async () => {
  const recorder = await startRecorder();
  const child = spawn(process.execPath, ['--input-type=module', '-e', CRASH], { env: { PATH: process.env.PATH ?? '', ...recorder.env } });
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 1);
  const [report] = recorder.reports();
  assert.deepEqual([report?.level, report?.fingerprint], ['fatal', ['process.fatal', 'unclassified']]);
  assert.ok(!recorder.requests.some((item) => item.body.includes('sentinel')));
  await recorder.close();
});

/** A port nothing listens on. */
async function freePort(): Promise<string> {
  const probe = await startRecorder();
  await probe.close();
  return new URL(probe.env.POSTHOG_HOST).port;
}

test('a receiver that answers with a change of protocol settles as a failure and holds up neither a crash nor a shutdown', { timeout: 30_000 }, async () => {
  const receiver = await startRecorder('switch');
  const seen: DeliveryFailure[] = [];
  const outbox = outboxTo(receiver.env.POSTHOG_HOST, seen);
  outbox.add('one');
  const closing = performance.now();
  await outbox.close(2_000);
  assert.ok(performance.now() - closing < 1_000, 'the delivery has ended, so there is nothing to wait for');
  assert.deepEqual(seen, [{ reason: 'connection_terminated' }]);

  const env = { PATH: process.env.PATH ?? '', ...receiver.env };
  const ended = async (args: string[], extra: Record<string, string>, stopOn?: string) => {
    const child = spawn(process.execPath, args, { env: { ...env, ...extra } });
    let since = performance.now();
    let out = '';
    child.stdout.on('data', (chunk: Buffer) => {
      out += chunk.toString();
      if (stopOn === undefined || !out.includes(stopOn) || child.killed) return;
      since = performance.now();
      child.kill('SIGTERM');
    });
    const giveUp = setTimeout(() => child.kill('SIGKILL'), 8_000);
    const code = await new Promise((resolve) => child.on('close', resolve));
    clearTimeout(giveUp);
    return { code, ms: performance.now() - since, out };
  };
  const media = await mkdtemp(join(tmpdir(), 'model-me-media-'));
  const [crash, shutdown] = await Promise.all([
    ended(['--input-type=module', '-e', CRASH], {}),
    // The sweep at the start fails, because nothing listens on the database's port: that is the report under way.
    ended(['src/server.ts'], { ...BASE, MEDIA_ROOT: join(media, 'media'), PORT: await freePort() }, 'files.sweep_failed'),
  ]);
  assert.equal(crash.code, 1);
  assert.ok(crash.ms < 5_000, `${crash.ms} ms`);
  assert.equal(shutdown.code, 0, shutdown.out);
  assert.match(shutdown.out, /server\.stopped/);
  assert.ok(shutdown.ms < 5_000, `${shutdown.ms} ms`);
  assert.ok(receiver.requests.length >= 3, 'each of them had a delivery under way');
  await rm(media, { recursive: true, force: true });
  await receiver.close();
});

test('closing keeps to its limit even when a delivery never settles', async () => {
  const receiver = await startRecorder('stall');
  // The worst case: the signal that ends a delivery never reaches it.
  const any = AbortSignal.any.bind(AbortSignal);
  AbortSignal.any = () => new AbortController().signal;
  try {
    const outbox = outboxTo(receiver.env.POSTHOG_HOST, []);
    outbox.add('one');
    const closing = performance.now();
    await outbox.close(300);
    assert.ok(performance.now() - closing < 1_000);
  } finally {
    AbortSignal.any = any;
    await receiver.close();
  }
});

test('with the database out of reach, REST, upload and MCP calls give one report a minute, and another fault its own at once', { timeout: 30_000 }, async () => {
  const recorder = await startRecorder();
  const media = await mkdtemp(join(tmpdir(), 'model-me-media-'));
  const config = loadConfig({ ...BASE, ...recorder.env, MEDIA_ROOT: join(media, 'media'), PORT: await freePort() });
  assert.ok(config.monitoring.sentry);
  const logs: string[] = [];
  const reporter = createErrorReporter(config.monitoring.sentry, () => undefined);
  const runtime = await startRuntime(config, createLogger('info', (line) => logs.push(line), reporter.report), reporter);
  const base = `http://127.0.0.1:${runtime.port}`;
  const headers = { authorization: `Bearer mmk_${'a'.repeat(43)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' };
  const call = async (path: string, body: string, extra: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { ...headers, ...extra }, body });
    await response.arrayBuffer();
    return response.status;
  };
  const statuses: number[] = [];
  for (let round = 0; round < 3; round += 1) {
    statuses.push(await call('/v1/ops/library_search', '{}'));
    statuses.push(await call('/v1/ops/upload_prepare', '{}'));
    statuses.push(await call('/mcp', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' })));
  }
  assert.deepEqual(statuses, Array(9).fill(503));
  assert.equal(await call('/v1/account/setup', JSON.stringify({ setupCode: 'ABCDE-FGHJK-MNPQR-STVWX', email: 'canary@example.test', password: 'four plain canary words' }), { origin: base }), 503);
  await fetch(`${base}/readyz`);
  await runtime.stop();

  const lines = logs.map((line) => JSON.parse(line) as { level: string; event: string });
  assert.equal(lines.filter((line) => line.event === 'auth.database_unavailable' && line.level === 'error').length, 9, 'the log still has every one');
  assert.ok(lines.some((line) => line.event === 'readiness.database_unavailable' && line.level === 'warn'));
  assert.deepEqual(recorder.reports().map((report) => report.fingerprint).sort(), [['auth.database_unavailable', 'ECONNREFUSED'], ['files.sweep_failed', 'ECONNREFUSED'], ['http.service_unavailable', 'ECONNREFUSED']]);
  await rm(media, { recursive: true, force: true });
  await recorder.close();
});

test('the limit is one minute for the same event and reason', async () => {
  const recorder = await startRecorder();
  let now = 0;
  const reporter = createErrorReporter({ ...SETTINGS, url: `${recorder.env.POSTHOG_HOST}/api/42/envelope/` }, () => undefined, () => now);
  const fail = (event: string, reason: string) => { reporter.report({ event, fields: { reason }, cause: undefined }); };
  fail('auth.database_unavailable', 'ECONNREFUSED');
  now = 59_999;
  fail('auth.database_unavailable', 'ECONNREFUSED');
  fail('auth.database_unavailable', 'connect_timeout');
  fail('files.sweep_failed', 'ECONNREFUSED');
  now = 60_000;
  fail('auth.database_unavailable', 'ECONNREFUSED');
  await reporter.close(2_000);
  assert.deepEqual(recorder.reports().map((report) => (report.fingerprint as string[]).join(' ')), ['auth.database_unavailable ECONNREFUSED', 'auth.database_unavailable connect_timeout', 'files.sweep_failed ECONNREFUSED', 'auth.database_unavailable ECONNREFUSED']);
  await recorder.close();
});

/** The app with only what a download needs: one saved file, and a store that gives `body` for it. */
async function downloadFrom(body: () => Readable) {
  const row = { id: 'mh_x', media_type: 'image', format: 'jpeg', size_bytes: '1000000', sha256: 'a'.repeat(64), own: true, age_seconds: 1, unsafe: false };
  const pool = { options: {}, connect: () => Promise.resolve({ query: () => Promise.resolve({ rows: [row], rowCount: 1 }), release: () => undefined, on: () => undefined, off: () => undefined, removeListener: () => undefined }) } as unknown as pg.Pool;
  const records: { event: string; requestId: unknown; issued: boolean }[] = [];
  const logger = createLogger('info', () => undefined, ({ event, fields }) => records.push({ event, requestId: fields.requestId, issued: issuedRequestIds.has(String(fields.requestId)) }));
  const { app, close } = createApp({
    http: { ...loadConfig(BASE).http, allowedHosts: ['127.0.0.1'] },
    version: '0',
    registry: createRegistry([]),
    authenticator: { authenticate: () => Promise.resolve({ id: 'agt_x', workspaceId: 'wsp_x', scopes: ['library:read'] }) },
    logger,
    readiness: () => Promise.reject(new Error('unused')),
    contract: {},
    files: (authenticate) => createFileRoutes({ pool, store: { read: () => Promise.resolve(body()) } as unknown as MediaStore, logger, usage: noUsage, admitted: () => false, pictures: { soon: () => undefined }, removeFiles: () => undefined, browserOrigins: [], maxUploadBytes: 1, abandonAfterMs: 1, idleTimeoutMs: 1_000, active: new Set() }, authenticate),
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const { port } = server.address() as { port: number };
  return {
    records,
    url: `http://127.0.0.1:${port}/v1/files/references/ref_${'0'.repeat(26)}`,
    close: async () => {
      await close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test('a download cut short by the storage is an error with the request ID we made; one the caller left, or named, is not', { timeout: 30_000 }, async () => {
  const failing = () => {
    let sent = false;
    return new Readable({
      read() {
        if (!sent) this.push(Buffer.alloc(1_000));
        else setTimeout(() => this.destroy(Object.assign(new Error('sentinel'), { code: 'ECONNRESET' })), 20);
        sent = true;
      },
    });
  };
  const broken = await downloadFrom(failing);
  await assert.rejects(fetch(broken.url).then((response) => response.arrayBuffer()));
  const chosen = '0b8f9c1e-52a1-4d1f-9d57-0c1b6a4f8a11';
  await assert.rejects(fetch(broken.url, { headers: { 'x-request-id': chosen } }).then((response) => response.arrayBuffer()));
  await broken.close();
  assert.deepEqual(broken.records.map(({ event, issued }) => [event, issued]), [['files.download_interrupted', true], ['files.download_interrupted', false]]);
  assert.equal(broken.records[1]?.requestId, chosen, 'the log line keeps it');
  assert.equal(issuedRequestIds.size, 0, 'nothing is kept once a request has ended');

  let gone: Readable | undefined;
  const endless = await downloadFrom(() => (gone = new Readable({ read() { this.push(Buffer.alloc(1_000)); } })));
  const leaving = new AbortController();
  const response = await fetch(endless.url, { signal: leaving.signal });
  await response.body?.getReader().read();
  leaving.abort();
  while (!gone?.destroyed) await new Promise((resolve) => setTimeout(resolve, 5));
  await new Promise((resolve) => setTimeout(resolve, 50));
  await endless.close();
  assert.deepEqual(endless.records, [], 'a caller who leaves is no fault');
});

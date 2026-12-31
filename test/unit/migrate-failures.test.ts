import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, test } from 'node:test';
import { runMigrateCommand } from '../../src/cli/migrate-command.ts';
import { createLogger } from '../../src/logger.ts';
import { startFakePostgres } from '../support/fake-postgres.ts';
import type { FakeMode, FakePostgres } from '../support/fake-postgres.ts';

/**
 * The real migrate command and the real `pg` driver against a server that stalls, drops or
 * fails on demand. Each case must end with exit code 1, a fixed diagnostic, no open
 * connection and no wait beyond the configured limits.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let fake: FakePostgres;

beforeEach(async () => {
  fake = await startFakePostgres('empty');
});
afterEach(async () => {
  await fake.close();
});

async function run(command: 'up' | 'status', mode: FakeMode, env: Record<string, string> = {}) {
  fake.mode = mode;
  const lines: string[] = [];
  const started = Date.now();
  const exitCode = await runMigrateCommand(command, { DATABASE_URL: fake.url, ...env }, { logger: createLogger('info', (line) => lines.push(line)) });
  const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { exitCode, ms: Date.now() - started, output: lines.join(''), failed: events.find((event) => event.event === 'migrate.failed') ?? {} };
}

function assertSafe(output: string): void {
  assert.ok(!/sentinel|127\.0\.0\.1|fake_user|fake_db|terminated unexpectedly|timeout expired|\bat \S+ \(/.test(output), output);
  // The reported SQLSTATE is five digits as well, and the random port can be the same number.
  assert.ok(!output.replaceAll(/"sqlState":"[0-9A-Z]{5}"/g, '').includes(String(fake.port)), output);
}

for (const command of ['up', 'status'] as const) {
  test(`migrate ${command} obeys the configured connect timeout`, { timeout: 10_000 }, async () => {
    const result = await run(command, 'stall-connect', { DB_CONNECTION_TIMEOUT_MS: '300' });
    assert.equal(result.exitCode, 1);
    assert.ok(result.ms >= 250 && result.ms < 2_000, `took ${result.ms} ms`);
    assert.deepEqual({ code: result.failed.code, reason: result.failed.reason }, { code: 'database_unavailable', reason: 'connect_timeout' });
    assertSafe(result.output);
    await sleep(50);
    assert.equal(fake.open(), 0);
  });

  test(`migrate ${command} gives up on a statement that never returns, and closes its connection`, { timeout: 10_000 }, async () => {
    const result = await run(command, 'stall-query', { DB_STATEMENT_TIMEOUT_MS: '300', MIGRATION_STATEMENT_TIMEOUT_MS: '1000' });
    assert.equal(result.exitCode, 1);
    assert.ok(result.ms < 4_000, `took ${result.ms} ms`);
    assert.deepEqual({ code: result.failed.code, reason: result.failed.reason }, { code: 'database_unavailable', reason: 'query_timeout' });
    assertSafe(result.output);
    await sleep(50);
    assert.equal(fake.open(), 0, 'the stalled connection must be closed, not left for the process to hang on');
  });

  test(`migrate ${command} survives the connection being dropped mid-query`, { timeout: 10_000 }, async () => {
    const result = await run(command, 'drop-on-query');
    assert.equal(result.exitCode, 1);
    assert.deepEqual({ code: result.failed.code, reason: result.failed.reason }, { code: 'database_unavailable', reason: 'connection_terminated' });
    assertSafe(result.output);
    assert.equal(fake.open(), 0);
  });

  test(`migrate ${command} reports a server error by SQLSTATE only`, { timeout: 10_000 }, async () => {
    fake.sqlState = '42501';
    fake.errorText = 'permission denied for schema private_schema_sentinel';
    const result = await run(command, 'error-on-query');
    assert.equal(result.exitCode, 1);
    assert.deepEqual({ code: result.failed.code, sqlState: result.failed.sqlState }, { code: 'database_unavailable', sqlState: '42501' });
    assertSafe(result.output);
    await sleep(50);
    assert.equal(fake.open(), 0);
  });
}

test('the migrate process itself exits 1 instead of hanging on a stalled database', { timeout: 15_000 }, async () => {
  fake.mode = 'stall-query';
  const child = spawn(process.execPath, ['src/cli/migrate.ts', 'up'], {
    env: { PATH: process.env.PATH ?? '', DATABASE_URL: fake.url, MIGRATION_STATEMENT_TIMEOUT_MS: '1000', DB_STATEMENT_TIMEOUT_MS: '300' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
  child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
  const started = Date.now();
  const code = await new Promise<number | null>((resolve) => child.once('exit', resolve));
  assert.equal(code, 1);
  assert.ok(Date.now() - started < 8_000);
  assert.match(output, /"event":"migrate.failed","code":"database_unavailable"/);
  assertSafe(output);
});

test('the disposable test database is the exact image Compose runs', async () => {
  const compose = await readFile('compose.yaml', 'utf8');
  const script = await readFile('scripts/with-test-postgres.sh', 'utf8');
  const image = /^\s+image: (postgres:\S+)$/m.exec(compose)?.[1];
  assert.match(image ?? '', /^postgres:17\.\d+-bookworm@sha256:[0-9a-f]{64}$/);
  assert.match(script, /compose\.yaml/, 'the script must read the image from compose.yaml, not carry its own copy');
  assert.ok(!/postgres:\d/.test(script), 'no second, drifting version in the script');
});

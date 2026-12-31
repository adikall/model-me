import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { runMigrateCommand } from '../../src/cli/migrate-command.ts';
import { MigrationError } from '../../src/db/migrations.ts';
import type { MigrationSet } from '../../src/db/migrations.ts';
import { createLogger } from '../../src/logger.ts';

// Synthetic private text standing in for what a driver or the filesystem might put in an error.
const SENTINEL = 'PRIVATE-SENTINEL-7f3a';
const PRIVATE_TEXT = `relation "customer_${SENTINEL}" at /srv/private/${SENTINEL}/V0002.sql for postgres://u:${SENTINEL}@10.9.8.7:5432/db`;

const env = { DATABASE_URL: 'postgres://app:pw@127.0.0.1:5432/modelme' };
const empty: MigrationSet = { versioned: [], repeatable: [] };

async function run(command: string, failure: unknown, where: 'load' | 'migrate' | 'status' = 'migrate') {
  const lines: string[] = [];
  const reject = () => Promise.reject(failure as Error);
  const exitCode = await runMigrateCommand(command, env, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: where === 'load' ? reject : () => Promise.resolve(empty),
    migrate: where === 'migrate' ? reject : () => Promise.resolve({ applied: [] }),
    getSchemaStatus: where === 'status' ? reject : () => Promise.resolve('current' as const),
  });
  const output = lines.join('');
  const events = lines.map((line) => JSON.parse(line) as Record<string, unknown>);
  return { exitCode, output, last: events.at(-1) ?? {} };
}

// A genuine driver error object: only those are trusted to carry a SQLSTATE.
const withDriverCause = (code: 'migration_failed' | 'database_unavailable', sqlState: string) =>
  new MigrationError(code, 'V0002__orders', { cause: Object.assign(new pg.DatabaseError(PRIVATE_TEXT, 0, 'error'), { code: sqlState, detail: PRIVATE_TEXT }) });

test('a failed migration is classified and exits 1 without the driver error text', async () => {
  const { exitCode, output, last } = await run('up', withDriverCause('migration_failed', '42P01'));
  assert.equal(exitCode, 1);
  assert.deepEqual(
    { event: last.event, code: last.code, migration: last.migration, sqlState: last.sqlState },
    { event: 'migrate.failed', code: 'migration_failed', migration: 'V0002__orders', sqlState: '42P01' },
  );
  assert.ok(!output.includes(SENTINEL), output);
  assert.ok(!/errorMessage|10\.9\.8\.7|\/srv\//.test(output), output);
});

test('a driver error code that is not a plain SQLSTATE is not logged', async () => {
  const { output, last } = await run('up', withDriverCause('migration_failed', `weird ${SENTINEL}`));
  assert.equal(last.code, 'migration_failed');
  assert.equal(last.sqlState, undefined);
  assert.ok(!output.includes(SENTINEL), output);
});

test('an unreachable database is classified and exits 1 without host, port or message', async () => {
  const { exitCode, output, last } = await run('up', withDriverCause('database_unavailable', 'ECONNREFUSED'));
  assert.equal(exitCode, 1);
  assert.equal(last.code, 'database_unavailable');
  assert.ok(!output.includes(SENTINEL), output);
});

for (const [where, command] of [['migrate', 'up'], ['load', 'up'], ['status', 'status']] as const) {
  test(`an unexpected failure while ${where === 'load' ? 'loading files' : where === 'status' ? 'reading status' : 'migrating'} logs a fixed diagnostic only`, async () => {
    const thrown = Object.assign(new Error(PRIVATE_TEXT), { name: `Custom${SENTINEL}`, code: `E_${SENTINEL}`, path: `/srv/private/${SENTINEL}` });
    const { exitCode, output, last } = await run(command, thrown, where);
    assert.equal(exitCode, 1);
    assert.equal(last.event, 'migrate.failed');
    assert.equal(last.code, where === 'status' ? 'database_unavailable' : 'unexpected');
    assert.ok(!output.includes(SENTINEL), output);
    assert.ok(!/errorMessage|errorName|stack/.test(output), output);
  });
}

test('a thrown non-error value is handled the same way', async () => {
  const { exitCode, output, last } = await run('up', PRIVATE_TEXT);
  assert.equal(exitCode, 1);
  assert.equal(last.code, 'unexpected');
  assert.ok(!output.includes(SENTINEL), output);
});

test('success, usage and configuration outcomes keep their exit codes', async () => {
  assert.equal((await run('up', null, 'status')).exitCode, 0);
  assert.equal((await run('status', null, 'migrate')).exitCode, 0);
  assert.equal((await run('sideways', null, 'status')).exitCode, 2);
  const lines: string[] = [];
  const exitCode = await runMigrateCommand('up', { DATABASE_URL: `nonsense-${SENTINEL}` }, { logger: createLogger('info', (line) => lines.push(line)) });
  assert.equal(exitCode, 1);
  assert.match(lines.join(''), /"event":"migrate.config_invalid".*"problems":\["DATABASE_URL"\]/);
  assert.ok(!lines.join('').includes(SENTINEL));
});

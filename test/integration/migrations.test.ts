import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';
import pg from 'pg';
import { DEFAULT_MIGRATIONS_DIR, getSchemaStatus, loadMigrations, migrate, MigrationError } from '../../src/db/migrations.ts';
import { runMigrateCommand } from '../../src/cli/migrate-command.ts';
import { createLogger } from '../../src/logger.ts';
import { createTestDatabase, SECRET_SENTINEL, UNREACHABLE_DATABASE_URL } from '../support/postgres.ts';
import type { TestDatabase } from '../support/postgres.ts';
import { startPostgresProxy } from '../support/postgres-proxy.ts';

const run = promisify(execFile);
let db: TestDatabase;
let scratch: string;

beforeEach(async () => {
  db = await createTestDatabase();
  scratch = await mkdtemp(join(tmpdir(), 'mm-migrations-'));
  await cp(DEFAULT_MIGRATIONS_DIR, scratch, { recursive: true });
});

afterEach(async () => {
  await db.drop();
  await rm(scratch, { recursive: true, force: true });
});

const connection = () => ({ connectionString: db.connectionString });
const ledger = () =>
  db.query<{ kind: string; name: string; checksum: string }>('SELECT kind, name, checksum FROM model_me_meta.schema_migrations ORDER BY kind, name');

async function codeOf(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof MigrationError, `expected MigrationError, got ${String(error)}`);
    return error.code;
  }
  assert.fail('expected the migration run to be rejected');
}

test('a fresh database is uninitialized, then current after the initial migrations', async () => {
  const set = await loadMigrations();
  assert.ok(set.versioned.length >= 1);
  assert.ok(set.repeatable.length >= 1);
  assert.equal(await getSchemaStatus(connection(), set), 'uninitialized');

  const result = await migrate(connection(), set);
  assert.deepEqual(result.applied, [...set.versioned, ...set.repeatable].map((m) => m.name));
  assert.equal(await getSchemaStatus(connection(), set), 'current');
  assert.equal((await db.query('SELECT instance_id FROM model_me.instance')).length, 1);
});

test('running migrations again applies nothing and changes nothing', async () => {
  const set = await loadMigrations();
  await migrate(connection(), set);
  const before = await db.query('SELECT name, applied_at FROM model_me_meta.schema_migrations ORDER BY name');
  const again = await migrate(connection(), set);
  assert.deepEqual(again.applied, []);
  assert.deepEqual(await db.query('SELECT name, applied_at FROM model_me_meta.schema_migrations ORDER BY name'), before);
});

test('concurrent runs against a fresh database apply each migration exactly once', async () => {
  const set = await loadMigrations();
  const results = await Promise.all(Array.from({ length: 6 }, () => migrate(connection(), set)));
  const applied = results.flatMap((result) => result.applied).sort();
  assert.deepEqual(applied, [...set.versioned, ...set.repeatable].map((m) => m.name).sort());
  assert.equal(results.filter((result) => result.applied.length > 0).length, 1);
  assert.equal((await ledger()).length, set.versioned.length + set.repeatable.length);
  assert.equal((await db.query('SELECT 1 FROM model_me.instance')).length, 1);
});

test('a changed repeatable migration is re-applied; versioned ones are not', async () => {
  await migrate(connection(), await loadMigrations(scratch));
  await writeFile(
    join(scratch, 'repeatable', 'R__zz_probe.sql'),
    "CREATE OR REPLACE FUNCTION model_me.zz_probe() RETURNS text LANGUAGE sql AS $$ SELECT 'one' $$;\n",
  );
  const first = await migrate(connection(), await loadMigrations(scratch));
  assert.deepEqual(first.applied, ['R__zz_probe']);
  assert.deepEqual(await db.query('SELECT model_me.zz_probe() AS v'), [{ v: 'one' }]);

  await writeFile(
    join(scratch, 'repeatable', 'R__zz_probe.sql'),
    "CREATE OR REPLACE FUNCTION model_me.zz_probe() RETURNS text LANGUAGE sql AS $$ SELECT 'two' $$;\n",
  );
  const second = await migrate(connection(), await loadMigrations(scratch));
  assert.deepEqual(second.applied, ['R__zz_probe']);
  assert.deepEqual(await db.query('SELECT model_me.zz_probe() AS v'), [{ v: 'two' }]);
  assert.deepEqual((await migrate(connection(), await loadMigrations(scratch))).applied, []);
});

test('a new versioned migration makes the schema behind until it is applied', async () => {
  await migrate(connection(), await loadMigrations(scratch));
  await writeFile(join(scratch, 'versioned', 'V9001__probe.sql'), 'CREATE TABLE model_me.zz_probe_table (id integer PRIMARY KEY);\n');
  const next = await loadMigrations(scratch);
  assert.equal(await getSchemaStatus(connection(), next), 'behind');
  assert.deepEqual((await migrate(connection(), next)).applied, ['V9001__probe']);
  assert.equal(await getSchemaStatus(connection(), next), 'current');
});

test('an edited, already-applied versioned migration is refused', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__probe.sql'), 'CREATE TABLE model_me.zz_probe_table (id integer PRIMARY KEY);\n');
  await migrate(connection(), await loadMigrations(scratch));
  await writeFile(join(scratch, 'versioned', 'V9001__probe.sql'), 'CREATE TABLE model_me.zz_probe_table (id bigint PRIMARY KEY);\n');
  const tampered = await loadMigrations(scratch);
  assert.equal(await getSchemaStatus(connection(), tampered), 'mismatch');
  assert.equal(await codeOf(migrate(connection(), tampered)), 'checksum_mismatch');
});

test('a database migrated by newer code is refused rather than guessed at', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__probe.sql'), 'CREATE TABLE model_me.zz_probe_table (id integer PRIMARY KEY);\n');
  await migrate(connection(), await loadMigrations(scratch));
  const older = await loadMigrations();
  assert.equal(await getSchemaStatus(connection(), older), 'ahead');
  assert.equal(await codeOf(migrate(connection(), older)), 'database_ahead');
});

test('a failing migration rolls back completely and records nothing', async () => {
  await writeFile(
    join(scratch, 'versioned', 'V9001__broken.sql'),
    'CREATE TABLE model_me.zz_half_done (id integer PRIMARY KEY);\nSELECT 1 / 0;\n',
  );
  assert.equal(await codeOf(migrate(connection(), await loadMigrations(scratch))), 'migration_failed');
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_half_done')::text AS t"), [{ t: null }]);
  assert.ok(!(await ledger()).some((row) => row.name === 'V9001__broken'));
});

test('migration files with duplicate versions or bad names are rejected before touching the database', async () => {
  await writeFile(join(scratch, 'versioned', 'V0001__again.sql'), 'SELECT 1;\n');
  await assert.rejects(loadMigrations(scratch), MigrationError);
  await rm(join(scratch, 'versioned', 'V0001__again.sql'));
  await writeFile(join(scratch, 'versioned', 'whatever.sql'), 'SELECT 1;\n');
  await assert.rejects(loadMigrations(scratch), MigrationError);
});

test('the migrate command applies migrations, reports status and exits zero', async () => {
  const env = { ...process.env, DATABASE_URL: db.connectionString };
  const up = await run(process.execPath, ['src/cli/migrate.ts', 'up'], { env });
  assert.match(up.stdout, /"applied":\["V0001__/);
  const status = await run(process.execPath, ['src/cli/migrate.ts', 'status'], { env });
  assert.match(status.stdout, /"schema":"current"/);
});

test('the migrate command fails without leaking credentials when the database is unreachable', async () => {
  const env = { ...process.env, DATABASE_URL: UNREACHABLE_DATABASE_URL, DB_CONNECTION_TIMEOUT_MS: '500' };
  const failed = await run(process.execPath, ['src/cli/migrate.ts', 'up'], { env }).then(
    () => assert.fail('expected a non-zero exit'),
    (error: unknown) => error as { code: number; stdout: string; stderr: string },
  );
  assert.equal(failed.code, 1);
  assert.match(failed.stdout, /"database_unavailable"/);
  assert.ok(!(failed.stdout + failed.stderr).includes(SECRET_SENTINEL));
  assert.ok(!(failed.stdout + failed.stderr).includes('127.0.0.1:1'));
});

test('a migration that fails inside PostgreSQL is reported by class only, with nothing from the error text', async () => {
  const sentinel = 'PRIVATE-SENTINEL-41c9';
  await writeFile(join(scratch, 'versioned', 'V9001__raises.sql'), `DO $$ BEGIN RAISE EXCEPTION 'row for ${sentinel}' USING DETAIL = '${sentinel}'; END $$;\n`);
  const lines: string[] = [];
  const exitCode = await runMigrateCommand('up', { DATABASE_URL: db.connectionString }, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: () => loadMigrations(scratch),
  });
  assert.equal(exitCode, 1);
  const output = lines.join('');
  assert.match(output, /"event":"migrate.failed","code":"migration_failed","migration":"V9001__raises","sqlState":"P0001"/);
  assert.ok(!output.includes(sentinel), output);
});

test('an older migration appearing after a newer one was applied is refused as out of order', async () => {
  await writeFile(join(scratch, 'versioned', 'V9002__later.sql'), 'CREATE TABLE model_me.zz_later (id integer PRIMARY KEY);\n');
  await migrate(connection(), await loadMigrations(scratch));
  await writeFile(join(scratch, 'versioned', 'V9001__earlier.sql'), 'CREATE TABLE model_me.zz_earlier (id integer PRIMARY KEY);\n');
  const set = await loadMigrations(scratch);
  assert.equal(await getSchemaStatus(connection(), set), 'mismatch');
  assert.equal(await codeOf(migrate(connection(), set)), 'out_of_order');
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_earlier')::text AS t"), [{ t: null }]);
  const lines: string[] = [];
  const exitCode = await runMigrateCommand('up', { DATABASE_URL: db.connectionString }, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: () => Promise.resolve(set),
  });
  assert.equal(exitCode, 1);
  assert.match(lines.join(''), /"event":"migrate.failed","code":"out_of_order","migration":"V9001__earlier"/);
});

const LOCK_KEY = '4914007712301';
const migrators = () => db.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE application_name = 'model-me-core' AND datname = current_database()");
const advisoryLocks = async () => (await db.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'"))[0]?.n;

async function holdLock(): Promise<pg.Client> {
  const holder = new pg.Client({ connectionString: db.connectionString });
  await holder.connect();
  await holder.query('SELECT pg_advisory_lock($1::bigint)', [LOCK_KEY]);
  return holder;
}

test('lock contention: a second runner gives up after the lock wait, leaves nothing behind, and works once the lock is free', async () => {
  const holder = await holdLock();
  try {
    const started = Date.now();
    assert.equal(await codeOf(migrate(connection(), await loadMigrations(), { lockTimeoutMs: 400 })), 'lock_timeout');
    assert.ok(Date.now() - started < 3_000);
    assert.deepEqual(await migrators(), [], 'the waiting connection is closed');
    assert.deepEqual(await db.query("SELECT to_regnamespace('model_me')::text AS s"), [{ s: null }]);
  } finally {
    await holder.end();
  }
  assert.ok((await migrate(connection(), await loadMigrations())).applied.length > 0);
  assert.equal(await advisoryLocks(), 0);
});

test('a connection killed while waiting for the lock is reported, not thrown as an uncaught driver event', async () => {
  const holder = await holdLock();
  try {
    const running = codeOf(migrate(connection(), await loadMigrations(), { lockTimeoutMs: 10_000 }));
    let pids: { pid: number }[] = [];
    while (pids.length === 0) pids = await migrators();
    await new Promise((resolve) => setTimeout(resolve, 150));
    await db.query('SELECT pg_terminate_backend($1)', [pids[0]!.pid]);
    assert.equal(await running, 'database_unavailable');
    assert.deepEqual(await migrators(), []);
  } finally {
    await holder.end();
  }
});

test('a connection killed in the middle of a migration rolls it back and releases the lock', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__slow.sql'), 'CREATE TABLE model_me.zz_slow (id integer PRIMARY KEY);\nSELECT pg_sleep(20);\n');
  const lines: string[] = [];
  const running = runMigrateCommand('up', { DATABASE_URL: db.connectionString }, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: () => loadMigrations(scratch),
  });
  let pids: { pid: number }[] = [];
  while (pids.length === 0) pids = await db.query<{ pid: number }>("SELECT pid FROM pg_stat_activity WHERE application_name = 'model-me-core' AND query LIKE '%pg_sleep%'");
  await db.query('SELECT pg_terminate_backend($1)', [pids[0]!.pid]);
  assert.equal(await running, 1);
  const output = lines.join('');
  assert.match(output, /"event":"migrate.failed","code":"migration_failed","migration":"V9001__slow","sqlState":"57P01"/);
  assert.ok(!/terminating connection|administrator command/.test(output), output);
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_slow')::text AS t"), [{ t: null }]);
  assert.ok(!(await ledger()).some((row) => row.name === 'V9001__slow'));
  assert.equal(await advisoryLocks(), 0);
  assert.deepEqual(await migrators(), []);
});

test('a migration that exceeds the migration statement timeout is cancelled, rolled back and reported', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__slow.sql'), 'CREATE TABLE model_me.zz_slow (id integer PRIMARY KEY);\nSELECT pg_sleep(20);\n');
  const lines: string[] = [];
  const started = Date.now();
  const exitCode = await runMigrateCommand('up', { DATABASE_URL: db.connectionString, MIGRATION_STATEMENT_TIMEOUT_MS: '1000' }, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: () => loadMigrations(scratch),
  });
  assert.equal(exitCode, 1);
  assert.ok(Date.now() - started < 8_000);
  assert.match(lines.join(''), /"event":"migrate.failed","code":"migration_failed","migration":"V9001__slow","sqlState":"57014"/);
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_slow')::text AS t"), [{ t: null }]);
  assert.equal(await advisoryLocks(), 0);
  assert.deepEqual((await ledger()).map((row) => row.name), ['V0001__foundation', 'V0002__access', 'V0003__library', 'V0004__media_cleanup', 'V0005__text_folding', 'V0006__sign_in_methods', 'V0007__agent_sign_in', 'V0008__password_sign_in', 'V0009__file_names', 'V0010__export_addresses', 'V0011__answers_of_a_reference', 'V0012__removal_requests', 'V0013__uploads_of_several_files', 'V0014__main_files', 'V0015__projects', 'V0016__pictures', 'V0018__removal_outbox', 'V0019__open_sign_up', 'V0020__closing', 'V0021__storage_used', 'V0022__billing', 'V0023__plan_endings', 'V0024__after_plan', 'V0025__certain_readings'], 'the migrations before the slow one were kept');
});

test('a migration may run longer than the normal statement timeout plus the client’s grace: the migration limit governs it, and it commits', async () => {
  // 1.6 s is past DB_STATEMENT_TIMEOUT_MS (300) and past that plus the 1 s client-side grace (1300).
  await writeFile(
    join(scratch, 'versioned', 'V9001__slow.sql'),
    "CREATE TABLE model_me.zz_slow (limit_in_force text NOT NULL);\nSELECT pg_sleep(1.6);\nINSERT INTO model_me.zz_slow VALUES (current_setting('statement_timeout'));\n",
  );
  const lines: string[] = [];
  const env = { DATABASE_URL: db.connectionString, DB_STATEMENT_TIMEOUT_MS: '300', MIGRATION_STATEMENT_TIMEOUT_MS: '3000' };
  const deps = { logger: createLogger('info', (line: string) => lines.push(line)), loadMigrations: () => loadMigrations(scratch) };
  const started = Date.now();
  assert.equal(await runMigrateCommand('up', env, deps), 0, lines.join(''));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 1_600 && elapsed < 8_000, `took ${String(elapsed)} ms`);

  // Committed: the table, its row and the ledger entry are visible from another connection.
  assert.deepEqual(await db.query('SELECT limit_in_force FROM model_me.zz_slow'), [{ limit_in_force: '3s' }]);
  const row = (await db.query<{ name: string; execution_ms: number }>("SELECT name, execution_ms FROM model_me_meta.schema_migrations WHERE name = 'V9001__slow'"))[0];
  assert.ok(row && row.execution_ms >= 1_600, 'the ledger records the slow migration');
  assert.match(lines.join(''), /"event":"migrate.applied","migration":"V9001__slow","executionMs":\d{4}/);
  assert.match(lines.join(''), /"event":"migrate.complete"/);
  assert.equal(await advisoryLocks(), 0);

  // The longer limit ended with the migration: status under the same settings is prompt and current, and a re-run applies nothing.
  lines.length = 0;
  assert.equal(await runMigrateCommand('status', env, deps), 0);
  assert.equal(await runMigrateCommand('up', env, deps), 0);
  assert.match(lines.join(''), /"event":"migrate.complete","applied":\[\],"schema":"current"/);
});

test('the same slow migration is cancelled when the migration limit is the short one: the two limits are independent', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__slow.sql'), 'CREATE TABLE model_me.zz_slow (id integer PRIMARY KEY);\nSELECT pg_sleep(1.6);\n');
  const lines: string[] = [];
  const exitCode = await runMigrateCommand('up', { DATABASE_URL: db.connectionString, DB_STATEMENT_TIMEOUT_MS: '3000', MIGRATION_STATEMENT_TIMEOUT_MS: '1000' }, {
    logger: createLogger('info', (line) => lines.push(line)),
    loadMigrations: () => loadMigrations(scratch),
  });
  assert.equal(exitCode, 1);
  assert.match(lines.join(''), /"event":"migrate.failed","code":"migration_failed","migration":"V9001__slow","sqlState":"57014"/);
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_slow')::text AS t"), [{ t: null }]);
  assert.equal(await advisoryLocks(), 0);
});

test('a runner that waits out its lock wait behind a longer migration gives up cleanly, and simply running it again is safe', async () => {
  await writeFile(join(scratch, 'versioned', 'V9001__slow.sql'), 'CREATE TABLE model_me.zz_slow (id integer PRIMARY KEY);\nSELECT pg_sleep(1.5);\n');
  const set = await loadMigrations(scratch);
  const applied: string[] = [];
  const first = migrate(connection(), set, { migrationStatementTimeoutMs: 5_000, onApplied: (migration) => applied.push(migration.name) });

  // Wait until the first runner is inside the slow migration, then start a second with a lock wait shorter than what is left.
  const deadline = Date.now() + 5_000;
  while (!applied.includes('V0001__foundation') && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(applied.includes('V0001__foundation'));
  const lines: string[] = [];
  const logger = createLogger('info', (line) => lines.push(line));
  const waited = Date.now();
  assert.equal(await codeOf(migrate(connection(), set, { lockTimeoutMs: 300 })), 'lock_timeout');
  assert.ok(Date.now() - waited < 1_400, 'the wait for the lock is bounded by its own limit, not by the migration limit');

  // Giving up changed nothing and did not disturb the runner that holds the lock.
  assert.ok(!(await ledger()).some((row) => row.name === 'V9001__slow'), 'the slow migration is still in progress');
  assert.deepEqual((await first).applied, [...set.versioned, ...set.repeatable].map((migration) => migration.name));
  assert.deepEqual(await db.query("SELECT to_regclass('model_me.zz_slow')::text AS t"), [{ t: 'model_me.zz_slow' }]);

  // The safe retry is the same command again: nothing is pending, nothing is applied twice.
  const before = await ledger();
  assert.equal(await runMigrateCommand('up', { DATABASE_URL: db.connectionString }, { logger, loadMigrations: () => loadMigrations(scratch) }), 0);
  assert.match(lines.join(''), /"event":"migrate.complete","applied":\[\],"schema":"current"/);
  assert.deepEqual(await ledger(), before);
  assert.equal(await advisoryLocks(), 0);
});

test('the command reports a lock wait that ran out as lock_timeout and exits 1, distinct from a failed migration', async () => {
  const holder = new pg.Client({ connectionString: db.connectionString });
  await holder.connect();
  await holder.query('SELECT pg_advisory_lock($1::bigint)', [LOCK_KEY]);
  const lines: string[] = [];
  try {
    const exitCode = await runMigrateCommand('up', { DATABASE_URL: db.connectionString }, {
      logger: createLogger('info', (line) => lines.push(line)),
      migrate: (target, set, options) => migrate(target, set, { ...options, lockTimeoutMs: 300 }),
    });
    assert.equal(exitCode, 1);
    assert.deepEqual(lines.map((line) => { const { event, code, migration, sqlState, reason } = JSON.parse(line) as Record<string, unknown>; return { event, code, migration, sqlState, reason }; }), [
      { event: 'migrate.failed', code: 'lock_timeout', migration: undefined, sqlState: undefined, reason: undefined },
    ]);
    assert.equal((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.schemata WHERE schema_name IN ('model_me', 'model_me_meta')"))[0]?.n, 0, 'nothing was created while waiting');
  } finally {
    await holder.end();
  }
});

test('the cleanup list is filled from uploads that already exist, by an owner who is not a superuser, and the policies stay forced', async () => {
  // A managed database gives the owner neither superuser nor BYPASSRLS, so the forced policies
  // bind the owner too. The migration has to read every workspace's uploads all the same.
  const role = `mm_owner_${Math.random().toString(36).slice(2, 10)}`;
  const name = (await db.query<{ name: string }>('SELECT current_database() AS name'))[0]?.name ?? '';
  await db.query(`CREATE ROLE ${role} LOGIN PASSWORD 'owner-pw' CREATEROLE NOSUPERUSER NOBYPASSRLS`);
  await db.query(`ALTER DATABASE "${name}" OWNER TO ${role}`);
  const ownerUrl = new URL(db.connectionString);
  ownerUrl.username = role;
  ownerUrl.password = 'owner-pw';
  const asOwner = { connectionString: ownerUrl.toString() };
  try {
    const set = await loadMigrations();
    await migrate(asOwner, { ...set, versioned: set.versioned.filter((migration) => migration.name < 'V0004') });

    const ws = ['wsp_01jf8zq3m5n7p9r2s4t6v8w0aa', 'wsp_01jf8zq3m5n7p9r2s4t6v8w0bb'];
    const ready = "'ready', 'image', 'png', 10, decode(repeat('ab', 32), 'hex')";
    await db.query(`INSERT INTO model_me_auth."user" ("id", "name", "email", "emailVerified") VALUES ('u1', 'o', 'o@owner.invalid', true)`);
    await db.query("INSERT INTO model_me.workspaces (id, owner_user_id, name) VALUES ($1, 'u1', 'A'), ($2, 'u1', 'B')", ws);
    await db.query(
      `INSERT INTO model_me.media (workspace_id, id, status, media_type, format, size_bytes, sha256, created_by, created_at, completed_at) VALUES
         ($1, 'mh_savedsavedsavedsavedsave', ${ready}, 'agt', now() - interval '3 days', now() - interval '3 days'),
         ($1, 'mh_unsavedunsavedunsavedun', ${ready}, 'agt', now() - interval '3 days', now() - interval '2 days'),
         ($2, 'mh_unfinishedunfinishedunf', 'uploading', NULL, NULL, NULL, NULL, 'agt', now() - interval '5 hours', NULL)`,
      ws,
    );
    await db.query("INSERT INTO model_me.refs (workspace_id, id, media_id, origin, created_by) VALUES ($1, 'ref_01jf8zq3m5n7p9r2s4t6v8w0aa', 'mh_savedsavedsavedsavedsave', 'captured', 'agt')", [ws[0]]);

    const result = await migrate(asOwner, set);
    assert.ok(result.applied.includes('V0004__media_cleanup'));
    assert.deepEqual(
      await db.query("SELECT workspace_id, media_id, round(extract(epoch FROM now() - created_at) / 3600) AS hours_old FROM model_me.media_cleanup ORDER BY media_id"),
      [
        { workspace_id: ws[1], media_id: 'mh_unfinishedunfinishedunf', hours_old: '5' },
        { workspace_id: ws[0], media_id: 'mh_unsavedunsavedunsavedun', hours_old: '48' },
      ],
      'every unsaved upload, of every workspace, with its own age; the saved file is not listed',
    );
    assert.deepEqual(
      await db.query("SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid IN ('model_me.media'::regclass, 'model_me.refs'::regclass) ORDER BY 1"),
      [{ relname: 'media', relrowsecurity: true, relforcerowsecurity: true }, { relname: 'refs', relrowsecurity: true, relforcerowsecurity: true }],
    );
    // And they bind the owner again: outside a workspace the owner sees no upload at all.
    const owner = new pg.Client(asOwner);
    await owner.connect();
    try {
      assert.equal((await owner.query('SELECT 1 FROM model_me.media')).rowCount, 0);
    } finally {
      await owner.end();
    }
  } finally {
    await db.query(`ALTER DATABASE "${name}" OWNER TO CURRENT_USER`);
    await db.query(`REASSIGN OWNED BY ${role} TO CURRENT_USER`);
    await db.query(`DROP OWNED BY ${role}`);
    await db.query(`DROP ROLE ${role}`);
  }
});

const PASSWORD = "long-generated-pass'word\\-sentinel";
const migrateUp = async (connectionString: string, extra: NodeJS.ProcessEnv = {}): Promise<{ code: number; log: string }> => {
  const lines: string[] = [];
  const app = new URL(db.connectionString);
  app.username = 'model_me_app';
  app.password = encodeURIComponent(PASSWORD);
  const code = await runMigrateCommand('up', { DATABASE_URL: connectionString, APP_DATABASE_URL: app.toString(), ...extra }, { logger: createLogger('debug', (line) => lines.push(line)) });
  assert.doesNotMatch(lines.join(''), /sentinel/);
  return { code, log: lines.join('') };
};
const appCanLogIn = async (): Promise<boolean> => {
  const url = new URL(db.connectionString);
  const client = new pg.Client({ host: url.hostname, port: Number(url.port), database: url.pathname.slice(1), user: 'model_me_app', password: PASSWORD });
  try {
    await client.connect();
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => undefined);
  }
};

test('on a server like Neon the role step sends the password itself, only over an encrypted connection; elsewhere only a verifier', async () => {
  const [key, cert] = [join(scratch, 'key.pem'), join(scratch, 'cert.pem')];
  await run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost', '-keyout', key, '-out', cert]);
  const proxy = await startPostgresProxy(db.connectionString, { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8') });
  const encrypted = `${proxy.through(db.connectionString)}?sslmode=no-verify`;
  try {
    assert.equal((await migrateUp(encrypted)).code, 0);
    assert.match(proxy.sent(), /ALTER ROLE model_me_app LOGIN PASSWORD 'SCRAM-SHA-256\$/);
    assert.doesNotMatch(proxy.sent(), /sentinel/, 'an ordinary server never sees the password');
    await db.query("ALTER ROLE model_me_app PASSWORD 'something else'");

    await db.query('CREATE ROLE neon_superuser NOLOGIN');
    const plain = await migrateUp(proxy.through(db.connectionString));
    assert.equal(plain.code, 1);
    assert.match(plain.log, /"event":"migrate.failed","code":"app_role_failed","reason":"unencrypted_connection"/);
    assert.doesNotMatch(proxy.sent(), /sentinel/);
    assert.equal(await appCanLogIn(), false);

    assert.equal((await migrateUp(encrypted)).code, 0);
    assert.match(proxy.sent(), /sentinel/);
    assert.equal(await appCanLogIn(), true);
  } finally {
    await db.query('DROP ROLE IF EXISTS neon_superuser');
    await proxy.close();
  }
});

test('a role step that cannot proceed gives up at the statement limit and says which step failed', { timeout: 15_000 }, async () => {
  assert.equal((await migrateUp(db.connectionString)).code, 0);
  const holder = new pg.Client(connection());
  await holder.connect();
  try {
    await holder.query('BEGIN');
    await holder.query('ALTER ROLE model_me_app CONNECTION LIMIT 50');
    const started = Date.now();
    const { code, log } = await migrateUp(db.connectionString, { DB_STATEMENT_TIMEOUT_MS: '300' });
    assert.equal(code, 1);
    assert.ok(Date.now() - started < 5_000);
    assert.match(log, /"event":"migrate.failed","code":"app_role_failed","sqlState":"57014"/);
  } finally {
    await holder.query('ROLLBACK');
    await holder.end();
  }
});

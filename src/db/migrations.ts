import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import type { DatabaseConnection } from '../config/index.ts';
import { clientConfig } from './pool.ts';

/**
 * Explicit, versioned SQL migrations.
 *
 *   migrations/versioned/V0001__name.sql   applied once, in version order, never edited
 *   migrations/repeatable/R__name.sql      re-applied whenever its content changes
 *
 * Every file runs in its own transaction together with its ledger row, so a failure leaves
 * no trace. A session-level advisory lock serialises concurrent runners. Files therefore
 * must not contain their own transaction control.
 *
 * Nothing here waits without a limit. Connecting is bounded by the connect timeout. Every
 * statement is bounded twice: by PostgreSQL (`statement_timeout`, which cancels it and
 * rolls the transaction back) and, for a server that has stopped answering altogether, by
 * a slightly longer client-side timer. Waiting for another runner is bounded by the lock
 * wait. Disconnecting is bounded too, and ends by closing the socket. A lost connection
 * ends the transaction and releases the advisory lock on the server.
 */

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL('../../migrations', import.meta.url));

export interface Migration {
  kind: 'versioned' | 'repeatable';
  /** File name without extension, e.g. `V0001__foundation`. */
  name: string;
  version: number | null;
  checksum: string;
  sql: string;
}

export interface MigrationSet {
  versioned: Migration[];
  repeatable: Migration[];
}

export type MigrationErrorCode =
  | 'invalid_migration_files'
  | 'checksum_mismatch'
  | 'database_ahead'
  | 'out_of_order'
  | 'lock_timeout'
  | 'migration_failed'
  /** The migrations are applied, but the application role could not be given its password. */
  | 'app_role_failed'
  /** The same for the role that reads for the backups. */
  | 'backup_role_failed'
  /** A restore was begun in this database and never finished (decision 0026). */
  | 'restore_unfinished'
  /** The database could not be reached, stopped answering, or the connection was lost. */
  | 'database_unavailable';

export class MigrationError extends Error {
  readonly code: MigrationErrorCode;
  /** The migration file involved, when there is one. Never contains SQL or parameters. */
  readonly migration: string | undefined;

  constructor(code: MigrationErrorCode, migration?: string, options?: ErrorOptions) {
    super(migration ? `${code}: ${migration}` : code, options);
    this.name = 'MigrationError';
    this.code = code;
    this.migration = migration;
  }
}

export type SchemaStatus = 'current' | 'behind' | 'ahead' | 'mismatch' | 'uninitialized';

const VERSIONED = /^V(\d{4})__([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;
const REPEATABLE = /^R__([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

async function readKind(dir: string, kind: Migration['kind']): Promise<Migration[]> {
  const folder = join(dir, kind);
  const files = (await readdir(folder)).filter((file) => !file.startsWith('.')).sort();
  const migrations: Migration[] = [];
  for (const file of files) {
    const match = (kind === 'versioned' ? VERSIONED : REPEATABLE).exec(file);
    if (!match) throw new MigrationError('invalid_migration_files', file);
    const sql = (await readFile(join(folder, file), 'utf8')).replaceAll('\r\n', '\n');
    migrations.push({
      kind,
      name: file.slice(0, -'.sql'.length),
      version: kind === 'versioned' ? Number(match[1]) : null,
      checksum: createHash('sha256').update(sql).digest('hex'),
      sql,
    });
  }
  return migrations;
}

export async function loadMigrations(dir: string = DEFAULT_MIGRATIONS_DIR): Promise<MigrationSet> {
  const versioned = await readKind(dir, 'versioned');
  const seen = new Set<number>();
  for (const migration of versioned) {
    if (migration.version === null || seen.has(migration.version)) {
      throw new MigrationError('invalid_migration_files', migration.name);
    }
    seen.add(migration.version);
  }
  return { versioned, repeatable: await readKind(dir, 'repeatable') };
}

interface LedgerRow {
  kind: Migration['kind'];
  name: string;
  version: number | null;
  checksum: string;
}

interface Queryable {
  query<R extends pg.QueryResultRow>(sql: string, params?: unknown[]): Promise<pg.QueryResult<R>>;
}

const LEDGER = 'model_me_meta.schema_migrations';
const UNDEFINED_TABLE = '42P01';
const INVALID_SCHEMA_NAME = '3F000';
/**
 * The row that stands in the ledger from before the first migration of a restore until its very last statement. It is
 * a migration nobody has, so every version, also one from before restores, takes the schema for a later one: it changes nothing and is not ready.
 */
export const RESTORE_MARK = 'restore_under_way';

/** Arbitrary constant identifying the Model Me migration lock in this database. */
export const ADVISORY_LOCK_KEY = '4914007712301';

async function readLedger(db: Queryable): Promise<LedgerRow[] | null> {
  try {
    return (await db.query<LedgerRow>(`SELECT kind, name, version, checksum FROM ${LEDGER}`)).rows;
  } catch (error) {
    const code = (error as { code?: unknown }).code;
    if (code === UNDEFINED_TABLE || code === INVALID_SCHEMA_NAME) return null;
    throw error;
  }
}

interface Plan {
  status: SchemaStatus;
  pending: Migration[];
  problem?: MigrationError;
}

function plan(set: MigrationSet, ledger: LedgerRow[] | null): Plan {
  if (ledger === null) return { status: 'uninitialized', pending: [...set.versioned, ...set.repeatable] };

  if (ledger.some((row) => row.name === RESTORE_MARK)) return { status: 'ahead', pending: [], problem: new MigrationError('restore_unfinished') };
  const known = new Map(set.versioned.map((migration) => [migration.name, migration]));
  const appliedVersioned = ledger.filter((row) => row.kind === 'versioned');
  const stranger = appliedVersioned.find((row) => !known.has(row.name));
  if (stranger) return { status: 'ahead', pending: [], problem: new MigrationError('database_ahead', stranger.name) };

  const applied = new Map(ledger.map((row) => [`${row.kind}:${row.name}`, row]));
  const edited = set.versioned.find((migration) => {
    const row = applied.get(`versioned:${migration.name}`);
    return row !== undefined && row.checksum !== migration.checksum;
  });
  if (edited) return { status: 'mismatch', pending: [], problem: new MigrationError('checksum_mismatch', edited.name) };

  const highest = Math.max(0, ...appliedVersioned.map((row) => row.version ?? 0));
  const pendingVersioned = set.versioned.filter((migration) => !applied.has(`versioned:${migration.name}`));
  const late = pendingVersioned.find((migration) => (migration.version ?? 0) < highest);
  if (late) return { status: 'mismatch', pending: [], problem: new MigrationError('out_of_order', late.name) };

  const pendingRepeatable = set.repeatable.filter(
    (migration) => applied.get(`repeatable:${migration.name}`)?.checksum !== migration.checksum,
  );
  const pending = [...pendingVersioned, ...pendingRepeatable];
  return { status: pending.length === 0 ? 'current' : 'behind', pending };
}

export interface ConnectionLimits {
  connectionTimeoutMs?: number;
  /** Server-side limit for one ordinary statement. */
  statementTimeoutMs?: number;
  /**
   * Called when a clean-up step could not be completed: almost always because the connection
   * is already gone, in which case PostgreSQL has rolled back and released the lock itself.
   */
  onCleanupIncomplete?: (step: CleanupStep) => void;
}

export type CleanupStep = 'rollback' | 'unlock' | 'disconnect';

/** How much longer the client waits than the server-side limit before declaring the server unresponsive. */
const CLIENT_GRACE_MS = 1_000;
const DISCONNECT_TIMEOUT_MS = 2_000;

interface Session {
  client: pg.Client;
  statementTimeoutMs: number;
  cleanupIncomplete: (step: CleanupStep) => void;
}

/** Ends a connection without waiting for the other side. Whatever still waits for an answer on it fails. */
export function closeSocket(client: pg.Client): void {
  (client as unknown as { connection?: { stream?: { destroy: () => void } } }).connection?.stream?.destroy();
}

/** Ends the session, politely if the server cooperates and by closing the socket if it does not. */
async function disconnect(session: Session): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const clean = await Promise.race([
    session.client.end().then(() => true, () => false),
    new Promise<boolean>((resolve) => {
      timer = setTimeout(() => { resolve(false); }, DISCONNECT_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  if (!clean) {
    closeSocket(session.client);
    session.cleanupIncomplete('disconnect');
  }
}

/**
 * Runs `work` on a dedicated connection and always closes it. Failures that are not already
 * classified become `database_unavailable`, with the driver's error kept only as `cause`.
 */
export async function withSession<T>(connection: DatabaseConnection, limits: ConnectionLimits, work: (session: Session) => Promise<T>): Promise<T> {
  const statementTimeoutMs = limits.statementTimeoutMs ?? 15_000;
  const client = new pg.Client({
    ...clientConfig(connection, limits.connectionTimeoutMs ?? 5_000),
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs + CLIENT_GRACE_MS,
  });
  // pg reports a connection lost between queries as an 'error' event, which would crash the
  // process if nothing listened. It is recorded, and is the cause reported for whatever
  // fails next on this connection.
  let lost: unknown;
  client.on('error', (error) => { lost ??= error; });
  const session: Session = { client, statementTimeoutMs, cleanupIncomplete: limits.onCleanupIncomplete ?? (() => undefined) };

  try {
    await client.connect();
  } catch (error) {
    closeSocket(client);
    throw new MigrationError('database_unavailable', undefined, { cause: error });
  }
  try {
    return await work(session);
  } catch (error) {
    if (error instanceof MigrationError) throw error;
    throw new MigrationError('database_unavailable', undefined, { cause: lost ?? error });
  } finally {
    await disconnect(session);
  }
}

/** Reads how the database relates to the migrations this build ships. Never modifies anything. */
export async function getSchemaStatus(target: DatabaseConnection | Queryable, set: MigrationSet, limits: ConnectionLimits = {}): Promise<SchemaStatus> {
  if ('query' in target) return plan(set, await readLedger(target)).status;
  return withSession(target, limits, async ({ client }) => plan(set, await readLedger(client)).status);
}

export interface MigrateOptions extends ConnectionLimits {
  /** Server-side limit for one statement inside a migration file. */
  migrationStatementTimeoutMs?: number;
  /** How long to wait for another runner to finish before giving up. */
  lockTimeoutMs?: number;
  onApplied?: (migration: Migration, executionMs: number) => void;
  /** For a restore alone: marks the database first, and goes on where the mark is. */
  restoring?: boolean;
}

export interface MigrateResult {
  applied: string[];
}

async function acquireLock(client: pg.Client, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock($1::bigint) AS locked', [ADVISORY_LOCK_KEY]);
    if (result.rows[0]?.locked) return;
    if (Date.now() >= deadline) throw new MigrationError('lock_timeout');
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function ensureLedger(client: pg.Client): Promise<void> {
  await client.query('CREATE SCHEMA IF NOT EXISTS model_me_meta');
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${LEDGER} (
      kind         text        NOT NULL CHECK (kind IN ('versioned', 'repeatable')),
      name         text        NOT NULL,
      version      integer     UNIQUE,
      checksum     text        NOT NULL,
      applied_at   timestamptz NOT NULL DEFAULT now(),
      execution_ms integer     NOT NULL,
      PRIMARY KEY (kind, name),
      CHECK ((kind = 'versioned') = (version IS NOT NULL))
    )`);
}

/** The ledger and the mark in one step, so that a database a restore has touched at all is a marked one. */
async function markRestore(client: pg.Client): Promise<void> {
  await client.query('BEGIN');
  try {
    await ensureLedger(client);
    await client.query(`INSERT INTO ${LEDGER} (kind, name, version, checksum, execution_ms) VALUES ('versioned', $1, 0, '', 0) ON CONFLICT DO NOTHING`, [RESTORE_MARK]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

/** The statement that ends a restore. To be sent together with what lets the service in, which makes the two one step. */
export const RESTORE_ENDED = `DELETE FROM ${LEDGER} WHERE name = '${RESTORE_MARK}'`;

async function apply(session: Session, migration: Migration, statementTimeoutMs: number): Promise<number> {
  const { client } = session;
  const started = Date.now();
  await client.query('BEGIN');
  try {
    // The longer limit applies to this transaction only and ends with it.
    await client.query("SELECT set_config('statement_timeout', $1, true)", [String(statementTimeoutMs)]);
    // `query_timeout` per query is supported by pg but missing from its type definitions.
    const statement: pg.QueryConfig & { query_timeout: number } = { text: migration.sql, query_timeout: statementTimeoutMs + CLIENT_GRACE_MS };
    await client.query(statement);
    const executionMs = Date.now() - started;
    await client.query(
      `INSERT INTO ${LEDGER} (kind, name, version, checksum, execution_ms) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (kind, name) DO UPDATE
         SET checksum = EXCLUDED.checksum, applied_at = now(), execution_ms = EXCLUDED.execution_ms`,
      [migration.kind, migration.name, migration.version, migration.checksum, executionMs],
    );
    await client.query('COMMIT');
    return executionMs;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { session.cleanupIncomplete('rollback'); });
    throw new MigrationError('migration_failed', migration.name, { cause: error });
  }
}

/** Brings the database up to this build's migrations. Safe to run repeatedly and concurrently. */
export async function migrate(connection: DatabaseConnection, set: MigrationSet, options: MigrateOptions = {}): Promise<MigrateResult> {
  return withSession(connection, options, async (session) => {
    const { client } = session;
    await acquireLock(client, options.lockTimeoutMs ?? 60_000);
    try {
      if (options.restoring === true) await markRestore(client);
      else await ensureLedger(client);
      const ledger = await readLedger(client);
      const { pending, problem } = plan(set, options.restoring === true ? ledger?.filter((row) => row.name !== RESTORE_MARK) ?? null : ledger);
      if (problem) throw problem;
      const applied: string[] = [];
      for (const migration of pending) {
        const executionMs = await apply(session, migration, options.migrationStatementTimeoutMs ?? 300_000);
        applied.push(migration.name);
        options.onApplied?.(migration, executionMs);
      }
      return { applied };
    } finally {
      await client.query('SELECT pg_advisory_unlock($1::bigint)', [ADVISORY_LOCK_KEY]).catch(() => { session.cleanupIncomplete('unlock'); });
    }
  });
}

import { createGunzip, createGzip } from 'node:zlib';
import { createInterface } from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import pg from 'pg';
import * as z from 'zod';
import type { DatabaseConnection } from '../config/index.ts';
import { ADVISORY_LOCK_KEY, RESTORE_MARK } from '../db/migrations.ts';
import { clientConfig } from '../db/pool.ts';
import { ClassifiedError } from '../diagnostics.ts';
import type { BackedUpFile, Manifest } from './manifest.ts';
import type { Bytes } from './seal.ts';

/**
 * The copy of the database: every table of the application, as of one moment, row by row in PostgreSQL's
 * own text form. Taken over the ordinary connection, because the image holds no database tools.
 *
 * It is read in one read-only transaction that takes no lock a save would wait for. Only `migrate up`
 * and this wait for each other.
 */
const SCHEMAS = ['model_me', 'model_me_auth'];

/**
 * Tables that are never copied: what somebody could come in with, what only waits, and recorded answers.
 * So sessions, agent sign-ins, keys and addresses do not lie in any backup, and a restore cannot bring one back.
 */
export const NOT_COPIED: readonly string[] = [
  'model_me_auth.session', 'model_me_auth.verification', 'model_me_auth.jwks',
  'model_me_auth.oauthRefreshToken', 'model_me_auth.oauthAccessToken', 'model_me_auth.oauthConsent', 'model_me_auth.oauthClientAssertion',
  'model_me.setup_codes', 'model_me.agent_keys', 'model_me.file_addresses', 'model_me.export_addresses',
  'model_me.mutations', 'model_me.media_cleanup', 'model_me.upload_files', 'model_me.removal_requests', 'model_me.removal_outbox',
  // Space held for files that are arriving, and which of Stripe's messages came: a repeated one only makes the plan be read again.
  'model_me.storage_reserved', 'model_me.billing_events',
  // Files whose small copies have to be looked for once more. No small copy is in any backup, so after a restore there is none.
  'model_me.picture_cleanup',
  // How long files are kept after a plan ended, and who was told. It begins anew once Stripe was read (decision 0032).
  'model_me.file_countdowns', 'model_me.countdown_mails',
];
const ROWS_AT_ONCE = 200;
const BYTES_AT_ONCE = 4 * 1024 * 1024;
const STATEMENT_TIMEOUT_MS = 300_000;

/** The same text whatever the server's or the role's settings are, in both directions. */
const PLAIN = `SET LOCAL datestyle = 'ISO, YMD'; SET LOCAL timezone = 'UTC'; SET LOCAL intervalstyle = 'postgres'; SET LOCAL extra_float_digits = 3; SET LOCAL bytea_output = 'hex'; SET LOCAL search_path = pg_catalog`;

const quoted = (table: string): string => table.split('.').map((part) => pg.escapeIdentifier(part)).join('.');

export async function connect(connection: DatabaseConnection, connectionTimeoutMs: number): Promise<pg.Client> {
  const client = new pg.Client({ ...clientConfig(connection, connectionTimeoutMs), query_timeout: STATEMENT_TIMEOUT_MS + 1_000, keepAlive: true });
  // A connection lost between two statements is reported by the next one.
  client.on('error', () => undefined);
  await client.connect();
  return client;
}

/** Which installation a database is. */
export async function instanceOf(connection: DatabaseConnection, connectionTimeoutMs: number): Promise<string> {
  const client = await connect(connection, connectionTimeoutMs);
  try {
    const row = (await client.query<{ instance_id: string }>('SELECT instance_id FROM model_me.instance')).rows[0];
    if (!row) throw new ClassifiedError('backup_rows_hidden');
    return row.instance_id;
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** The tables there are, by name, with their columns in order. `written` is false for columns the database fills by itself. */
async function tablesOf(client: pg.Client): Promise<Map<string, { name: string; written: boolean }[]>> {
  const { rows } = await client.query<{ table: string; kind: string; columns: { name: string; written: boolean }[] }>(
    `SELECT n.nspname || '.' || c.relname AS "table", c.relkind AS kind,
            (SELECT json_agg(json_build_object('name', a.attname, 'written', a.attgenerated = '') ORDER BY a.attnum)
               FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
       FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY ($1) AND c.relkind IN ('r', 'p') ORDER BY 1`,
    [SCHEMAS],
  );
  return new Map(rows.map((row) => [row.table, row.columns]));
}

/** Row security would leave rows out without a word. So it is asked first whether this role really sees all of them. */
async function assertAllVisible(client: pg.Client): Promise<void> {
  const { rows } = await client.query<{ table: string }>(
    `SELECT n.nspname || '.' || c.relname AS "table" FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY ($1) AND c.relkind IN ('r', 'p')
        AND NOT (n.nspname || '.' || c.relname = ANY ($2))
        AND NOT (has_schema_privilege(n.oid, 'USAGE') AND has_table_privilege(c.oid, 'SELECT') AND (
              NOT row_security_active(c.oid)
              OR (EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND p.polpermissive AND p.polcmd IN ('r', '*') AND pg_get_expr(p.polqual, p.polrelid) = 'true'
                             AND (SELECT oid FROM pg_roles WHERE rolname = current_user) = ANY (p.polroles))
                  AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = c.oid AND NOT p.polpermissive))))`,
    [SCHEMAS, NOT_COPIED],
  );
  if (rows.length > 0) throw new ClassifiedError('backup_rows_hidden');
}

export interface Snapshot {
  instanceId: string;
  /** Whether this installation ever had a removal log. */
  logBegun: boolean;
  takenAt: Date;
  migrations: Manifest['migrations'];
  /** Every file a saved reference points at. An upload nobody saved is not part of a backup. */
  files: BackedUpFile[];
  /** All rows, compressed. To be read to the end, once, before the snapshot ends. */
  rows: () => Bytes;
  /** How many rows each table had. Complete once `rows` was read. */
  counts: Record<string, number>;
}

/** Runs `work` while the database stands still for this connection, and for nobody else. */
export async function withSnapshot<T>(client: pg.Client, work: (snapshot: Snapshot) => Promise<T>): Promise<T> {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    await client.query(`${PLAIN}; SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}; SET LOCAL lock_timeout = '10s'`);
    // While a migration runs there is no one shape of the tables, and one that waited for this copy would hold up every save.
    const free = await client.query<{ free: boolean }>('SELECT pg_try_advisory_xact_lock_shared($1::bigint) AS free', [ADVISORY_LOCK_KEY]);
    if (free.rows[0]?.free !== true) throw new ClassifiedError('backup_already_running');
    await assertAllVisible(client);
    const about = (await client.query<{ instance_id: string; at: Date; log_begun: boolean }>('SELECT instance_id, now() AS at, EXISTS (SELECT 1 FROM model_me.removal_log) AS log_begun FROM model_me.instance')).rows[0];
    if (!about) throw new ClassifiedError('backup_rows_hidden');
    const migrations = (await client.query<Manifest['migrations'][number]>('SELECT kind, name, checksum FROM model_me_meta.schema_migrations ORDER BY kind DESC, name')).rows;
    if (migrations.some((applied) => applied.name === RESTORE_MARK)) throw new ClassifiedError('restore_unfinished');
    const files = (await client.query<Omit<BackedUpFile, 'size'> & { size: string }>(
      `SELECT r.workspace_id AS "workspaceId", m.id AS "mediaId", r.id AS "referenceId", m.size_bytes AS size, encode(m.sha256, 'hex') AS sha256
         FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id ORDER BY r.created_at, r.id`,
    )).rows.map((row) => ({ ...row, size: Number(row.size) }));
    const counts: Record<string, number> = {};
    const result = await work({ instanceId: about.instance_id, logBegun: about.log_begun, takenAt: about.at, migrations, files, counts, rows: () => packed(lines(client, counts)) });
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  }
}

function packed(source: AsyncIterable<string>): Bytes {
  const gzip = createGzip();
  // A failure on either side reaches the other: whoever reads gets it as the end of the stream.
  pipeline(Readable.from(source), gzip).catch((error: unknown) => { gzip.destroy(error as Error); });
  return gzip as AsyncIterable<Buffer>;
}

async function* lines(client: pg.Client, counts: Record<string, number>): AsyncGenerator<string> {
  for (const [table, columns] of await tablesOf(client)) {
    if (NOT_COPIED.includes(table)) continue;
    yield `${JSON.stringify({ table, columns: columns.map((column) => column.name) })}\n`;
    await client.query(`DECLARE every_row NO SCROLL CURSOR FOR SELECT t::text AS r FROM ONLY ${quoted(table)} t`);
    let count = 0;
    for (;;) {
      const { rows } = await client.query<{ r: string }>(`FETCH ${ROWS_AT_ONCE} FROM every_row`);
      if (rows.length === 0) break;
      count += rows.length;
      yield rows.map(({ r }) => `${JSON.stringify(r)}\n`).join('');
    }
    await client.query('CLOSE every_row');
    counts[table] = count;
  }
}

const heading = z.strictObject({ table: z.string(), columns: z.array(z.string()) });

/**
 * Fills the empty tables of a freshly migrated database, inside the caller's transaction, which has to be the
 * owner's. Foreign keys are checked once everything is there, so a row that points at nothing ends the restore.
 */
export async function loadRows(client: pg.Client, content: Bytes, expected: Record<string, number>): Promise<void> {
  await client.query(`${PLAIN}; SET LOCAL statement_timeout = ${STATEMENT_TIMEOUT_MS}`);
  const tables = await tablesOf(client);
  const names = [...tables.keys()].map(quoted);
  const links = (await client.query<{ table: string; name: string }>(
    `SELECT n.nspname || '.' || c.relname AS "table", k.conname AS name FROM pg_constraint k JOIN pg_class c ON c.oid = k.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY ($1) AND k.contype = 'f' AND NOT k.condeferrable`, [SCHEMAS],
  )).rows.map((row) => ({ table: quoted(row.table), name: pg.escapeIdentifier(row.name) }));
  const all = async (statements: string[]): Promise<void> => { if (statements.length > 0) await client.query(statements.join('; ')); };

  await all([`TRUNCATE ${names.join(', ')}`, ...names.map((name) => `ALTER TABLE ${name} DISABLE TRIGGER USER`),
    ...links.map((link) => `ALTER TABLE ${link.table} ALTER CONSTRAINT ${link.name} DEFERRABLE INITIALLY DEFERRED`)]);

  const counts: Record<string, number> = {};
  let current: { table: string; insert: string } | undefined;
  let waiting: string[] = [];
  let bytes = 0;
  const write = async (): Promise<void> => {
    if (current && waiting.length > 0) {
      await client.query(current.insert, [waiting]);
      counts[current.table] = (counts[current.table] ?? 0) + waiting.length;
    }
    waiting = [];
    bytes = 0;
  };
  const input = Readable.from(content, { objectMode: false });
  const unpacked = createGunzip();
  input.on('error', (error) => { unpacked.destroy(error); });
  input.pipe(unpacked);
  for await (const line of createInterface({ input: unpacked, crlfDelay: Infinity })) {
    const value: unknown = JSON.parse(line);
    if (typeof value === 'string') {
      if (!current) throw new ClassifiedError('backup_damaged');
      waiting.push(value);
      bytes += value.length;
      if (waiting.length >= ROWS_AT_ONCE || bytes >= BYTES_AT_ONCE) await write();
      continue;
    }
    await write();
    const { table, columns } = heading.parse(value);
    const target = tables.get(table);
    // The tables were made by the same migrations, so anything else means that this is not what was copied.
    if (!target || JSON.stringify(target.map((column) => column.name)) !== JSON.stringify(columns)) throw new ClassifiedError('backup_damaged');
    const written = target.filter((column) => column.written).map((column) => pg.escapeIdentifier(column.name));
    counts[table] = 0;
    current = {
      table,
      // OFFSET 0 keeps the row from being read anew for every column.
      // A number the database gives by itself is taken over as well, so that a row stays the one it was.
      insert: `INSERT INTO ${quoted(table)} (${written.join(', ')}) OVERRIDING SYSTEM VALUE SELECT ${written.map((column) => `(x.r).${column}`).join(', ')} FROM (SELECT v::${quoted(table)} AS r FROM unnest($1::text[]) v OFFSET 0) x`,
    };
  }
  await write();
  const sorted = (of: Record<string, number>): string => JSON.stringify(Object.entries(of).sort(([a], [b]) => (a < b ? -1 : 1)));
  if (sorted(counts) !== sorted(expected)) throw new ClassifiedError('backup_damaged');

  // And the next number is one that no row has.
  const numbered = await client.query<{ table: string; column: string; sequence: string }>(
    `SELECT n.nspname || '.' || c.relname AS "table", quote_ident(a.attname) AS "column", pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) AS sequence
       FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ANY ($1) AND c.relkind IN ('r', 'p') AND a.attnum > 0 AND NOT a.attisdropped AND pg_get_serial_sequence(format('%I.%I', n.nspname, c.relname), a.attname) IS NOT NULL`, [SCHEMAS],
  );
  for (const { table, column, sequence } of numbered.rows) await client.query(`SELECT setval($1::regclass, coalesce(max(${column}), 0) + 1, false) FROM ${quoted(table)}`, [sequence]);

  await client.query('SET CONSTRAINTS ALL IMMEDIATE').catch((error: unknown) => { throw new ClassifiedError('backup_damaged', { cause: error }); });
  await all([...links.map((link) => `ALTER TABLE ${link.table} ALTER CONSTRAINT ${link.name} NOT DEFERRABLE`), ...names.map((name) => `ALTER TABLE ${name} ENABLE TRIGGER USER`)]);
}

/** Lets the owner of the tables see every row for the length of `work`, inside the caller's transaction, and puts the forced policies back. */
export async function withoutRowSecurity(client: pg.Client, work: () => Promise<void>): Promise<void> {
  const { rows } = await client.query<{ name: string }>(
    `SELECT n.nspname || '.' || c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ANY ($1) AND c.relforcerowsecurity`, [SCHEMAS],
  );
  const each = (what: string): string => rows.map((row) => `ALTER TABLE ${quoted(row.name)} ${what} ROW LEVEL SECURITY`).join('; ');
  await client.query(each('NO FORCE'));
  await work();
  await client.query(each('FORCE'));
}

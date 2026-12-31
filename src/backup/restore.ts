import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import { APP_ROLE } from '../config/index.ts';
import type { DatabaseConnection } from '../config/index.ts';
import { provisionAppRole } from '../db/app-role.ts';
import { enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { migrate, RESTORE_ENDED } from '../db/migrations.ts';
import type { ConnectionLimits, Migration, MigrationSet } from '../db/migrations.ts';
import { ClassifiedError } from '../diagnostics.ts';
import { takeProjects } from '../library/projects.ts';
import { removeOwners, removeReferences } from '../library/store.ts';
import type { MediaStore } from '../media/store.ts';
import { readContents, readDatabase, readFile } from './check.ts';
import type { FileProblem } from './check.ts';
import { connect, loadRows, NOT_COPIED, withoutRowSecurity } from './database.ts';
import { databaseName } from './manifest.ts';
import type { BackedUpFile, Manifest } from './manifest.ts';
import { provisionBackupRole } from './reader-role.ts';
import type { Removal } from './removal-log.ts';
import { each } from './vault.ts';
import type { Vault } from './vault.ts';

export interface RestoreOptions {
  vault: Vault;
  /** `latest`, or the id of a backup. */
  which: string;
  /** The owner of the empty database. */
  connection: DatabaseConnection;
  limits: ConnectionLimits & { connectionTimeoutMs: number; migrationStatementTimeoutMs?: number };
  store: MediaStore;
  storeIsEmpty: () => Promise<boolean>;
  migrations: MigrationSet;
  appRolePassword?: string | undefined;
  backupRolePassword?: string | undefined;
  /** Called when everything was looked at and the first byte is about to be written. */
  onWriting?: () => void;
}

export interface Restored {
  manifest: Manifest;
  /** Files that are back, each checked against its SHA-256. */
  files: number;
  /** Files whose records are back and they are not. */
  problems: FileProblem[];
  /** Entries of the removal log. All of them were applied, whether this backup still held what they name or not. */
  removals: number;
  /** Of these, entries that lack their mark or their name in the index. They were applied all the same. */
  incomplete: number;
}

const SCHEMAS = ['model_me', 'model_me_auth', 'model_me_meta'];
const FILES_AT_ONCE = 4;
/** What an entry of the removal log may name. */
const RECORDS = ['ref_', 'chr_', 'scn_', 'prj_'];

/**
 * Brings a backup back into an empty database and an empty store.
 *
 * Whatever could stop it is looked at before anything is written. The first thing written is a mark that a restore is under
 * way, with which `migrate up` changes nothing and no service is ready. The service's role is shut out of the database from
 * before the first file on. The last statement of all takes the mark away and lets the role in again: a restore that ends
 * anywhere before leaves a service that is not ready and shows nobody anything.
 */
export async function restoreBackup(options: RestoreOptions): Promise<Restored> {
  const { vault, connection, limits, store } = options;
  const { manifest, removals, removed, incomplete } = await readContents(vault, options.which);
  const known = [...options.migrations.versioned, ...options.migrations.repeatable];
  const backedUp = manifest.migrations.filter((applied) => applied.kind === 'versioned');
  if (backedUp.some((applied) => !known.some((item) => item.kind === applied.kind && item.name === applied.name && item.checksum === applied.checksum))) throw new ClassifiedError('backup_from_newer_version');
  if (removals.some((removal) => !removal.wholeWorkspace && removal.recordIds.some((id) => !RECORDS.some((prefix) => id.startsWith(prefix))))) throw new ClassifiedError('backup_from_newer_version');
  await readDatabase(vault, manifest);

  const client = await connect(connection, limits.connectionTimeoutMs);
  try {
    if (!(await databaseIsEmpty(client)) || !(await options.storeIsEmpty())) throw new ClassifiedError('restore_target_not_empty');

    options.onWriting?.();
    // The tables as they were when the backup was made. They are filled, and only then brought up to this version.
    const names = new Set(backedUp.map((applied) => applied.name));
    await migrate(connection, shut({ versioned: options.migrations.versioned.filter((item) => names.has(item.name)), repeatable: [] }), { ...limits, restoring: true });
    // Asked again behind the closed door, in case a running service was faster.
    if (!(await tablesAreEmpty(client))) throw new ClassifiedError('restore_target_not_empty');

    // The files before the records, so that it is known which of them are back.
    const problems: FileProblem[] = manifest.missing.filter((file) => !removed(file)).map((file) => ({ ...file, problem: 'missing' }));
    const back: BackedUpFile[] = [];
    await each(manifest.files.filter((file) => !removed(file)), FILES_AT_ONCE, async (file) => {
      const problem = await readFile(vault, file, (content) => write(store, file, content));
      if (problem) problems.push({ ...file, problem });
      else back.push(file);
    });

    let found: Pick<Restored, 'files' | 'problems'> = { files: 0, problems: [] };
    await client.query('BEGIN');
    try {
      await withoutRowSecurity(client, async () => {
        await loadRows(client, await vault.open(databaseName(manifest.backupId), manifest.database), manifest.database.rows);
        await assertAllAccountedFor(client, manifest);
        await applyRemovals(client, removals, manifest.goneMeanwhile);
        // Uploads nobody had saved. Their files are in no backup.
        await client.query('DELETE FROM model_me.media m WHERE NOT EXISTS (SELECT 1 FROM model_me.refs r WHERE r.workspace_id = m.workspace_id AND r.media_id = m.id)');
        // Every agent has to be let in again by its person. Sessions and keys are in no backup; this makes sure of it.
        await client.query('UPDATE model_me.agents SET revoked_at = now() WHERE revoked_at IS NULL');
        const { rows } = await client.query<{ name: string }>(`SELECT format('%I.%I', n.nspname, c.relname) AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname || '.' || c.relname = ANY ($1)`, [NOT_COPIED]);
        for (const { name } of rows) await client.query(`DELETE FROM ${name}`);
        // A person in the log takes workspaces along that only the rows could name. Nothing stays in the store without its record.
        const kept = new Set((await client.query<{ file: string }>(`SELECT workspace_id || '/' || id AS file FROM model_me.media`)).rows.map((row) => row.file));
        const isKept = (file: BackedUpFile): boolean => kept.has(`${file.workspaceId}/${file.mediaId}`);
        await each(back.filter((file) => !isKept(file)), FILES_AT_ONCE, (file) => store.remove(file.workspaceId, file.mediaId));
        found = { files: back.filter(isKept).length, problems: problems.filter(isKept) };
      });
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }

    await migrate(connection, shut(options.migrations), { ...limits, restoring: true });
    // Now every table of this version is there.
    await client.query('BEGIN');
    try {
      await withoutRowSecurity(client, () => startAnew(client));
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    if (options.appRolePassword !== undefined) await provisionAppRole(connection, options.appRolePassword, limits);
    if (options.backupRolePassword !== undefined) await provisionBackupRole(connection, options.backupRolePassword, limits);
    // One step: the mark goes and the door opens, or neither.
    await client.query(`${RESTORE_ENDED}; GRANT USAGE ON SCHEMA ${SCHEMAS.join(', ')} TO ${APP_ROLE}`);
    return { manifest, ...found, removals: removals.length, incomplete };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** What was under way, or was true only then, in the words of the tables that hold it. */
async function startAnew(client: pg.Client): Promise<void> {
  // A closing goes on, from its first step: each may be done twice. What it had begun to erase, and when, is of another day.
  // There is a backup, so an entry in the log is needed from now on, also where none was begun at the press.
  await client.query('INSERT INTO model_me.removal_log DEFAULT VALUES ON CONFLICT DO NOTHING');
  await client.query('UPDATE model_me.closings SET working_until = NULL, ready_at = NULL, erasing_at = NULL, needs_log = true');
  // Whether this mail went out after the backup nobody knows here. Rather none than two.
  await client.query("UPDATE model_me.storage_notices SET mail = 'gave_up' WHERE mail = 'waiting'");
  // Everybody, also who had no plan then: they may have started one since, and used their one trial.
  await client.query(`INSERT INTO model_me.billing_accounts (user_id, restored_at) SELECT "id", now() FROM model_me_auth."user"
    ON CONFLICT (user_id) DO UPDATE SET restored_at = EXCLUDED.restored_at, busy_until = NULL, busy_id = NULL`);
  // The small copies are in no backup. They are made again as soon as somebody looks, a video's with a new still.
  await client.query("UPDATE model_me.media SET picture = 'not_yet' WHERE picture = 'made'");
  await client.query('UPDATE model_me.billing_customers SET check_at = now(), asked_at = NULL');
  // Whoever is blocked in this backup may have been let in and have chosen a plan since. Blocked, they cannot cancel it (decision 0031).
  // Whoever is not, and whose plan was still to be ended then, may have chosen another after that was done. It says so at Stripe, and stays.
  await client.query(`UPDATE model_me.plan_endings e SET next_try_at = now(), attempts = 0, turn = turn + 1, spares = COALESCE(spares, turn),
    done_at = CASE WHEN EXISTS (SELECT 1 FROM model_me.account_blocks b WHERE b.user_id = e.user_id AND b.lifted_at IS NULL) THEN NULL ELSE done_at END`);
}

async function write(store: MediaStore, file: BackedUpFile, content: AsyncGenerator<Buffer>): Promise<void> {
  const pending = await store.begin(file.workspaceId, file.mediaId);
  try {
    await pipeline(Readable.from(content, { objectMode: false }), pending.writable);
    await pending.commit();
  } catch (error) {
    await pending.abort();
    throw error;
  }
}

/**
 * A migration that lets the service's role into a schema shuts it out again in its own transaction. So there is no
 * moment between the two, and whatever runs `migrate up` afterwards does not open the door either.
 */
function shut(migrations: MigrationSet): MigrationSet {
  const door = `
    ;DO $$
    DECLARE
      s name;
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${APP_ROLE}') THEN
        FOR s IN SELECT nspname FROM pg_catalog.pg_namespace WHERE nspname IN (${SCHEMAS.map((name) => `'${name}'`).join(', ')}) LOOP
          EXECUTE pg_catalog.format('REVOKE USAGE ON SCHEMA %I FROM ${APP_ROLE}', s);
        END LOOP;
      END IF;
    END
    $$`;
  const closed = (list: Migration[]): Migration[] => list.map((item) => ({ ...item, sql: `${item.sql}${door}` }));
  return { versioned: closed(migrations.versioned), repeatable: closed(migrations.repeatable) };
}

/** Whether the database has no table, view or sequence of anybody, apart from what an extension brought along. */
const databaseIsEmpty = async (client: pg.Client): Promise<boolean> =>
  (await client.query(
    `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
        AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.classid = 'pg_catalog.pg_class'::regclass AND d.objid = c.oid AND d.deptype = 'e')
     UNION ALL SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = ANY ($1) LIMIT 1`, [SCHEMAS],
  )).rowCount === 0;

const tablesAreEmpty = async (client: pg.Client): Promise<boolean> =>
  (await client.query('SELECT 1 FROM model_me_auth."user" LIMIT 1')).rowCount === 0;

/** Every record points at a file that the manifest speaks of, with the same checksum. */
async function assertAllAccountedFor(client: pg.Client, manifest: Manifest): Promise<void> {
  const spokenOf = new Map([...manifest.files, ...manifest.missing, ...manifest.goneMeanwhile].map((file) => [`${file.workspaceId}/${file.referenceId}`, `${file.mediaId}/${file.sha256}`]));
  const { rows } = await client.query<{ id: string; file: string }>(
    `SELECT r.workspace_id || '/' || r.id AS id, m.id || '/' || encode(m.sha256, 'hex') AS file FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id`,
  );
  if (rows.length !== spokenOf.size || rows.some((row) => spokenOf.get(row.id) !== row.file)) throw new ClassifiedError('backup_damaged');
}

/**
 * Takes out again whatever was deleted for good, whenever that was, with the very statements that deleted it: so what
 * stays has the versions it had afterwards, and an old one does not pass as current (decision 0017).
 */
async function applyRemovals(client: pg.Client, removals: Removal[], goneMeanwhile: BackedUpFile[]): Promise<void> {
  // They ask for the client of a pool and use nothing a client of its own lacks.
  const tx = client as unknown as Tx;
  const inOrder = removals.filter((removal) => !removal.wholeWorkspace).sort((a, b) => a.at.getTime() - b.at.getTime());
  for (const { workspaceId, recordIds, mediaIds } of inOrder) {
    await enterWorkspace(tx, workspaceId);
    const of = (prefix: string): string[] => recordIds.filter((id) => id.startsWith(prefix));
    // A file whose own id is not in the entry goes by the file it points at.
    const { rows } = await client.query<{ id: string; media_id: string }>(
      'SELECT id, media_id FROM model_me.refs WHERE workspace_id = $1 AND (id = ANY ($2) OR media_id = ANY ($3))', [workspaceId, of('ref_'), mediaIds],
    );
    await removeReferences(tx, rows.map((row) => row.id), rows.map((row) => row.media_id));
    await removeOwners(tx, of('chr_'), of('scn_'));
    await takeProjects(tx, of('prj_'));
  }
  // Removed while the backup was made. Most of them are in the log as well, and gone by now.
  const { rows } = await client.query<{ workspace_id: string; ids: string[]; media: string[] }>(
    `SELECT workspace_id, array_agg(id) AS ids, array_agg(media_id) AS media FROM model_me.refs
      WHERE (workspace_id, id) IN (SELECT * FROM unnest($1::text[], $2::text[])) GROUP BY workspace_id`, [goneMeanwhile.map((file) => file.workspaceId), goneMeanwhile.map((file) => file.referenceId)],
  );
  for (const { workspace_id: workspaceId, ids, media } of rows) {
    await enterWorkspace(tx, workspaceId);
    await removeReferences(tx, ids, media);
  }

  const whole = removals.filter((removal) => removal.wholeWorkspace);
  if (whole.length === 0) return;
  const named = whole.map((removal) => removal.workspaceId);
  // An entry under a person's own id stands for everything of theirs, listed one by one or not.
  const workspaces = (await client.query<{ id: string }>('SELECT id FROM model_me.workspaces WHERE id = ANY ($1) OR owner_user_id = ANY ($1)', [named])).rows.map((row) => row.id);
  // In this order: a file's record holds on to its file, and the cascade does not promise which goes first.
  await client.query('DELETE FROM model_me.refs WHERE workspace_id = ANY ($1)', [workspaces]);
  await client.query('DELETE FROM model_me.media WHERE workspace_id = ANY ($1)', [workspaces]);
  await letGo(client, 'model_me.workspaces', workspaces);
  await client.query('DELETE FROM model_me.workspaces WHERE id = ANY ($1)', [workspaces]);
  // Only who is named: deleting one's last workspace is not closing one's account.
  const people = (await client.query<{ id: string }>(
    'SELECT u."id" AS id FROM model_me_auth."user" u WHERE u."id" = ANY ($1) AND NOT EXISTS (SELECT 1 FROM model_me.workspaces w WHERE w.owner_user_id = u."id")',
    [[...named, ...whole.flatMap((removal) => removal.recordIds)]],
  )).rows.map((row) => row.id);
  await letGo(client, 'model_me_auth."user"', people);
  await client.query('DELETE FROM model_me_auth."user" WHERE "id" = ANY ($1)', [people]);
}

/** Deletes the rows that point at these and would not go with them, whichever tables this version has. */
async function letGo(client: pg.Client, table: string, ids: string[]): Promise<void> {
  const { rows } = await client.query<{ name: string; column: string }>(
    `SELECT k.conrelid::regclass::text AS name, quote_ident(a.attname) AS column FROM pg_constraint k JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = k.conkey[1]
      WHERE k.contype = 'f' AND k.confrelid = $1::regclass AND k.confdeltype IN ('a', 'r') AND cardinality(k.conkey) = 1`, [table],
  );
  for (const { name, column } of rows) await client.query(`DELETE FROM ${name} WHERE ${column} = ANY ($1)`, [ids]);
}

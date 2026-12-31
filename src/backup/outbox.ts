import type pg from 'pg';
import { asOwner } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import type { Removal, RemovalLog } from './removal-log.ts';

/**
 * The way from a deletion in the database to the removal log outside it (decision 0026).
 *
 * The two cannot be written in one step. So the deletion leaves a row here in its own transaction, the
 * log gets the entry right after, and only then is anybody told that it is done. If the log cannot be reached,
 * or this process ends in between, the row is still here and is tried again every minute (src/runtime.ts).
 */
export type NoteRemoval = (tx: Tx, removal: Omit<Removal, 'at'>) => Promise<boolean>;

/** One lock for the question whether there is a removal log, held to the end of the transaction. */
const LOG_LOCK = "hashtextextended('model_me.removal_log', 0)";

/**
 * Whether this database has ever begun a removal log. If so, a process without settings for one lacks something and may not
 * erase as if none were needed (decision 0026). Asked inside the transaction that erases, before it locks anything else or as its
 * last question, so that nobody waits in a circle. Until that ends nobody begins a log, so no backup can be made that still holds what is erased here without an entry.
 */
export async function logWasBegun(tx: Pick<Tx, 'query'>): Promise<boolean> {
  await tx.query(`SELECT pg_advisory_xact_lock_shared(${LOG_LOCK})`);
  return (await tx.query('SELECT 1 FROM model_me.removal_log')).rowCount === 1;
}
/** Both statements are one transaction. It waits for whoever is erasing without a log, and the first backup comes after it. */
export async function rememberLog(pool: Pick<pg.Pool, 'query'>): Promise<void> {
  await pool.query(`SELECT pg_advisory_xact_lock(${LOG_LOCK}); INSERT INTO model_me.removal_log DEFAULT VALUES ON CONFLICT DO NOTHING`);
}
/**
 * The operator gives the backups up, on purpose (src/cli/account-command.ts). From then on this database has no removal log:
 * closings go on without an entry, and deletions that waited for one count as told. One transaction.
 */
export async function giveUpLog(client: Pick<pg.Client, 'query'>): Promise<void> {
  await client.query(`SELECT pg_advisory_xact_lock(${LOG_LOCK});
    UPDATE model_me.closings SET needs_log = false WHERE needs_log;
    UPDATE model_me.removal_outbox SET logged_at = now() WHERE logged_at IS NULL;
    DELETE FROM model_me.removal_log`);
}

export interface RemovalOutbox {
  /** Inside the transaction that deletes. Whether the log has to have it: not where there is none and never was. */
  note: NoteRemoval;
  /** For the person who pressed. `unknown` when this is no removal of theirs that is still to be told. */
  finish(userId: string, removalId: string): Promise<'finished' | 'waiting' | 'unknown'>;
  /** The same without writing or forgetting anything, for whoever opens the page again. */
  state(userId: string, removalId: string): Promise<'finished' | 'waiting' | 'unknown'>;
  /** Whether every removal of this workspace is in the log, after trying those that are not. */
  settled(workspaceId: string): Promise<boolean>;
  /** Tries everything that waits, and forgets what was told long ago. True while something waits that this process can write down. */
  drain(): Promise<boolean>;
}

interface Row { removal_id: string; workspace_id: string; record_ids: string[]; media_ids: string[]; whole_workspace: boolean; removed_at: Date; logged_at: Date | null }

/** Somebody waits for the answer. The writing goes on without them. */
const PATIENCE_MS = 10_000;
/** A log that stays away is one report an hour, not one a minute. */
const REPORT_EVERY_MS = 60 * 60_000;
const AT_ONCE = 200;

export function createRemovalOutbox({ pool, log, logger, noted, patienceMs = PATIENCE_MS }: { pool: pg.Pool; /** Absent where this process has no settings for one. What waits then goes on waiting. */ log?: RemovalLog | undefined; logger: Logger; /** Told of every note, before it is committed. */ noted?: () => void; patienceMs?: number }): RemovalOutbox {
  let reportedAt = -Infinity;
  const write = async (row: Row): Promise<void> => {
    if (!log) throw new ClassifiedError('removal_log_not_set');
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<never>((_, reject) => { timer = setTimeout(() => { reject(new ClassifiedError('storage_timeout')); }, patienceMs); });
    try {
      await Promise.race([log.record({ removalId: row.removal_id, workspaceId: row.workspace_id, recordIds: row.record_ids, mediaIds: row.media_ids, wholeWorkspace: row.whole_workspace, at: row.removed_at }), late]);
    } finally {
      clearTimeout(timer);
    }
  };
  const report = (error: unknown): void => {
    const now = performance.now();
    if (now - reportedAt < REPORT_EVERY_MS) return;
    reportedAt = now;
    logger.error('removals.not_logged', { ...diagnose(error) }, error);
  };
  /** Writes the entries of these rows, and marks each as written. False when one could not be. */
  const settle = async (rows: Row[]): Promise<boolean> => {
    for (const row of rows) {
      try {
        await write(row);
        await pool.query('UPDATE model_me.removal_outbox SET logged_at = now() WHERE removal_id = $1', [row.removal_id]);
      } catch (error) {
        report(error);
        // What stands in the way of one stands in the way of all.
        return false;
      }
    }
    return true;
  };

  const theirs = (userId: string, removalId: string): Promise<Row | undefined> =>
    asOwner(pool, userId, async (tx) => (await tx.query<Row>(
      'SELECT o.* FROM model_me.removal_outbox o JOIN model_me.workspaces w ON w.id = o.workspace_id AND w.owner_user_id = model_me.current_owner() WHERE o.removal_id = $1',
      [removalId],
    )).rows[0]);

  return {
    note: async (tx, removal) => {
      if (!log && !(await logWasBegun(tx))) return false;
      await tx.query(
        'INSERT INTO model_me.removal_outbox (removal_id, workspace_id, record_ids, media_ids, whole_workspace) VALUES ($1, $2, $3, $4, $5)',
        [removal.removalId, removal.workspaceId, removal.recordIds, removal.mediaIds, removal.wholeWorkspace],
      );
      noted?.();
      return true;
    },
    finish: async (userId, removalId) => {
      const row = await theirs(userId, removalId);
      if (!row) return 'unknown';
      if (row.logged_at === null && !(await settle([row]))) return 'waiting';
      // They are told now. If this fails the row only stays a day longer.
      await pool.query('DELETE FROM model_me.removal_outbox WHERE removal_id = $1', [removalId]).catch(() => undefined);
      return 'finished';
    },
    state: async (userId, removalId) => {
      const row = await theirs(userId, removalId);
      return row ? (row.logged_at === null ? 'waiting' : 'finished') : 'unknown';
    },
    settled: async (workspaceId) => settle((await pool.query<Row>('SELECT * FROM model_me.removal_outbox WHERE workspace_id = $1 AND logged_at IS NULL ORDER BY removed_at', [workspaceId])).rows),
    drain: async () => {
      try {
        const { rows } = await pool.query<Row>('SELECT * FROM model_me.removal_outbox WHERE logged_at IS NULL ORDER BY removed_at LIMIT $1', [AT_ONCE]);
        const done = await settle(rows);
        if (rows.length > 0 && done) {
          reportedAt = -Infinity;
          logger.info('removals.logged_late', { count: rows.length });
        }
        await pool.query("DELETE FROM model_me.removal_outbox WHERE logged_at < now() - interval '1 day'");
        // Without a log there is only something to say, and nothing to do.
        return log !== undefined && (!done || rows.length === AT_ONCE);
      } catch (error) {
        // The database is away, which readiness reports. Nothing is lost by waiting.
        logger.warn('removals.drain_failed', { ...diagnose(error) });
        return true;
      }
    },
  };
}

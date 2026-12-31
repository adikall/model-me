import type pg from 'pg';
import { asOwner, enterWorkspace, inWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import type { Allowance, UploadRefusal } from './allowance.ts';

/**
 * How much an account stores and may store (decision 0028). An account is one person; everything in
 * all their workspaces counts together.
 *
 * What is stored is counted by the database itself (V0021), in the transaction that completes or
 * removes a file. What is arriving is reserved here first, under a lock of the account, so that two
 * files at once cannot both take the last space.
 */

/** GB as disks and storage bills count them: a thousand million bytes. */
export const GB = 1_000_000_000;

/** A reservation outlives its last sign of life by this much. The upload renews it every minute. */
const HELD_FOR = "interval '10 minutes'";

/** How much the person this transaction acts for may store, or null while nothing new may come in. */
export type LimitOf = (tx: Tx) => Promise<number | null>;

export interface StorageState {
  usedBytes: number;
  /** Null while no plan is running. */
  limitBytes: number | null;
}

/** What the file routes do with an upload. Absent where the operator set no limit. */
export interface StorageGate {
  /** Before a byte is taken and without holding anything: whether a file of this size would fit now. */
  mayUpload(workspaceId: string, bytes: number): Promise<UploadRefusal | null>;
  /**
   * Holds space for a file, in the transaction that writes its row down, or later for more of it.
   * Holds as much of `upTo` as there is, or refuses when that is less than `atLeast`.
   */
  reserve(tx: Tx, mediaId: string, size: { atLeast: number; upTo: number }): Promise<{ heldBytes: number } | { refused: UploadRefusal }>;
  /** The file is still arriving. */
  renew(tx: Tx, mediaId: string): Promise<void>;
  /** The file is complete: in the transaction that makes it so, before it does. Ends the reservation, or refuses if that had run out and the space is gone. */
  settle(tx: Tx, mediaId: string, bytes: number): Promise<UploadRefusal | null>;
  /** The file was not kept. */
  release(tx: Tx, mediaId: string): Promise<void>;
  /** After the commit that kept a file. Nobody waits for it, and nothing it does can fail the upload. */
  arrived(workspaceId: string): void;
}

export interface Storage extends Allowance, StorageGate {
  state(userId: string): Promise<StorageState>;
}

const MINE = 'workspace_id IN (SELECT id FROM model_me.workspaces WHERE owner_user_id = model_me.current_owner())';

/** Bytes stored, and bytes held for files other than this one. For a transaction that acts for a person. */
async function taken(tx: Tx, except = ''): Promise<{ used: number; held: number }> {
  const row = (await tx.query<{ used: string; held: string }>(
    `SELECT (SELECT COALESCE(sum(bytes), 0) FROM model_me.storage_used WHERE ${MINE})::text AS used,
            (SELECT COALESCE(sum(bytes), 0) FROM model_me.storage_reserved WHERE ${MINE} AND expires_at > clock_timestamp() AND media_id <> $1)::text AS held`,
    [except],
  )).rows[0];
  return { used: Number(row?.used ?? 0), held: Number(row?.held ?? 0) };
}

/** Whose workspace this is. The row security of `workspaces` shows a transaction its own workspace. */
export function ownerOf(pool: pg.Pool, workspaceId: string): Promise<string | undefined> {
  return inWorkspace(pool, workspaceId, async (tx) => (await tx.query<{ owner_user_id: string }>('SELECT owner_user_id FROM model_me.workspaces WHERE id = model_me.current_workspace()')).rows[0]?.owner_user_id);
}

/**
 * Inside a workspace transaction, additionally act for the person who has the workspace, and make every
 * other upload of that person wait until this transaction ends. Library tables still show this workspace only.
 */
async function enterAccount(tx: Tx): Promise<void> {
  await tx.query(
    "SELECT set_config('model_me.owner_id', (SELECT owner_user_id FROM model_me.workspaces WHERE id = model_me.current_workspace()), true)",
  );
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('model_me.storage:' || model_me.current_owner(), 0))");
}

export function createStorage(options: { pool: pg.Pool; limitOf: LimitOf; onArrival?: (userId: string) => Promise<void> }): Storage {
  const { pool, limitOf, onArrival } = options;

  const canUpload: Allowance['canUpload'] = (userId, bytes) =>
    asOwner(pool, userId, async (tx) => {
      const limit = await limitOf(tx);
      if (limit === null) return { ok: false, reason: 'no_plan' };
      const { used, held } = await taken(tx);
      return used + held + bytes <= limit ? { ok: true } : { ok: false, reason: 'storage_full' };
    });

  const reserve: StorageGate['reserve'] = async (tx, mediaId, { atLeast, upTo }) => {
    await enterAccount(tx);
    const limit = await limitOf(tx);
    if (limit === null) return { refused: 'no_plan' };
    const { used, held } = await taken(tx, mediaId);
    const heldBytes = Math.min(upTo, limit - used - held);
    if (heldBytes < atLeast) return { refused: 'storage_full' };
    await tx.query(
      `INSERT INTO model_me.storage_reserved (workspace_id, media_id, bytes, expires_at) VALUES (model_me.current_workspace(), $1, $2, clock_timestamp() + ${HELD_FOR})
       ON CONFLICT (workspace_id, media_id) DO UPDATE SET bytes = EXCLUDED.bytes, expires_at = EXCLUDED.expires_at`,
      [mediaId, heldBytes],
    );
    return { heldBytes };
  };

  return {
    canUpload,
    reserve,
    mayUpload: async (workspaceId, bytes) => {
      const userId = await ownerOf(pool, workspaceId);
      // It is being deleted. What takes the file finds that out with the lock held, and says so: a plan would not help.
      if (userId === undefined) return null;
      const answer = await canUpload(userId, bytes);
      return answer.ok ? null : answer.reason;
    },
    renew: async (tx, mediaId) => {
      // One that ran out is not brought back: the space may be somebody else's by now. `settle` looks again.
      await tx.query(`UPDATE model_me.storage_reserved SET expires_at = clock_timestamp() + ${HELD_FOR} WHERE workspace_id = model_me.current_workspace() AND media_id = $1 AND expires_at > clock_timestamp()`, [mediaId]);
    },
    settle: async (tx, mediaId, bytes) => {
      await enterAccount(tx);
      const row = (await tx.query<{ enough: boolean }>(
        'DELETE FROM model_me.storage_reserved WHERE workspace_id = model_me.current_workspace() AND media_id = $1 RETURNING expires_at > clock_timestamp() AND bytes >= $2 AS enough',
        [mediaId, bytes],
      )).rows[0];
      // Whatever became of the plan meanwhile, a file that was let in is kept.
      if (row?.enough === true) return null;
      const limit = await limitOf(tx);
      if (limit === null) return 'no_plan';
      const { used, held } = await taken(tx);
      return used + held + bytes <= limit ? null : 'storage_full';
    },
    release: async (tx, mediaId) => {
      await tx.query('DELETE FROM model_me.storage_reserved WHERE workspace_id = model_me.current_workspace() AND media_id = $1', [mediaId]);
    },
    arrived: (workspaceId) => {
      if (!onArrival) return;
      void ownerOf(pool, workspaceId).then((userId) => (userId === undefined ? undefined : onArrival(userId))).catch(() => undefined);
    },
    state: (userId) => asOwner(pool, userId, async (tx) => ({ usedBytes: (await taken(tx)).used, limitBytes: await limitOf(tx) })),
  };
}

/** Drops reservations of uploads whose process ended without a word. */
export async function sweepReservations(pool: pg.Pool): Promise<void> {
  await pool.query('DELETE FROM model_me.storage_reserved WHERE expires_at < now()');
}

/**
 * Works out what every workspace stores from its files, and puts right what was counted wrong. Safe
 * while the service runs: a file that completes meanwhile waits a moment and is then added.
 */
export async function recountStorage(pool: pg.Pool): Promise<{ workspaces: number; corrected: number }> {
  const people = (await pool.query<{ id: string }>('SELECT "id" AS id FROM model_me_auth."user" ORDER BY "id"')).rows;
  let workspaces = 0;
  let corrected = 0;
  for (const { id: userId } of people) {
    const ids = await asOwner(pool, userId, async (tx) => (await tx.query<{ id: string }>('SELECT id FROM model_me.workspaces ORDER BY id')).rows.map((row) => row.id));
    for (const workspaceId of ids) {
      const wrong = await asOwner(pool, userId, async (tx): Promise<boolean> => {
        await enterWorkspace(tx, workspaceId);
        // Held first and added up after: whoever changes a file of this workspace now waits for this row, and adds to it.
        await tx.query('INSERT INTO model_me.storage_used (workspace_id, bytes) VALUES ($1, 0) ON CONFLICT (workspace_id) DO NOTHING', [workspaceId]);
        await tx.query('SELECT 1 FROM model_me.storage_used WHERE workspace_id = $1 FOR UPDATE', [workspaceId]);
        const changed = await tx.query(
          `UPDATE model_me.storage_used u SET bytes = f.bytes
             FROM (SELECT COALESCE(sum(size_bytes), 0) AS bytes FROM model_me.media WHERE workspace_id = $1 AND status = 'ready') f
            WHERE u.workspace_id = $1 AND u.bytes <> f.bytes`,
          [workspaceId],
        );
        return (changed.rowCount ?? 0) > 0;
      }).catch((error: unknown) => {
        // 23503: the workspace this count belongs to was deleted since it was listed. There is nothing to count.
        if ((error as { code?: unknown }).code === '23503') return undefined;
        throw error;
      });
      if (wrong === undefined) continue;
      workspaces += 1;
      if (wrong) corrected += 1;
    }
  }
  return { workspaces, corrected };
}

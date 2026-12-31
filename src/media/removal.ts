import type pg from 'pg';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import type { MediaStore } from './store.ts';

/**
 * Deletes the stored files of a removal that has just been committed.
 *
 * Nobody waits for it: the records are gone, and the cleanup list points at every file since the
 * same transaction. So whatever goes wrong here, or if this process ends first, the next sweep
 * deletes what is left.
 */
export function createFileRemover(options: { pool: pg.Pool; store: MediaStore; logger: Logger }): (workspaceId: string, mediaIds: string[]) => void {
  const { pool, store, logger } = options;
  const removeAll = async (workspaceId: string, mediaIds: string[]): Promise<void> => {
    let failed = 0;
    let failure: unknown;
    for (const mediaId of mediaIds) {
      try {
        await store.remove(workspaceId, mediaId);
        await pool.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = $1 AND media_id = $2', [workspaceId, mediaId]);
      } catch (error) {
        failed += 1;
        failure = error;
      }
    }
    if (failed > 0) logger.warn('files.removal_incomplete', { count: failed, ...diagnose(failure) });
  };
  return (workspaceId, mediaIds) => { void removeAll(workspaceId, mediaIds); };
}

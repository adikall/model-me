import type pg from 'pg';
import type { Tx } from '../db/tx.ts';
import { newId } from '../ids.ts';
import type { ErrorCode } from '../ops/errors.ts';
import { joinProject } from './projects.ts';
import { insertReference } from './store.ts';

/**
 * One upload of several files. An agent says the names of the files it will send, every name gets a
 * one-time address of its own, and the files are saved by those names (decision 0019).
 *
 * A name stands here only until its file is saved. These functions take a transaction that acts for
 * one workspace, like those in store.ts: an upload of another workspace does not exist here.
 */

/** The names stay this much longer than the files they wait for, so that a file never outlives its name. */
const LONGER_MS = 60 * 60_000;

/** Two spellings of one accent are one name, whichever system wrote it down. */
export const sameName = (name: string): string => name.normalize('NFC');

export type Arrival =
  | { state: 'awaited' }
  /** Bytes are coming in, or the process that took them ended. */
  | { state: 'arriving' }
  | { state: 'refused'; code: string }
  | { state: 'ready'; mediaId: string; mediaType: 'image' | 'video' | 'audio' }
  | { state: 'saved'; referenceId: string };

export interface UploadFile { position: number; name: string; arrival: Arrival }

/**
 * Everything in one upload, held until the transaction ends, or null when there is no such upload.
 * A saved file is known by the name its reference has now.
 */
export async function openUpload(tx: Tx, uploadId: string): Promise<UploadFile[] | null> {
  // Locked first and read after: whoever waited here sees what the one before did.
  const held = await tx.query('SELECT 1 FROM model_me.upload_files WHERE upload_id = $1 AND expires_at > now() ORDER BY position FOR UPDATE', [uploadId]);
  if (held.rowCount === 0) return null;
  await tx.query('SELECT 1 FROM model_me.media WHERE id IN (SELECT media_id FROM model_me.upload_files WHERE upload_id = $1) ORDER BY id FOR UPDATE', [uploadId]);
  const result = await tx.query<{ position: number; name: string | null; refused: string | null; media_id: string | null; status: string | null; media_type: 'image' | 'video' | 'audio' | null; reference_id: string | null; file_name: string | null }>(
    `SELECT u.position, u.name, u.refused, u.media_id, m.status, m.media_type, r.id AS reference_id, r.file_name
       FROM model_me.upload_files u
       LEFT JOIN model_me.media m ON m.workspace_id = u.workspace_id AND m.id = u.media_id
       LEFT JOIN model_me.refs r ON r.workspace_id = u.workspace_id AND r.media_id = u.media_id
      WHERE u.upload_id = $1 ORDER BY u.position`,
    [uploadId],
  );
  return result.rows.flatMap((row): UploadFile[] => {
    const name = row.name ?? row.file_name;
    if (name === null) return [];
    const arrival = ((): Arrival => {
      if (row.reference_id !== null) return { state: 'saved', referenceId: row.reference_id };
      if (row.media_id !== null) return row.status === 'ready' && row.media_type !== null ? { state: 'ready', mediaId: row.media_id, mediaType: row.media_type } : { state: 'arriving' };
      return row.refused === null ? { state: 'awaited' } : { state: 'refused', code: row.refused };
    })();
    return [{ position: row.position, name, arrival }];
  });
}

/** Writes down names that will be sent, in a new upload or in one that was opened, and says which position each has. A person's files may go into a project. */
export async function addNames(tx: Tx, uploadId: string | undefined, names: string[], waitsMs: number, projectId: string | null = null): Promise<{ uploadId: string; positions: number[] }> {
  const id = uploadId ?? newId('upl');
  const result = await tx.query<{ position: number }>(
    `INSERT INTO model_me.upload_files (workspace_id, upload_id, position, name, expires_at, project_id)
     SELECT model_me.current_workspace(), $1, n + COALESCE((SELECT max(position) FROM model_me.upload_files WHERE upload_id = $1), 0), name, now() + $3::bigint * interval '1 millisecond', $4
       FROM unnest($2::text[]) WITH ORDINALITY AS given(name, n) RETURNING position`,
    [id, names, waitsMs + LONGER_MS, projectId],
  );
  return { uploadId: id, positions: result.rows.map((row) => row.position).sort((a, b) => a - b) };
}

/** From here on the name is a matter of the reference, so that a correction or a removal really takes it away. */
export async function forgetNames(tx: Tx, uploadId: string, positions: number[]): Promise<void> {
  await tx.query('UPDATE model_me.upload_files SET name = NULL WHERE upload_id = $1 AND position = ANY($2::int[])', [uploadId, positions]);
}

/** Which file of which upload an address takes. */
export interface Place { uploadId: string; position: number }
/** Holds the place until the transaction ends. True while its file is still wanted: not saved, and no other one is complete. */
async function wanted(tx: Tx, { uploadId, position }: Place): Promise<boolean> {
  // Two steps, so that whoever waited for the lock sees the file that was complete first.
  await tx.query('SELECT 1 FROM model_me.upload_files WHERE upload_id = $1 AND position = $2 FOR UPDATE', [uploadId, position]);
  const result = await tx.query(
    `SELECT 1 FROM model_me.upload_files u LEFT JOIN model_me.media m ON m.workspace_id = u.workspace_id AND m.id = u.media_id
      WHERE u.upload_id = $1 AND u.position = $2 AND u.name IS NOT NULL AND m.status IS DISTINCT FROM 'ready'`,
    [uploadId, position],
  );
  return result.rowCount === 1;
}

/** The first byte of a file is about to be taken. */
export async function startArriving(tx: Tx, place: Place, mediaId: string): Promise<void> {
  if (await wanted(tx, place)) await tx.query('UPDATE model_me.upload_files SET media_id = $3, refused = NULL WHERE upload_id = $1 AND position = $2', [place.uploadId, place.position, mediaId]);
}

/** The file is complete. False when its place is gone, or when the same file was sent twice and the other one was first. */
export async function arrived(tx: Tx, place: Place, mediaId: string, waitsMs: number): Promise<boolean> {
  if (!(await wanted(tx, place))) return false;
  await tx.query(
    `UPDATE model_me.upload_files SET media_id = $3, refused = NULL, expires_at = now() + $4::bigint * interval '1 millisecond' WHERE upload_id = $1 AND position = $2`,
    [place.uploadId, place.position, mediaId, waitsMs + LONGER_MS],
  );
  return true;
}

/**
 * Saves a person's file the moment it is complete, in the same transaction: with its own name, into the
 * project it was sent for, and nothing said about it. Bytes the library has already are not saved twice;
 * then the file it has joins the project, and the one that arrived is `spare`. The caller has taken its turn
 * for these bytes, so that the same file sent twice at once is one file, too.
 */
export async function saveArrived(tx: Tx, { uploadId, position }: Place, mediaId: string, sha256: Buffer, userId: string): Promise<{ referenceId: string; spare: boolean }> {
  const place = (await tx.query<{ name: string; project_id: string | null }>('SELECT name, project_id FROM model_me.upload_files WHERE upload_id = $1 AND position = $2', [uploadId, position])).rows[0];
  if (!place) throw new Error('an upload lost its place while it was held');
  const there = (await tx.query<{ id: string }>(
    `SELECT r.id FROM model_me.media m JOIN model_me.refs r ON r.workspace_id = m.workspace_id AND r.media_id = m.id WHERE m.sha256 = $1 ORDER BY r.created_at, r.id LIMIT 1`,
    [sha256],
  )).rows[0]?.id;
  const referenceId = there ?? (await insertReference(tx, { mediaId, origin: 'unknown', description: '', fileName: place.name, sceneId: null, createdBy: userId, place: 0 }));
  // A project that was removed meanwhile does not keep the file out of the library.
  if (place.project_id !== null) await joinProject(tx, place.project_id, [referenceId]);
  await forgetNames(tx, uploadId, [position]);
  if (there !== undefined) await tx.query('DELETE FROM model_me.media WHERE id = $1', [mediaId]);
  return { referenceId, spare: there !== undefined };
}

/** Before saveArrived. Asked with the turn in the workspace taken, and before the storage of the person or any row is held (decision 0028). */
export async function oneOfThese(tx: Tx, sha256: Buffer): Promise<void> {
  await tx.query("SELECT pg_advisory_xact_lock(hashtextextended('model_me.bytes:' || model_me.current_workspace() || $1, 0))", [sha256.toString('hex')]);
}

/**
 * Drops the record of a file that was not kept. False when it is complete after all: the answer to a COMMIT can be
 * lost, and then the file is saved, or may be any moment, though whoever sent it was told that something failed.
 */
export async function dropUnfinished(tx: Tx, place: Place, mediaId: string, code: ErrorCode | 'interrupted'): Promise<boolean> {
  // In the order in which `arrived` takes them. A commit that is still under way is waited for here.
  await tx.query('SELECT 1 FROM model_me.upload_files WHERE upload_id = $1 AND position = $2 FOR UPDATE', [place.uploadId, place.position]);
  const row = (await tx.query<{ status: string }>('SELECT status FROM model_me.media WHERE id = $1 FOR UPDATE', [mediaId])).rows[0];
  if (row?.status === 'ready') return false;
  await notArrived(tx, place, mediaId, code);
  await tx.query('DELETE FROM model_me.media WHERE id = $1', [mediaId]);
  return true;
}

/** The file was not kept, and why. Says nothing about a place that another file has taken meanwhile. */
export async function notArrived(tx: Tx, place: Place, mediaId: string | null, code: ErrorCode | 'interrupted'): Promise<void> {
  await tx.query(
    'UPDATE model_me.upload_files SET media_id = NULL, refused = $4 WHERE upload_id = $1 AND position = $2 AND name IS NOT NULL AND media_id IS NOT DISTINCT FROM $3',
    [place.uploadId, place.position, mediaId, code],
  );
}

/** Removes the names of uploads that are over. The rows of saved files, which hold none, go as well. */
export async function sweepUploads(pool: pg.Pool): Promise<void> {
  await pool.query('DELETE FROM model_me.upload_files WHERE expires_at < now()');
}

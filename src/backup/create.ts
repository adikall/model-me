import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { DatabaseConnection } from '../config/index.ts';
import { closeSocket } from '../db/migrations.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { MediaStore } from '../media/store.ts';
import { createTurns } from '../turns.ts';
import { VERSION } from '../version.ts';
import { readFile, readHistory } from './check.ts';
import { connect, withSnapshot } from './database.ts';
import { databaseName, deleteManifest, finishedBackups, LOG_MARGIN_MS, mediaName, newBackupId, readManifest, writeManifest } from './manifest.ts';
import type { BackedUpFile, Manifest } from './manifest.ts';
import type { Listed } from './place.ts';
import { createRemovalLog, removedFiles } from './removal-log.ts';
import { backupsToKeep } from './retention.ts';
import { sealedSize } from './seal.ts';
import { again, each, readToTheEnd } from './vault.ts';
import type { Vault } from './vault.ts';

export interface CreateOptions {
  vault: Vault;
  /** A direct connection, as a role that sees every row. */
  connection: DatabaseConnection;
  connectionTimeoutMs: number;
  store: MediaStore;
  keepDays: number;
  /** Copies files that are there already once more, over the old copy. */
  copyAgain?: boolean;
  /** Also reads again the files whose turn has come of those that are there already (`turnHasCome`). */
  readAgain?: boolean;
  signal?: AbortSignal;
  now?: () => Date;
  /** Between the copy of the database and the copy of the files. For tests. */
  afterSnapshot?: () => Promise<void>;
  heartbeatMs?: number;
  /** How long the database may take to say that this backup is still alone. */
  answerWithinMs?: number;
}

export interface Created {
  manifest: Manifest;
  copied: number;
  /** Bytes of the files that were copied now, before they were sealed. */
  copiedBytes: number;
  /** Files that were there already. Of these, so many were read again and compared; the others go by their name and size. */
  there: number;
  readAgain: number;
  /** Of those that were read again, the ones that were damaged and were copied anew from the library. */
  repaired: number;
  /** Backups that were deleted because they are old. */
  thinned: number;
  /** Why nothing old was cleared away, when that failed. The new backup is complete all the same. */
  thinningFailed?: unknown;
}

/** Arbitrary constant, like the one of the migrations. */
const BACKUP_LOCK_KEY = '4914007712302';
const FILES_AT_ONCE = 4;
const ABANDONED_AFTER_MS = 86_400_000;
const ANSWER_WITHIN_MS = 5_000;
/** So many files are deleted after one look whether this backup is still alone. */
const FILES_AT_A_LOOK = 20;
/** Within this time every file in the place is read again once. With the time between two backups that is about 30 days. */
const READ_AGAIN_WITHIN_MS = 28 * 86_400_000;

/**
 * Whether the turn of an object came between two moments. Its name, which is as good as random, gives each a fixed
 * place in the round. So nothing has to be remembered about single files, every backup reads about the same
 * share, and one after a pause reads what came due in the pause.
 */
export function turnHasCome(item: string, from: number, until: number): boolean {
  const place = (parseInt(item.slice(0, 12), 16) / 16 ** 12) * READ_AGAIN_WITHIN_MS;
  const round = (at: number): number => Math.floor((at - place) / READ_AGAIN_WITHIN_MS);
  return round(until) > round(from);
}

/** The one connection of a backup, asked one thing after the other. */
type Ask = <T>(work: (client: pg.Client) => Promise<T>) => Promise<T>;

/** At most one backup of an installation at a time. The lock is that of a connection, so it cannot outlive a crash. */
async function alone<T>(options: CreateOptions, work: (ask: Ask, signal: AbortSignal, stillAlone: () => Promise<boolean>) => Promise<T>): Promise<T> {
  const turns = createTurns();
  const client = await connect(options.connection, options.connectionTimeoutMs);
  const lost = new AbortController();
  const signal = AbortSignal.any([lost.signal, ...(options.signal ? [options.signal] : [])]);
  let beat: NodeJS.Timeout | undefined;
  try {
    const got = (await client.query<{ free: boolean; pid: number }>('SELECT pg_try_advisory_lock($1::bigint) AS free, pg_backend_pid() AS pid', [BACKUP_LOCK_KEY])).rows[0];
    if (got?.free !== true) throw new ClassifiedError('backup_already_running');
    // It also keeps a database awake that sleeps when nobody asks it anything. A pooled address may answer from another connection, which has no lock.
    const ask: Ask = (asked) => turns.take('connection', () => asked(client));
    const stillAlone = async (): Promise<boolean> => {
      let timer: NodeJS.Timeout | undefined;
      // A connection that went silent is as good as lost: the server may have let the lock go long ago.
      const silence = new Promise<boolean>((resolve) => { timer = setTimeout(() => { resolve(false); }, options.answerWithinMs ?? ANSWER_WITHIN_MS); });
      const same = await Promise.race([ask(() => client.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).then(({ rows }) => rows[0]?.pid === got.pid, () => false), silence]);
      clearTimeout(timer);
      if (!same) {
        lost.abort();
        // So that nothing else waits for an answer on it either.
        closeSocket(client);
      }
      return !lost.signal.aborted;
    };
    const check = (): void => { if (turns.size() === 0) void stillAlone(); };
    client.on('error', () => { lost.abort(); });
    beat = setInterval(check, options.heartbeatMs ?? 30_000);
    return await work(ask, signal, stillAlone);
  } catch (error) {
    if (lost.signal.aborted) throw new ClassifiedError('backup_lock_lost', { cause: error });
    if (options.signal?.aborted === true) throw new ClassifiedError('interrupted', { cause: error });
    throw error;
  } finally {
    clearInterval(beat);
    await client.end().catch(() => undefined);
  }
}

/**
 * Makes one backup: first the database as of one moment, then every file it speaks of, and last the manifest.
 *
 * A file never changes once it is saved, and its record is there before anybody can use it. So the only thing that
 * can happen between the two copies is that a file is removed. Then its record is gone from the live
 * database too, the manifest says so, and a restore leaves it out. What is saved meanwhile is in the next backup.
 */
export function createBackup(options: CreateOptions): Promise<Created> {
  const { vault, store, now = () => new Date() } = options;
  return alone(options, async (ask, signal, stillAlone) => {
    const go = (): void => { signal.throwIfAborted(); };
    const backupId = newBackupId(now());
    const { snapshot, log, history, database } = await ask((client) => withSnapshot(client, async (found) => {
      // Before the first byte: the place has to be this installation's, with the whole of its removal log.
      const removalLog = createRemovalLog(vault, () => Promise.resolve(found.instanceId), { known: () => Promise.resolve(found.logBegun), remember: () => Promise.resolve() });
      await removalLog.begin();
      return { snapshot: found, log: removalLog, history: await readHistory(vault, removalLog, found.takenAt, true), database: await vault.put(databaseName(backupId), found.rows(), signal) };
    }));
    await options.afterSnapshot?.();

    const there: Map<string, Listed> = await vault.place.list('media');
    const files: BackedUpFile[] = [];
    const goneMeanwhile: BackedUpFile[] = [];
    const missing: BackedUpFile[] = [];
    let copied = 0;
    let copiedBytes = 0;
    let alreadyThere = 0;
    let readAgain = 0;
    let repaired = 0;
    const lastReadUntil = history.newest ? new Date(history.newest.readAgainUntil) : now();
    // What the last backup could not copy may lie there all the same, damaged and of the right size. It is no copy until it was made anew.
    const knownBad = new Set(history.newest?.missing.map((file) => mediaName(vault, file)));
    const readAgainUntil = options.readAgain === true && now() > lastReadUntil ? now() : lastReadUntil;
    await each(snapshot.files, FILES_AT_ONCE, async (file) => {
      go();
      const name = mediaName(vault, file);
      const item = name.slice('media/'.length);
      const lies = there.get(item)?.size === sealedSize(file.size);
      let damaged = lies && knownBad.has(name);
      if (lies && !damaged && options.copyAgain !== true) {
        alreadyThere += 1;
        if (turnHasCome(item, lastReadUntil.getTime(), readAgainUntil.getTime())) {
          damaged = (await readFile(vault, file, readToTheEnd)) !== undefined;
          readAgain += 1;
        }
        if (!damaged) {
          files.push(file);
          return;
        }
      }
      const problem = await again(() => copy(vault, store, file, name, signal), signal);
      if (problem === undefined) {
        files.push(file);
        copied += 1;
        if (damaged) repaired += 1;
        copiedBytes += file.size;
        return;
      }
      // The original is gone or damaged. What lies here may be whole all the same, and is then the last copy there is.
      if (lies && (await readFile(vault, file, readToTheEnd)) === undefined) {
        files.push(file);
        return;
      }
      // A stored file goes only after its removal was committed, so the live database knows by now.
      const still = await ask((client) => client.query('SELECT 1 FROM model_me.refs WHERE workspace_id = $1 AND media_id = $2', [file.workspaceId, file.mediaId]));
      (still.rowCount === 0 ? goneMeanwhile : missing).push(file);
    });

    await log.repair(history.since);
    const removals = await log.readAll(history.since);
    // Nothing that was known when this backup began, or that an earlier one names, may be missing from what this one says.
    history.assertWhole(removals);
    const inOrder = (list: BackedUpFile[]): BackedUpFile[] => list.sort((a, b) => (a.referenceId < b.referenceId ? -1 : 1));
    const manifest: Manifest = {
      format: 1,
      backupId,
      instanceId: snapshot.instanceId,
      takenAt: snapshot.takenAt.toISOString(),
      version: VERSION,
      migrations: snapshot.migrations,
      database: { ...database, rows: snapshot.counts },
      files: inOrder(files),
      goneMeanwhile: inOrder(goneMeanwhile),
      missing: inOrder(missing),
      removals: [...removals].map(([name, removal]) => ({ name, at: removal.at.toISOString() })),
      readAgainUntil: readAgainUntil.toISOString(),
    };
    // With the lock gone somebody else may be clearing away what this manifest is about to name.
    await stillAlone();
    go();
    let undisturbed: boolean;
    try {
      await writeManifest(vault, manifest);
    } finally {
      // Another backup may have begun since the last look, and have cleared away what this one counts on. Then it does not
      // count itself. Also when the write failed: it may have arrived all the same.
      undisturbed = await stillAlone();
      if (!undisturbed) await again(() => deleteManifest(vault, backupId)).catch(() => undefined);
    }
    if (!undisturbed) throw new ClassifiedError('backup_lock_lost');

    const result: Created = { manifest, copied, copiedBytes, there: alreadyThere, readAgain, repaired, thinned: 0 };
    try {
      const mayDelete = async (): Promise<void> => {
        go();
        if (!(await stillAlone())) throw new ClassifiedError('backup_lock_lost');
      };
      const { thinned, oldest, writtenAt } = await thin(vault, manifest, (backups) => backupsToKeep(backups, now(), options.keepDays), removedFiles(removals.values()), mayDelete);
      result.thinned = thinned;
      // Only now, with the old backups really gone and every other one read, is it known which entries no backup needs any more.
      await log.forgetBefore(new Date(oldest - LOG_MARGIN_MS), mayDelete);
      await mayDelete();
      await vault.place.tidy(writtenAt - ABANDONED_AFTER_MS);
    } catch (error) {
      result.thinningFailed = signal.aborted ? new ClassifiedError(lostOr(options), { cause: error }) : error;
    }
    return result;
  });
}

const lostOr = (options: CreateOptions): 'interrupted' | 'backup_lock_lost' => (options.signal?.aborted === true ? 'interrupted' : 'backup_lock_lost');

/** Copies one file and checks it on the way. Answers `damaged` or `missing` when the original is, and nothing when it was copied. */
async function copy(vault: Vault, store: MediaStore, file: BackedUpFile, name: ReturnType<typeof mediaName>, signal: AbortSignal): Promise<'missing' | 'damaged' | undefined> {
  const found = { damaged: false };
  const checked = async function* (): AsyncGenerator<Buffer> {
    const hash = createHash('sha256');
    let size = 0;
    for await (const chunk of (await store.read(file.workspaceId, file.mediaId)) as AsyncIterable<Buffer>) {
      hash.update(chunk);
      size += chunk.length;
      yield chunk;
    }
    found.damaged = size !== file.size || hash.digest('hex') !== file.sha256;
    // Thrown before the end is written, so that nothing damaged takes the place of a good copy.
    if (found.damaged) throw new ClassifiedError('stored_file_missing');
  };
  try {
    await vault.put(name, checked(), signal);
    return undefined;
  } catch (error) {
    if (found.damaged) return 'damaged';
    if (diagnose(error).reason === 'stored_file_missing') return 'missing';
    throw error;
  }
}

/**
 * Deletes what no backup that stays needs any more. A file that was removed for good is not kept for the sake of an older one: no restore would bring it back.
 *
 * All of it is decided from one list, read here. `mayDelete` asks before every deletion whether this backup is still alone. But
 * the lock may go right after the answer, so nothing here takes what a newer backup counts on, with the lock or without:
 *
 * - A backup that is newer than this one, or that is not in the list, stays with its copy of the database.
 * - A file goes at once only when some manifest of the list names it and the database, as this backup saw it, does not.
 *   Its record was deleted by then and never comes back, so no newer backup can name it. A file that
 *   this one lists as missing stays: a newer one may just have copied it.
 * - What no manifest of the list speaks of stays until it is a day older than this backup's own copy of the database. Both times are the
 *   storage's, so its clock and that of this computer may differ. What was written later than that copy is never old.
 *
 * Answers also the moment that the oldest backup shows, by the clock of the database, and when this one was written, by that of the storage.
 */
async function thin(vault: Vault, current: Manifest, kept: (backupIds: string[]) => Set<string>, removed: (file: BackedUpFile) => boolean, mayDelete: () => Promise<void>): Promise<{ thinned: number; oldest: number; writtenAt: number }> {
  const { place } = vault;
  const finished = await finishedBackups(vault);
  const keep = kept(finished);
  const needed = new Set([...current.files, ...current.missing].map((file) => mediaName(vault, file)));
  const published = new Set<string>();
  const expired: string[] = [];
  let oldest = Date.parse(current.takenAt);
  for (const backupId of finished) {
    // Also when a clock was set back since the last one.
    if (backupId === current.backupId) continue;
    const mayGo = !keep.has(backupId) && backupId < current.backupId;
    const found = await readManifest(vault, backupId).catch((error: unknown) => {
      // One that stays and cannot be read ends the thinning: nobody knows what it needs.
      if (!mayGo || diagnose(error).reason !== 'backup_damaged') throw error;
      return undefined;
    });
    const takenAt = found ? Date.parse(found.takenAt) : -Infinity;
    const goes = mayGo && takenAt < Date.parse(current.takenAt);
    if (goes) expired.push(backupId);
    else oldest = Math.min(oldest, takenAt);
    for (const file of found?.files ?? []) {
      published.add(mediaName(vault, file));
      if (!goes && !removed(file)) needed.add(mediaName(vault, file));
    }
  }
  const copies = await place.list('database');
  const writtenAt = copies.get(current.backupId)?.writtenAt ?? NaN;
  const abandoned = (copy: Listed): boolean => writtenAt - copy.writtenAt > ABANDONED_AFTER_MS;
  const media = [...(await place.list('media'))].filter(([item, copy]) => !needed.has(`media/${item}`) && (published.has(`media/${item}`) || abandoned(copy)));

  for (const backupId of expired) {
    await mayDelete();
    await deleteManifest(vault, backupId);
  }
  // Also the copies of backups that were never finished.
  for (const [backupId, copy] of copies) {
    if (!expired.includes(backupId) && (finished.includes(backupId) || !abandoned(copy))) continue;
    await mayDelete();
    await place.remove(`database/${backupId}`);
  }
  for (let at = 0; at < media.length; at += FILES_AT_A_LOOK) {
    await mayDelete();
    await each(media.slice(at, at + FILES_AT_A_LOOK), FILES_AT_ONCE, ([item]) => place.remove(`media/${item}`));
  }
  return { thinned: expired.length, oldest, writtenAt };
}

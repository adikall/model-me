import { createHash } from 'node:crypto';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { databaseName, finishedBackups, LOG_MARGIN_MS, mediaName, readManifest } from './manifest.ts';
import type { BackedUpFile, Manifest } from './manifest.ts';
import { createRemovalLog, joined, removedFiles } from './removal-log.ts';
import type { Removal, SealedRemovalLog } from './removal-log.ts';
import { again, each, readToTheEnd } from './vault.ts';
import type { Vault } from './vault.ts';

export interface Contents { manifest: Manifest; removals: Removal[]; /** Entries whose mark or name in the index is gone. They are whole. */ incomplete: number; removed: (file: Pick<BackedUpFile, 'workspaceId' | 'mediaId' | 'referenceId'>) => boolean }

/** `latest`, or one by its id. */
export async function chosen(vault: Vault, which: string): Promise<string> {
  if (which !== 'latest') return which;
  const latest = (await finishedBackups(vault)).at(-1);
  if (latest === undefined) throw new ClassifiedError('backup_not_found');
  return latest;
}

type Told = Pick<Manifest, 'takenAt' | 'removals' | 'missing' | 'readAgainUntil'>;

export interface History {
  /** Entries from before this moment matter to none of the backups that are asked about. */
  since: Date;
  removals: Map<string, Removal>;
  /** Fails with `removal_log_damaged` when these entries lack one that a manifest names and a backup still needs. */
  assertWhole: (removals: ReadonlyMap<string, Removal>) => void;
  /** The newest backup that can be read, by the clock of the database. */
  newest: Told | undefined;
}

/**
 * The removal log, compared with what every manifest that can be read says about it. An entry that is lost shows
 * by its mark and by the index. One that is lost together with both shows by any backup made after it. Entries
 * from long before `oldest`, or before any backup there is when `all` are asked about, may have been cleared away, and
 * matter to none. All of these times are the database's, so the clock of this computer decides nothing.
 */
export async function readHistory(vault: Vault, log: SealedRemovalLog, oldest: Date, all: boolean): Promise<History> {
  const told: Told[] = [];
  for (const backupId of await finishedBackups(vault)) {
    const found = await readManifest(vault, backupId).catch((error: unknown) => {
      // The newest may be the very one that is damaged, and an older one is restored for that reason. Or it was cleared away just now.
      if (['backup_damaged', 'backup_not_found', 'backup_unfinished'].includes(diagnose(error).reason ?? '')) return undefined;
      throw error;
    });
    if (found) told.push({ takenAt: found.takenAt, removals: found.removals, missing: found.missing, readAgainUntil: found.readAgainUntil });
  }
  const since = new Date(Math.min(oldest.getTime(), ...(all ? told.map((one) => Date.parse(one.takenAt)) : [])) - LOG_MARGIN_MS);
  const named = new Set(told.flatMap((one) => one.removals).filter(({ at }) => Date.parse(at) >= since.getTime()).map(({ name }) => name));
  // After the manifests: an entry one of them names was there before it.
  const removals = await log.readAll(since);
  const assertWhole: History['assertWhole'] = (entries) => { if ([...named].some((name) => !entries.has(name))) throw new ClassifiedError('removal_log_damaged'); };
  assertWhole(removals);
  for (const [name, { at }] of removals) if (at >= since) named.add(name);
  return { since, removals, assertWhole, newest: told.sort((a, b) => Date.parse(a.takenAt) - Date.parse(b.takenAt)).at(-1) };
}

/** Everything a restore has to know before it touches anything: the manifest, and the whole removal log of the same installation. */
export async function readContents(vault: Vault, which: string): Promise<Contents> {
  const backupId = await chosen(vault, which);
  const manifest = await readManifest(vault, backupId);
  const log = createRemovalLog(vault, () => Promise.resolve(manifest.instanceId));
  const history = await readHistory(vault, log, new Date(manifest.takenAt), false);
  const removals = joined(history.removals.values());
  return { manifest, removals, incomplete: (await log.incomplete(history.since)).length, removed: removedFiles(removals) };
}

export type FileProblem = BackedUpFile & { problem: 'missing' | 'damaged' };

/** Reads one file of a backup to the end and hands on what was checked. Answers what is wrong with it, if something is. */
export async function readFile(vault: Vault, file: BackedUpFile, use: (content: AsyncGenerator<Buffer>) => Promise<void>): Promise<FileProblem['problem'] | undefined> {
  let wrong: FileProblem['problem'] | undefined;
  try {
    await again(async () => {
      const content = await vault.open(mediaName(vault, file));
      const compared = async function* (): AsyncGenerator<Buffer> {
        const hash = createHash('sha256');
        let size = 0;
        for await (const chunk of content) {
          hash.update(chunk);
          size += chunk.length;
          yield chunk;
        }
        if (size !== file.size || hash.digest('hex') !== file.sha256) throw new ClassifiedError('backup_damaged');
      };
      await use(compared());
    });
  } catch (error) {
    const { reason } = diagnose(error);
    if (reason === 'stored_file_missing') wrong = 'missing';
    // Whoever reads files has read a manifest with this key, so it is not the key that is wrong.
    else if (reason === 'backup_damaged' || reason === 'backup_key_wrong') wrong = 'damaged';
    else throw error;
  }
  return wrong;
}

/** Reads a whole backup as a restore would, and writes nothing. */
export async function checkBackup(vault: Vault, which: string): Promise<{ manifest: Manifest; problems: FileProblem[]; intact: number; incomplete: number }> {
  const { manifest, removed, incomplete } = await readContents(vault, which);
  await readDatabase(vault, manifest);
  const problems: FileProblem[] = manifest.missing.filter((file) => !removed(file)).map((file) => ({ ...file, problem: 'missing' }));
  const known = problems.length;
  const wanted = manifest.files.filter((file) => !removed(file));
  await each(wanted, 4, async (file) => {
    const problem = await readFile(vault, file, readToTheEnd);
    if (problem) problems.push({ ...file, problem });
  });
  return { manifest, problems, intact: wanted.length - (problems.length - known), incomplete };
}

/** The copy of the database is not there, or its head is damaged, although its manifest was read. */
function gone(error: unknown): never {
  throw ['stored_file_missing', 'backup_key_wrong'].includes(diagnose(error).reason ?? '') ? new ClassifiedError('backup_damaged') : error;
}

/** Reads the copy of the database to the end. */
export const readDatabase = async (vault: Vault, manifest: Manifest): Promise<void> => {
  await vault.open(databaseName(manifest.backupId), manifest.database).then(readToTheEnd).catch(gone);
};

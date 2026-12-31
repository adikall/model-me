import { checkBackup } from '../backup/check.ts';
import type { FileProblem } from '../backup/check.ts';
import { loadBackupConfig } from '../backup/command-config.ts';
import { createBackup } from '../backup/create.ts';
import { instanceOf } from '../backup/database.ts';
import { finishedBackups, readManifest, takenAtOf } from '../backup/manifest.ts';
import type { Manifest } from '../backup/manifest.ts';
import { createPlace, holdsNothing, openStore } from '../backup/place.ts';
import { createRemovalLog } from '../backup/removal-log.ts';
import { restoreBackup } from '../backup/restore.ts';
import { reportCreated } from '../backup/schedule.ts';
import { createVault } from '../backup/vault.ts';
import { inWords } from '../backup/words.ts';
import { ConfigError } from '../config/index.ts';
import { loadMigrations } from '../db/migrations.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';

const USAGE = `backup create [--copy-again]   make a backup; --copy-again also copies files again that are there already
backup list                    show the finished backups
backup check [id]              read a backup to the end and compare every checksum (the newest one if no id is given)
backup restore <id|latest>     bring a backup back into an empty database and an empty store
backup new-place               begin a removal log in the empty place that the settings name now, after a move on purpose`;

const megabytes = (bytes: number): string => `${(bytes / 1_000_000).toFixed(1)} MB`;
const total = (manifest: Manifest): number => manifest.files.reduce((sum, file) => sum + file.size, 0);
const counted = (count: number, what: string, many = `${what}s`): string => `${count} ${count === 1 ? what : many}`;
const about = (manifest: Manifest): string => `${manifest.backupId}  ${manifest.takenAt}  ${counted(manifest.files.length, 'file')}, ${megabytes(total(manifest))}${manifest.missing.length > 0 ? `, ${manifest.missing.length} missing` : ''}`;

/**
 * The commands for backups (docs/operations/backup.md). What they print is for the operator who runs them: ids, counts,
 * times and fixed words, never a name. The log lines go to `logger`, as those of the service do.
 *
 * Returns the process exit code: 0 everything is there, 1 it failed, 2 usage, 3 it was done but files are missing.
 */
export async function runBackupCommand(args: readonly string[], env: NodeJS.ProcessEnv, print: (line: string) => void, logger: Logger, signal?: AbortSignal): Promise<number> {
  const [given, ...rest] = args;
  const command = (['create', 'list', 'check', 'restore', 'new-place'] as const).find((name) => name === given);
  const valid = command === 'create' ? rest.length === 0 || (rest.length === 1 && rest[0] === '--copy-again')
    : command === 'list' || command === 'new-place' ? rest.length === 0
    : command === 'check' ? rest.length <= 1
    : command === 'restore' && rest.length === 1;
  if (!valid || command === undefined) {
    print(USAGE);
    return 2;
  }
  const missing = (problems: FileProblem[]): number => {
    if (problems.length === 0) return 0;
    print('');
    print(`${counted(problems.length, 'file is', 'files are')} not there. Workspace, reference and what is wrong:`);
    for (const { workspaceId, referenceId, problem } of problems) print(`  ${workspaceId}  ${referenceId}  ${problem}`);
    return 3;
  };
  const restore = { wrote: false };
  try {
    const config = loadBackupConfig(command, env);
    const vault = createVault(createPlace(config.backup.place), config.backup.key);
    if (command === 'list') {
      const ids = await finishedBackups(vault);
      if (ids.length === 0) print('There is no finished backup in this place.');
      for (const id of ids) {
        const manifest = await readManifest(vault, id).catch((error: unknown) => {
          const { reason } = diagnose(error);
          if (reason === 'backup_damaged') return undefined;
          throw error;
        });
        print(manifest ? about(manifest) : `${id}  ${takenAtOf(id)?.toISOString() ?? ''}  its manifest is damaged`);
      }
      return 0;
    }
    if (command === 'new-place') {
      const instanceId = await instanceOf(config.connection, config.limits.connectionTimeoutMs);
      await createRemovalLog(vault, () => Promise.resolve(instanceId)).begin();
      print('The removal log is there. The service can write into this place now, and `backup create` makes the first backup in it.');
      print('Backups in the old place get no further removals: whoever restores one of them brings back what is deleted from now on.');
      return 0;
    }
    if (command === 'create') {
      const created = await createBackup({
        vault, connection: config.connection, connectionTimeoutMs: config.limits.connectionTimeoutMs, store: openStore(config.media),
        keepDays: config.backup.keepDays, copyAgain: rest[0] === '--copy-again', ...(signal ? { signal } : {}),
      });
      reportCreated(logger, created);
      print(`Finished: ${about(created.manifest)}`);
      print(`Copied now: ${counted(created.copied, 'file')}, ${megabytes(created.copiedBytes)}. Old backups deleted: ${created.thinned}.`);
      const unread = created.there - created.readAgain;
      if (unread > 0) print(`${counted(unread, 'file that was', 'files that were')} there already ${unread === 1 ? 'was' : 'were'} not read again, so damage to ${unread === 1 ? 'it' : 'them'} would not show here. \`backup check\` reads every one.`);
      if (created.thinningFailed !== undefined) print(`Clearing away old backups failed. ${inWords(diagnose(created.thinningFailed))}`);
      return missing(created.manifest.missing.map((file) => ({ ...file, problem: 'missing' })));
    }
    const lonely = (count: number): void => {
      if (count > 0) print(`${counted(count, 'entry', 'entries')} of the removal log had lost a companion object. The entries themselves are whole and were applied; the next backup puts the rest back.`);
    };
    if (command === 'check') {
      const { manifest, problems, intact, incomplete } = await checkBackup(vault, rest[0] ?? 'latest');
      print(`Read to the end: ${about(manifest)}`);
      print(`The database, the removal log and ${counted(intact, 'file')} are as they were written.`);
      lonely(incomplete);
      return missing(problems);
    }
    const restored = await restoreBackup({
      vault, which: rest[0] ?? '', connection: config.connection, limits: config.limits, store: openStore(config.media), storeIsEmpty: () => holdsNothing(config.media),
      onWriting: () => { restore.wrote = true; }, migrations: await loadMigrations(), appRolePassword: config.appRolePassword, backupRolePassword: config.backup.reader?.password,
    });
    logger.info('backup.restored', { files: restored.files, missing: restored.problems.length, removals: restored.removals });
    print(`Restored: ${about(restored.manifest)}`);
    print(`Files that are back and match their checksums: ${restored.files}. Entries of the removal log that were applied: ${restored.removals}.`);
    lonely(restored.incomplete);
    print('Everybody has to sign in again, and every agent has to be connected again. The service may be started now.');
    if (config.appRolePassword === undefined) print('The password of model_me_app is not configured here: run `migrate up` with it, or set it yourself, before you start the service.');
    return missing(restored.problems);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error('backup.config_invalid', { code: error.code, problems: error.problems });
      print(`Set or correct these settings, then try again: ${error.problems.join(', ')}`);
    } else {
      const found = diagnose(error);
      logger.error(command === 'create' ? 'backup.failed' : `backup.${command}_failed`, { ...found }, error);
      print(inWords(found));
      if (command === 'restore') print(restore.wrote ? 'The restore stopped half way, so the service stays closed. Empty the database and the store for the files, then begin again.' : 'Nothing was written.');
    }
    return 1;
  }
}

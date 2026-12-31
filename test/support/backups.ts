import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Created } from '../../src/backup/create.ts';
import { takenAtOf, writeManifest } from '../../src/backup/manifest.ts';
import { createPlace } from '../../src/backup/place.ts';
import type { PlaceSettings } from '../../src/backup/place.ts';
import { provisionBackupRole } from '../../src/backup/reader-role.ts';
import { createRemovalLog } from '../../src/backup/removal-log.ts';
import type { Removal, SealedRemovalLog } from '../../src/backup/removal-log.ts';
import { createVault } from '../../src/backup/vault.ts';
import type { Vault } from '../../src/backup/vault.ts';
import { runBackupCommand } from '../../src/cli/backup-command.ts';
import { createLogger } from '../../src/logger.ts';
import { startService } from './library.ts';
import type { TestService } from './library.ts';
import { createTestDatabase } from './postgres.ts';
import type { TestDatabase } from './postgres.ts';

/** The backup role belongs to the whole disposable server, like the application role. */
const READER_PASSWORD = 'test-only-backup-role-password';

/** A place for backups, the settings that name it, and the ways to look into it and to damage it. */
export interface Backups {
  env: NodeJS.ProcessEnv;
  vault: Vault;
  root: string;
  close: () => Promise<void>;
}
export async function backupFolder(): Promise<Backups> {
  const root = await mkdtemp(join(tmpdir(), 'model-me-backups-'));
  const key = randomBytes(32);
  const settings: PlaceSettings = { kind: 'folder', path: root };
  return {
    root,
    vault: createVault(createPlace(settings), key),
    env: { BACKUP_STORE: 'folder', BACKUP_FOLDER: root, BACKUP_KEY: key.toString('base64') },
    close: () => rm(root, { recursive: true, force: true }),
  };
}

/** The removal log as the service on this database sees it. It never begins one. */
export const logOf = (backups: Pick<Backups, 'vault'>, { database }: { database: Pick<TestDatabase, 'query'> }): SealedRemovalLog =>
  createRemovalLog(backups.vault, async () => (await database.query<{ id: string }>('SELECT instance_id AS id FROM model_me.instance'))[0]?.id ?? '', { known: () => Promise.resolve(true), remember: () => Promise.resolve() });

/** Gives a backup that was made with another clock that moment in its manifest as well, as if the database had been there then. */
export const backdated = async (backups: Pick<Backups, 'vault'>, made: Created): Promise<Created> => {
  const manifest = { ...made.manifest, takenAt: takenAtOf(made.manifest.backupId)?.toISOString() ?? '' };
  await writeManifest(backups.vault, manifest);
  return { ...made, manifest };
};

/** A process of its own that writes this removal, and waits before the first object whose name begins with `before`. */
export async function writer(backups: Backups, instanceId: string, removal: Removal, before: string): Promise<{ goOn: () => Promise<string>; end: () => void }> {
  const child = spawn(process.execPath, ['test/support/removal-writer.ts'], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, WRITER: JSON.stringify({ root: backups.root, key: backups.env.BACKUP_KEY, instanceId, removal, before }) } });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async (): Promise<string> => { const line = await lines.next(); return line.done === true ? 'ended' : line.value; };
  assert.equal(await next(), 'ready');
  return { goOn: () => { child.stdin.write('on\n'); return next(); }, end: () => { child.kill('SIGKILL'); } };
}

/** Moves an installation that has a log to this empty place, as `backup new-place` does. */
export const moveTo = async (backups: Pick<Backups, 'vault'>, service: { database: Pick<TestDatabase, 'query'> }): Promise<void> => {
  const id = (await service.database.query<{ id: string }>('SELECT instance_id AS id FROM model_me.instance'))[0]?.id ?? '';
  await createRemovalLog(backups.vault, () => Promise.resolve(id)).begin();
};

/** Lets the reading role log in to this database, as `migrate up` does, and answers its address. */
export async function readerOf(database: Pick<TestDatabase, 'connectionString'>): Promise<string> {
  const provision = (): Promise<void> => provisionBackupRole({ connectionString: database.connectionString }, READER_PASSWORD);
  // It locks one table after the other, and a service that is running may hold one it comes to. The database then ends one of them, and nothing was changed.
  await provision().catch((error: unknown) => {
    if (((error as Error).cause as { code?: unknown } | undefined)?.code !== '40P01') throw error;
    return provision();
  });
  const url = new URL(database.connectionString);
  url.username = 'model_me_backup';
  url.password = READER_PASSWORD;
  return url.toString();
}

export interface Answer { code: number; printed: string; logs: string }
/** The command, as an operator runs it. */
export async function command(args: string[], env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<Answer> {
  const [printed, logs]: string[][] = [[], []];
  const code = await runBackupCommand(args, env, (line) => printed?.push(line), createLogger('debug', (line) => logs?.push(line)), signal);
  return { code, printed: (printed ?? []).join('\n'), logs: (logs ?? []).join('') };
}
export async function create(service: Pick<TestService, 'env'>, backups: Pick<Backups, 'env'>, ...more: string[]): Promise<string> {
  const answer = await command(['create', ...more], { ...service.env, ...backups.env });
  assert.equal(answer.code, 0, answer.printed + answer.logs);
  return /^Finished: (\S+)/m.exec(answer.printed)?.[1] ?? assert.fail(answer.printed);
}

export interface Target { env: NodeJS.ProcessEnv; database: TestDatabase; mediaRoot: string; close: () => Promise<void> }
/** An empty database and an empty folder, for a restore. */
export async function emptyTarget(service: Pick<TestService, 'appUrl'>): Promise<Target> {
  const database = await createTestDatabase();
  const parent = await mkdtemp(join(tmpdir(), 'model-me-restored-'));
  const app = new URL(service.appUrl);
  app.pathname = new URL(database.connectionString).pathname;
  return {
    database,
    mediaRoot: join(parent, 'media'),
    env: { DATABASE_URL: database.connectionString, APP_DATABASE_URL: app.toString(), MEDIA_ROOT: join(parent, 'media') },
    close: async () => { await database.drop(); await rm(parent, { recursive: true, force: true }); },
  };
}
/** The service on what a restore left behind. */
export const serve = (target: Target, extra: NodeJS.ProcessEnv = {}): Promise<TestService> => startService(target.database, target.env.APP_DATABASE_URL ?? '', target.mediaRoot, extra);

/** Every stored file of a media folder by its name, with its checksum. */
export async function storedIn(mediaRoot: string): Promise<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const entry of await readdir(join(mediaRoot, 'blobs'), { recursive: true, withFileTypes: true }).catch(() => [])) {
    if (entry.isFile()) found[entry.name] = createHash('sha256').update(await readFile(join(entry.parentPath, entry.name))).digest('hex');
  }
  return found;
}

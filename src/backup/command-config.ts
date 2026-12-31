import { appConnection, limits, mediaRoot, mediaStore, ownerConnection } from '../config/index.ts';
import type { DatabaseConfig, DatabaseConnection } from '../config/index.ts';
import { reader, throwIfInvalid } from '../config/reader.ts';
import type { LoadConfigOptions } from '../config/reader.ts';
import type { holdsNothing } from './place.ts';
import { backupSettings } from './settings.ts';
import type { BackupSettings } from './settings.ts';

export interface BackupCommandConfig {
  backup: BackupSettings;
  limits: Omit<DatabaseConfig, 'connection'>;
  media: Parameters<typeof holdsNothing>[0];
  /** For `create` and `new-place`: the reading role where it is set up, else the owner. For `restore`: the owner. */
  connection: DatabaseConnection;
  appRolePassword: string | undefined;
}

/** Settings for the backup commands. Each asks only for what it needs. */
export function loadBackupConfig(command: 'create' | 'restore' | 'list' | 'check' | 'new-place', env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): BackupCommandConfig {
  const read = reader(env, options);
  const kept = mediaStore(read);
  const media = kept.kind === 's3' ? kept : { kind: 'local' as const, root: mediaRoot(read) };
  const backup = backupSettings(read, media);
  if (!backup) read.problems.add('BACKUP_STORE');
  let connection: DatabaseConnection | undefined;
  let appRolePassword: string | undefined;
  if (command === 'create' || command === 'new-place') connection = backup?.reader ? { connectionString: backup.reader.connectionString } : ownerConnection(read);
  if (command === 'restore') {
    connection = ownerConnection(read);
    appRolePassword = appConnection(read)?.password;
  }
  const rest = limits(read);
  throwIfInvalid(read.problems);
  if (!backup) throw new Error('unreachable');
  return { backup, limits: rest, media, connection: connection ?? { connectionString: '' }, appRolePassword };
}

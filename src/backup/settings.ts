import { isAbsolute, relative, resolve, sep } from 'node:path';
import type { Reader } from '../config/reader.ts';
import type { PlaceSettings } from './place.ts';
import type { BackupKey } from './seal.ts';

/** The role that reads for the backups. It cannot write, and is used for nothing else. */
export const BACKUP_ROLE = 'model_me_backup';

/** Present only where the operator set up a place for backups. Removals are then written down there. */
export interface BackupSettings {
  place: PlaceSettings;
  key: BackupKey;
  /** A backup is deleted once it is older. */
  keepDays: number;
  /** The connection as BACKUP_ROLE, and its password. */
  reader?: { connectionString: string; password: string };
  /** How often the service makes one by itself. Only when the operator says so, and only as BACKUP_ROLE. */
  everyHours?: number;
}

const OTHERS = ['BACKUP_FOLDER', 'BACKUP_S3_ENDPOINT', 'BACKUP_S3_BUCKET', 'BACKUP_S3_REGION', 'BACKUP_S3_ACCESS_KEY_ID', 'BACKUP_S3_ACCESS_KEY_ID_FILE',
  'BACKUP_S3_SECRET_ACCESS_KEY', 'BACKUP_S3_SECRET_ACCESS_KEY_FILE', 'BACKUP_KEY', 'BACKUP_KEY_FILE', 'BACKUP_KEEP_DAYS', 'BACKUP_EVERY_HOURS', 'BACKUP_DATABASE_URL'];
const LOOPBACK = ['127.0.0.1', 'localhost'];

/** However an address is written: with a slash at its end, in capitals or with its usual port. */
const originOf = (endpoint: string): string => (URL.canParse(endpoint) ? new URL(endpoint).origin : endpoint);

type Media = { kind: 'local'; root: string } | { kind: 's3'; endpoint: string; bucket: string };

export function backupSettings(read: Reader, media: Media): BackupSettings | undefined {
  const { problems, get, integer, secretFile } = read;
  const kind = get('BACKUP_STORE');
  if (kind === undefined) {
    // Half a setting would look like backups that are not made.
    if (OTHERS.some((name) => get(name) !== undefined)) problems.add('BACKUP_STORE');
    return undefined;
  }
  const either = (name: string): string | undefined => {
    const value = get(name) ?? secretFile(`${name}_FILE`);
    if (value === undefined && !problems.has(`${name}_FILE`)) problems.add(`${name} or ${name}_FILE`);
    return value;
  };
  const matching = (name: string, pattern: RegExp, fallback?: string): string => {
    const value = get(name) ?? fallback;
    if (value !== undefined && pattern.test(value)) return value;
    problems.add(name);
    return '';
  };

  let place: PlaceSettings;
  if (kind === 'folder') {
    const path = get('BACKUP_FOLDER') ?? '';
    // Beside the files it is meant to outlive, it would go with them.
    const inside = (inner: string, outer: string): boolean => { const way = relative(resolve(outer), resolve(inner)); return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way); };
    if (!isAbsolute(path) || (media.kind === 'local' && (inside(path, media.root) || inside(media.root, path)))) problems.add('BACKUP_FOLDER');
    place = { kind, path };
  } else if (kind === 's3') {
    const endpoint = matching('BACKUP_S3_ENDPOINT', /^https?:\/\/[^/@?#\s]+\/?$/).replace(/\/$/, '');
    if (endpoint.startsWith('http://') && !(URL.canParse(endpoint) && LOOPBACK.includes(new URL(endpoint).hostname))) problems.add('BACKUP_S3_ENDPOINT');
    const bucket = matching('BACKUP_S3_BUCKET', /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
    if (media.kind === 's3' && originOf(media.endpoint) === originOf(endpoint) && media.bucket === bucket) problems.add('BACKUP_S3_BUCKET');
    place = { kind, endpoint, bucket, region: matching('BACKUP_S3_REGION', /^[a-z0-9-]{1,32}$/, 'auto'), accessKeyId: either('BACKUP_S3_ACCESS_KEY_ID') ?? '', secretAccessKey: either('BACKUP_S3_SECRET_ACCESS_KEY') ?? '' };
  } else {
    problems.add('BACKUP_STORE');
    return undefined;
  }

  const written = either('BACKUP_KEY');
  const key = Buffer.from(written ?? '', 'base64');
  if (written !== undefined && (key.length !== 32 || key.toString('base64') !== written)) problems.add(get('BACKUP_KEY') === undefined ? 'BACKUP_KEY_FILE' : 'BACKUP_KEY');

  const reader = readerConnection(read);
  const everyHours = get('BACKUP_EVERY_HOURS') === undefined ? undefined : integer('BACKUP_EVERY_HOURS', 24, 1, 168);
  // The running service never holds the owner's connection, so without the reading role it cannot make one.
  if (everyHours !== undefined && !reader) problems.add('BACKUP_DATABASE_URL');
  return { place, key, keepDays: integer('BACKUP_KEEP_DAYS', 28, 7, 3_650), ...(reader ? { reader } : {}), ...(everyHours === undefined ? {} : { everyHours }) };
}

/** `migrate up` reads this one alone. */
export function readerConnection({ problems, get }: Pick<Reader, 'problems' | 'get'>): BackupSettings['reader'] {
  const connectionString = get('BACKUP_DATABASE_URL');
  if (connectionString === undefined) return undefined;
  try {
    const url = new URL(connectionString);
    const password = decodeURIComponent(url.password);
    if (!/^postgres(?:ql)?:$/.test(url.protocol) || decodeURIComponent(url.username) !== BACKUP_ROLE || password === '') throw new Error('invalid');
    if (['user', 'password', 'host', 'port', 'database'].some((name) => url.searchParams.has(name))) throw new Error('invalid');
    return { connectionString, password };
  } catch {
    problems.add('BACKUP_DATABASE_URL');
    return undefined;
  }
}

import { AGENT_CALLS_PER_MINUTE } from '../auth/call-limit.ts';
import { backupSettings, readerConnection } from '../backup/settings.ts';
import type { BackupSettings } from '../backup/settings.ts';
import { cloudSettings } from './cloud.ts';
import type { CloudConfig } from './cloud.ts';
import { posthogSettings, sentrySettings } from './monitoring.ts';
import type { MonitoringConfig, SentrySettings } from './monitoring.ts';
import { reader, throwIfInvalid } from './reader.ts';
import type { LoadConfigOptions, Reader } from './reader.ts';
import { passwordSetting, signInSettings } from './sign-in.ts';
import type { SignInConfig } from './sign-in.ts';

export { ConfigError } from './errors.ts';
export type { LoadConfigOptions } from './reader.ts';

export type DatabaseConnection =
  | { connectionString: string }
  | { host: string; port: number; database: string; user: string; password: string };

/** The role the running service connects as. It owns nothing and cannot bypass row level security. */
export const APP_ROLE = 'model_me_app';

export interface DatabaseConfig {
  connection: DatabaseConnection;
  poolMax: number;
  connectionTimeoutMs: number;
  idleTimeoutMs: number;
  /** Server-side limit for one ordinary statement, including the migrate command's own bookkeeping. */
  statementTimeoutMs: number;
  /** Server-side limit for one statement inside a migration file. Migrations may legitimately run long. */
  migrationStatementTimeoutMs: number;
}

export interface MigrateConfig extends DatabaseConfig {
  /** The password to give the application role, when the runtime connection is configured here too. */
  appRolePassword: string | undefined;
  /** The password of the role that reads for the backups, where there is one. */
  backupRolePassword?: string;
}

export interface Config {
  edition: 'community' | 'cloud';
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  http: {
    host: string;
    port: number;
    /** Hostnames accepted in the Host header (port-agnostic). */
    allowedHosts: string[];
    /** Hostnames accepted in a browser Origin header. Requests without Origin pass. */
    allowedOrigins: string[];
    /** The address agents and the file command use to reach this service. No trailing slash. */
    publicUrl: string;
    /** Exact origins (scheme, host and port) the owner's browser may call the account routes from. */
    browserOrigins: string[];
    /** The names of this service itself: its public address, and on this computer the other name of that. */
    ownOrigins: string[];
    /** Reverse proxies in front of this service whose X-Forwarded-For entry is trusted. 0 trusts none. */
    trustedProxyHops: number;
    /** Further forwarding hops on the website's path to the account routes. */
    browserProxyHops: number;
    maxBodyBytes: number;
    /** How often one agent may call, on all ways in together. Its workspace may three times as often. */
    agentCallsPerMinute: number;
    requestTimeoutMs: number;
    shutdownGraceMs: number;
  };
  /** The runtime connection, as the application role. */
  database: DatabaseConfig;
  auth: { secret: string };
  /** The ways in. No provider unless the operator configures one; without one, email and password. */
  signIn: SignInConfig;
  media: {
    /** Where file bytes live. Local disk unless the operator chooses a private object store. */
    store: { kind: 'local' } | { kind: 's3'; endpoint: string; bucket: string; region: string; accessKeyId: string; secretAccessKey: string };
    root: string;
    /** PROVISIONAL default. Largest file accepted, in bytes. */
    maxUploadBytes: number;
    /** An upload that was never finished, or never saved as a reference, is removed after this long. */
    abandonAfterMs: number;
  };
  /** Error reports and usage counts. Empty unless the operator configures them. */
  monitoring: MonitoringConfig;
  /** Payment, mail and limits. Only in the Cloud edition; Community never reads these settings. */
  cloud?: CloudConfig;
  /** Where backups and the removal log lie. Absent unless the operator configures them. */
  backup?: BackupSettings;
}

const LOOPBACK_BINDS = new Set(['127.0.0.1', 'localhost', '::1']);
const LOOPBACK_HOSTNAMES = ['localhost', '127.0.0.1', '[::1]'];
const HOSTNAME = /^(?:\[[0-9a-fA-F:]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?)$/;

const POSTGRES_URL = /^postgres(?:ql)?:\/\//;
const OWNER_SETTINGS = 'DATABASE_URL or DB_HOST, DB_NAME, DB_USER, DB_PASSWORD_FILE';
const APP_SETTINGS = 'APP_DATABASE_URL or DB_HOST, DB_NAME, DB_APP_PASSWORD_FILE';

export function limits({ integer }: Reader): Omit<DatabaseConfig, 'connection'> {
  return {
    poolMax: integer('DB_POOL_MAX', 10, 1, 50),
    connectionTimeoutMs: integer('DB_CONNECTION_TIMEOUT_MS', 5_000, 100, 60_000),
    idleTimeoutMs: integer('DB_IDLE_TIMEOUT_MS', 30_000, 1_000, 600_000),
    statementTimeoutMs: integer('DB_STATEMENT_TIMEOUT_MS', 15_000, 100, 300_000),
    migrationStatementTimeoutMs: integer('MIGRATION_STATEMENT_TIMEOUT_MS', 300_000, 1_000, 86_400_000),
  };
}

/** The direct connection as the database owner. Only the migrate command and the commands for backups use it. */
export function ownerConnection(read: Reader): DatabaseConnection | undefined {
  const { problems, get, integer, secretFile } = read;
  const url = get('DATABASE_URL');
  if (url !== undefined) {
    if (POSTGRES_URL.test(url)) return { connectionString: url };
    problems.add('DATABASE_URL');
    return undefined;
  }
  const host = get('DB_HOST');
  const database = get('DB_NAME');
  const user = get('DB_USER');
  if (!host || !database || !user || get('DB_PASSWORD_FILE') === undefined) {
    problems.add(OWNER_SETTINGS);
    return undefined;
  }
  const password = secretFile('DB_PASSWORD_FILE');
  return password === undefined ? undefined : { host, port: integer('DB_PORT', 5432, 1, 65535), database, user, password };
}

/**
 * The runtime connection as the application role, and that role's password. It may be a
 * pooled address: the service keeps no state on a connection between transactions.
 */
export function appConnection(read: Reader): { connection: DatabaseConnection; password: string } | undefined {
  const { problems, get, integer, secretFile } = read;
  const url = get('APP_DATABASE_URL');
  if (url !== undefined) {
    try {
      const parsed = new URL(url);
      const password = decodeURIComponent(parsed.password);
      // The driver lets these parameters override the address in front of them.
      if (['user', 'password', 'host', 'port', 'database'].some((name) => parsed.searchParams.has(name))) throw new Error('invalid');
      if (!POSTGRES_URL.test(url) || decodeURIComponent(parsed.username) !== APP_ROLE || password === '') throw new Error('invalid');
      return { connection: { connectionString: url }, password };
    } catch {
      problems.add('APP_DATABASE_URL');
      return undefined;
    }
  }
  const host = get('DB_HOST');
  const database = get('DB_NAME');
  if (!host || !database || get('DB_APP_PASSWORD_FILE') === undefined) return undefined;
  const password = secretFile('DB_APP_PASSWORD_FILE');
  if (password === undefined) return undefined;
  return { connection: { host, port: integer('DB_PORT', 5432, 1, 65535), database, user: APP_ROLE, password }, password };
}

/** Settings for the migrate command, which serves no HTTP. */
export function loadDatabaseConfig(env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): MigrateConfig {
  const read = reader(env, options);
  const connection = ownerConnection(read);
  const app = appConnection(read);
  const rest = limits(read);
  const backup = readerConnection(read);
  throwIfInvalid(read.problems);
  return { connection: connection ?? { connectionString: '' }, ...rest, appRolePassword: app?.password, ...(backup ? { backupRolePassword: backup.password } : {}) };
}

/** Settings for a command that needs nothing but the database, connected as the running service is. */
export function loadRuntimeDatabaseConfig(env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): DatabaseConfig {
  const read = reader(env, options);
  const database = runtimeDatabase(read);
  throwIfInvalid(read.problems);
  return database;
}

/** Settings for the setup code command, which acts as the running service does without serving HTTP. */
export function loadSetupConfig(env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): { database: DatabaseConfig; site: string; password: boolean } {
  const read = reader(env, options);
  const database = runtimeDatabase(read);
  const { browserOrigins, publicUrl } = addressSettings(read, listenSettings(read, false));
  const password = passwordSetting(read);
  throwIfInvalid(read.problems);
  return { database, site: browserOrigins[0] ?? publicUrl, password };
}

function runtimeDatabase(read: Reader): DatabaseConfig {
  const app = appConnection(read);
  if (!app && !read.problems.has('APP_DATABASE_URL') && !read.problems.has('DB_APP_PASSWORD_FILE')) read.problems.add(APP_SETTINGS);
  return { connection: app?.connection ?? { connectionString: '' }, ...limits(read) };
}

/** `scheme://host[:port]`, exactly as a browser sends it in Origin, or undefined when the value is anything else. */
function exactOrigin(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.username !== '' || url.password !== '') return undefined;
    if (!HOSTNAME.test(url.hostname)) return undefined;
    return value.replace(/\/$/, '') === url.origin ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/** Where the service listens and which Host names it answers to. */
function listenSettings(read: Reader, needsHosts = true): { host: string; port: number; loopback: boolean; allowedHosts: string[] | undefined; hostnames: (name: string) => string[] | undefined; list: (name: string) => string[] | undefined } {
  const { problems, get, integer } = read;
  const list = (name: string): string[] | undefined => {
    const raw = get(name);
    return raw === undefined ? undefined : raw.split(',').map((item) => item.trim()).filter((item) => item !== '');
  };
  const hostnames = (name: string): string[] | undefined => {
    const items = list(name)?.map((item) => item.toLowerCase());
    if (items === undefined) return undefined;
    if (items.length === 0 || items.some((item) => !HOSTNAME.test(item))) {
      problems.add(name);
      return undefined;
    }
    return items;
  };
  const host = get('HOST') ?? '127.0.0.1';
  const port = integer('PORT', 8787, 1, 65535);
  const loopback = LOOPBACK_BINDS.has(host);
  let allowedHosts = hostnames('ALLOWED_HOSTS');
  if (!allowedHosts) {
    if (loopback) allowedHosts = LOOPBACK_HOSTNAMES;
    else if (needsHosts) problems.add('ALLOWED_HOSTS');
  }
  return { host, port, loopback, allowedHosts, hostnames, list };
}

/** The addresses this service is reached at: by agents, and by the owner's browser. */
function addressSettings({ problems, get }: Reader, { port, loopback, list }: Pick<ReturnType<typeof listenSettings>, 'port' | 'loopback' | 'list'>): { publicUrl: string; ownOrigins: string[]; browserOrigins: string[]; browserHosts: string[] } {
  // Where agents and the file command reach this service. On loopback it can be derived;
  // anywhere else only the operator knows it.
  let publicUrl = `http://127.0.0.1:${port}`;
  const rawPublicUrl = get('PUBLIC_URL');
  if (rawPublicUrl !== undefined) {
    const origin = exactOrigin(rawPublicUrl);
    if (origin === undefined) problems.add('PUBLIC_URL');
    else publicUrl = origin;
  } else if (!loopback) {
    problems.add('PUBLIC_URL');
  }

  // Where the owner's browser is. By default the service's own address; a website on
  // another origin that forwards the account routes is named here, exactly.
  // The loopback address answers to two names, and a person may type either.
  const publicAt = new URL(publicUrl);
  const ownOrigins = publicAt.hostname === '127.0.0.1' ? [publicUrl, `${publicAt.protocol}//localhost${publicAt.port === '' ? '' : `:${publicAt.port}`}`] : [publicUrl];
  let browserOrigins = ownOrigins;
  const rawBrowserOrigins = list('BROWSER_ORIGINS');
  if (rawBrowserOrigins !== undefined) {
    const origins = rawBrowserOrigins.map(exactOrigin);
    if (origins.length === 0 || origins.includes(undefined)) problems.add('BROWSER_ORIGINS');
    else browserOrigins = origins as string[];
  }
  // The website's hostnames pass the service-wide Origin check without being listed twice.
  const browserHosts = rawBrowserOrigins === undefined ? [] : browserOrigins.map((origin) => new URL(origin).host.replace(/:\d+$/, '').toLowerCase());
  return { publicUrl, ownOrigins, browserOrigins, browserHosts };
}

/**
 * Only where the service listens: all the container health probe needs. It is given no
 * database address and no secret, and a mistake in those must not change its answer.
 */
export function loadListenAddress(env: NodeJS.ProcessEnv): { host: string; port: number; allowedHosts: string[] } {
  const read = reader(env, {});
  const { host, port, allowedHosts } = listenSettings(read);
  throwIfInvalid(read.problems);
  return { host, port, allowedHosts: allowedHosts ?? [] };
}

/** Where to report that the service could not start, even when another setting is the reason. */
export function loadErrorReporting(env: NodeJS.ProcessEnv): SentrySettings | undefined {
  const read = reader(env, {});
  const sentry = sentrySettings(read);
  return read.problems.size === 0 ? sentry : undefined;
}

/** One of the words a setting may have, or `fallback` when it has none. */
function choice<T extends string>({ problems, get }: Reader, name: string, allowed: readonly T[], fallback: T): T {
  const raw = get(name);
  if (raw === undefined) return fallback;
  if ((allowed as readonly string[]).includes(raw)) return raw as T;
  problems.add(name);
  return fallback;
}

export const mediaRoot = ({ get }: Reader): string => get('MEDIA_ROOT') ?? './.local/media';

/** Where the files of the library are. */
export function mediaStore(read: Reader): Config['media']['store'] {
  const { problems, get, secretFile } = read;
  // Private object storage is opt-in. Chosen, it must be complete: there is no silent fall back to local disk.
  const storeKind = choice(read, 'MEDIA_STORE', ['local', 's3'] as const, 'local');
  let store: Config['media']['store'] = { kind: 'local' };
  // Storage settings without the choice are a mistake to stop at: files on a container's own disk are lost with it.
  const s3Settings = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_ACCESS_KEY_ID_FILE', 'S3_SECRET_ACCESS_KEY', 'S3_SECRET_ACCESS_KEY_FILE'];
  if (get('MEDIA_STORE') === undefined && s3Settings.some((name) => get(name) !== undefined)) problems.add('MEDIA_STORE');
  if (storeKind === 's3') {
    const either = (name: string): string | undefined => {
      const value = get(name) ?? secretFile(`${name}_FILE`);
      if (value === undefined && !problems.has(`${name}_FILE`)) problems.add(`${name} or ${name}_FILE`);
      return value;
    };
    const required = (name: string, pattern: RegExp): string | undefined => {
      const value = get(name);
      if (value === undefined || !pattern.test(value)) problems.add(name);
      return value;
    };
    const rawEndpoint = get('S3_ENDPOINT');
    const endpoint = rawEndpoint === undefined ? undefined : exactOrigin(rawEndpoint);
    // Credentials and private files must not cross a network in the clear.
    if (endpoint === undefined || (endpoint.startsWith('http://') && !['127.0.0.1', 'localhost'].includes(new URL(endpoint).hostname))) problems.add('S3_ENDPOINT');
    const bucket = required('S3_BUCKET', /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/);
    const region = get('S3_REGION') ?? 'auto';
    if (!/^[a-z0-9-]{1,32}$/.test(region)) problems.add('S3_REGION');
    const accessKeyId = either('S3_ACCESS_KEY_ID');
    const secretAccessKey = either('S3_SECRET_ACCESS_KEY');
    if (endpoint !== undefined && bucket !== undefined && accessKeyId !== undefined && secretAccessKey !== undefined) {
      store = { kind: 's3', endpoint, bucket, region, accessKeyId, secretAccessKey };
    }
  }
  return store;
}

export function loadConfig(env: NodeJS.ProcessEnv, options: LoadConfigOptions = {}): Config {
  const read = reader(env, options);
  const { problems, get, integer, secretFile } = read;

  const edition = choice(read, 'MODEL_ME_EDITION', ['community', 'cloud'] as const, 'community');
  const logLevel = choice(read, 'LOG_LEVEL', ['debug', 'info', 'warn', 'error'] as const, 'info');

  const { host, port, loopback, allowedHosts, hostnames, list } = listenSettings(read);
  const allowedOrigins = hostnames('ALLOWED_ORIGINS') ?? allowedHosts ?? [];

  const { publicUrl, ownOrigins, browserOrigins, browserHosts } = addressSettings(read, { port, loopback, list });

  let secret = get('AUTH_SECRET');
  if (secret === undefined) secret = secretFile('AUTH_SECRET_FILE');
  if (secret === undefined) {
    if (!problems.has('AUTH_SECRET_FILE')) problems.add('AUTH_SECRET or AUTH_SECRET_FILE');
  } else if (secret.length < 32) {
    problems.add(get('AUTH_SECRET') === undefined ? 'AUTH_SECRET_FILE' : 'AUTH_SECRET');
  }

  const store = mediaStore(read);

  const sentry = sentrySettings(read);
  const posthog = posthogSettings(read);
  const signIn = signInSettings(read);
  const cloud = edition === 'cloud' ? cloudSettings(read, { privateStore: store.kind === 's3', provider: Object.keys(signIn.providers).length > 0 }) : undefined;
  const backup = backupSettings(read, store.kind === 's3' ? store : { kind: 'local', root: mediaRoot(read) });

  // Somebody who closes their account in the managed service is told that it is gone for good. The provider of its database and
  // bucket keeps copies, so without a removal log nobody could keep that promise. An installation of one's own may decide otherwise.
  // Whoever is warned has to be able to take a copy with them, and the page needs the removal log, without which a backup would bring the files back.
  if (cloud?.deleteAfterPlan && !signIn.accountPage) problems.add('ACCOUNT_PAGE (DELETE_AFTER_PLAN=on needs it)');
  if (cloud && signIn.accountPage && !backup) problems.add('BACKUP_STORE (in the Cloud edition ACCOUNT_PAGE=on needs backups with their removal log)');

  const config: Config = {
    edition,
    logLevel,
    http: {
      host,
      port,
      allowedHosts: allowedHosts ?? [],
      allowedOrigins: [...new Set([...allowedOrigins, ...browserHosts])],
      publicUrl,
      ownOrigins,
      browserOrigins,
      trustedProxyHops: integer('TRUSTED_PROXY_HOPS', 0, 0, 8),
      browserProxyHops: integer('BROWSER_PROXY_HOPS', 0, 0, 8),
      maxBodyBytes: integer('MAX_BODY_BYTES', 65_536, 1_024, 1_048_576),
      agentCallsPerMinute: integer('AGENT_CALLS_PER_MINUTE', AGENT_CALLS_PER_MINUTE, 10, 1_000_000),
      requestTimeoutMs: integer('REQUEST_TIMEOUT_MS', 30_000, 1_000, 300_000),
      shutdownGraceMs: integer('SHUTDOWN_GRACE_MS', 10_000, 0, 120_000),
    },
    database: runtimeDatabase(read),
    auth: { secret: secret ?? '' },
    signIn,
    media: {
      store,
      root: mediaRoot(read),
      maxUploadBytes: integer('MAX_UPLOAD_BYTES', 2 * 1024 ** 3, 1_024, 64 * 1024 ** 3),
      abandonAfterMs: integer('UPLOAD_ABANDON_AFTER_SECONDS', 86_400, 60, 30 * 86_400) * 1_000,
    },
    monitoring: { ...(sentry ? { sentry } : {}), ...(posthog ? { posthog } : {}) },
    ...(cloud ? { cloud } : {}),
    ...(backup ? { backup } : {}),
  };

  throwIfInvalid(problems);
  return config;
}

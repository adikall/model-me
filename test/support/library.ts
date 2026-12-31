import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { runSetupCodeCommand } from '../../src/cli/setup-code-command.ts';
import { APP_ROLE, loadConfig } from '../../src/config/index.ts';
import { provisionAppRole } from '../../src/db/app-role.ts';
import { loadMigrations, migrate } from '../../src/db/migrations.ts';
import { createLogger } from '../../src/logger.ts';
import { createErrorReporter } from '../../src/monitoring/errors.ts';
import type { Pages } from '../../src/http/pages.ts';
import { startRuntime } from '../../src/runtime.ts';
import { createTestDatabase } from './postgres.ts';
import type { TestDatabase } from './postgres.ts';

/**
 * The application role belongs to the whole disposable server, not to one database, so
 * every test database on it shares this password. It protects nothing: the server is a
 * throwaway container on a random loopback port.
 */
const TEST_APP_PASSWORD = 'test-only-application-role-password';
const TEST_AUTH_SECRET = 'test-only-auth-secret-0123456789abcdef';

/** The settings the running service needs to reach `database` as the restricted application role. */
export function appEnv(database: Pick<TestDatabase, 'connectionString'>): { APP_DATABASE_URL: string; AUTH_SECRET: string } {
  const url = new URL(database.connectionString);
  url.username = APP_ROLE;
  url.password = TEST_APP_PASSWORD;
  return { APP_DATABASE_URL: url.toString(), AUTH_SECRET: TEST_AUTH_SECRET };
}

/**
 * Makes sure the application role exists on the disposable server and can log in, without
 * leaving a migrated database behind: for tests that start from an unmigrated one.
 */
export async function ensureAppRole(): Promise<void> {
  const { database } = await createLibraryDatabase();
  await database.drop();
}

export interface TestService {
  baseUrl: string;
  /** The owner's connection: bypasses nothing by itself, but owns the tables. For assertions and fixtures only. */
  database: TestDatabase;
  /** A connection string for the restricted role the running service uses. */
  appUrl: string;
  /** The environment the service was started with, for commands that run beside it. */
  env: NodeJS.ProcessEnv;
  mediaRoot: string;
  /** Every log line the service has written. */
  logs: string[];
  /** Runs the owner's setup command and returns what it printed. */
  setupCommand: () => Promise<string>;
  stop: () => Promise<void>;
}

/** A migrated database with the application role able to log in, and nothing running. */
export async function createLibraryDatabase(): Promise<{ database: TestDatabase; appUrl: string }> {
  const database = await createTestDatabase();
  await migrate({ connectionString: database.connectionString }, await loadMigrations());
  await provisionAppRole({ connectionString: database.connectionString }, TEST_APP_PASSWORD);
  return { database, appUrl: appEnv(database).APP_DATABASE_URL };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const { port } = probe.address() as net.AddressInfo;
      probe.close(() => { resolve(port); });
    });
  });
}

/**
 * The real runtime, in this process, on a free loopback port, against a fresh migrated database.
 * `route` may put something between the service and its database, `pages` stands in for the built pages, and
 * `now` is the clock of the limit on calls.
 */
export async function startTestService(extraEnv: NodeJS.ProcessEnv = {}, route: (appUrl: string) => string = (appUrl) => appUrl, pages: () => Promise<Pages | undefined> = () => Promise.resolve(new Map()), now?: () => number, beforeClosing?: Parameters<typeof startRuntime>[5]): Promise<TestService> {
  const { database, appUrl } = await createLibraryDatabase();
  const mediaRoot = join(await mkdtemp(join(tmpdir(), 'model-me-media-')), 'media');
  return startService(database, appUrl, mediaRoot, extraEnv, route, pages, now, beforeClosing);
}

/** The same on a database and a media folder that are there already. `stop` removes both. */
export async function startService(database: TestDatabase, appUrl: string, mediaRoot: string, extraEnv: NodeJS.ProcessEnv = {}, route: (appUrl: string) => string = (url) => url, pages: () => Promise<Pages | undefined> = () => Promise.resolve(new Map()), now?: () => number, beforeClosing?: Parameters<typeof startRuntime>[5]): Promise<TestService> {
  const logs: string[] = [];
  const port = await freePort();
  const env: NodeJS.ProcessEnv = { APP_DATABASE_URL: route(appUrl), AUTH_SECRET: TEST_AUTH_SECRET, MEDIA_ROOT: mediaRoot, PORT: String(port), ...extraEnv };
  const config = loadConfig(env);
  // Wired as src/server.ts does.
  const { sentry } = config.monitoring;
  const reporter = sentry && createErrorReporter(sentry, (failure) => { logger.warn('monitoring.delivery_failed', { service: 'sentry', ...failure }); });
  const logger = createLogger('debug', (line) => logs.push(line), reporter && ((record) => { reporter.report(record); }));
  const runtime = await startRuntime(config, logger, reporter, pages, now, beforeClosing);
  const baseUrl = `http://127.0.0.1:${runtime.port}`;
  return {
    baseUrl,
    database,
    appUrl,
    env,
    mediaRoot,
    logs,
    setupCommand: async () => {
      const lines: string[] = [];
      const code = await runSetupCodeCommand(env, (line) => lines.push(line), logger);
      if (code !== 0) throw new Error('the setup command failed');
      return lines.join('\n');
    },
    stop: async () => {
      await runtime.stop();
      await database.drop();
      await rm(join(mediaRoot, '..'), { recursive: true, force: true });
    },
  };
}

/** A single connection as the restricted application role, for testing isolation directly. */
export async function connectAsApp(appUrl: string): Promise<pg.Client> {
  const client = new pg.Client({ connectionString: appUrl });
  await client.connect();
  return client;
}

export const fixture = (name: string): string => fileURLToPath(new URL(`../fixtures/media/${name}`, import.meta.url));

export interface Browser {
  /** One same-origin JSON request that keeps the session cookie, like the owner's browser. */
  (method: 'GET' | 'POST', path: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: Record<string, unknown>; headers: Headers }>;
  cookie: () => string;
}

export function browserFor(baseUrl: string, origin = baseUrl): Browser {
  let cookie = '';
  const browser = (async (method, path, body, headers = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { origin, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...(cookie ? { cookie } : {}), ...headers },
      ...(method === 'POST' ? { body: JSON.stringify(body ?? {}) } : {}),
    });
    const set = response.headers.getSetCookie();
    if (set.length > 0) cookie = set.map((item) => item.split(';')[0] ?? '').filter((item) => !item.endsWith('=')).join('; ');
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, headers: response.headers };
  }) as Browser;
  browser.cookie = () => cookie;
  return browser;
}

/** The owner of a test installation. The password is a made-up one of this file. */
export const OWNER = { email: 'owner-canary@example.test', password: 'four plain canary words' };
export const codeOf = (printed: string): string => /^Setup code: (\S+)$/m.exec(printed)?.[1] ?? '';

/** Makes the owner's account with a fresh setup code, or signs in if there is one, and returns their browser. */
export async function signIn(service: TestService, origin = service.baseUrl): Promise<Browser> {
  const browser = browserFor(service.baseUrl, origin);
  const { firstTime } = (await browser('GET', '/v1/account/session')).body;
  const response = firstTime === true
    ? await browser('POST', '/v1/account/setup', { setupCode: codeOf(await service.setupCommand()), ...OWNER })
    : await browser('POST', '/api/auth/sign-in/email', OWNER);
  if (response.status !== 200) throw new Error(`sign-in failed with ${response.status} ${JSON.stringify(response.body)}`);
  return browser;
}

export interface TestAgent {
  agentId: string;
  workspaceId: string;
  key: string;
  /** Calls an operation over REST and returns the HTTP status and the envelope. */
  // eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the result it expects
  op: <T = Record<string, unknown>>(name: string, input?: unknown) => Promise<{ status: number; ok: boolean; result: T; error: { code: string; issues?: { path: string; message: string }[] } }>;
  /** Sends bytes as an upload of one file, in the two steps every agent takes. `upload` is its id. */
  upload: (bytes: Buffer, headers?: Record<string, string>, name?: string) => Promise<{ status: number; body: Record<string, unknown>; upload: string }>;
  /** Uploads a fixture and returns what reference_save needs to save it, with `fields` recorded about it. */
  sent: (name: string, fields?: object) => Promise<{ upload: string; files: Record<string, unknown>[] }>;
  download: (referenceId: string, headers?: Record<string, string>) => Promise<Response>;
  nextKey: () => string;
}

export async function createWorkspace(browser: Browser, name: string): Promise<string> {
  return (await browser('POST', '/v1/workspaces', { name })).body.workspaceId as string;
}

export async function createAgent(service: TestService, browser: Browser, workspaceId: string, name = 'Agent', scopes?: string[]): Promise<TestAgent> {
  const created = (await browser('POST', '/v1/agents', { workspaceId, name, ...(scopes ? { scopes } : {}) })).body as { agentId: string; key: string };
  return agentWithKey(service.baseUrl, created.key, created.agentId, workspaceId);
}

export function agentWithKey(baseUrl: string, key: string, agentId = '', workspaceId = ''): TestAgent {
  const authorization = `Bearer ${key}`;
  let counter = 0;
  const op: TestAgent['op'] = async (name, input = {}) => {
    const response = await fetch(`${baseUrl}/v1/ops/${name}`, { method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(input) });
    return { status: response.status, ...((await response.json()) as { ok: boolean; result: never; error: { code: string } }) };
  };
  const upload: TestAgent['upload'] = async (bytes, headers = {}, name = 'file') => {
    const prepared = await op<{ upload: string; files: { url: string }[] }>('upload_prepare', { fileNames: [name] });
    if (!prepared.ok) return { status: prepared.status, body: { error: prepared.error }, upload: '' };
    const response = await fetch(prepared.result.files[0]?.url ?? '', {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-content-sha256': createHash('sha256').update(bytes).digest('hex'), ...headers },
      body: bytes,
    });
    return { status: response.status, body: (await response.json()) as Record<string, unknown>, upload: prepared.result.upload };
  };
  return {
    agentId,
    workspaceId,
    key,
    op,
    upload,
    sent: async (name, fields = {}) => {
      const sent = await upload(await readFile(fixture(name)), {}, name);
      if (sent.status !== 201) throw new Error(`upload of ${name} failed with ${sent.status}`);
      return { upload: sent.upload, files: [{ name, origin: 'captured', ...fields }] };
    },
    download: (referenceId, headers = {}) => fetch(`${baseUrl}/v1/files/references/${referenceId}`, { headers: { authorization, ...headers } }),
    nextKey: () => `test:${agentId}:${String((counter += 1)).padStart(8, '0')}`,
  };
}

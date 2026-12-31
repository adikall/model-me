import assert from 'node:assert/strict';
import pg from 'pg';
import type { RemovalLog } from '../../src/backup/removal-log.ts';
import { CLIENTS, googlePerson } from './fake-providers.ts';
import type { FakeProviders } from './fake-providers.ts';
import { agentWithKey } from './library.ts';
import type { TestAgent, TestService } from './library.ts';
import type { TestDatabase } from './postgres.ts';
import { SITE, SITE_ENV, visitorTo } from './visitor.ts';
import type { Visitor } from './visitor.ts';

/** What the tests of deleting a workspace and closing an account share. */
export type Entry = Parameters<RemovalLog['record']>[0];
export interface Shown { email: string; seen: string; signedInRecently: boolean; workspaces: { workspaceId: string; name: string; characters: string[]; scenes: string[]; projects: string[]; projectCount: number; fileCount: number; sizeBytes: number; agents: string[] }[] }

const VERSION = '2026-12-29';
export const OPEN_ENV = {
  ...SITE_ENV, ...CLIENTS.google, ...CLIENTS.github,
  SIGN_UP: 'open', ACCOUNT_PAGE: 'on', TERMS_VERSION: VERSION, TERMS_URL: `${SITE}/terms`, PRIVACY_URL: `${SITE}/privacy`, SUPPORT_EMAIL: 'help@model-me.test',
};
export const AGREED = { agreedTo: VERSION };

export const errorIn = (answer: { body: Record<string, unknown> }): string | undefined => (answer.body.error as { code: string } | undefined)?.code;

let people = 0;
export interface Somebody { browser: Visitor; email: string; workspaceId: string; agent: TestAgent }
/** Somebody new: signed up, with their first workspace and an agent with a key in it. */
export async function somebodyAt(service: Pick<TestService, 'baseUrl'>, providers: FakeProviders, name = `closer-${(people += 1)}`): Promise<Somebody> {
  const email = `${name}@example.test`;
  providers.people.google = googlePerson(email);
  const browser = visitorTo(service, providers);
  assert.equal(await browser.signIn('google', 'approve', AGREED), '/library');
  const workspaceId = (await browser.session()).workspaces[0]?.workspaceId ?? assert.fail('no first workspace');
  const made = (await browser.request('POST', '/v1/agents', { workspaceId, name: `Agent of ${name}` })).body as { agentId: string; key: string };
  return { browser, email, workspaceId, agent: agentWithKey(service.baseUrl, made.key, made.agentId, workspaceId) };
}
export const idOf = async (service: Pick<TestService, 'database'>, email: string): Promise<string> => (await service.database.query<{ id: string }>('SELECT "id" FROM model_me_auth."user" WHERE "email" = $1', [email]))[0]?.id ?? '';
export const shownTo = async (browser: Visitor, workspaceId?: string): Promise<Shown> => (await browser.request('POST', '/v1/account/closing', workspaceId === undefined ? {} : { workspaceId })).body as unknown as Shown;
export const press = (browser: Visitor, seen: string, workspaceId?: string) => browser.request('POST', '/v1/account/closing/answer', { seen, ...(workspaceId === undefined ? {} : { workspaceId }) });

/**
 * Every row, of every table, that mentions one of these. After closing there may be none. Left out is the list of files whose small copies
 * are looked for once more within the hour (V0016): two random ids and a time, which a sweep takes away.
 */
export async function mentions(database: Pick<TestDatabase, 'query'>, marks: readonly string[]): Promise<string[]> {
  const tables = await database.query<{ name: string }>(`SELECT format('%I.%I', schemaname, tablename) AS name FROM pg_tables WHERE schemaname IN ('model_me', 'model_me_auth') ORDER BY 1`);
  assert.ok(tables.length > 25);
  const found: string[] = [];
  for (const { name } of tables) {
    if (name === 'model_me.picture_cleanup') continue;
    const rows = await database.query(`SELECT 1 FROM ${name} t WHERE EXISTS (SELECT 1 FROM unnest($1::text[]) m WHERE strpos(lower(t::text), lower(m)) > 0)`, [marks]);
    if (rows.length > 0) found.push(`${name}: ${rows.length}`);
  }
  return found;
}

/** The write lock of a workspace, and the lock of a person, as somebody else would hold them. */
export const writesOf = (workspaceId: string): [string, string] => [`SELECT pg_advisory_xact_lock(hashtextextended('model_me.writes:' || $1, 0))`, workspaceId];
export const personOf = (userId: string): [string, string] => ['SELECT 1 FROM model_me_auth."user" WHERE "id" = $1 FOR NO KEY UPDATE', userId];

/**
 * Two things at the same moment, in a known order: a lock is held until both wait for it, one after the
 * other, and then it is let go.
 */
export async function inOrder<A, B>(database: Pick<TestDatabase, 'connectionString' | 'query'>, [lock, id]: [string, string], first: () => Promise<A>, second: () => Promise<B>): Promise<[A, B]> {
  // Making the small pictures of a file takes a turn at the same lock, and must not be counted as one of the two.
  for (let tries = 0; tries < 500 && (await database.query("SELECT 1 FROM model_me.media WHERE media_type IN ('image', 'video') AND status = 'ready' AND picture = 'not_yet' LIMIT 1")).length > 0; tries += 1) await new Promise((next) => setTimeout(next, 10));
  const gate = new pg.Client({ connectionString: database.connectionString });
  await gate.connect();
  const waiting = async (count: number): Promise<void> => {
    for (let tries = 0; tries < 500; tries += 1) {
      // Not on the gate's own connection: a transaction sees only the connections there were when it first looked.
      const rows = await database.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid WHERE NOT l.granted AND a.datname = current_database()`);
      if ((rows[0]?.n ?? 0) >= count) return;
      await new Promise((next) => setTimeout(next, 10));
    }
    assert.fail(`number ${count} did not come to wait for the lock`);
  };
  try {
    await gate.query('BEGIN');
    await gate.query(lock, [id]);
    const a = first();
    a.catch(() => undefined);
    await waiting(1);
    const b = second();
    b.catch(() => undefined);
    await waiting(2);
    await gate.query('COMMIT');
    return await Promise.all([a, b]);
  } finally {
    await gate.end();
  }
}

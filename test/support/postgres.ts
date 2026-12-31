import { randomBytes } from 'node:crypto';
import pg from 'pg';

/**
 * Integration tests need a real PostgreSQL 17. They fail loudly rather than skip when it
 * is missing, so a green run always means the database behaviour was exercised.
 * Run them with `npm run test:pg`, which provides a disposable server.
 */
function adminUrl(): string {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) throw new Error('TEST_DATABASE_URL is not set. Run `npm run test:pg`.');
  return url;
}

export interface TestDatabase {
  connectionString: string;
  query: <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params?: unknown[]) => Promise<R[]>;
  drop: () => Promise<void>;
}

/** `from` is another test database that nobody is connected to: this one starts as its copy. */
export async function createTestDatabase(from?: Pick<TestDatabase, 'connectionString'>): Promise<TestDatabase> {
  const name = `mm_test_${randomBytes(6).toString('hex')}`;
  const admin = new pg.Client({ connectionString: adminUrl() });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}${from ? ` TEMPLATE ${new URL(from.connectionString).pathname.slice(1)}` : ''}`);
  await admin.end();

  const url = new URL(adminUrl());
  url.pathname = `/${name}`;
  const connectionString = url.toString();
  const pool = new pg.Pool({ connectionString, max: 2 });
  // `pool.end()` answers before its connections have ended. One that is still saying goodbye
  // when the database is dropped by force gets an error nobody listens for, and the test that
  // happens to run fails. So `drop` waits for the end of each.
  const ended: Promise<void>[] = [];
  pool.on('connect', (client) => { ended.push(new Promise((resolve) => { client.once('end', resolve); })); });

  return {
    connectionString,
    query: async <R extends pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await pool.query<R>(sql, params)).rows,
    drop: async () => {
      await pool.end();
      await Promise.all(ended);
      const client = new pg.Client({ connectionString: adminUrl() });
      await client.connect();
      await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await client.end();
    },
  };
}

/** A syntactically valid address on which nothing listens. */
export const UNREACHABLE_DATABASE_URL = 'postgres://modelme:unreachable-s3cret-sentinel@127.0.0.1:1/modelme';
export const SECRET_SENTINEL = 'unreachable-s3cret-sentinel';
/** The same, as the application role the running service connects with. */
export const UNREACHABLE_APP_DATABASE_URL = 'postgres://model_me_app:unreachable-s3cret-sentinel@127.0.0.1:1/modelme';

import pg from 'pg';
import type { Config, DatabaseConnection } from '../config/index.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';

export function clientConfig(connection: DatabaseConnection, connectionTimeoutMs: number): pg.ClientConfig {
  return { ...connection, connectionTimeoutMillis: connectionTimeoutMs, application_name: 'model-me-core' };
}

/**
 * A bounded pool: at most `poolMax` connections, with connect and idle timeouts.
 *
 * It sends no start-up parameter beyond the application name and sets nothing on a session,
 * so it works unchanged through a transaction-mode connection pooler. The statement limit
 * is applied per transaction (db/tx.ts) and, for single statements, by the client-side
 * `query_timeout`, after which the connection is discarded.
 */
export function createPool(database: Config['database'], logger: Logger): pg.Pool {
  const pool = new pg.Pool({
    ...clientConfig(database.connection, database.connectionTimeoutMs),
    max: database.poolMax,
    idleTimeoutMillis: database.idleTimeoutMs,
    query_timeout: database.statementTimeoutMs + 1_000,
  });
  // An idle connection dropped by the server must not crash the process.
  pool.on('error', (error) => { logger.warn('db.idle_client_error', { ...diagnose(error) }); });
  return pool;
}

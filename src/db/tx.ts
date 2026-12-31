import type pg from 'pg';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { OperationError } from '../ops/errors.ts';

export type Tx = pg.PoolClient;

const CONNECTION_REASONS = new Set([
  'connect_timeout', 'query_timeout', 'connection_terminated', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE',
]);
/**
 * SQLSTATE classes 08 (connection), 57P (operator intervention) and 53 (insufficient
 * resources), a statement that reached its time limit (57014), and a transaction the server
 * gave up in favour of another one (40001, 40P01). Trying again can help with all of them.
 */
const UNAVAILABLE_SQLSTATE = /^(?:08|57P|53|57014|40001|40P01)/;

/** True when the database could not do the work right now, as opposed to a bug. */
export function isUnavailable(error: unknown): boolean {
  const { reason, sqlState } = diagnose(error);
  return (reason !== undefined && CONNECTION_REASONS.has(reason)) || (sqlState !== undefined && UNAVAILABLE_SQLSTATE.test(sqlState));
}

/**
 * Runs `work` in one transaction that acts for exactly one workspace or one owner.
 *
 * The setting is transaction-local (`set_config(..., true)`), so it cannot leak to the next
 * user of the pooled connection: when the transaction ends, the connection acts for nobody
 * and the row level security policies match no row.
 *
 * Those policies bind the role the statements run as, so that role is read in the same
 * statement. If it may bypass them, nothing of `work` runs on the connection.
 *
 * With `snapshot`, every statement of `work` sees the database as it was at one moment, and
 * none of them can write.
 */
async function scoped<T>(pool: pg.Pool, setting: 'model_me.workspace_id' | 'model_me.owner_id', value: string, work: (tx: Tx) => Promise<T>, snapshot = false): Promise<T> {
  const statementTimeoutMs = (pool.options as { query_timeout?: number }).query_timeout;
  let client: pg.PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    throw new OperationError('service_unavailable', { cause: error });
  }
  // A checked-out client reports a lost connection as an 'error' event too; unheard, it would end the process.
  const onError = (): void => undefined;
  client.on('error', onError);
  let broken = false;
  try {
    await client.query(snapshot ? 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY' : 'BEGIN');
    // Both settings are local to this transaction: nothing outlives COMMIT or ROLLBACK.
    const entered = await client.query<{ unsafe: boolean | null }>(
      `SELECT set_config($1, $2, true), set_config('statement_timeout', $3, true),
              (SELECT rolsuper OR rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS unsafe`,
      [setting, value, String(statementTimeoutMs === undefined ? 0 : Math.max(statementTimeoutMs - 1_000, 100))],
    );
    if (entered.rows[0]?.unsafe !== false) throw new OperationError('service_unavailable', { cause: new ClassifiedError('role_can_bypass_row_security') });
    const result = await work(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => { broken = true; });
    if (!(error instanceof OperationError) && isUnavailable(error)) {
      broken = true;
      throw new OperationError('service_unavailable', { cause: error });
    }
    throw error;
  } finally {
    if (!broken) client.off('error', onError);
    client.release(broken);
  }
}

export function inWorkspace<T>(pool: pg.Pool, workspaceId: string, work: (tx: Tx) => Promise<T>, options: { snapshot?: boolean } = {}): Promise<T> {
  return scoped(pool, 'model_me.workspace_id', workspaceId, work, options.snapshot);
}

export function asOwner<T>(pool: pg.Pool, ownerId: string, work: (tx: Tx) => Promise<T>, options: { snapshot?: boolean } = {}): Promise<T> {
  return scoped(pool, 'model_me.owner_id', ownerId, work, options.snapshot);
}

/** Inside an owner transaction, additionally act for one of that owner's workspaces. */
export async function enterWorkspace(tx: Pick<Tx, 'query'>, workspaceId: string): Promise<void> {
  await tx.query("SELECT set_config('model_me.workspace_id', $1, true)", [workspaceId]);
}

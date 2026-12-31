import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type pg from 'pg';
import { inWorkspace } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import { agentWithCredential } from './agents.ts';
import type { Admitted } from './admission.ts';
import type { Authenticator, Principal } from './principal.ts';
import { createFailureLimiter, RateLimited } from './rate-limit.ts';
import type { FailureLimiter } from './rate-limit.ts';

/**
 * Agent keys. A key is 256 random bits behind a fixed prefix. It is shown once, when the
 * owner creates the agent; the database keeps only its SHA-256. A fast hash is the right
 * tool here because the key is uniformly random: there is nothing to guess faster than 2^256.
 */
const KEY = /^mmk_[A-Za-z0-9_-]{43}$/;
/** What every key starts with. It is how a key is told from an access token in the same header. */
export const KEY_PREFIX = 'mmk_';

export function generateAgentKey(): { key: string; hash: Buffer } {
  const key = `mmk_${randomBytes(32).toString('base64url')}`;
  return { key, hash: hashAgentKey(key) };
}

export function hashAgentKey(key: string): Buffer {
  return createHash('sha256').update(key).digest();
}

export interface KeyAuthenticatorOptions {
  pool: pg.Pool;
  admitted: Admitted;
  /** Failed attempts allowed per client address per window before further attempts are refused. */
  limiter?: FailureLimiter;
  /** The client address of a request. Defaults to the socket's peer. */
  addressOf?: (request: IncomingMessage) => string;
}

/**
 * Turns `Authorization: Bearer <agent key>` into the agent and its one workspace. The same
 * authenticator serves MCP, REST operations and the file routes, through credentials.ts.
 *
 * Every request looks the key up afresh, so a revoked key stops working on its next request.
 * A request without a bearer token is simply anonymous. A wrong, malformed or revoked key is
 * anonymous too, and counts against its remote address; once that address has failed too
 * often, its key attempts are refused with rate_limited until the window passes.
 */
export function createKeyAuthenticator(options: KeyAuthenticatorOptions): Authenticator {
  const { pool } = options;
  const limiter = options.limiter ?? createFailureLimiter({ limit: 30, windowMs: 60_000 });

  return {
    authenticate: async (request: IncomingMessage): Promise<Principal | null> => {
      const header = request.headers.authorization;
      if (header === undefined) return null;
      const address = options.addressOf?.(request) ?? request.socket.remoteAddress ?? 'unknown';
      const wait = limiter.blocked(address);
      if (wait > 0) throw new RateLimited(wait);

      const presented = /^Bearer ([^\s]+)$/i.exec(header)?.[1];
      if (presented === undefined || !KEY.test(presented)) {
        limiter.fail(address);
        return null;
      }
      let found: { workspace_id: string; agent_id: string } | undefined;
      try {
        found = (await pool.query<{ workspace_id: string; agent_id: string }>(
          'SELECT workspace_id, agent_id FROM model_me.agent_keys WHERE key_hash = $1',
          [hashAgentKey(presented)],
        )).rows[0];
      } catch (error) {
        throw new OperationError('service_unavailable', { cause: error });
      }
      if (!found) {
        limiter.fail(address);
        return null;
      }
      const { workspace_id: workspaceId, agent_id: agentId } = found;
      const agent = await inWorkspace(pool, workspaceId, (tx) => agentWithCredential(tx, agentId, options.admitted));
      if (agent === null) {
        limiter.fail(address);
        return null;
      }
      return { id: agentId, workspaceId, scopes: agent.scopes };
    },
  };
}

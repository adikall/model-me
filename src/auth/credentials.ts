import type { IncomingMessage } from 'node:http';
import type pg from 'pg';
import { inWorkspace, isUnavailable } from '../db/tx.ts';
import { ULID_PATTERN } from '../ids.ts';
import { OperationError } from '../ops/errors.ts';
import type { AgentTokens, PresentedCredential } from './agent-sign-in.ts';
import { agentWithCredential } from './agents.ts';
import type { Admitted } from './admission.ts';
import { createKeyAuthenticator, KEY_PREFIX } from './keys.ts';
import type { Authenticator } from './principal.ts';

export interface CredentialOptions {
  pool: pg.Pool;
  admitted: Admitted;
  addressOf: (request: IncomingMessage) => string;
  /** Absent where agents cannot connect by signing in. Then only keys are known, and nothing else is mentioned. */
  tokens?: AgentTokens | undefined;
}

const WORKSPACE_ID = new RegExp(`^wsp_${ULID_PATTERN}$`);
const isKey = (authorization: string): boolean => authorization.replace(/^Bearer /i, '').startsWith(KEY_PREFIX);

const presented = (request: IncomingMessage): PresentedCredential => {
  const { dpop } = request.headers;
  return { method: request.method ?? 'GET', path: request.url ?? '/', authorization: request.headers.authorization, dpop: Array.isArray(dpop) ? dpop.join(', ') : dpop };
};

/**
 * Who is calling: an agent with a key, or one that connected by signing in. Both come in the
 * same header and end as the same kind of caller, for MCP, REST operations and the file routes.
 *
 * An access token proves that it was made here, for this service and not long ago. It is not
 * enough: the agent it names must still be connected, in the workspace it names, and that
 * workspace must belong to the person it names, who must still be let in here. That is asked
 * inside the workspace itself, on every request.
 */
export function createCredentialAuthenticator(options: CredentialOptions): Authenticator {
  const { pool, admitted, tokens } = options;
  const keys = createKeyAuthenticator(options);
  if (!tokens) return keys;

  return {
    challenge: (request, kind) => tokens.challenge(kind, presented(request)),
    authenticate: async (request) => {
      const { authorization } = request.headers;
      if (authorization === undefined || isKey(authorization)) return keys.authenticate(request);
      const claims = await tokens.verify(presented(request)).catch((error: unknown) => {
        throw isUnavailable(error) ? new OperationError('service_unavailable', { cause: error }) : error;
      });
      if (claims === null || !WORKSPACE_ID.test(claims.workspaceId)) return null;
      const agent = await inWorkspace(pool, claims.workspaceId, (tx) => agentWithCredential(tx, claims.agentId, admitted));
      if (!agent?.bySignIn || agent.ownerId !== claims.userId) return null;
      // Both must allow it: what the token was given, and what the person last allowed.
      return { id: claims.agentId, workspaceId: claims.workspaceId, scopes: agent.scopes.filter((scope) => claims.scopes.includes(scope)), bySignIn: true };
    },
  };
}

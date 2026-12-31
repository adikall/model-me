import { AsyncLocalStorage } from 'node:async_hooks';
import type { Principal } from '../auth/principal.ts';

export interface RequestContext {
  requestId: string;
  principal: Principal | null;
  /**
   * Names of the registered operations this request ran, for the access log. Only
   * `executeOperation`'s own answer is ever added, so it holds registry names and nothing a
   * caller typed. One HTTP request can carry several MCP tool calls, hence a set.
   */
  operations: Set<string>;
  /**
   * How many seconds this agent has to wait because it calls too often, or 0, and then the calls are counted.
   * Without a caller it only says what is known of the credential. Whoever asks answers the request.
   */
  overLimit: (credential: string, caller?: Principal, calls?: number) => number;
  /** The seconds of a refusal over MCP, where the answer depends on what was asked. */
  waitSeconds?: number;
  /** What a refusal says in WWW-Authenticate. Set where an agent's credential was looked for, and nowhere else. */
  challenge?: (code: 'unauthenticated' | 'forbidden') => string;
}

/**
 * The IDs this service made itself for the requests under way. A caller may send any ID, also
 * one in the same form that means something elsewhere, so an error report repeats only these.
 */
export const issuedRequestIds = new Set<string>();

/**
 * Carries the already-authenticated request context into the MCP SDK's per-request server
 * factory, so MCP tool calls run as exactly the principal the HTTP layer resolved.
 */
export const requestContext = new AsyncLocalStorage<RequestContext>();

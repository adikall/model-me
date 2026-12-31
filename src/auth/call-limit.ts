import { createHash } from 'node:crypto';
import type { Principal } from './principal.ts';
import { createFailureLimiter } from './rate-limit.ts';

const WINDOW_MS = 60_000;
/** A workspace may call as often as this many agents at their limit. */
const AGENTS_PER_WORKSPACE = 3;
/** Measured, see decision 0018: 200 files saved by five helpers of one agent, twenty in an upload, are 230 calls in less than two seconds. One by one they were 610. */
export const AGENT_CALLS_PER_MINUTE = 1_000;

type Caller = Pick<Principal, 'id' | 'workspaceId'>;

export interface CallRefusal {
  /** Until calls are taken again. */
  seconds: number;
  limit: 'agent' | 'workspace';
  caller: Caller;
  /** The first refusal of this agent in a minute: the one that is reported. */
  first: boolean;
}

export interface CallLimitOptions {
  agentCallsPerMinute: number;
  /** Milliseconds on a clock that never goes back. */
  now?: () => number;
  /** The most entries any of the tables holds. */
  maxKnown?: number;
}

export interface CallLimit {
  /**
   * The refusal for a credential whose agent was refused before and still has to wait. It needs no
   * database. It can only refuse: where this knows nothing, the credential is checked as always.
   */
  known(credential: string): CallRefusal | undefined;
  /** Counts calls of an agent that is known by now, or refuses them all and counts none. */
  count(caller: Caller, credential: string, calls?: number): CallRefusal | undefined;
  sizes(): Record<string, number>;
}

/**
 * How often one agent may call, and all agents of one workspace together. A safeguard against an agent
 * that calls in a loop, not a quota: an honest one never meets it. Counted in this process, by the minute
 * that begins with the first call. Refused calls are not counted, so they never make the wait longer.
 */
export function createCallLimit(options: CallLimitOptions): CallLimit {
  const { agentCallsPerMinute, maxKnown = 10_000 } = options;
  const table = { windowMs: WINDOW_MS, maxSubjects: maxKnown, now: options.now ?? (() => performance.now()) };
  const agents = createFailureLimiter({ ...table, limit: agentCallsPerMinute });
  const workspaces = createFailureLimiter({ ...table, limit: agentCallsPerMinute * AGENTS_PER_WORKSPACE });
  const reported = createFailureLimiter({ ...table, limit: 1 });
  /** Whose the credentials are that were refused, by their hash. */
  const refused = new Map<string, Caller>();
  const hashOf = (credential: string): string => createHash('sha256').update(credential).digest('base64');

  const refusalFor = (caller: Caller): CallRefusal | undefined => {
    const own = agents.blocked(caller.id);
    const shared = workspaces.blocked(caller.workspaceId);
    if (own === 0 && shared === 0) return undefined;
    const first = reported.blocked(caller.id) === 0;
    if (first) reported.fail(caller.id);
    return { seconds: Math.max(own, shared), limit: own > 0 ? 'agent' : 'workspace', caller, first };
  };

  return {
    known: (credential) => {
      if (refused.size === 0) return undefined;
      const key = hashOf(credential);
      const caller = refused.get(key);
      const refusal = caller && refusalFor(caller);
      if (!refusal) refused.delete(key);
      return refusal;
    },
    count: (caller, credential, calls = 1) => {
      const refusal = refusalFor(caller);
      if (!refusal) {
        agents.fail(caller.id, calls);
        workspaces.fail(caller.workspaceId, calls);
        return undefined;
      }
      const key = hashOf(credential);
      const [oldest] = refused.keys();
      if (refused.size >= maxKnown && !refused.has(key) && oldest !== undefined) refused.delete(oldest);
      refused.set(key, { id: caller.id, workspaceId: caller.workspaceId });
      return refusal;
    },
    sizes: () => ({ agents: agents.size(), workspaces: workspaces.size(), reported: reported.size(), refused: refused.size }),
  };
}

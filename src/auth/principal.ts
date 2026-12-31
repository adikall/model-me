import type { IncomingMessage } from 'node:http';

/**
 * An authenticated caller: one agent, acting in the one workspace its key or sign-in belongs to.
 * Nothing a caller sends can name a different workspace.
 */
export interface Principal {
  readonly id: string;
  readonly workspaceId: string;
  readonly scopes: readonly string[];
  /** True for an agent that connected by signing in: it can ask its person for more. */
  readonly bySignIn?: boolean;
}

/** Why a request is refused: no credential, one that is not good, or one that does not allow this. */
export type Refusal = 'missing' | 'invalid' | 'scope';

/**
 * The single seam through which a request becomes a principal. Both transports call the
 * same authenticator, so REST and MCP can never disagree about who the caller is.
 */
export interface Authenticator {
  /** Resolves to null for a caller it does not recognise. May throw OperationError('rate_limited'). */
  authenticate(request: IncomingMessage): Promise<Principal | null>;
  /** What a refusal says in WWW-Authenticate. Absent where there is nothing more to say than that a credential is needed. */
  challenge?(request: IncomingMessage, kind: Refusal): string;
}

/**
 * Recognises nobody. Used where no database is wired (tests of the transports). The running
 * service uses the one in credentials.ts; there is deliberately no environment
 * switch, shared token or development bypass in either.
 */
export const denyAllAuthenticator: Authenticator = {
  authenticate: () => Promise.resolve(null),
};

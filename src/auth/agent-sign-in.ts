import { AsyncLocalStorage } from 'node:async_hooks';
import { cimd } from '@better-auth/cimd';
import { fetchClientMetadataResource } from '@better-auth/cimd/node';
import { mcp, requireMcpAuth } from '@better-auth/mcp';
import { createResourceServerChallenge } from '@better-auth/oauth-provider';
import { APIError } from 'better-auth/api';
import { createInsufficientScopeError } from 'better-auth/oauth2';
import { jwt } from 'better-auth/plugins';
import type { ALL_SCOPES } from '../account/schemas.ts';
import type { Refusal } from './principal.ts';

/**
 * Connecting an agent by signing in: OAuth as the MCP specification asks for it, done by the
 * session library's own plugins. This file is their settings and nothing more: which agents
 * may ask, what can be allowed, how long it lasts, and what a token says. Together with
 * owner-session.ts it is the only place that knows the library.
 */

export type LibraryScope = (typeof ALL_SCOPES)[number];
const LIBRARY: LibraryScope[] = ['library:read', 'library:write'];
/** The two library scopes and staying signed in: all that any agent can ever get here. */
const SCOPES = [...LIBRARY, 'offline_access'];
const HOUR_S = 3_600;
const DAY_S = 24 * HOUR_S;

/** The pages of the website a person is sent to. */
export const LOGIN_PAGE = '/login';
export const CONNECT_PAGE = '/connect';

/** The two claims of an access token that are ours. Everything else in it is the standard's. */
const AGENT_CLAIM = 'model_me_agent';
const WORKSPACE_CLAIM = 'model_me_workspace';

/** What the person chose on the page that asks, while the library records the answer. */
const answering = new AsyncLocalStorage<() => Promise<string>>();

/** Runs `work`, during which the library may ask once or more which agent was allowed. */
export function whileAnswering<T>(admit: () => Promise<string>, work: () => Promise<T>): Promise<T> {
  let admitted: Promise<string> | undefined;
  return answering.run(() => (admitted ??= admit()), work);
}

export interface AgentSignInOptions {
  /** The protected resource: PUBLIC_URL followed by /mcp. */
  resource: string;
  /** The workspace an agent may still act in for this person, or null when it may not. */
  workspaceOf: (agentId: string, userId: string) => Promise<string | null>;
  /** Whether an agent may identify itself by an address, which this service then reads. */
  byDocument: boolean;
}

/** This service names itself, by its address without a path: agents read how to sign in from it, not from the website. */
const issuerOf = (resource: string): string => new URL(resource).origin;

/** Requests per minute and client address. Agents that run on somebody's servers share one. */
const perMinute = (max: number) => ({ window: 60, max });

export function agentSignInPlugins({ resource, workspaceOf, byDocument }: AgentSignInOptions) {
  return [
    // Its own route for tokens and its response header would hand a token to any script on the site.
    jwt({ disableSettingJwtHeader: true, jwt: { issuer: issuerOf(resource) } }),
    mcp({
      loginPage: LOGIN_PAGE,
      consentPage: CONNECT_PAGE,
      resource,
      scopes: SCOPES,
      grantTypes: ['authorization_code', 'refresh_token'],
      // For the many agents that cannot identify themselves by an address yet, and for all of them where that is not offered.
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      clientRegistrationDefaultScopes: SCOPES,
      clientRegistrationDefaultApplicationType: 'infer',
      accessTokenExpiresIn: 8 * HOUR_S,
      // Counted from the last use: every use gives a new one.
      refreshTokenExpiresIn: 30 * DAY_S,
      // Sessions of one agent share their tokens, and an answer can get lost: a used refresh
      // token gives the same answer again for this long. See decision 0014.
      refreshTokenReuseInterval: 30 * 60,
      selectAccount: { page: LOGIN_PAGE, shouldRedirect: () => false },
      postLogin: {
        page: CONNECT_PAGE,
        shouldRedirect: () => false,
        // An agent of ours is what was allowed. Outside an answer there is none, so the page always asks.
        consentReferenceId: () => answering.getStore()?.(),
      },
      customAccessTokenClaims: async ({ user, referenceId }) => {
        const workspaceId = user && referenceId !== undefined ? await workspaceOf(referenceId, user.id) : null;
        // Thrown before anything is issued or exchanged: the agent has to ask again.
        if (workspaceId === null) throw new APIError('BAD_REQUEST', { error: 'invalid_grant', error_description: 'the agent was disconnected' });
        return { [AGENT_CLAIM]: referenceId, [WORKSPACE_CLAIM]: workspaceId };
      },
      rateLimit: { token: perMinute(60), authorize: perMinute(30), revoke: perMinute(30), register: perMinute(10) },
    }),
    // The library's own transport: it looks a name up once, refuses private addresses and follows no redirect.
    ...(byDocument ? [cimd({ fetchClientMetadataResource, metadataProfile: 'mcp-2026-07-28' })] : []),
  ];
}

/** What a valid access token says. Whether the agent is still connected is for the caller to ask. */
export interface TokenClaims {
  userId: string;
  agentId: string;
  workspaceId: string;
  scopes: string[];
}

/** The part of a request that decides about its credential. */
export interface PresentedCredential {
  method: string;
  /** Path and query as they were sent. */
  path: string;
  authorization?: string | undefined;
  dpop?: string | undefined;
}

export interface AgentTokens {
  /** The claims of a token that is ours, for this service and not expired, or null. */
  verify(presented: PresentedCredential): Promise<TokenClaims | null>;
  challenge(kind: Refusal, presented: PresentedCredential): string;
}

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

/** Whom an answer with new tokens is for. Read from the library's own answer, so nothing is checked here. */
export function issuedTo(answer: string): Pick<TokenClaims, 'userId' | 'agentId'> {
  const { access_token: token } = JSON.parse(answer) as { access_token: string };
  const claims = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString()) as Record<string, unknown>;
  return { userId: text(claims.sub), agentId: text(claims[AGENT_CLAIM]) };
}

export function createAgentTokens(auth: Parameters<typeof requireMcpAuth>[0], resource: string): AgentTokens {
  const toRequest = ({ method, path, authorization, dpop }: PresentedCredential): Request => {
    const headers = new Headers();
    if (authorization !== undefined) headers.set('authorization', authorization);
    if (dpop !== undefined) headers.set('dpop', dpop);
    // The address as the agent knows it: a proof of possession is bound to it.
    return new Request(new URL(path, resource), { method, headers });
  };
  return {
    challenge: (kind, presented) => {
      const error = kind === 'scope'
        ? createInsufficientScopeError(LIBRARY, 'this agent was not allowed to do that')
        : new APIError('UNAUTHORIZED', kind === 'invalid' ? { error: 'invalid_token', error_description: 'the credential is not valid here' } : {});
      const answer = createResourceServerChallenge(error, resource, { challengeScopes: LIBRARY, request: toRequest(presented) });
      return new Headers((answer?.headers ?? {}) as Record<string, string>).get('www-authenticate') ?? 'Bearer';
    },
    verify: async (presented) => {
      let claims: TokenClaims | null = null;
      await requireMcpAuth(auth, (_request, token) => {
        claims = {
          userId: text(token.sub),
          agentId: text(token[AGENT_CLAIM]),
          workspaceId: text(token[WORKSPACE_CLAIM]),
          scopes: text(token.scope).split(' '),
        };
        return new Response(null);
      // The check of a token does not follow the setting above. Without this it expects the website.
      }, { resource, issuer: issuerOf(resource) })(toRequest(presented));
      return claims;
    },
  };
}

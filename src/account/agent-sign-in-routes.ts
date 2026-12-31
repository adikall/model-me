import { createHash } from 'node:crypto';
import express, { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import type * as z from 'zod';
import { agentName, isReturnAddress, programOf, returnsTo } from '../auth/agent-request.ts';
import type { AgentRequest, AgentSignIn, LibraryRequest, OwnerSessions } from '../auth/owner-session.ts';
import { asOwner, isUnavailable } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { diagnose } from '../diagnostics.ts';
import { contextOf, sendError } from '../http/respond.ts';
import { newId } from '../ids.ts';
import { turnInOwn } from '../library/store.ts';
import type { Logger } from '../logger.ts';
import type { Usage } from '../monitoring/usage.ts';
import { createTurns } from '../turns.ts';
import { lockFirstWorkspace, makeFirstWorkspace } from './first-workspace.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { workspacesOf } from './routes.ts';
import { AGENT_REQUEST_ROUTES } from './schemas.ts';
import type { AgentRequestError } from './schemas.ts';

export interface AgentSignInRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  agents: AgentSignIn;
  logger: Logger;
  usage: Usage;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  addressOf: (request: Request) => string;
}

const LOGIN = '/login';
const CONNECT = '/connect';
const HERE = 'http://site.invalid';

/** What may be said when an agent registers. Every other address or claim it could send is not taken. */
const REGISTRATION_FIELDS = ['client_name', 'redirect_uris', 'token_endpoint_auth_method', 'grant_types', 'response_types', 'application_type'] as const;
/** Of an answer to an agent. The session library's own caching headers are kept. */
const AGENT_HEADERS = ['content-type', 'cache-control', 'pragma', 'www-authenticate', 'dpop-nonce'];

/** There was no workspace when the person was asked, and there is one now; or the one they chose is gone. */
class WorkspacesChanged extends Error {}

/** The database takes no text with a zero character in it. That is the agent's mistake, not a failure here. */
const isUnwritable = (error: unknown): boolean => ['22021', '22P05'].includes(diagnose(error).sqlState ?? '');

/** Where the library ends when it cannot send anybody back, as one of our own codes. */
const REASONS = new Map<string, AgentRequestError>([
  ['invalid_client', 'unknown_agent'],
  ['client_disabled', 'unknown_agent'],
  ['unauthorized_client', 'unknown_agent'],
]);

/**
 * Connecting an agent by signing in, mounted wherever a person can sign in safely: over https, or
 * on this computer.
 *
 * The first half is what an agent asks: the addresses of an OAuth authorization server, each
 * handed to the session library, which does the work. They take no cookie, except the one a
 * person is sent to with a browser. The second half is what the page asks that stands between:
 * who wants what, and the person's answer. It stands behind the account routes' own checks.
 */
export function createAgentSignInRoutes(options: AgentSignInRoutesOptions): Router {
  const { pool, sessions, agents, logger, usage } = options;
  const router = Router();

  /** Any failure of ours, as an agent expects it: the standard's own word and nothing else. */
  const failed = (res: Response, error: unknown): void => {
    if (isUnwritable(error)) {
      res.status(400).json({ error: 'invalid_request' });
      return;
    }
    const unavailable = isUnavailable(error);
    logger.error(unavailable ? 'http.service_unavailable' : 'agents.sign_in_failed', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
    if (unavailable) res.setHeader('Retry-After', '5');
    res.status(unavailable ? 503 : 500).json({ error: unavailable ? 'temporarily_unavailable' : 'server_error' });
  };

  /** Hands one request of an agent to the library and its answer back. */
  const passOn = async (req: Request, res: Response, request: Pick<LibraryRequest, 'method' | 'path' | 'body'>, renewal = false): Promise<void> => {
    let from: globalThis.Response;
    let body: string;
    let ended: boolean;
    try {
      from = await sessions.handle({ ...request, fromAgent: true, headers: req.headers, address: options.addressOf(req) });
      body = await from.text();
      // The library repeats an answer without asking anybody. Whether the agent may still act is asked here.
      ended = renewal && from.ok && !(await agents.stillAllowed(body));
    } catch (error) {
      failed(res, error);
      return;
    }
    if (from.status === 429) {
      res.setHeader('Retry-After', from.headers.get('x-retry-after') ?? '60');
      res.status(429).json({ error: 'temporarily_unavailable', error_description: 'too many requests' });
      return;
    }
    if (from.status >= 500) {
      failed(res, new Error('the session library failed'));
      return;
    }
    for (const name of AGENT_HEADERS) {
      const value = from.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    if (ended) res.status(400).json({ error: 'invalid_grant', error_description: 'the agent was disconnected' });
    else res.status(from.status).send(Buffer.from(body));
  };

  // ── What an agent asks ─────────────────────────────────────────────────────────────────
  router.get(['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp'], (req, res) => passOn(req, res, { method: 'GET', path: req.path }));
  router.get('/api/auth/jwks', (req, res) => passOn(req, res, { method: 'GET', path: '/jwks' }));

  const form: RequestHandler[] = [
    (req, res, next) => {
      if (req.is('application/x-www-form-urlencoded')) next();
      else res.status(400).json({ error: 'invalid_request', error_description: 'the body must be application/x-www-form-urlencoded' });
    },
    express.text({ type: 'application/x-www-form-urlencoded', limit: options.maxBodyBytes }),
  ];
  const formOf = (req: Request): string => (typeof req.body === 'string' ? req.body : '');
  // Between using a refresh token up and storing the answer the library refuses everybody else who
  // has it. So they wait for each other here, and those who come later get that answer.
  const renewals = createTurns();
  router.post('/api/auth/oauth2/token', ...form, (req, res) => {
    const body = formOf(req);
    const token = new URLSearchParams(body).get('refresh_token');
    const answer = (): Promise<void> => passOn(req, res, { method: 'POST', path: '/oauth2/token', body }, token !== null);
    return token === null ? answer() : renewals.take(createHash('sha256').update(token).digest('base64url'), answer);
  });
  router.post('/api/auth/oauth2/revoke', ...form, (req, res) => passOn(req, res, { method: 'POST', path: '/oauth2/revoke', body: formOf(req) }));
  router.post('/api/auth/oauth2/register', jsonBody(options.maxBodyBytes), (req, res) => {
    const said = (req.body ?? {}) as Record<string, unknown>;
    return passOn(req, res, { method: 'POST', path: '/oauth2/register', body: Object.fromEntries(REGISTRATION_FIELDS.filter((name) => said[name] !== undefined).map((name) => [name, said[name]])) });
  });

  router.get('/api/auth/oauth2/authorize', async (req, res) => {
    const refuse = (error: AgentRequestError): void => {
      logger.warn('agents.request_refused', { requestId: contextOf(res).requestId, reason: error });
      res.redirect(302, `${CONNECT}?error=${error}`);
    };
    const at = req.originalUrl.indexOf('?');
    const query = new URLSearchParams(at === -1 ? '' : req.originalUrl.slice(at));
    const scope = query.get('scope');
    if (scope !== null && query.getAll('scope').length === 1) {
      // An agent that cannot search cannot follow the instructions for saving, and one that does
      // not ask to stay signed in would ask its person again every few hours.
      query.set('scope', [...new Set([...scope.split(' ').filter((item) => item !== ''), 'library:read', 'offline_access'])].join(' '));
    }
    // There is one thing here to ask for. An older agent does not name it, and without a name its token would open nothing.
    if (!query.has('resource')) query.set('resource', agents.resource);
    // There is no separate page for making an account.
    if (query.get('prompt') === 'create') query.delete('prompt');
    try {
      const from = await sessions.handle({ method: 'GET', path: '/oauth2/authorize', search: `?${query.toString()}`, headers: req.headers, address: options.addressOf(req) });
      const location = from.headers.get('location');
      if (location === null) {
        refuse(from.status === 429 ? 'too_many_tries' : from.status >= 500 ? 'unavailable' : 'invalid_request');
        return;
      }
      const cookies = from.headers.getSetCookie();
      if (cookies.length > 0) res.append('Set-Cookie', cookies);
      const to = new URL(location, HERE);
      if (to.origin !== HERE) {
        // Back to the agent, at an address the library found among the ones it registered.
        if (isReturnAddress(location)) res.redirect(302, location);
        else refuse('invalid_request');
      } else if (to.searchParams.has('sig') && (to.pathname === LOGIN || to.pathname === CONNECT)) {
        res.redirect(302, `${to.pathname}${to.search}`);
      } else refuse(REASONS.get(to.searchParams.get('error') ?? '') ?? 'invalid_request');
    } catch (error) {
      if (isUnwritable(error)) {
        refuse('invalid_request');
        return;
      }
      logger.error('agents.sign_in_failed', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
      refuse('unavailable');
    }
  });

  // ── What the page asks ─────────────────────────────────────────────────────────────────
  const guards = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];

  /** The person and what they are being asked, or undefined after having answered why not. */
  const asked = async (req: Request, res: Response, query: string): Promise<{ userId: string; email: string; request: AgentRequest } | undefined> => {
    const { userId, email, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId === null) {
      sendError(res, 'unauthenticated');
      return undefined;
    }
    const request = await agents.read(query);
    if (request === null) {
      sendError(res, 'agent_request_expired');
      return undefined;
    }
    return { userId, email, request };
  };
  const reply = <N extends keyof typeof AGENT_REQUEST_ROUTES>(name: N, res: Response, body: z.input<(typeof AGENT_REQUEST_ROUTES)[N]['response']>): void => {
    res.json(AGENT_REQUEST_ROUTES[name].response.parse(body));
  };
  const accessOf = ({ scopes }: AgentRequest) => (scopes.includes('library:write') ? 'read_and_save' as const : 'read' as const);

  router.post(AGENT_REQUEST_ROUTES.agentRequest.path, ...guards, async (req, res) => {
    const body = parseInput(AGENT_REQUEST_ROUTES.agentRequest.request, res, req.body);
    const found = body && (await asked(req, res, body.agentRequest));
    if (!found) return;
    const { program, redirectUri } = found.request;
    reply('agentRequest', res, {
      name: agentName(program.name),
      identifiedBy: program.byDocument ? new URL(program.clientId).host : null,
      returnsTo: returnsTo(redirectUri),
      access: accessOf(found.request),
      email: found.email,
      workspaces: await asOwner(pool, found.userId, workspacesOf),
    });
  });

  router.post(AGENT_REQUEST_ROUTES.answerAgent.path, ...guards, async (req, res) => {
    const body = parseInput(AGENT_REQUEST_ROUTES.answerAgent.request, res, req.body);
    const found = body && (await asked(req, res, body.agentRequest));
    if (!found) return;
    const { userId, request } = found;
    const save = accessOf(request) === 'read_and_save' && body.access !== 'read';
    const scopes = request.scopes.filter((scope) => scope !== 'library:write' || save);

    if (body.allow && body.workspaceId !== undefined && !(await asOwner(pool, userId, workspacesOf)).some((item) => item.workspaceId === body.workspaceId)) {
      sendError(res, 'not_found');
      return;
    }
    const answering = agents.answer({ headers: req.headers, address: options.addressOf(req) }, { query: body.agentRequest, allow: body.allow, scopes }, async () => {
      const made = await asOwner(pool, userId, (tx) => admit(tx, request, body.workspaceId, scopes.filter((scope) => scope !== 'offline_access')));
      // Thrown before the library has written anything, so the same request can be asked again.
      if (made === null) throw new WorkspacesChanged();
      if (made.newWorkspace) usage.record('workspace_created', { workspaceId: made.workspaceId }, {});
      if (made.newAgent) usage.record('agent_created', { workspaceId: made.workspaceId, agentId: made.agentId }, {});
      return made.agentId;
    });
    const from = await answering.catch((error: unknown) => {
      if (error instanceof WorkspacesChanged) return null;
      throw error;
    });
    if (from === null) {
      sendError(res, 'workspaces_changed');
      return;
    }
    const answer = (await from.json().catch(() => null)) as { url?: unknown } | null;
    if (from.status === 429) sendError(res, 'rate_limited', { retryAfterSeconds: Number(from.headers.get('x-retry-after')) || 60 });
    else if (from.status === 401) sendError(res, 'unauthenticated');
    else if (from.status === 400) sendError(res, 'agent_request_expired');
    else if (!from.ok || typeof answer?.url !== 'string') sendError(res, 'internal');
    else {
      // The agent's own address, or a page of ours when the person has to sign in once more.
      const { url } = answer;
      if (isReturnAddress(url) || url.startsWith(`${LOGIN}?`) || url.startsWith(`${CONNECT}?`)) reply('answerAgent', res, { url });
      else sendError(res, 'internal');
    }
  });

  return router;
}

/**
 * Makes the agent in the chosen workspace, or finds the one this program already is there. With
 * none chosen it makes the first workspace. Null, and nothing done, if there is one by now, or if the
 * chosen one is being deleted.
 */
async function admit(tx: Tx, request: AgentRequest, chosen: string | undefined, scopes: string[]): Promise<{ workspaceId: string; agentId: string; newWorkspace: boolean; newAgent: boolean } | null> {
  // Two answers of one person at once wait here, so that a first workspace is made once.
  await lockFirstWorkspace(tx);
  const newWorkspace = chosen === undefined;
  if (newWorkspace && (await workspacesOf(tx)).length > 0) return null;
  const workspaceId = chosen ?? (await makeFirstWorkspace(tx));
  if (!(await turnInOwn(tx, workspaceId))) return null;
  const { program } = request;
  const agentId = newId('agt');
  const row = (await tx.query<{ id: string }>(
    `INSERT INTO model_me.agents (workspace_id, id, name, scopes, program) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (workspace_id, program) WHERE program IS NOT NULL AND revoked_at IS NULL
     DO UPDATE SET name = EXCLUDED.name, scopes = EXCLUDED.scopes
     RETURNING id`,
    [workspaceId, agentId, agentName(program.name), [...new Set(scopes)].sort(), programOf(program)],
  )).rows[0];
  if (!row) throw new Error('the agent was not written');
  await tx.query('UPDATE model_me_auth."oauthClient" SET "allowedAt" = now() WHERE "clientId" = $1 AND "allowedAt" IS NULL', [program.clientId]);
  return { workspaceId, agentId: row.id, newWorkspace, newAgent: row.id === agentId };
}

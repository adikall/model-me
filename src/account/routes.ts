import { Router } from 'express';
import type { Request, Response } from 'express';
import type pg from 'pg';
import type * as z from 'zod';
import { forgetCredentials } from '../auth/agents.ts';
import { generateAgentKey } from '../auth/keys.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { ownerWithPassword } from '../auth/owner-account.ts';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import type { Terms } from '../config/sign-in.ts';
import { diagnose } from '../diagnostics.ts';
import { contextOf, sendError } from '../http/respond.ts';
import { newId } from '../ids.ts';
import { turnInOwn } from '../library/store.ts';
import type { Logger } from '../logger.ts';
import type { Usage } from '../monitoring/usage.ts';
import { agreeOnce, hasAgreed, makeWorkspace } from './first-workspace.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { ACCOUNT_ROUTES, ALL_SCOPES } from './schemas.ts';
import type { AccountRouteName } from './schemas.ts';

export interface AccountRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  logger: Logger;
  usage: Usage;
  /** The address agents use. `mcpUrl` is built from it. */
  publicUrl: string;
  /** Exact origins (scheme, host, port) the owner's browser may call from. */
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  /** Shown to everybody who comes to sign in. */
  signUp: Terms | null;
  /** What somebody is asked to agree to who never was, because their account is older than open sign-up. */
  askTerms: Terms | null;
  supportEmail: string | null;
  /** Whether the page for deleting a workspace and closing the account is on. */
  accountPage: boolean;
  /** Whether there are plans, and a page that shows them. */
  planPage: boolean;
}

type Body<N extends AccountRouteName> = z.output<(typeof ACCOUNT_ROUTES)[N]['request']>;
type Reply<N extends AccountRouteName> = z.input<(typeof ACCOUNT_ROUTES)[N]['response']>;

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

export async function workspacesOf(tx: Tx): Promise<{ workspaceId: string; name: string }[]> {
  const result = await tx.query<{ id: string; name: string }>('SELECT id, name FROM model_me.workspaces ORDER BY created_at, id');
  return result.rows.map((row) => ({ workspaceId: row.id, name: row.name }));
}

/** Counts one sign-in. It is only a count: whatever goes wrong here, the person is signed in. */
export async function countSignIn(pool: pg.Pool, usage: Usage, userId: string): Promise<void> {
  const workspaces = await asOwner(pool, userId, workspacesOf).catch(() => []);
  usage.record('owner_signed_in', { workspaceId: workspaces[0]?.workspaceId }, {});
}

/** The account API for the owner's browser: same-origin, JSON (see http.ts), session in an HttpOnly cookie. */
export function createAccountRoutes(options: AccountRoutesOptions): Router {
  const { pool, sessions, logger, usage } = options;
  const router = Router();
  const json = jsonBody(options.maxBodyBytes);
  const sameOrigin = sameOriginOnly(options.browserOrigins);

  const parse = <N extends AccountRouteName>(name: N, res: Response, raw: unknown): Body<N> | undefined =>
    parseInput(ACCOUNT_ROUTES[name].request, res, raw) as Body<N> | undefined;

  const reply = <N extends AccountRouteName>(name: N, res: Response, body: Reply<N>): void => {
    res.json(ACCOUNT_ROUTES[name].response.parse(body));
  };

  /** The signed-in owner, or null after having answered 401. Passes on any cookie refresh. */
  const owner = async (req: Request, res: Response): Promise<string | null> => {
    const { userId, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId === null) sendError(res, 'unauthenticated');
    return userId;
  };

  const route = (name: Exclude<AccountRouteName, 'setup' | 'resetPassword'>, handler: (req: Request, res: Response) => Promise<void>): void => {
    const { method, path } = ACCOUNT_ROUTES[name];
    const methods = router.route(path);
    if (method === 'POST') methods.post(sameOrigin, json, handler);
    else methods.get(sameOrigin, handler);
    const sharesPath = Object.values(ACCOUNT_ROUTES).filter((other) => other.path === path).length > 1;
    if (!sharesPath || method === 'GET') {
      methods.all((_req, res) => {
        res.setHeader('Allow', sharesPath ? 'GET, POST' : method);
        sendError(res, 'method_not_allowed');
      });
    }
  };

  route('session', async (req, res) => {
    const { userId, email, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    const here = {
      signInWith: [...sessions.signInWith],
      firstTime: sessions.signInWith.includes('password') && (await ownerWithPassword(pool)) === undefined,
      ...(options.signUp ? { signUp: options.signUp } : {}),
      ...(options.supportEmail === null ? {} : { supportEmail: options.supportEmail }),
      ...(options.accountPage ? { accountPage: true as const } : {}),
      ...(options.planPage ? { planPage: true as const } : {}),
    };
    if (userId === null) reply('session', res, { signedIn: false, workspaces: [], ...here });
    else {
      const { askTerms } = options;
      const { workspaces, asked } = await asOwner(pool, userId, async (tx) => ({ workspaces: await workspacesOf(tx), asked: askTerms !== null && !(await hasAgreed(tx)) }));
      reply('session', res, { signedIn: true, workspaces, ...here, ...(askTerms && asked ? { askTerms } : {}), email, agentAddress: sessions.agents ? `${options.publicUrl}/mcp` : null });
    }
  });

  const { askTerms } = options;
  if (askTerms !== null) route('agree', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const body = parse('agree', res, req.body);
    if (!body) return;
    // Another version was on the page than the one in force: nothing is kept, and the page shows the texts again.
    if (body.agreedTo !== askTerms.termsVersion) {
      sendError(res, 'terms_changed');
      return;
    }
    await asOwner(pool, userId, (tx) => agreeOnce(tx, askTerms.termsVersion));
    reply('agree', res, { agreed: true });
  });

  route('signOut', async (req, res) => {
    let cleared: string[];
    try {
      cleared = await sessions.signOut(req.headers);
    } catch (error) {
      // The session may still be valid on the server, so do not say otherwise and do not
      // touch the cookie: the same request, sent again, can finish the job.
      logger.warn('account.sign_out_failed', { requestId: contextOf(res).requestId, ...diagnose(error) });
      sendError(res, 'service_unavailable');
      return;
    }
    if (cleared.length > 0) res.append('Set-Cookie', cleared);
    // The browser keeps the pictures of a library for a day. The next person at this computer finds none of them.
    res.setHeader('Clear-Site-Data', '"cache"');
    reply('signOut', res, { signedIn: false });
  });

  route('createWorkspace', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const body = parse('createWorkspace', res, req.body);
    if (!body) return;
    const workspaceId = await asOwner(pool, userId, (tx) => makeWorkspace(tx, body.name));
    usage.record('workspace_created', { workspaceId }, {});
    reply('createWorkspace', res, { workspaceId, name: body.name });
  });

  route('createAgent', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const body = parse('createAgent', res, req.body);
    if (!body) return;
    const agentId = newId('agt');
    const scopes = [...new Set(body.scopes ?? ALL_SCOPES)].sort();
    const { key, hash } = generateAgentKey();
    const created = await asOwner(pool, userId, async (tx) => {
      // This is also the ownership check.
      if (!(await turnInOwn(tx, body.workspaceId))) return false;
      await tx.query('INSERT INTO model_me.agents (workspace_id, id, name, scopes) VALUES ($1, $2, $3, $4)', [body.workspaceId, agentId, body.name, scopes]);
      await tx.query('INSERT INTO model_me.agent_keys (key_hash, workspace_id, agent_id) VALUES ($1, $2, $3)', [hash, body.workspaceId, agentId]);
      return true;
    });
    if (!created) {
      sendError(res, 'not_found');
      return;
    }
    usage.record('agent_created', { workspaceId: body.workspaceId, agentId }, {});
    reply('createAgent', res, { agentId, name: body.name, scopes, mcpUrl: `${options.publicUrl}/mcp`, key });
  });

  route('listAgents', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const query = parse('listAgents', res, req.query);
    if (!query) return;
    const agents = await asOwner(pool, userId, async (tx) => {
      if ((await tx.query('SELECT 1 FROM model_me.workspaces WHERE id = $1', [query.workspaceId])).rowCount !== 1) return null;
      return (await tx.query<{ id: string; name: string; scopes: ('library:read' | 'library:write')[]; by_sign_in: boolean; created_at: Date; last_seen_at: Date | null; revoked_at: Date | null }>(
        'SELECT id, name, scopes, program IS NOT NULL AS by_sign_in, created_at, last_seen_at, revoked_at FROM model_me.agents WHERE workspace_id = $1 ORDER BY created_at, id',
        [query.workspaceId],
      )).rows;
    });
    if (agents === null) {
      sendError(res, 'not_found');
      return;
    }
    reply('listAgents', res, {
      agents: agents.map((row) => ({
        agentId: row.id,
        name: row.name,
        scopes: row.scopes,
        createdAt: row.created_at.toISOString(),
        lastSeenAt: iso(row.last_seen_at),
        revokedAt: iso(row.revoked_at),
        connectedBy: row.by_sign_in ? 'sign_in' : 'key',
      })),
    });
  });

  route('revokeAgent', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const body = parse('revokeAgent', res, req.body);
    if (!body) return;
    // The agents policy admits the owner's workspaces only, so another owner's agent is simply not found.
    const revoked = await asOwner(pool, userId, async (tx) => {
      const found = (await tx.query<{ workspace_id: string }>('SELECT workspace_id FROM model_me.agents WHERE id = $1', [body.agentId])).rows[0];
      if (!found || !(await turnInOwn(tx, found.workspace_id))) return undefined;
      const row = (await tx.query<{ revoked_at: Date; workspace_id: string; first: boolean }>(
        'UPDATE model_me.agents SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1 RETURNING revoked_at, workspace_id, revoked_at = now() AS first',
        [body.agentId],
      )).rows[0];
      // Everything it could come back with goes too: after this nothing is left that would match.
      if (row) await forgetCredentials(tx, row.workspace_id, [body.agentId]);
      return row;
    });
    if (!revoked) {
      sendError(res, 'not_found');
      return;
    }
    // Revoking again is not an error and not another revocation.
    if (revoked.first) usage.record('agent_revoked', { workspaceId: revoked.workspace_id, agentId: body.agentId }, {});
    reply('revokeAgent', res, { agentId: body.agentId, revokedAt: revoked.revoked_at.toISOString() });
  });

  route('activity', async (req, res) => {
    const userId = await owner(req, res);
    if (userId === null) return;
    const query = parse('activity', res, req.query);
    if (!query) return;
    const activity = await asOwner(pool, userId, async (tx) => {
      if ((await tx.query('SELECT 1 FROM model_me.workspaces WHERE id = $1', [query.workspaceId])).rowCount !== 1) return null;
      await enterWorkspace(tx, query.workspaceId);
      return (await tx.query<{ characters: number; refs: number; last_saved_at: Date | null }>(
        `SELECT (SELECT count(*)::int FROM model_me.characters) AS characters,
                (SELECT count(*)::int FROM model_me.refs) AS refs,
                (SELECT max(created_at) FROM model_me.refs) AS last_saved_at`,
      )).rows[0];
    });
    if (!activity) {
      sendError(res, 'not_found');
      return;
    }
    reply('activity', res, { characterCount: activity.characters, referenceCount: activity.refs, lastSavedAt: iso(activity.last_saved_at) });
  });

  return router;
}

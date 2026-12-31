import type { IncomingHttpHeaders } from 'node:http';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import * as z from 'zod';
import { createAttempts } from '../auth/attempts.ts';
import type { Attempt, Attempts } from '../auth/attempts.ts';
import { createOwnerAccount, ownerWithPassword, resetOwnerPassword } from '../auth/owner-account.ts';
import type { AccountRefusal } from '../auth/owner-account.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { isGuessable, composed } from '../auth/password-policy.ts';
import { isLiveSetupCode } from '../auth/setup-codes.ts';
import { asOwner } from '../db/tx.ts';
import { sendError } from '../http/respond.ts';
import type { ErrorCode } from '../ops/errors.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { workspacesOf } from './routes.ts';
import { ACCOUNT_ROUTES, SIGN_IN_ROUTES } from './schemas.ts';

export interface PasswordRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  addressOf: (request: Request) => string;
  /** Whether this address is on the list while a provider is on. */
  invited: (email: string) => boolean;
}

/** Somebody without a library goes on from there to /start by themselves. */
const LIBRARY = '/library';
const CONNECT = '/connect';

/** The code alone, whatever else was sent. */
const CODE = z.object({ setupCode: ACCOUNT_ROUTES.setup.request.shape.setupCode });

const REFUSALS: Record<AccountRefusal, ErrorCode> = {
  bad_code: 'invalid_setup_code',
  already_set_up: 'already_set_up',
  not_set_up: 'not_set_up',
  other_address_known: 'other_address_known',
};

/**
 * The owner's email and password, mounted only while that way in is on: making the account and
 * replacing a lost password with a code from the terminal, signing in, and changing the password.
 *
 * The session library hashes, compares, signs in and changes. Its answers carry the session's
 * token and the whole user, so none of them is passed on: only its cookies and where to go next.
 */
export function createPasswordRoutes(options: PasswordRoutesOptions): Router {
  const { pool, sessions, addressOf } = options;
  const router = Router();
  const guards: RequestHandler[] = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];
  const codes = createAttempts();
  const passwords = createAttempts();
  /** By person, not by address: whoever is asked here is signed in already. */
  const changes = createAttempts();

  /** The rule for removing a method (sign-in-routes.ts), for somebody else: a connected account of a provider that is on, and the address on the list. */
  const getsIn = (email: string, connected: readonly string[]): boolean =>
    options.invited(email) && sessions.signInWith.some((method) => method !== 'password' && connected.includes(method));

  const begin = (res: Response, attempts: Attempts, subject: string): Attempt | undefined => {
    const attempt = attempts.begin(subject);
    if (!('wait' in attempt)) return attempt;
    sendError(res, 'rate_limited', { retryAfterSeconds: attempt.wait });
    return undefined;
  };
  /** Whatever breaks on the way says nothing about the secret, so it does not count as a wrong one. */
  const during = async <T>(attempt: Attempt, work: () => Promise<T>): Promise<T> => {
    try {
      return await work();
    } catch (error) {
      attempt.void();
      throw error;
    }
  };
  const wrongCode = (req: Request, res: Response): void => {
    if (begin(res, codes, addressOf(req))) sendError(res, 'invalid_setup_code');
  };
  /**
   * Comes before everything else that is sent with a code. One that is live goes on, whatever was
   * tried before: with 100 random bits and fifteen minutes nobody guesses one at any speed, so no
   * limit may stand in its owner's way. Any other is counted and refused, by an answer that says
   * nothing about the rest: whether a password is the owner's address, for example.
   */
  const withLiveCode: RequestHandler = async (req, res, next) => {
    const sent = parseInput(CODE, res, req.body);
    if (!sent) return;
    if (await isLiveSetupCode(pool, sent.setupCode)) next();
    else wrongCode(req, res);
  };
  /** True when the code did what it was for. Two may come with the same one: the second finds it used up. */
  const settled = (req: Request, res: Response, refusal: AccountRefusal | null): boolean => {
    if (refusal === 'bad_code') wrongCode(req, res);
    else if (refusal !== null) sendError(res, REFUSALS[refusal]);
    if (refusal !== null) return false;
    // Whoever has the terminal is no stranger: wrong tries of strangers do not keep them waiting.
    codes.trust(addressOf(req));
    passwords.trust(addressOf(req));
    return true;
  };

  /**
   * The library wants an Origin on some of these requests, and a terminal sends none. Our own rule
   * has looked at where the request comes from already, so the library is told what that found.
   */
  const asChecked = (req: Request): IncomingHttpHeaders => ({ ...req.headers, origin: req.headers.origin ?? options.browserOrigins[0] });
  /** Asks the library to sign in. Passes its cookies on and returns the page to go to, or null when it refused. An account that is blocked or being closed throws. */
  const signIn = async (req: Request, res: Response, body: { email: string; password: string }, agentRequest: string | undefined): Promise<string | null> => {
    const from = await sessions.handle({
      method: 'POST',
      path: '/sign-in/email',
      body: { email: body.email, password: composed(body.password), ...(agentRequest === undefined ? {} : { oauth_query: agentRequest }) },
      headers: asChecked(req),
      address: addressOf(req),
    });
    const answer = (await from.json().catch(() => null)) as { url?: unknown } | null;
    // 400 is an address that is not one, which is as wrong as any other.
    if (from.status === 400 || from.status === 401) return null;
    if (!from.ok) throw new Error('the session library failed');
    res.append('Set-Cookie', from.headers.getSetCookie());
    return typeof answer?.url === 'string' && answer.url.startsWith(`${CONNECT}?`) ? answer.url : LIBRARY;
  };
  /** The two routes of the account API say which method they take, as the others there do. */
  const onlyPost = (path: string): void => {
    router.all(path, (_req, res) => {
      res.setHeader('Allow', 'POST');
      sendError(res, 'method_not_allowed');
    });
  };
  const isCurrent = async (agentRequest: string): Promise<boolean> => (await sessions.agents?.read(agentRequest) ?? null) !== null;

  router.post(ACCOUNT_ROUTES.setup.path, ...guards, withLiveCode, async (req, res) => {
    const body = parseInput(ACCOUNT_ROUTES.setup.request, res, req.body);
    if (!body) return;
    const { setupCode, email, password } = body;
    if (isGuessable(password, email)) {
      sendError(res, 'password_refused');
      return;
    }
    if (!settled(req, res, await createOwnerAccount(pool, { setupCode, email, passwordHash: await sessions.hashPassword(password), getsIn }))) return;
    // The account is made. A request of an agent that is too old by now must not look like a failure of that.
    const agentRequest = body.agentRequest !== undefined && (await isCurrent(body.agentRequest)) ? body.agentRequest : undefined;
    const url = await signIn(req, res, { email, password }, agentRequest);
    const owner = await pool.query<{ user_id: string }>('SELECT user_id FROM model_me.owner');
    if (url === null || !owner.rows[0]) throw new Error('the account that was just made does not open');
    res.json(ACCOUNT_ROUTES.setup.response.parse({ signedIn: true, workspaces: await asOwner(pool, owner.rows[0].user_id, workspacesOf), url }));
  });

  router.post(ACCOUNT_ROUTES.resetPassword.path, ...guards, withLiveCode, async (req, res) => {
    const body = parseInput(ACCOUNT_ROUTES.resetPassword.request, res, req.body);
    if (!body) return;
    const { setupCode, password } = body;
    if (isGuessable(password, (await ownerWithPassword(pool)) ?? '')) {
      sendError(res, 'password_refused');
      return;
    }
    if (!settled(req, res, await resetOwnerPassword(pool, { setupCode, passwordHash: await sessions.hashPassword(password) }))) return;
    res.json(ACCOUNT_ROUTES.resetPassword.response.parse({ passwordSet: true }));
  });

  onlyPost(ACCOUNT_ROUTES.setup.path);
  onlyPost(ACCOUNT_ROUTES.resetPassword.path);

  router.post(SIGN_IN_ROUTES.passwordSignIn.path, ...guards, async (req, res) => {
    const body = parseInput(SIGN_IN_ROUTES.passwordSignIn.request, res, req.body);
    if (!body) return;
    const { email, password, agentRequest } = body;
    if (agentRequest !== undefined && !(await isCurrent(agentRequest))) {
      sendError(res, 'agent_request_expired');
      return;
    }
    const attempt = begin(res, passwords, addressOf(req));
    if (!attempt) return;
    const url = await during(attempt, () => signIn(req, res, { email, password }, agentRequest));
    if (url === null) {
      sendError(res, 'wrong_password');
      return;
    }
    attempt.right();
    res.json(SIGN_IN_ROUTES.passwordSignIn.response.parse({ url }));
  });

  router.post(SIGN_IN_ROUTES.changePassword.path, ...guards, async (req, res) => {
    const { userId, email } = await sessions.current(req.headers);
    if (userId === null) {
      sendError(res, 'unauthenticated');
      return;
    }
    const body = parseInput(SIGN_IN_ROUTES.changePassword.request, res, req.body);
    if (!body) return;
    if (isGuessable(body.newPassword, email)) {
      sendError(res, 'password_refused');
      return;
    }
    const attempt = begin(res, changes, userId);
    if (!attempt) return;
    const from = await during(attempt, () => sessions.handle({ method: 'POST', path: '/change-password', body: { currentPassword: composed(body.currentPassword), newPassword: composed(body.newPassword), revokeOtherSessions: true }, headers: asChecked(req), address: addressOf(req) }));
    if (from.ok) {
      attempt.right();
      res.append('Set-Cookie', from.headers.getSetCookie());
      res.json(SIGN_IN_ROUTES.changePassword.response.parse({ status: true }));
    } else if (from.status === 400) sendError(res, 'wrong_password');
    else {
      attempt.void();
      sendError(res, from.status === 401 ? 'unauthenticated' : from.status === 403 ? 'origin_not_allowed' : 'internal');
    }
  });

  return router;
}

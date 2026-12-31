import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type * as z from 'zod';
import { PASSWORD_ACCOUNT } from '../auth/admission.ts';
import type { LibraryRequest, OwnerSessions } from '../auth/owner-session.ts';
import { ULID_PATTERN } from '../ids.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { contextOf, sendError } from '../http/respond.ts';
import type { Logger } from '../logger.ts';
import { OperationError } from '../ops/errors.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { SIGN_IN_ROUTES } from './schemas.ts';
import type { SignInError } from './schemas.ts';

export interface SignInRoutesOptions {
  sessions: OwnerSessions;
  logger: Logger;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  addressOf: (request: Request) => string;
  /** Whether somebody with this address gets in through a provider. */
  invited: (email: string) => boolean;
  /** Whether there is an account page to come back to. */
  accountPage: boolean;
  /** How long the providers may take to confirm a sign-in. */
  providerTimeoutMs?: number;
}

/** The only pages of the site a person is ever sent to from here. */
const START = '/start';
/** Where signing in ends. Somebody without a library goes on from there to /start by themselves. */
const LIBRARY = '/library';
const LOGIN = '/login';
const CONNECT = '/connect';
/** Back to a deletion that waits for this person: our own page, and an id that was checked to be one. */
const APPROVE = /^\/approve\?approval=[0-9a-f]{32}$/;
const LOGIN_FOR_APPROVAL = /^\?approval=[0-9a-f]{32}(?=&|$)/;
/** The account page, and the part of it a person was in when they had to sign in again. */
const ACCOUNT = '/account';
const CLOSE_ACCOUNT = `${ACCOUNT}?close=account`;
/** The same for a board: which library, which project, or both in this order. */
const BOARD = `(?:library=wsp_${ULID_PATTERN}(?:&project=prj_${ULID_PATTERN})?|project=prj_${ULID_PATTERN})`;
const LIBRARY_BOARD = new RegExp(`^/library\\?${BOARD}$`);
const LOGIN_FOR_BOARD = new RegExp(`^\\?${BOARD}(?=&|$)`);
const HERE = 'http://site.invalid';

/**
 * What the library or the provider said, as one of our own codes. Anything not listed is
 * `not_verified`: the text of a provider never reaches the address, the page or the log.
 */
const REASONS = new Map<string, SignInError>([
  ['not_invited', 'not_invited'],
  ['terms_not_agreed', 'terms_not_agreed'],
  ['account_blocked', 'account_blocked'],
  ['account_closing', 'account_closing'],
  ['access_denied', 'cancelled'],
  ['email_not_verified', 'email_not_verified'],
  ['email_not_found', 'email_not_verified'],
  // Said when an account with this address exists and the provider has not verified it.
  ['account_not_linked', 'email_not_verified'],
  ['account_already_linked_to_different_user', 'method_in_use'],
  ['internal_server_error', 'unavailable'],
  ['unable_to_create_user', 'unavailable'],
  ['unable_to_create_session', 'unavailable'],
]);

/** What the library calls the method that is a password. */
const methodOf = (providerId: string): string => (providerId === PASSWORD_ACCOUNT ? 'password' : providerId);

/**
 * Sign-in with Google or GitHub, and the methods connected to an account. What starts at a
 * provider is there only while one of them is on; email and password are in password-routes.ts.
 *
 * The session library does the work; this router decides what of it can be reached. It is a
 * fixed list. Any other path or method under /api/auth falls through to the service's 404,
 * and of these routes only the fields named in the schemas are passed on: where the browser
 * goes afterwards, which scopes are asked for and the rest are ours to say.
 *
 * All but the callback stand behind the same exact-origin and JSON rules as the account
 * routes. The callback arrives as a navigation from the provider's site, so those cannot
 * stand in front of it; the library's state cookie and PKCE protect it.
 */
export function createSignInRoutes(options: SignInRoutesOptions): Router {
  const { sessions, logger, providerTimeoutMs = 15_000 } = options;
  const router = Router();
  const guards = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];
  const isOn = (provider: string): boolean => (sessions.signInWith as readonly string[]).includes(provider);

  const ask = (req: Request, request: Omit<LibraryRequest, 'headers' | 'address'>): Promise<globalThis.Response> =>
    sessions.handle({ ...request, headers: req.headers, address: options.addressOf(req) });

  const passCookies = (res: Response, from: globalThis.Response): void => {
    const cookies = from.headers.getSetCookie();
    if (cookies.length > 0) res.append('Set-Cookie', cookies);
  };
  const retryAfter = (from: globalThis.Response): number => {
    const seconds = Number(from.headers.get('x-retry-after'));
    return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
  };

  /** The library's answer, or undefined after a refusal was passed on as one of our own errors. */
  const answered = async (res: Response, from: globalThis.Response, forAgent = false): Promise<unknown> => {
    const body: unknown = await from.json().catch(() => null);
    if (from.ok) {
      passCookies(res, from);
      return body;
    }
    if (from.status === 429) sendError(res, 'rate_limited', { retryAfterSeconds: retryAfter(from) });
    else if (from.status === 401) sendError(res, 'unauthenticated');
    else if (from.status === 403) sendError(res, 'origin_not_allowed');
    else if ((body as { code?: unknown } | null)?.code === 'FAILED_TO_UNLINK_LAST_ACCOUNT') sendError(res, 'last_sign_in_method');
    else if (forAgent && from.status === 400) sendError(res, 'agent_request_expired');
    else sendError(res, from.status === 400 ? 'not_found' : 'internal');
    return undefined;
  };

  /** Only for a person who is signed in and still invited: the library knows no list. */
  const signedIn: RequestHandler = async (req, res, next) => {
    const { userId } = await sessions.current(req.headers);
    if (userId === null) sendError(res, 'unauthenticated');
    else next();
  };

  const { request } = SIGN_IN_ROUTES.signIn;
  const signInRequest = options.accountPage ? request : request.omit({ closing: true });
  const withProvider = isOn('google') || isOn('github');
  if (withProvider) router.post(SIGN_IN_ROUTES.signIn.path, ...guards, async (req, res) => {
    const body = parseInput(signInRequest, res, req.body) as z.output<typeof request> | undefined;
    if (!body) return;
    if (!isOn(body.provider)) {
      sendError(res, 'not_found');
      return;
    }
    const { agentRequest, approval, library, project } = body;
    // What waits for the person goes first, and a board only where nothing does.
    const board = agentRequest !== undefined || approval !== undefined ? '' : [library && `library=${library}`, project && `project=${project}`].filter(Boolean).join('&');
    const along = agentRequest ?? (approval === undefined ? board : `approval=${approval}`);
    const answer = await answered(res, await ask(req, { method: 'POST', path: '/sign-in/social', body: {
      provider: body.provider,
      callbackURL: body.closing ? CLOSE_ACCOUNT : approval === undefined ? `${LIBRARY}${board && `?${board}`}` : `/approve?approval=${approval}`,
      // Where the person was going is not forgotten on the way, whatever happens there.
      errorCallbackURL: body.closing ? ACCOUNT : `${LOGIN}${along && `?${along}`}`,
      disableRedirect: false,
      // Kept with the sign-in on this side, and read when an account would be made (auth/owner-session.ts).
      ...(body.agreedTo === undefined ? {} : { additionalData: { agreedTo: body.agreedTo } }),
      ...(agentRequest === undefined ? {} : { oauth_query: agentRequest }),
    } }), agentRequest !== undefined);
    if (answer !== undefined) res.json(SIGN_IN_ROUTES.signIn.response.parse(redirectOf(answer)));
  });

  if (withProvider) router.post(SIGN_IN_ROUTES.connectMethod.path, ...guards, signedIn, async (req, res) => {
    const body = parseInput(SIGN_IN_ROUTES.connectMethod.request, res, req.body);
    if (!body) return;
    if (!isOn(body.provider)) {
      sendError(res, 'not_found');
      return;
    }
    const answer = await answered(res, await ask(req, { method: 'POST', path: '/link-social', body: { provider: body.provider, callbackURL: START, errorCallbackURL: START, disableRedirect: false } }));
    if (answer !== undefined) res.json(SIGN_IN_ROUTES.connectMethod.response.parse(redirectOf(answer)));
  });

  /** The methods connected to this person, or undefined after a refusal was passed on. */
  const methodsOf = async (req: Request, res: Response): Promise<{ id: string; providerId: string }[] | undefined> => {
    const answer = await answered(res, await ask(req, { method: 'GET', path: '/list-accounts' }));
    return (answer as { id: string; providerId: string }[] | undefined)?.map(({ id, providerId }) => ({ id, providerId: methodOf(providerId) }));
  };

  router.get(SIGN_IN_ROUTES.listMethods.path, ...guards, signedIn, async (req, res) => {
    const methods = await methodsOf(req, res);
    if (methods !== undefined) res.json(SIGN_IN_ROUTES.listMethods.response.parse(methods));
  });

  router.post(SIGN_IN_ROUTES.disconnectMethod.path, ...guards, signedIn, async (req, res) => {
    const body = parseInput(SIGN_IN_ROUTES.disconnectMethod.request, res, req.body);
    if (!body) return;
    const methods = await methodsOf(req, res);
    if (methods === undefined) return;
    // The library and the database count every connected method. One that is off here opens
    // nothing, and neither does a provider for somebody who is not on the list.
    const { email } = await sessions.current(req.headers);
    const opens = (method: string): boolean => isOn(method) && (method === 'password' || (email !== null && options.invited(email)));
    if (methods.some((item) => item.id === body.accountId) && !methods.some((item) => item.id !== body.accountId && opens(item.providerId))) {
      sendError(res, 'last_sign_in_method');
      return;
    }
    let from: globalThis.Response;
    try {
      from = await ask(req, { method: 'POST', path: '/unlink-account', body: { accountId: body.accountId } });
    } catch (error) {
      // Two at once: the library let both through and the database kept the last one.
      if (diagnose(error).sqlState !== '23514') throw error;
      sendError(res, 'last_sign_in_method');
      return;
    }
    if ((await answered(res, from)) !== undefined) res.json(SIGN_IN_ROUTES.disconnectMethod.response.parse({ status: true }));
  });

  for (const provider of ['google', 'github'] as const) {
    if (!isOn(provider)) continue;
    router.get(`/api/auth/callback/${provider}`, async (req, res) => {
      const back = (page: string, error?: SignInError): void => {
        if (error !== undefined) logger.warn('account.sign_in_refused', { requestId: contextOf(res).requestId, provider, reason: error });
        res.redirect(302, error === undefined ? page : `${page}${page.includes('?') ? '&' : '?'}error=${error}`);
      };
      const at = req.originalUrl.indexOf('?');
      let timer: NodeJS.Timeout | undefined;
      try {
        const from = await Promise.race([
          ask(req, { method: 'GET', path: `/callback/${provider}`, search: at === -1 ? '' : req.originalUrl.slice(at) }),
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => { reject(new ClassifiedError('sign_in_provider_timeout')); }, providerTimeoutMs);
          }),
        ]);
        passCookies(res, from);
        if (from.status === 429) {
          back(LOGIN, 'too_many_tries');
          return;
        }
        const location = from.headers.get('location') ?? '';
        if (from.status === 302 && (location === LIBRARY || location === START || location === CLOSE_ACCOUNT || APPROVE.test(location) || LIBRARY_BOARD.test(location))) {
          back(location);
          return;
        }
        const to = new URL(location, HERE);
        // Only the library's own signature makes such a query worth anything; it is checked again by whoever reads it.
        if (from.status === 302 && to.origin === HERE && to.searchParams.has('sig') && (to.pathname === CONNECT || to.pathname === LOGIN)) {
          const said = to.searchParams.get('error');
          to.searchParams.delete('error');
          to.searchParams.delete('error_description');
          const error = said === null ? undefined : (REASONS.get(said) ?? 'not_verified');
          back(`${to.pathname}?${to.searchParams.toString()}`, error);
          return;
        }
        const page = to.pathname === START || to.pathname === ACCOUNT ? to.pathname : `${LOGIN}${to.pathname === LOGIN ? ((LOGIN_FOR_APPROVAL.exec(to.search) ?? LOGIN_FOR_BOARD.exec(to.search))?.[0] ?? '') : ''}`;
        back(page, REASONS.get(to.searchParams.get('error') ?? '') ?? 'not_verified');
      } catch (error) {
        // It was shut out, or its closing was begun, while the provider was answering.
        if (error instanceof OperationError && (error.code === 'account_blocked' || error.code === 'account_closing')) {
          back(LOGIN, error.code);
          return;
        }
        const { requestId } = contextOf(res);
        logger.error('account.sign_in_failed', { requestId, provider, ...diagnose(error) }, error);
        back(LOGIN, error instanceof ClassifiedError ? 'not_verified' : 'unavailable');
      } finally {
        clearTimeout(timer);
      }
    });
  }

  return router;
}

function redirectOf(answer: unknown): { url: string; redirect: true } {
  return { url: (answer as { url: string }).url, redirect: true };
}

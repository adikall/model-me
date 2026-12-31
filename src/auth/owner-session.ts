import { createHmac, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { betterAuth } from 'better-auth';
import { getOAuthState } from 'better-auth/api';
import { symmetricDecrypt } from 'better-auth/crypto';
import { verifyOAuthQueryParams } from '@better-auth/oauth-provider';
import type { GithubProfile } from 'better-auth/social-providers';
import { Kysely, PostgresDialect } from 'kysely';
import type pg from 'pg';
import type { SignInMethod } from '../account/schemas.ts';
import { PROVIDERS } from '../config/sign-in.ts';
import type { SignInConfig } from '../config/sign-in.ts';
import { createAdmission, PERSON, personIn } from './admission.ts';
import type { PersonRow } from './admission.ts';
import type { AgentProgram } from './agent-request.ts';
import { agentSignInPlugins, createAgentTokens, issuedTo, whileAnswering } from './agent-sign-in.ts';
import type { AgentSignInOptions, AgentTokens } from './agent-sign-in.ts';
import { gitHubUser } from './github-user.ts';
import { PASSWORD_MAX_UNITS, PASSWORD_MIN } from './password-policy.ts';
import { OperationError } from '../ops/errors.ts';

/**
 * The owner's browser session, kept by the Better Auth library. This file and agent-sign-in.ts,
 * its settings for agents, are the only ones that know the library.
 *
 * The ways in are the library's: email and password for the one owner, with its hashing and its
 * sign-in; and, where they are configured, Google and GitHub, with its state, PKCE, callback,
 * account linking and rate limiting. Its HTTP handler is not mounted: `handle` is reached only
 * through the fixed lists of routes in src/account/, with a request this service builds. The
 * library's open sign-up is switched off besides; an account with a password is made only by
 * auth/owner-account.ts, for whoever has a code from the terminal.
 *
 * What an environment variable could change behind our back (telemetry, trusted origins,
 * addresses, secrets) is removed from this process before the library starts.
 */
export interface OwnerSessions {
  /** The ways in here, in the order a page shows them. */
  signInWith: readonly SignInMethod[];
  /** What is stored of a password. */
  hashPassword(password: string): Promise<string>;
  /** The signed-in person, if they are still let in, for these request headers, with any cookie refresh to pass on. `signedInAt` is when this browser signed in. */
  current(headers: IncomingHttpHeaders): Promise<{ userId: string; sessionId: string; email: string; signedInAt: Date; setCookie: string[] } | { userId: null; sessionId: null; email: null; signedInAt?: undefined; setCookie: string[] }>;
  /**
   * The session a browser's cookie names, if this service signed it; whether it is still good is a question for the
   * database. For a caller that asks that together with something else and never renews the session.
   */
  tokenOf(headers: IncomingHttpHeaders): Promise<string | null>;
  /**
   * Ends the session and returns the Set-Cookie values that clear it. Rejects, clearing
   * nothing, when the session could not be ended; no session at all is a success.
   */
  signOut(headers: IncomingHttpHeaders): Promise<string[]>;
  /** Asks the library's own handler. */
  handle(request: LibraryRequest): Promise<Response>;
  /** Connecting an agent by signing in. Absent where the address is not protected. */
  agents?: AgentSignIn;
}

/** What a person is being asked, read from the signed query of the page. */
export interface AgentRequest {
  program: AgentProgram;
  redirectUri: string;
  scopes: string[];
}

export interface AgentSignIn {
  /** The protected resource agents ask for. */
  resource: string;
  tokens: AgentTokens;
  /** What the query asks for, or null when it was changed, has expired or its agent is gone. */
  read(query: string): Promise<AgentRequest | null>;
  /** Records the person's answer. `admit` makes or finds the agent; it runs once, and only if everything else is in order. */
  answer(request: Omit<LibraryRequest, 'method' | 'path' | 'body'>, answer: { query: string; allow: boolean; scopes: string[] }, admit: () => Promise<string>): Promise<Response>;
  /** Whether the agent that these new tokens are for may still act for its person. */
  stillAllowed(answer: string): Promise<boolean>;
  /** Drops what has expired, copies of renewals that are not repeated any more, registrations nobody allowed, and signing keys this AUTH_SECRET cannot open. */
  tidy(): Promise<void>;
}

export interface LibraryRequest {
  method: 'GET' | 'POST';
  /** Below /api/auth, or from the root for an address under /.well-known. */
  path: string;
  /** The query string, with its question mark, or empty. */
  search?: string;
  /** JSON, or a form exactly as it was received. */
  body?: Record<string, unknown> | string;
  /** Whether an agent is asking, not a browser: its own credential is passed on, and no cookie. */
  fromAgent?: boolean;
  headers: IncomingHttpHeaders;
  /** The client address this service worked out. The only one the library's rate limiter sees. */
  address: string;
}

export interface OwnerSessionOptions {
  /** The service's own pool. Better Auth keeps no state on a connection, so a pooled address works. */
  pool: pg.Pool;
  secret: string;
  publicUrl: string;
  /**
   * Exact origins the owner's browser uses. The cookie is marked Secure when any of them is
   * https. The first is where a provider sends the browser back to.
   */
  browserOrigins: readonly string[];
  signInConfig?: SignInConfig;
  /** Told after somebody signed in, and waited for. It must not fail. */
  onSignIn?: (userId: string) => void | Promise<void>;
  /** Given where agents may connect by signing in. */
  agentSignIn?: Omit<AgentSignInOptions, 'byDocument'>;
}

export const AUTH_PATH = '/api/auth';
/** A registration that nobody has allowed is dropped after this long. */
const UNUSED_REGISTRATION = '1 day';
/** Written by `handle` on every request it builds; nothing a caller sends is copied into it. */
const ADDRESS_HEADER = 'x-model-me-client-address';
const NO_TOKENS = { accessToken: null, refreshToken: null, idToken: null, accessTokenExpiresAt: null, refreshTokenExpiresAt: null };

function toHeaders(headers: IncomingHttpHeaders): Headers {
  const result = new Headers();
  if (typeof headers.cookie === 'string') result.set('cookie', headers.cookie);
  return result;
}

function unescaped(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return '';
  }
}

/** In the library's shape. Only the account number of the profile is handed on. */
async function gitHubUserInfo({ accessToken }: { accessToken?: string | undefined }) {
  const found = accessToken === undefined ? null : await gitHubUser(accessToken);
  if (found === null) return null;
  const { id, ...user } = found;
  return { user, data: { id } as unknown as GithubProfile };
}

/** The version of the texts that the page showed on which this sign-in began. It comes from our own route, which knows its shape. */
async function agreedTo(): Promise<string | undefined> {
  const { agreedTo: version } = ((await getOAuthState()) ?? {}) as { agreedTo?: unknown };
  return typeof version === 'string' ? version : undefined;
}

/** Who gets in and what is kept. Google and GitHub are nothing the library knows unless they are configured. */
function accountOptions(options: OwnerSessionOptions, { providers, signUp }: SignInConfig, listed: (email: string) => boolean) {
  const { pool } = options;
  const invited = (email: string | undefined): boolean => email !== undefined && listed(email);
  return {
    socialProviders: {
      // Always the account chooser. No offline access, and nothing granted earlier is asked for again.
      ...(providers.google ? { google: { ...providers.google, disableDefaultScope: true, scope: ['openid', 'email', 'profile'], prompt: 'select_account' as const, includeGrantedScopes: false, disableIdTokenSignIn: true } } : {}),
      ...(providers.github ? { github: { ...providers.github, disableDefaultScope: true, scope: ['read:user', 'user:email'], getUserInfo: gitHubUserInfo } } : {}),
    },
    user: {
      // Written by the hook below, never taken from a request and never answered.
      additionalFields: { agreedTo: { type: 'string' as const, required: false, input: false, returned: false }, agreedAt: { type: 'date' as const, required: false, input: false, returned: false } },
      /** Who gets in. It runs before anything is written, on every sign-in and every connecting. */
      validateUserInfo: async ({ user, source }: { user: { id?: string; email?: string; emailVerified?: boolean }; source: { action: string } }) => {
        const refuse = (error: string) => ({ error });
        // A method already connected is known by its account number; its address may be any.
        if (source.action !== 'sign-in' && user.emailVerified !== true) return refuse('email_not_verified');
        if (source.action === 'create-user') {
          if (!invited(user.email)) return refuse('not_invited');
          // No account for somebody who was not shown what they agree to, or was shown an older version.
          return signUp === null || (await agreedTo()) === signUp.termsVersion ? undefined : refuse('terms_not_agreed');
        }
        // The invited address is the account's own, not the one a connected method carries.
        const own = (await pool.query<PersonRow>(`SELECT ${PERSON} FROM model_me_auth."user" u WHERE u."id" = $1`, [user.id])).rows[0];
        if (own && own.person_standing !== 'open') return refuse(own.person_standing === 'blocked' ? 'account_blocked' : 'account_closing');
        return invited(own?.person_email) ? undefined : refuse('not_invited');
      },
    },
    account: {
      updateAccountOnSignIn: false,
      accountLinking: { enabled: true, trustedProviders: [], allowDifferentEmails: true, allowUnlinkingAll: false, updateUserInfoOnLink: false },
    },
    // Not kept: the providers' tokens (a GitHub token never expires), the picture, and where a session came from.
    databaseHooks: {
      account: {
        create: { before: (account: object) => Promise.resolve({ data: { ...account, ...NO_TOKENS } }) },
        update: { before: (account: object) => Promise.resolve({ data: { ...account, ...NO_TOKENS } }) },
      },
      user: {
        // In the same row, so there is no account without it.
        create: { before: (user: object) => Promise.resolve({ data: { ...user, image: null, ...(signUp ? { agreedTo: signUp.termsVersion, agreedAt: new Date() } : {}) } }) },
        update: { before: (user: object) => Promise.resolve({ data: { ...user, image: null } }) },
      },
      session: {
        create: {
          // Every way of signing in comes through here, after it is known who it is and before anything of a
          // session is written. So how the account stands is said only to somebody who got that far.
          before: async (session: { userId: string }) => {
            const standing = (await pool.query<PersonRow>(`SELECT ${PERSON} FROM model_me_auth."user" u WHERE u."id" = $1`, [session.userId])).rows[0]?.person_standing;
            if (standing !== undefined && standing !== 'open') throw new OperationError(standing === 'blocked' ? 'account_blocked' : 'account_closing');
            return { data: { ...session, ipAddress: null, userAgent: null } };
          },
          after: async (session: { userId: string }, ctx?: { path?: string } | null) => {
            // Changing the password gives this browser a new session. Nobody signed in by that.
            if (ctx?.path !== '/change-password') await options.onSignIn?.(session.userId);
          },
        },
      },
    },
    // Disconnecting a method must work whenever the person is signed in. The library would
    // otherwise ask for a session younger than a day, and the page could only say "sign in again".
    session: { freshAge: 0 },
    rateLimit: {
      enabled: true,
      storage: 'memory' as const,
      window: 60,
      max: 60,
      customRules: {
        '/sign-in/social': { window: 60, max: 10 },
        '/link-social': { window: 60, max: 10 },
        '/unlink-account': { window: 60, max: 10 },
        '/callback/*': { window: 60, max: 30 },
        // Wrong passwords are counted by this service (auth/attempts.ts), before the library is asked.
        '/sign-in/email': false as const,
        '/change-password': false as const,
      },
    },
  };
}

export function createOwnerSessions(options: OwnerSessionOptions): OwnerSessions {
  for (const name of Object.keys(process.env)) if (name.startsWith('BETTER_AUTH_')) Reflect.deleteProperty(process.env, name);

  const { pool, signInConfig = { providers: {}, emails: [], password: true, signUp: null, askTerms: null, supportEmail: null, accountPage: false }, agentSignIn } = options;
  const { admitted, invited } = createAdmission(signInConfig);
  const providers = PROVIDERS.filter((name) => signInConfig.providers[name] !== undefined);
  const browserOrigin = options.browserOrigins[0] ?? options.publicUrl;
  // Better Auth addresses its tables without a schema; every statement it builds is qualified
  // here. Nothing depends on a per-connection search_path, which a pooler would not keep.
  const db = new Kysely<Record<string, never>>({ dialect: new PostgresDialect({ pool }) }).withSchema('model_me_auth');

  const auth = betterAuth({
    database: { db, type: 'postgres', transaction: true },
    secret: options.secret,
    baseURL: browserOrigin,
    basePath: AUTH_PATH,
    trustedOrigins: [...options.browserOrigins],
    telemetry: { enabled: false },
    logger: { disabled: true },
    emailAndPassword: { enabled: signInConfig.password, disableSignUp: true, minPasswordLength: PASSWORD_MIN, maxPasswordLength: PASSWORD_MAX_UNITS },
    // An unexpected failure is thrown to this service, which logs it safely; the library would print it.
    onAPIError: { throw: true, errorURL: '/login' },
    // Reading an agent's published identity is a call to the outside, which an installation without a provider never makes.
    plugins: agentSignIn ? agentSignInPlugins({ ...agentSignIn, byDocument: providers.length > 0 }) : [],
    // It would hand a signed token to any script on the site.
    disabledPaths: ['/token'],
    ...accountOptions(options, signInConfig, invited),
    advanced: {
      cookiePrefix: 'model_me',
      useSecureCookies: options.browserOrigins.some((origin) => origin.startsWith('https://')),
      // A provider sends the browser back, and an agent sends its person here. Both are
      // navigations from elsewhere: Strict cookies stay behind there, Lax ones do not.
      defaultCookieAttributes: { httpOnly: true, sameSite: 'lax', path: '/' },
      // The library switches both checks off by itself when NODE_ENV says test.
      disableOriginCheck: false,
      disableCSRFCheck: false,
      ipAddress: { ipAddressHeaders: [ADDRESS_HEADER] },
      // The readiness probe checks the schema. The library would remember a mismatch until a restart.
      database: { validateSchema: false },
    },
  });

  const handle: OwnerSessions['handle'] = async ({ method, path, search = '', body, fromAgent = false, headers: received, address }) => {
    const headers = fromAgent ? new Headers() : toHeaders(received);
    for (const name of fromAgent ? ['authorization', 'dpop'] : ['origin', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest']) {
      const value = received[name];
      if (typeof value === 'string') headers.set(name, value);
    }
    headers.set(ADDRESS_HEADER, address);
    if (body !== undefined) headers.set('content-type', typeof body === 'string' ? 'application/x-www-form-urlencoded' : 'application/json');
    // Every GET here that ends somewhere is a browser on its way to a page, also one that does not say so: it is redirected, not told where to go.
    else if (!fromAgent) {
      headers.set('accept', 'text/html');
      headers.set('sec-fetch-mode', 'navigate');
    }
    const base = path.startsWith('/.well-known/') ? browserOrigin : `${browserOrigin}${AUTH_PATH}`;
    return auth.handler(new Request(`${base}${path}${search}`, { method, headers, ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) }) }));
  };

  const agents: AgentSignIn | undefined = agentSignIn && {
    resource: agentSignIn.resource,
    tokens: createAgentTokens(auth, agentSignIn.resource),
    read: async (query) => {
      if (!(await verifyOAuthQueryParams(query, (await auth.$context).secret))) return null;
      const asked = new URLSearchParams(query);
      const clientId = asked.get('client_id');
      const redirectUri = asked.get('redirect_uri');
      const client = (await pool.query<{ name: string | null; redirect_uris: string[]; by_document: boolean }>(
        `SELECT "name", "redirectUris" AS redirect_uris, "clientDiscoveryId" IS NOT NULL AS by_document
           FROM model_me_auth."oauthClient" WHERE "clientId" = $1 AND "disabled" IS NOT TRUE`,
        [clientId],
      )).rows[0];
      if (!client || clientId === null || redirectUri === null) return null;
      return {
        program: { clientId, name: client.name, redirectUris: client.redirect_uris, byDocument: client.by_document },
        redirectUri,
        scopes: (asked.get('scope') ?? '').split(' ').filter((scope) => scope !== ''),
      };
    },
    answer: (request, { query, allow, scopes }, admit) =>
      whileAnswering(admit, () => handle({ ...request, method: 'POST', path: '/oauth2/consent', body: { accept: allow, ...(allow ? { scope: scopes.join(' ') } : {}), oauth_query: query } })),
    stillAllowed: async (answer) => {
      const { agentId, userId } = issuedTo(answer);
      return (await agentSignIn.workspaceOf(agentId, userId)) !== null;
    },
    tidy: async () => {
      // The repeated answer holds both new tokens. Everything else of the row stays: it is how a token that comes back late is known.
      await pool.query('UPDATE model_me_auth."oauthRefreshToken" SET "rotationReplayResponse" = NULL WHERE "rotationReplayExpiresAt" < now() AND "rotationReplayResponse" IS NOT NULL');
      await pool.query(`DELETE FROM model_me_auth."oauthClient" WHERE "allowedAt" IS NULL AND "createdAt" < now() - interval '${UNUSED_REGISTRATION}'`);
      for (const table of ['oauthRefreshToken', 'oauthAccessToken', 'oauthClientAssertion', 'verification']) {
        await pool.query(`DELETE FROM model_me_auth."${table}" WHERE "expiresAt" < now() - interval '1 hour'`);
      }
      // After AUTH_SECRET was changed the old keys cannot sign, and the library would try for ever.
      const { secretConfig } = await auth.$context;
      const keys = await pool.query<{ id: string; private_key: string }>('SELECT "id", "privateKey" AS private_key FROM model_me_auth."jwks"');
      for (const { id, private_key: data } of keys.rows) {
        // Something that is not even JSON cannot be opened either, and must not stop the rest.
        const opens = await (async () => symmetricDecrypt({ key: secretConfig, data: JSON.parse(data) as string }))().then(() => true, () => false);
        if (!opens) await pool.query('DELETE FROM model_me_auth."jwks" WHERE "id" = $1', [id]);
      }
    },
  };

  return {
    ...(agents ? { agents } : {}),
    signInWith: [...providers, ...(signInConfig.password ? ['password' as const] : [])],
    hashPassword: async (password) => (await auth.$context).password.hash(password),
    current: async (requestHeaders) => {
      if (typeof requestHeaders.cookie !== 'string') return { userId: null, sessionId: null, email: null, setCookie: [] };
      const { headers, response } = await auth.api.getSession({ headers: toHeaders(requestHeaders), returnHeaders: true });
      const setCookie = headers.getSetCookie();
      if (!response) return { userId: null, sessionId: null, email: null, setCookie };
      const { user } = response;
      // Asked on every request, so an address taken off the list has no access from then on. A
      // session begun one way is worth nothing where that way is off.
      const [found] = (await pool.query<PersonRow>(`SELECT ${PERSON} FROM model_me_auth."user" u WHERE u."id" = $1`, [user.id])).rows;
      if (!found || !admitted(personIn(found))) return { userId: null, sessionId: null, email: null, setCookie: [] };
      return { userId: user.id, sessionId: response.session.id, email: user.email, signedInAt: new Date(response.session.createdAt), setCookie };
    },
    tokenOf: async ({ cookie = '' }) => {
      const { authCookies, secret } = await auth.$context;
      const name = `${authCookies.sessionToken.name}=`;
      const pair = cookie.split(';').map((item) => item.trim()).find((item) => item.startsWith(name));
      // As the library writes it: the token, a dot and the token's HMAC, encoded for a cookie.
      const [, token = '', signature = ''] = /^([\w-]+)\.([\w+/=]+)$/.exec(unescaped(pair?.slice(name.length) ?? '')) ?? [];
      const [given, right] = [Buffer.from(signature, 'base64'), createHmac('sha256', secret).update(token).digest()];
      return given.length === right.length && timingSafeEqual(given, right) ? token : null;
    },
    signOut: async (requestHeaders) => {
      if (typeof requestHeaders.cookie !== 'string') return [];
      const headers = toHeaders(requestHeaders);
      // The library's own sign-out swallows a failed delete and clears the cookie regardless,
      // which would report "signed out" while the session still works on the server. So the
      // session is ended here first, with statements whose failure is not swallowed: if the
      // session cannot be read or deleted this throws, and no cookie is cleared.
      const { response } = await auth.api.getSession({ headers, returnHeaders: true });
      if (response) await pool.query('DELETE FROM model_me_auth."session" WHERE "token" = $1', [response.session.token]);
      // Nothing is left for the library to delete; it is asked only for the cookies that clear the browser.
      const cleared = await auth.api.signOut({ headers, returnHeaders: true });
      return cleared.headers.getSetCookie();
    },
    handle,
  };
}

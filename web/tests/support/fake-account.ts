/**
 * A small stand-in for the backend's account API, with the shapes of docs/frontend-contract.md
 * (contract 0.9.0): plain 200 bodies, the standard error envelope, strict request bodies.
 * It exists only for tests and local preview. It keeps everything in memory. The library page's part is in fake-board.ts.
 *
 * Extra routes under /__fake/ let a test play the agent's part: connect with a key or by signing
 * in, save a file, end the session, choose the ways to sign in, make the owner's account, or take the server down. Google and GitHub themselves are
 * played by the test (helpers.ts): a sign-in begun here is finished by asking the callback with
 * `as`, the address to be, or with `error`, one of the real codes. The site's forwarding rules never reach them.
 */
import { createHash, randomBytes } from 'node:crypto';
import type { Activity, Agent, Approval, Method, Provider, SignInMethod, Workspace } from '../../src/lib/account.ts';

export const GOOD_CODE = 'MM-PREVIEW-2026';
export const EXPIRED_CODE = 'MM-EXPIRED-0001';
/** What the owner's account has in these tests. */
export const OWNER = { email: 'mina@example.test', password: 'seven paper boats at noon' };
/** The one the real backend would call common. */
export const COMMON_PASSWORD = 'passwordpassword';
export const FAKE_MCP_URL = 'https://library.model-me.test/mcp';
const COOKIE = 'mm_session';

interface StoredAgent extends Agent {
  workspaceId: string;
}
const ULID = '0123456789abcdefghjkmnpqrstvwxyz';
const id = (prefix: string) => `${prefix}_${[...randomBytes(26)].map((b) => ULID[b % 32]).join('')}`;
const SCOPES = ['library:read', 'library:write'];
const FIELDS: Record<string, string[]> = { '/v1/account/setup': ['setupCode', 'email', 'password', 'agentRequest'], '/v1/account/password': ['setupCode', 'password'], '/api/auth/sign-in/email': ['email', 'password', 'agentRequest'], '/api/auth/change-password': ['currentPassword', 'newPassword'], '/v1/account/sign-out': [], '/v1/account/agreement': ['agreedTo'], '/v1/workspaces': ['name'], '/v1/agents': ['workspaceId', 'name', 'scopes'], '/v1/agents/revoke': ['agentId'], '/v1/account/closing': ['workspaceId'], '/v1/account/closing/answer': ['workspaceId', 'seen'], '/v1/account/export': ['workspaceId'], '/api/auth/sign-in/social': ['provider', 'agentRequest', 'approval', 'library', 'project', 'agreedTo', 'closing'], '/v1/account/approval': ['approval'], '/v1/account/approval/answer': ['approval', 'delete', 'seen'], '/v1/account/agent-request': ['agentRequest'], '/v1/account/agent-request/answer': ['agentRequest', 'allow', 'workspaceId', 'firstWorkspace', 'access'], '/api/auth/link-social': ['provider'], '/api/auth/unlink-account': ['accountId'], '/v1/account/plan/start': ['every', 'trialEndsAt'], '/v1/account/plan/manage': ['cancel'] };
export const PROVIDER_PAGES: Record<Provider, string> = { google: 'https://accounts.google.com/o/oauth2/v2/auth?state=fake', github: 'https://github.com/login/oauth/authorize?state=fake' };

type Fail = (status: number, code: string, message: string, retryable?: boolean) => Response;
/**
 * The library page's part. It is handed in, because it plays with the pictures of the homepage, and the open source copy
 * has this file without them (decision 0030).
 */
export interface FakeLibrary {
  begin(workspaceId: string, count: number): void;
  control(path: string, body: Record<string, unknown>, workspaceId: string | undefined): Response | undefined;
  handle(request: Request, body: Record<string, unknown>, workspaces: Workspace[], fail: Fail, askTerms: boolean): Promise<Response | undefined>;
  put(request: Request, key: string, fail: Fail): Promise<Response>;
  reset(): void;
}

export function createFakeAccount(now: () => number = Date.now, library?: FakeLibrary) {
  let sessions = new Set<string>();
  let workspaces: Workspace[] = [];
  let agents: StoredAgent[] = [];
  let activity = new Map<string, Activity>();
  let down = false;
  let signInWith: SignInMethod[] = ['password'];
  /** The owner's password, once there is one. */
  let password: string | undefined;
  let usedCodes = new Set<string>();
  /** Null where agents cannot sign in and need a key. */
  let agentAddress: string | null = FAKE_MCP_URL;
  let email: string | null = null;
  let methods: Method[] = [];
  let connecting = false;
  /** The signed query a sign-in began with, and the answers given to agents. */
  let asked = '';
  /** The deletion a sign-in began with, and those that wait, by id. */
  let approving = '';
  /** How far a yes is, where the operator keeps backups. */
  let deletion: 'waiting' | 'finished' | undefined;
  let board = '';
  let approvals = new Map<string, Omit<Approval, 'email'>>();
  let answers: Record<string, unknown>[] = [];
  /** Where anybody may sign up, and who to write to. Null by invitation. */
  let openTo: { signUp?: object; supportEmail?: string } = {};
  let agreed: string[] = [];
  /** Set where the operator asks people who are here already: the version in force, until they agree. */
  let asks: string | undefined;
  /** Whether the account page is on. Off, the session answer says nothing about it and its routes are not there. */
  let accountPage = false;
  let closingAccount = false;
  let recently = true;
  let finishes = true;
  /** Extra things in each workspace, by name, which nobody saved here one by one. */
  let inside: Record<string, unknown> = {};
  /** What /plan is answered, or undefined as in Community and today: there are no plans. `refuse` is said once instead of a page at Stripe, `ends` what would end with the account. */
  let plan: { page: object; refuse?: string; ends?: 'trial' | 'plan' } | undefined;
  let requests: { method: string; path: string }[] = [];
  const reset = () => {
    sessions = new Set();
    workspaces = [];
    agents = [];
    activity = new Map();
    down = connecting = false;
    signInWith = ['password'];
    password = undefined;
    usedCodes = new Set();
    agentAddress = FAKE_MCP_URL;
    email = null;
    methods = [];
    requests = [];
    asked = approving = board = '';
    plan = undefined;
    approvals = new Map();
    deletion = undefined;
    answers = [];
    openTo = {};
    accountPage = false;
    agreed = [];
    asks = undefined;
    closingAccount = false;
    recently = finishes = true;
    inside = {};
    library?.reset();
  };
  const goingOf = (w: Workspace) => ({ workspaceId: w.workspaceId, name: w.name, characters: [], characterCount: activityOf(w.workspaceId).characterCount, scenes: [], sceneCount: 0, projects: [], projectCount: 0, fileCount: activityOf(w.workspaceId).referenceCount, sizeBytes: activityOf(w.workspaceId).referenceCount * 1_500_000, agents: agents.filter((a) => a.workspaceId === w.workspaceId && !a.revokedAt).map((a) => a.name), ...inside });
  const seenOf = (list: object[]) => `seen_${createHash('sha256').update(JSON.stringify(list)).digest('hex').slice(0, 24)}`;
  const stamp = () => new Date(now()).toISOString();
  const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers } });
  const fail = (status: number, code: string, message: string, retryable = false) => json(status, { ok: false, error: { code, message, retryable }, requestId: id('req') });
  const sessionOf = (request: Request) => {
    const token = new RegExp(`(?:^|; )${COOKIE}=([^;]+)`).exec(request.headers.get('cookie') ?? '')?.[1];
    return token && sessions.has(token) ? token : undefined;
  };
  /** Signs a browser in, and gives what its cookie holds. */
  const open = () => {
    const token = id('s');
    sessions.add(token);
    return token;
  };
  const cookieOf = (token: string) => `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax`;
  const activityOf = (workspaceId: string) => activity.get(workspaceId) ?? { characterCount: 0, referenceCount: 0, lastSavedAt: null };

  async function handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;
    let body: Record<string, unknown> = {};
    if (method === 'POST') {
      try {
        const parsed: unknown = JSON.parse((await request.text()) || '{}');
        if (typeof parsed !== 'object' || parsed === null) return fail(400, 'invalid_request', 'The request is malformed.');
        body = parsed as Record<string, unknown>;
      } catch {
        return fail(400, 'invalid_request', 'The request is malformed.');
      }
    }
    const text = (key: string) => (typeof body[key] === 'string' ? (body[key] as string).trim() : '');

    if (method === 'POST' && !path.startsWith('/__fake/')) {
      if (!/^application\/json\b/.test(request.headers.get('content-type') ?? '')) return fail(415, 'unsupported_media_type', 'Send JSON with Content-Type: application/json.');
      const allowed = FIELDS[path];
      if (allowed && Object.keys(body).some((key) => !allowed.includes(key))) return fail(400, 'invalid_input', 'The operation input is invalid.');
    }
    if (path.startsWith('/__fake/')) {
      if (path === '/__fake/reset') reset();
      else if (path === '/__fake/down') down = body.on !== false;
      else if (path === '/__fake/providers') signInWith = body.on as SignInMethod[];
      else if (path === '/__fake/owner') {
        ({ email, password } = OWNER);
        methods.push({ id: id('acc'), provider: 'password' });
      } else if (path === '/__fake/keys-only') agentAddress = null;
      else if (path === '/__fake/expire-sessions') sessions = new Set();
      else if (path === '/__fake/asks-to-delete') approvals.set(text('approval'), { agent: 'Claude Code', workspace: 'Mina’s studio', characters: [], scenes: [], files: [], filesThatLoseThem: null, scenesWithoutAnchor: [], charactersWithoutTrustedFile: [], seen: id('seen'), ...(body.asks as Partial<Approval>) });
      else if (path === '/__fake/open') openTo = { signUp: { termsVersion: '2026-12-29', termsUrl: 'https://model-me.test/terms', privacyUrl: 'https://model-me.test/privacy' }, supportEmail: 'help@model-me.test' };
      else if (path === '/__fake/asks-terms') asks = text('version') || '2026-12-29';
      else if (path === '/__fake/account-page') accountPage = body.on !== false;
      else if (path === '/__fake/inside') inside = body;
      else if (path === '/__fake/signed-in-long-ago') recently = false;
      else if (path === '/__fake/much-to-delete') finishes = false;
      else if (path === '/__fake/agreed') return json(200, { answers: agreed.map((to) => ({ to })) });
      else if (path === '/__fake/plan') plan = body as unknown as typeof plan;
      else if (path === '/__fake/deletion') deletion = body.is as typeof deletion;
      else if (path === '/__fake/requests') return json(200, { requests });
      else if (path === '/__fake/answers') return json(200, { answers });
      else if (path === '/__fake/agent-joins') {
        const workspace = workspaces.at(-1);
        if (workspace) agents.push({ agentId: id('agt'), name: text('name') || 'Claude Code', createdAt: stamp(), lastSeenAt: stamp(), revokedAt: null, connectedBy: 'sign_in', workspaceId: workspace.workspaceId });
      } else if (path === '/__fake/agent-seen') {
        const agent = agents.findLast((a) => !a.revokedAt && (!text('agentId') || a.agentId === text('agentId')));
        if (agent) agent.lastSeenAt = stamp();
      } else if (path === '/__fake/save') {
        const workspace = workspaces.at(-1);
        if (workspace) {
          const was = activityOf(workspace.workspaceId);
          activity.set(workspace.workspaceId, { characterCount: Math.max(1, was.characterCount), referenceCount: was.referenceCount + 3, lastSavedAt: stamp() });
        }
      } else if (path === '/__fake/library') {
        // Somebody who is signed in and has a library of so many files, or none with `files: null`. Answers what the cookie holds.
        ({ email, password } = OWNER);
        for (const [i, name] of ((body.names as string[] | undefined) ?? ['Mina’s studio']).entries()) {
          if (body.files === null) break;
          workspaces.push({ workspaceId: id('wsp'), name });
          library?.begin(workspaces.at(-1)!.workspaceId, i ? 3 : Number(body.files ?? 24));
        }
        return json(200, { name: COOKIE, value: open() });
      } else return library?.control(path.slice('/__fake/'.length), body, workspaces[0]?.workspaceId) ?? fail(404, 'not_found', 'The requested resource does not exist.');
      return json(200, { ok: true });
    }

    requests.push({ method, path: path + url.search });
    if (down) return fail(503, 'service_unavailable', 'The service is temporarily unavailable. Retry with backoff.', true);

    if (library && path.startsWith('/v1/files/once/')) return library.put(request, path.slice('/v1/files/once/'.length), fail);

    const callback = /^\/api\/auth\/callback\/(google|github)$/.exec(path)?.[1] as Provider | undefined;
    if (callback && method === 'GET') {
      const page = connecting ? '/start' : closingAccount ? '/account' : '/login';
      const along = asked || (approving ? `approval=${approving}` : board);
      const query = along && !connecting ? `${along}&` : '';
      const to = (location: string, headers: Record<string, string> = {}) => new Response(null, { status: 302, headers: { location, ...headers } });
      const error = url.searchParams.get('error');
      if (error) return to(`${page}?${query}error=${error}`);
      if (!methods.some((m) => m.provider === callback)) methods.push({ id: id('acc'), provider: callback });
      if (connecting) return to('/start');
      email ??= url.searchParams.get('as');
      recently = true;
      const token = open();
      return to(closingAccount ? '/account?close=account' : asked ? `/connect?${asked}` : approving ? `/approve?approval=${approving}` : `/library${board && `?${board}`}`, { 'set-cookie': cookieOf(token) });
    }
    if (path === '/api/auth/sign-in/social' && method === 'POST') {
      connecting = false;
      closingAccount = body.closing === true;
      if (text('agreedTo')) agreed.push(text('agreedTo'));
      asked = text('agentRequest');
      approving = text('approval');
      board = ['library', 'project'].flatMap((name) => (text(name) ? [`${name}=${text(name)}`] : [])).join('&');
      return json(200, { url: PROVIDER_PAGES[body.provider as Provider], redirect: true });
    }
    if (['/v1/account/setup', '/v1/account/password', '/api/auth/sign-in/email'].includes(path) && method === 'POST') {
      if (!signInWith.includes('password')) return fail(404, 'not_found', 'The requested resource does not exist.');
      // As typed: spaces around a password belong to it.
      const typed = String(body.password ?? '');
      if (path === '/api/auth/sign-in/email') {
        if (password === undefined || typed !== password || text('email').toLowerCase() !== email) return fail(401, 'wrong_password', 'The email address or the password is wrong.');
        recently = true;
        return json(200, { url: text('agentRequest') ? `/connect?${text('agentRequest')}` : '/library' }, { 'set-cookie': cookieOf(open()) });
      }
      // Before anything else: wrong, expired and already used all get the same answer, as on the real backend.
      const code = text('setupCode');
      if (code !== GOOD_CODE || usedCodes.has(code)) return fail(401, 'invalid_setup_code', 'The setup code is not valid.');
      if (typed.length < 15) return fail(400, 'invalid_input', 'The operation input is invalid.');
      if (typed === COMMON_PASSWORD) return fail(400, 'password_refused', 'This password is too easy to guess: it is a common one, or the email address. Choose another.');
      const first = path === '/v1/account/setup';
      if (first && password !== undefined) return fail(409, 'already_set_up', 'The owner already has an account here. Sign in with its email address and password.');
      if (!first && password === undefined) return fail(409, 'not_set_up', 'There is no account with a password here yet. Make it first.');
      usedCodes.add(code);
      password = typed;
      sessions = new Set();
      if (!first) return json(200, { passwordSet: true });
      email = text('email').toLowerCase();
      methods.push({ id: id('acc'), provider: 'password' });
      return json(200, { signedIn: true, workspaces, url: text('agentRequest') ? `/connect?${text('agentRequest')}` : '/library' }, { 'set-cookie': cookieOf(open()) });
    }
    if (path === '/v1/account/session' && method === 'GET') {
      const here = { signInWith, firstTime: signInWith.includes('password') && password === undefined, ...openTo, ...(accountPage ? { accountPage } : {}), ...(plan ? { planPage: true } : {}) };
      return sessionOf(request) ? json(200, { signedIn: true, workspaces, ...here, ...(asks ? { askTerms: { termsVersion: asks, termsUrl: 'https://model-me.test/terms', privacyUrl: 'https://model-me.test/privacy' } } : {}), email, agentAddress }) : json(200, { signedIn: false, workspaces: [], ...here });
    }
    const session = sessionOf(request);
    if (path === '/v1/account/sign-out' && method === 'POST') {
      if (session) sessions.delete(session);
      return json(200, { signedIn: false }, { 'set-cookie': `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0` });
    }
    if (path === '/v1/account/agreement' && method === 'POST') {
      if (!session) return fail(401, 'unauthenticated', 'Authentication is required for this operation.');
      if (text('agreedTo') !== asks) return fail(409, 'terms_changed', 'Another version of the Terms is in force than the one that was shown. Nothing was kept. Load the page again.');
      agreed.push(text('agreedTo'));
      asks = undefined;
      return json(200, { agreed: true });
    }
    if (path.startsWith('/v1/account/plan')) {
      if (!plan) return fail(404, 'not_found', 'The requested resource does not exist.');
      if (!session) return fail(401, 'unauthenticated', 'Authentication is required for this operation.');
      if (method === 'GET') return json(200, { email: email ?? 'mina@example.test', fresh: new URL(request.url).searchParams.get('refresh') === 'true', ...plan.page });
      const { refuse } = plan;
      if (refuse) {
        delete plan.refuse;
        return fail(409, refuse, 'Refused.');
      }
      answers.push({ path, ...body });
      return json(200, { url: path.endsWith('/start') ? 'https://checkout.stripe.com/c/pay/made-up' : 'https://billing.stripe.com/p/session/made-up' });
    }
    if (session && path.startsWith('/v1/workspaces/')) {
      const answer = await library?.handle(request, body, workspaces, fail, asks !== undefined);
      if (answer) return answer;
    }
    if (path !== '/v1/workspaces/board' && !['/v1/account/closing', '/v1/account/closing/answer', '/v1/account/export', '/v1/account/approval', '/v1/account/approval/answer', '/v1/account/agent-request', '/v1/account/agent-request/answer', '/api/auth/link-social', '/api/auth/list-accounts', '/api/auth/unlink-account', '/api/auth/change-password', '/v1/workspaces', '/v1/agents', '/v1/agents/revoke', '/v1/workspaces/activity'].includes(path)) return fail(404, 'not_found', 'The requested resource does not exist.');
    if (!session) return fail(401, 'unauthenticated', 'Authentication is required for this operation.');

    if (path.startsWith('/v1/account/closing') || path === '/v1/account/export') {
      if (!accountPage) return fail(404, 'not_found', 'The requested resource does not exist.');
      const only = body.workspaceId;
      const list = workspaces.filter((w) => only === undefined || w.workspaceId === only);
      if (only !== undefined && !list.length) return fail(404, 'not_found', 'The requested resource does not exist.');
      const going = list.map(goingOf);
      if (path === '/v1/account/export') return json(200, { fileCount: going[0]!.fileCount, sizeBytes: going[0]!.sizeBytes, parts: [{ fileName: 'model-me-library-1-of-1.tar', fileCount: going[0]!.fileCount, sizeBytes: going[0]!.sizeBytes, url: `http://127.0.0.1:9/v1/files/once/${randomBytes(16).toString('hex')}` }], expiresAt: stamp() });
      if (!path.endsWith('/answer')) return json(200, { email: email ?? 'mina@example.test', workspaces: going, ...(only === undefined && plan?.ends ? { plan: plan.ends } : {}), signedInRecently: recently, seen: seenOf([{ about: only ?? 'account' }, ...going]) });
      if (only === undefined && !recently) return fail(403, 'sign_in_again', 'Sign in again before closing the account.');
      if (body.seen !== seenOf([{ about: only ?? 'account' }, ...going])) return fail(409, 'closing_changed', 'Something changed since it was shown. Nothing was deleted.');
      answers.push(body);
      workspaces = workspaces.filter((w) => !list.includes(w));
      if (only === undefined) {
        sessions = new Set();
        methods = [];
        email = null;
        password = undefined;
      }
      return json(200, { finished: finishes });
    }
    if (path.startsWith('/v1/account/approval')) {
      const unfinished = () => fail(503, 'removal_not_logged', 'Deleted from the library, but not yet written down for the backups.');
      if (deletion === 'waiting' && !approvals.has(text('approval'))) return unfinished();
      if (deletion === 'finished' && !path.endsWith('/answer')) return json(200, { deleted: true });
      const waiting = approvals.get(text('approval'));
      if (!waiting) return fail(410, 'approval_ended', 'This link has ended: it was answered, is older than 24 hours, or is not for this account. Ask the agent again.');
      if (!path.endsWith('/answer')) return json(200, { ...waiting, email: email ?? 'mina@example.test' });
      if (typeof body.delete !== 'boolean' || body.delete === (body.seen === undefined)) return fail(400, 'invalid_input', 'The operation input is invalid.');
      if (body.delete && body.seen !== waiting.seen) return fail(409, 'approval_changed', 'Something changed since the agent asked or since it was shown. Nothing was deleted. Ask the agent again.');
      approvals.delete(text('approval'));
      answers.push(body);
      return deletion === 'waiting' && body.delete ? unfinished() : json(200, { deleted: body.delete });
    }
    if (path.startsWith('/v1/account/agent-request')) {
      // Any query with sig=good was signed here. `is` and `access` in it say who asks, and for what.
      const request = new URLSearchParams(text('agentRequest'));
      if (request.get('sig') !== 'good') return fail(410, 'agent_request_expired', 'This request has expired or was changed. Start again from the agent.');
      const back = request.get('redirect_uri') ?? 'http://localhost:9/callback';
      if (path.endsWith('/answer')) {
        const { agentRequest: _query, ...answer } = body;
        if (body.allow && (body.workspaceId !== undefined) === (body.firstWorkspace === true)) return fail(400, 'invalid_input', 'The operation input is invalid.');
        if (body.allow && body.firstWorkspace === true && workspaces.length) return fail(409, 'workspaces_changed', 'The workspaces of this account have changed since they were shown. Load them again and ask the person again.');
        answers.push(answer);
        return json(200, { url: `${back}?${body.allow ? 'code=made-up' : 'error=access_denied'}` });
      }
      const url = new URL(back);
      const returnsTo = url.hostname === 'localhost' ? { kind: 'computer', name: null } : url.protocol === 'https:' ? { kind: 'web', name: url.host } : { kind: 'app', name: url.protocol.slice(0, -1) };
      return json(200, { name: request.get('is') ?? 'Claude Code', identifiedBy: request.get('by'), returnsTo, access: request.get('access') ?? 'read_and_save', email: email ?? 'mina@example.test', workspaces });
    }
    if (path === '/api/auth/link-social' && method === 'POST') {
      connecting = true;
      return json(200, { url: PROVIDER_PAGES[body.provider as Provider], redirect: true });
    }
    if (path === '/api/auth/list-accounts' && method === 'GET') return json(200, methods.map((m) => ({ id: m.id, providerId: m.provider })));
    if (path === '/api/auth/change-password' && method === 'POST') {
      if (body.newPassword === COMMON_PASSWORD) return fail(400, 'password_refused', 'This password is too easy to guess: it is a common one, or the email address. Choose another.');
      if (body.currentPassword !== password) return fail(401, 'wrong_password', 'The email address or the password is wrong.');
      password = String(body.newPassword);
      sessions = new Set([session]);
      return json(200, { status: true });
    }
    if (path === '/api/auth/unlink-account' && method === 'POST') {
      if (!methods.some((m) => m.id === text('accountId'))) return fail(404, 'not_found', 'The requested resource does not exist.');
      if (!methods.some((m) => m.id !== text('accountId') && signInWith.includes(m.provider))) return fail(409, 'last_sign_in_method', 'The last sign-in method cannot be disconnected.');
      if (methods.some((m) => m.id === text('accountId') && m.provider === 'password')) password = undefined;
      methods = methods.filter((m) => m.id !== text('accountId'));
      return json(200, { status: true });
    }
    if (path === '/v1/workspaces' && method === 'POST') {
      const name = text('name');
      if (!name || name.length > 80) return fail(400, 'invalid_input', 'The operation input is invalid.');
      const workspace = { workspaceId: id('wsp'), name };
      workspaces.push(workspace);
      return json(200, workspace);
    }
    if (path === '/v1/agents' && method === 'POST') {
      const name = text('name');
      const workspaceId = text('workspaceId');
      if (!workspaces.some((w) => w.workspaceId === workspaceId)) return fail(404, 'not_found', 'The requested resource does not exist.');
      if (!name || name.length > 80) return fail(400, 'invalid_input', 'The operation input is invalid.');
      const agent: StoredAgent = { agentId: id('agt'), name, createdAt: stamp(), lastSeenAt: null, revokedAt: null, connectedBy: 'key', workspaceId };
      agents.push(agent);
      return json(200, { agentId: agent.agentId, name, scopes: SCOPES, mcpUrl: FAKE_MCP_URL, key: `mmk_${randomBytes(32).toString('base64url')}` });
    }
    if (path === '/v1/agents' && method === 'GET') {
      const workspaceId = url.searchParams.get('workspaceId') ?? '';
      if (!workspaces.some((w) => w.workspaceId === workspaceId)) return fail(404, 'not_found', 'The requested resource does not exist.');
      return json(200, { agents: agents.filter((a) => a.workspaceId === workspaceId).map(({ workspaceId: _workspace, ...agent }) => ({ ...agent, scopes: SCOPES })) });
    }
    if (path === '/v1/agents/revoke' && method === 'POST') {
      const agent = agents.find((a) => a.agentId === text('agentId'));
      if (!agent) return fail(404, 'not_found', 'The requested resource does not exist.');
      agent.revokedAt ??= stamp();
      return json(200, { agentId: agent.agentId, revokedAt: agent.revokedAt });
    }
    if (path === '/v1/workspaces/activity' && method === 'GET') {
      const workspaceId = url.searchParams.get('workspaceId') ?? '';
      if (!workspaces.some((w) => w.workspaceId === workspaceId)) return fail(404, 'not_found', 'The requested resource does not exist.');
      return json(200, activityOf(workspaceId));
    }
    return fail(405, 'method_not_allowed', 'The HTTP method is not allowed here.');
  }
  return { handle, reset };
}

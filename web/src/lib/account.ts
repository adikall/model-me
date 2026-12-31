/**
 * The account API the start page talks to. Same origin only: the session lives in an
 * HttpOnly cookie the page never reads. Bodies are JSON. Errors arrive in the backend's
 * standard envelope: { ok: false, error: { code, message, retryable }, requestId }.
 *
 * The backend owns these shapes and publishes them in docs/frontend-contract.md (contract
 * 0.8.0, "Account API"). This follows that page; the tests run against
 * tests/support/fake-account.ts, which copies it. Where the two differ, the backend wins.
 *
 * The backend answers a wrong, expired or already used setup code with one code,
 * invalid_setup_code, and does not say which. So the page cannot either: one message names
 * all three. A wrong address and a wrong password are one answer too, for a better reason.
 *
 * Nothing here logs, stores or puts a code, password or key in an address.
 */
import { isFileAddress } from './closing.ts';

export type Provider = 'google' | 'github';
export type SignInMethod = Provider | 'password';
export const isProvider = (value: unknown): value is Provider => value === 'google' || value === 'github';
const isMethod = (value: unknown): value is SignInMethod => isProvider(value) || value === 'password';

export interface Workspace {
  workspaceId: string;
  name: string;
}
/** Both texts, and which version of them is in force. */
export interface Terms {
  termsVersion: string;
  termsUrl: string;
  privacyUrl: string;
}
export interface Session {
  signedIn: boolean;
  workspaces: Workspace[];
  /** What is on at this installation, in the order to show it. */
  signInWith: SignInMethod[];
  /** True while there is no account with a password yet: the sign-in page then makes it. */
  firstTime: boolean;
  /** The account's address, or null when signed out. */
  email: string | null;
  /** What to give an agent that signs in through the browser, or null where agents need a key. */
  agentAddress: string | null;
  /** Only where anybody may sign up: what they agree to, and which version of it. */
  signUp?: Terms;
  /** Only for somebody who has an account and never agreed, where the operator asks them. */
  askTerms?: Terms;
  /** Who to write to, where there is somebody. */
  supportEmail?: string;
  /** Only where the account page is on. A service that says nothing about it has none. */
  accountPage?: true;
  /** Only where there are plans: /plan then shows this person's. */
  planPage?: true;
}
/** One workspace as the account page shows it. Every name in it is somebody's own words. */
export interface Going extends Workspace {
  characters: string[];
  characterCount: number;
  scenes: string[];
  sceneCount: number;
  projects: string[];
  projectCount: number;
  fileCount: number;
  sizeBytes: number;
  agents: string[];
}
/** What would go for good. */
export interface Closing {
  email: string;
  workspaces: Going[];
  /** Only for the whole account, and only where it has one, which then ends with it. */
  plan?: 'trial' | 'plan';
  signedInRecently: boolean;
  /** Stands for exactly this answer, and goes back with the press. */
  seen: string;
}
export interface Copy {
  fileCount: number;
  sizeBytes: number;
  parts: { fileName: string; fileCount: number; sizeBytes: number; url: string }[];
}
/** An agent asking to use a library, as /connect shows it. `name` is the agent's own claim. */
export interface AgentRequest {
  name: string;
  /** The host of the address it identified itself with, if it has one. */
  identifiedBy: string | null;
  returnsTo: { kind: 'web' | 'computer' | 'app'; name: string | null };
  access: Access;
  email: string;
  workspaces: Workspace[];
}
export type Access = 'read' | 'read_and_save';
/** What an agent asks to delete, as /approve shows it. Every name in it is somebody's own words. */
export interface Approval {
  agent: string;
  workspace: string;
  email: string;
  characters: string[];
  scenes: string[];
  files: { description: string; fileName: string | null; mediaType: 'image' | 'video' | 'audio' }[];
  /** Files that stay without those characters or scenes, or null when only files go. */
  filesThatLoseThem: number | null;
  scenesWithoutAnchor: string[];
  charactersWithoutTrustedFile: string[];
  /** Stands for exactly this answer, and goes back with a yes. */
  seen: string;
}
/** A connected sign-in method. */
export interface Method {
  id: string;
  provider: SignInMethod;
}
/** Returned once, when an agent is created. `key` is never returned again. */
export interface NewAgent {
  agentId: string;
  name: string;
  mcpUrl: string;
  key: string;
}
export interface Agent {
  agentId: string;
  name: string;
  createdAt: string;
  lastSeenAt: string | null;
  revokedAt: string | null;
  connectedBy: 'key' | 'sign_in';
}
export interface Activity {
  characterCount: number;
  referenceCount: number;
  lastSavedAt: string | null;
}

export type FailureKind = 'bad-code' | 'wrong-password' | 'weak-password' | 'bad-email' | 'other-address' | 'set-up' | 'signed-out' | 'expired' | 'unreachable' | 'busy' | 'changed' | 'ended' | 'outdated' | 'moved' | 'again' | 'blocked' | 'closing' | 'gone' | 'newer-terms' | 'unfinished' | 'rejected';

export class AccountError extends Error {
  readonly kind: FailureKind;
  constructor(kind: FailureKind, message: string) {
    super(message);
    this.name = 'AccountError';
    this.kind = kind;
  }
}

/** Plain words for each failure. `detail` is the backend's own fixed message, which is safe to show; `seconds` is how long it asks to wait. */
export function failureText(kind: FailureKind, detail = '', seconds = 60): string {
  switch (kind) {
    case 'bad-code':
      return 'That code didn’t work. It may be mistyped, expired or already used. A code lasts 15 minutes and works once: run the setup command again for a new one.';
    case 'wrong-password':
      return 'That email address or password isn’t right.';
    case 'weak-password':
      return 'That password is too easy to guess. Choose one that isn’t common and isn’t your email address.';
    case 'bad-email':
      return 'Enter an email address, such as you@example.com.';
    case 'other-address':
      return 'This library was used with another email address before. Use the one you signed in with then.';
    case 'set-up':
      return 'There is an account here already. Sign in with it.';
    case 'signed-out':
      return 'You’ve been signed out. Sign in to carry on.';
    case 'expired':
      return 'This request has expired. Go back to your agent and connect again.';
    case 'changed':
      return 'Your workspaces have changed, so check which one this agent may use before you press Allow.';
    case 'ended':
      return 'It was answered already, is older than a day, or belongs to another account. Go back to your agent and ask again.';
    case 'outdated':
      return 'So nothing was deleted. Go back to your agent and ask again.';
    case 'newer-terms':
      return 'The Terms have changed since this page was loaded. Nothing was saved. Load the page again.';
    case 'moved':
      return 'Something changed since you opened this, so nothing was deleted. This is what is there now.';
    case 'again':
      return 'Sign in again first. Nothing was deleted.';
    case 'blocked':
      return 'This account is blocked.';
    case 'closing':
      return 'This account is being closed, and what was in it is being deleted. Once that is done, the address can be used for a new account.';
    case 'gone':
      return 'That workspace is gone already.';
    case 'unfinished':
      return 'It’s gone from your library, but it isn’t written down for the backups yet, so a restored backup could still bring it back. This goes on by itself. Open this page again in a minute to see whether it’s finished.';
    case 'unreachable':
      return 'We can’t reach the Model Me server. Check your connection, then try again.';
    case 'busy':
      return `Too many tries. Wait ${seconds > 60 ? `${Math.ceil(seconds / 60)} minutes` : 'a minute'}, then try again.`;
    case 'rejected':
      return detail ? `The server didn’t accept that. ${detail}` : 'The server didn’t accept that. Try again.';
  }
}

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
type Check<T> = (value: unknown) => T | undefined;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : undefined);
const when = (v: unknown) => (v === null || v === undefined ? null : typeof v === 'string' ? v : undefined);
const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined);

const asWorkspace: Check<Workspace> = (v) => {
  if (!isObject(v)) return undefined;
  const workspaceId = str(v.workspaceId);
  const name = str(v.name);
  return workspaceId && name ? { workspaceId, name } : undefined;
};
/** A link to a page of words. Anything else is no link. */
const page = (v: unknown) => (typeof v === 'string' && URL.canParse(v) && new URL(v).protocol === 'https:' ? v : undefined);
/** With one of the two links missing nobody can be asked to agree, and then nobody signs up from here. */
function termsIn(v: unknown): Terms | undefined {
  if (!isObject(v)) return undefined;
  const [termsVersion, termsUrl, privacyUrl] = [str(v.termsVersion), page(v.termsUrl), page(v.privacyUrl)];
  return termsVersion && termsUrl && privacyUrl ? { termsVersion, termsUrl, privacyUrl } : undefined;
}
const asSession: Check<Session> = (v) => {
  if (!isObject(v) || typeof v.signedIn !== 'boolean') return undefined;
  const list = v.workspaces === undefined ? [] : v.workspaces;
  if (!Array.isArray(list)) return undefined;
  const workspaces = list.map(asWorkspace);
  if (!workspaces.every((w) => w !== undefined)) return undefined;
  const [signUp, askTerms] = [termsIn(v.signUp), termsIn(v.askTerms)];
  const known = Array.isArray(v.signInWith) ? v.signInWith.filter(isMethod) : [];
  return { signedIn: v.signedIn, workspaces: workspaces as Workspace[], signInWith: known, firstTime: v.firstTime === true, email: str(v.email) ?? null, agentAddress: str(v.agentAddress) ?? null, ...(v.accountPage === true ? { accountPage: true } : {}), ...(v.planPage === true ? { planPage: true } : {}), ...(signUp ? { signUp } : {}), ...(askTerms ? { askTerms } : {}), ...(str(v.supportEmail) ? { supportEmail: str(v.supportEmail)! } : {}) };
};
const asAgentRequest: Check<AgentRequest> = (v) => {
  if (!isObject(v) || !isObject(v.returnsTo) || !Array.isArray(v.workspaces)) return undefined;
  const [name, email, kind] = [str(v.name), str(v.email), v.returnsTo.kind];
  const workspaces = v.workspaces.map(asWorkspace);
  if (!name || !email || !workspaces.every((w) => w !== undefined)) return undefined;
  if ((kind !== 'web' && kind !== 'computer' && kind !== 'app') || (v.access !== 'read' && v.access !== 'read_and_save')) return undefined;
  return { name, email, identifiedBy: str(v.identifiedBy) ?? null, returnsTo: { kind, name: str(v.returnsTo.name) ?? null }, access: v.access, workspaces: workspaces as Workspace[] };
};
const asNames: Check<string[]> = (v) => (Array.isArray(v) && v.every((name) => typeof name === 'string') ? (v as string[]) : undefined);
const asApproval: Check<Approval> = (v) => {
  if (!isObject(v) || !Array.isArray(v.files)) return undefined;
  const [agent, workspace, email, seen] = [str(v.agent), str(v.workspace), str(v.email), str(v.seen)];
  const [characters, scenes, scenesWithoutAnchor, charactersWithoutTrustedFile] = [asNames(v.characters), asNames(v.scenes), asNames(v.scenesWithoutAnchor), asNames(v.charactersWithoutTrustedFile)];
  const filesThatLoseThem = v.filesThatLoseThem === null ? null : count(v.filesThatLoseThem);
  const files = v.files.map((file) => {
    if (!isObject(file) || typeof file.description !== 'string') return undefined;
    const { description, mediaType } = file;
    return mediaType === 'image' || mediaType === 'video' || mediaType === 'audio' ? { description, fileName: str(file.fileName) ?? null, mediaType } : undefined;
  });
  // Whatever is missing here would be missing from what the person decides on, so then nothing is shown.
  if (!agent || !workspace || !email || !seen || !characters || !scenes || !scenesWithoutAnchor || !charactersWithoutTrustedFile || filesThatLoseThem === undefined || !files.every((file) => file !== undefined)) return undefined;
  return { agent, workspace, email, characters, scenes, files: files as Approval['files'], filesThatLoseThem, scenesWithoutAnchor, charactersWithoutTrustedFile, seen };
};
const asGoing: Check<Going> = (v) => {
  const workspace = asWorkspace(v);
  if (!isObject(v) || !workspace) return undefined;
  const [characters, scenes, projects, agents] = [asNames(v.characters), asNames(v.scenes), asNames(v.projects), asNames(v.agents)];
  const [characterCount, sceneCount, projectCount, fileCount, sizeBytes] = [count(v.characterCount), count(v.sceneCount), count(v.projectCount), count(v.fileCount), count(v.sizeBytes)];
  if (!characters || !scenes || !projects || !agents || characterCount === undefined || sceneCount === undefined || projectCount === undefined || fileCount === undefined || sizeBytes === undefined) return undefined;
  return { ...workspace, characters, scenes, projects, agents, characterCount, sceneCount, projectCount, fileCount, sizeBytes };
};
const asClosing: Check<Closing> = (v) => {
  if (!isObject(v) || !Array.isArray(v.workspaces) || typeof v.signedInRecently !== 'boolean') return undefined;
  const [email, seen, workspaces, { plan }] = [str(v.email), str(v.seen), v.workspaces.map(asGoing), v];
  // As with an approval: what is missing here would be missing from what the person decides on.
  if (plan !== undefined && plan !== 'trial' && plan !== 'plan') return undefined;
  return email && seen && workspaces.every((w) => w !== undefined) ? { email, seen, workspaces: workspaces as Going[], signedInRecently: v.signedInRecently, ...(plan ? { plan } : {}) } : undefined;
};
const asCopy: Check<Copy> = (v) => {
  if (!isObject(v) || !Array.isArray(v.parts)) return undefined;
  const [fileCount, sizeBytes] = [count(v.fileCount), count(v.sizeBytes)];
  const parts = v.parts.map((part) => {
    if (!isObject(part)) return undefined;
    const [fileName, files, bytes, url] = [str(part.fileName), count(part.fileCount), count(part.sizeBytes), str(part.url)];
    return fileName && files !== undefined && bytes !== undefined && url && isFileAddress(url) ? { fileName, fileCount: files, sizeBytes: bytes, url } : undefined;
  });
  return fileCount !== undefined && sizeBytes !== undefined && parts.length && parts.every((part) => part !== undefined) ? { fileCount, sizeBytes, parts: parts as Copy['parts'] } : undefined;
};
const asFinished: Check<boolean> = (v) => (isObject(v) && typeof v.finished === 'boolean' ? v.finished : undefined);
/** `deleted` when the person said yes before and it has just been finished. */
const asApprovalOrDone: Check<Approval | 'deleted'> = (v) => (isObject(v) && v.deleted === true ? 'deleted' : asApproval(v));
const asDeleted: Check<boolean> = (v) => (isObject(v) && typeof v.deleted === 'boolean' ? v.deleted : undefined);
const asAddress: Check<string> = (v) => (isObject(v) ? str(v.url) : undefined);
const asMethods: Check<Method[]> = (v) =>
  Array.isArray(v) ? v.flatMap((m) => (isObject(m) && isMethod(m.providerId) && str(m.id) ? [{ id: m.id as string, provider: m.providerId }] : [])) : undefined;
const asNewAgent: Check<NewAgent> = (v) => {
  if (!isObject(v)) return undefined;
  const [agentId, name, mcpUrl, key] = [str(v.agentId), str(v.name), str(v.mcpUrl), str(v.key)];
  return agentId && name && mcpUrl && key ? { agentId, name, mcpUrl, key } : undefined;
};
const asAgent: Check<Agent> = (v) => {
  if (!isObject(v)) return undefined;
  const [agentId, name, createdAt, lastSeenAt, revokedAt] = [str(v.agentId), str(v.name), str(v.createdAt), when(v.lastSeenAt), when(v.revokedAt)];
  return agentId && name && createdAt && lastSeenAt !== undefined && revokedAt !== undefined ? { agentId, name, createdAt, lastSeenAt, revokedAt, connectedBy: v.connectedBy === 'sign_in' ? 'sign_in' : 'key' } : undefined;
};
const asAgents: Check<Agent[]> = (v) => {
  const list = Array.isArray(v) ? v : isObject(v) && Array.isArray(v.agents) ? v.agents : undefined;
  if (!list) return undefined;
  const agents = list.map(asAgent);
  return agents.every((a) => a !== undefined) ? (agents as Agent[]) : undefined;
};
const asActivity: Check<Activity> = (v) => {
  if (!isObject(v)) return undefined;
  const [characterCount, referenceCount, lastSavedAt] = [count(v.characterCount), count(v.referenceCount), when(v.lastSavedAt)];
  return characterCount !== undefined && referenceCount !== undefined && lastSavedAt !== undefined ? { characterCount, referenceCount, lastSavedAt } : undefined;
};
const asDone: Check<true> = () => true;

export function accountApi(fetcher: Fetcher) {
  async function call<T>(method: 'GET' | 'POST', path: string, body: Record<string, string | boolean> | undefined, check: Check<T>): Promise<T> {
    let response: Response;
    try {
      response = await fetcher(path, {
        method,
        credentials: 'same-origin',
        cache: 'no-store',
        headers: body ? { 'content-type': 'application/json', accept: 'application/json' } : { accept: 'application/json' },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch {
      throw new AccountError('unreachable', failureText('unreachable'));
    }
    let data: unknown;
    try {
      data = await response.json();
    } catch {
      data = undefined;
    }
    if (response.ok) {
      // Accept the plain shape, or the backend's { ok: true, result } envelope around it.
      const inner = isObject(data) && data.ok === true && 'result' in data ? data.result : data;
      const value = check(inner);
      if (value === undefined) throw new AccountError('unreachable', failureText('unreachable'));
      return value;
    }
    const error = isObject(data) && isObject(data.error) ? data.error : undefined;
    const code = error ? (str(error.code) ?? '') : '';
    const detail = error ? (str(error.message) ?? '') : '';
    const fail = (kind: FailureKind) => new AccountError(kind, failureText(kind, detail, Number(response.headers.get('retry-after')) || undefined));
    /** Which field the backend did not accept, if it was one of them. */
    const about = (field: string) => error !== undefined && Array.isArray(error.issues) && error.issues.some((issue) => isObject(issue) && issue.path === field);
    if (response.status === 429) throw fail('busy');
    if (code === 'removal_not_logged') throw fail('unfinished');
    if (response.status >= 500 || !error) throw fail('unreachable');
    if (code === 'invalid_setup_code') throw fail('bad-code');
    if (code === 'wrong_password') throw fail('wrong-password');
    if (code === 'password_refused') throw fail('weak-password');
    if (code === 'other_address_known') throw fail('other-address');
    if (code === 'already_set_up' || code === 'not_set_up') throw fail('set-up');
    if (about('email')) throw fail('bad-email');
    if (response.status === 401) throw fail('signed-out');
    if (code === 'agent_request_expired') throw fail('expired');
    if (code === 'workspaces_changed') throw fail('changed');
    if (code === 'approval_ended') throw fail('ended');
    if (code === 'approval_changed') throw fail('outdated');
    if (code === 'closing_changed') throw fail('moved');
    if (code === 'terms_changed') throw fail('newer-terms');
    if (code === 'sign_in_again') throw fail('again');
    if (code === 'account_blocked') throw fail('blocked');
    if (code === 'account_closing') throw fail('closing');
    if (code === 'not_found' && (path.startsWith('/v1/account/closing') || path === '/v1/account/export')) throw fail('gone');
    throw fail('rejected');
  }
  const query = (workspaceId: string) => `?workspaceId=${encodeURIComponent(workspaceId)}`;
  return {
    /** Makes the owner's account and signs in. Codes and passwords travel in the body, never in the address. Answers the page to go to. */
    setup: (account: { setupCode: string; email: string; password: string }, agentRequest = '') => call('POST', '/v1/account/setup', { ...account, ...(agentRequest ? { agentRequest } : {}) }, asAddress),
    /** Sets a new password for the owner. It signs nobody in. */
    resetPassword: (setupCode: string, password: string) => call('POST', '/v1/account/password', { setupCode, password }, asDone),
    signIn: (email: string, password: string, agentRequest = '') => call('POST', '/api/auth/sign-in/email', { email, password, ...(agentRequest ? { agentRequest } : {}) }, asAddress),
    changePassword: (currentPassword: string, newPassword: string) => call('POST', '/api/auth/change-password', { currentPassword, newPassword }, asDone),
    /** Who is signed in. Being signed out is an answer here, not a failure. */
    session: () =>
      call('GET', '/v1/account/session', undefined, asSession).catch((error: unknown) => {
        if (error instanceof AccountError && error.kind === 'signed-out') return { signedIn: false, workspaces: [], signInWith: [], firstTime: false, email: null, agentAddress: null } satisfies Session;
        throw error;
      }),
    /** Somebody who is here already agreed to the Terms, and is at least 18. */
    agree: (termsVersion: string) => call('POST', '/v1/account/agreement', { agreedTo: termsVersion }, asDone),
    /** Both answer the provider's own address, where the browser goes next. */
    startSignIn: (provider: Provider, agentRequest = '', approval = '', board: { library?: string; project?: string } = {}, agreedTo = '') => call('POST', '/api/auth/sign-in/social', { provider, ...(agentRequest ? { agentRequest } : approval ? { approval } : board), ...(agreedTo ? { agreedTo } : {}) }, asAddress),
    /** Signing in once more to close the account. It comes back to that page. */
    signInToClose: (provider: Provider) => call('POST', '/api/auth/sign-in/social', { provider, closing: true }, asAddress),
    startConnect: (provider: Provider) => call('POST', '/api/auth/link-social', { provider }, asAddress),
    /** What an agent asks for, and the answer. `agentRequest` is the page's own signed query, sent back as it came. */
    agentRequest: (agentRequest: string) => call('POST', '/v1/account/agent-request', { agentRequest }, asAgentRequest),
    answerAgent: (agentRequest: string, answer: { allow: false } | ({ allow: true; access: Access } & ({ workspaceId: string } | { firstWorkspace: true }))) => call('POST', '/v1/account/agent-request/answer', { agentRequest, ...answer }, asAddress),
    /** What an agent asks to delete, and the person's press. Answers whether it was deleted. */
    approval: (approval: string) => call('POST', '/v1/account/approval', { approval }, asApprovalOrDone),
    answerApproval: (approval: string, answer: { delete: false } | { delete: true; seen: string }) => call('POST', '/v1/account/approval/answer', { approval, ...answer }, asDeleted),
    /** What would go, by name: one workspace, or everything. Then the press; it answers whether all of it is deleted already. */
    closing: (workspaceId?: string) => call('POST', '/v1/account/closing', workspaceId === undefined ? {} : { workspaceId }, asClosing),
    close: (seen: string, workspaceId?: string) => call('POST', '/v1/account/closing/answer', { seen, ...(workspaceId === undefined ? {} : { workspaceId }) }, asFinished),
    /** Addresses for a copy of a workspace. Each works once. */
    copyOf: (workspaceId: string) => call('POST', '/v1/account/export', { workspaceId }, asCopy),
    methods: () => call('GET', '/api/auth/list-accounts', undefined, asMethods),
    disconnect: (id: string) => call('POST', '/api/auth/unlink-account', { accountId: id }, asDone),
    signOut: () => call('POST', '/v1/account/sign-out', {}, asDone),
    createWorkspace: (name: string) => call('POST', '/v1/workspaces', { name }, asWorkspace),
    createAgent: (workspaceId: string, name: string) => call('POST', '/v1/agents', { workspaceId, name }, asNewAgent),
    agents: (workspaceId: string) => call('GET', `/v1/agents${query(workspaceId)}`, undefined, asAgents),
    revoke: (agentId: string) => call('POST', '/v1/agents/revoke', { agentId }, asDone),
    activity: (workspaceId: string) => call('GET', `/v1/workspaces/activity${query(workspaceId)}`, undefined, asActivity),
  };
}
export type AccountApi = ReturnType<typeof accountApi>;

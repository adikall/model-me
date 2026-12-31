import * as z from 'zod';
import { NO_ADDRESS } from '../auth/admission.ts';
import { isLongEnough, isShortEnough, PASSWORD_MAX, PASSWORD_MIN } from '../auth/password-policy.ts';
import { ULID_PATTERN } from '../ids.ts';

/**
 * The account API: what the owner's browser calls. These shapes are published in the
 * contract and in docs/frontend-contract.md; the routes parse requests and build responses
 * with exactly these schemas.
 */
export const workspaceId = z.string().regex(new RegExp(`^wsp_${ULID_PATTERN}$`));
export const projectId = z.string().regex(new RegExp(`^prj_${ULID_PATTERN}$`));
export const agentId = z.string().regex(new RegExp(`^agt_${ULID_PATTERN}$`));
const name = z.string().trim().min(1).max(80);
const timestamp = z.string().describe('ISO 8601, UTC.');
export const scope = z.enum(['library:read', 'library:write']);
export const ALL_SCOPES = ['library:read', 'library:write'] as const;

export const workspace = z.strictObject({ workspaceId, name });
const session = z.strictObject({
  signedIn: z.boolean(),
  workspaces: z.array(workspace).describe('The owner’s workspaces, oldest first. Empty when signed out.'),
});
export const provider = z.enum(['google', 'github']);
/** The ways into an installation, in the order a page shows them. */
export const signInMethod = z.enum(['google', 'github', 'password']);
export type SignInMethod = z.output<typeof signInMethod>;

/** The signed query the page was opened with. Changing any of it makes it worthless. */
const agentRequest = z.string().min(1).max(8_192);
const setupCode = z.string().min(1).max(64).describe('From the terminal: valid 15 minutes, once.');
/** A password somebody chooses. Its length is counted in characters, as they see it. */
const newPassword = z
  .string()
  .refine(isLongEnough, { error: `At least ${PASSWORD_MIN} characters.` })
  .refine(isShortEnough, { error: `At most ${PASSWORD_MAX} characters.` })
  .describe(`${PASSWORD_MIN} to ${PASSWORD_MAX} characters, any of them. A common password, or the email address itself, is password_refused.`);
/** A password somebody has. Whatever they send is wrong or right, never malformed. */
const password = z.string().max(1_024);

/** What the link of library_remove carries. It opens nothing by itself. */
const approval = z.string().regex(/^[0-9a-f]{32}$/).describe('The approval in the address of the page.');

export const ACCOUNT_ROUTES = {
  setup: {
    method: 'POST',
    path: '/v1/account/setup',
    session: 'none',
    summary: 'Make the owner’s account with a code from the terminal, and sign in. Once: already_set_up when there is one. There only when signInWith has password, like the three other routes for passwords.',
    request: z.strictObject({
      setupCode,
      email: z.string().trim().toLowerCase().pipe(z.email().max(254).refine((email) => email !== NO_ADDRESS, { error: 'Not an address of yours.' })),
      password: newPassword,
      agentRequest: agentRequest.optional().describe('When an agent sent the person here: the query of the page, without its question mark. One that has expired is dropped.'),
    }),
    response: session.extend({ signedIn: z.literal(true), url: z.string().describe('Where the person goes now: /library, which leads on to /start when there is none yet, or /connect with the agent’s request.') }),
  },
  resetPassword: {
    method: 'POST',
    path: '/v1/account/password',
    session: 'none',
    summary: 'Set a new password for the owner with a code from the terminal. Ends every browser session and signs nobody in; agents stay connected. not_set_up while there is no account.',
    request: z.strictObject({ setupCode, password: newPassword }),
    response: z.strictObject({ passwordSet: z.literal(true) }),
  },
  session: {
    method: 'GET',
    path: '/v1/account/session',
    session: 'optional',
    summary: 'Whether this browser is signed in, the ways to sign in here, and, when signed in, the owner’s workspaces and address. Always 200.',
    request: z.strictObject({}),
    response: session.extend({
      signInWith: z.array(signInMethod).min(1).describe('What is on here, in this order: google, github, password. Without google and github it is password.'),
      firstTime: z.boolean().describe('True while password is on and nobody has one yet: the page then makes the owner’s account.'),
      email: z.string().optional().describe('Only when signed in: the account’s own address.'),
      signUp: z
        .strictObject({ termsVersion: z.string(), termsUrl: z.string(), privacyUrl: z.string() })
        .optional()
        .describe('Absent while sign-up is by invitation. Otherwise anybody may make an account with Google or GitHub: show both links and a box that is not ticked beforehand, “I agree to the Terms and am at least 18”, and send termsVersion as agreedTo only when the person ticked it.'),
      askTerms: z
        .strictObject({ termsVersion: z.string(), termsUrl: z.string(), privacyUrl: z.string() })
        .optional()
        .describe('Only when signed in, and only for somebody whose account is older than the agreement, where the operator asks them (ASK_TERMS). Show the same box and both links, and send agree. It holds nothing up: everything goes on without an answer. Absent once they agreed.'),
      supportEmail: z.string().optional().describe('Where somebody writes who cannot get into their account, when the operator gave an address.'),
      accountPage: z.literal(true).optional().describe('Only where the operator switched on the account page (ACCOUNT_PAGE). When it is absent, closing, close and exportWorkspace are 404, and signIn does not take closing: show no link to /account.'),
      planPage: z.literal(true).optional().describe('Only in the Cloud edition: the page /plan has something to show. When it is absent, show no link to it.'),
      agentAddress: z.string().nullable().optional().describe('Only when signed in: the address to give an agent, which then signs in through the browser. Null where agents connect with a key only, which is at an address without https outside this computer.'),
    }),
  },
  agree: {
    method: 'POST',
    path: '/v1/account/agreement',
    session: 'required',
    summary: 'Keep that somebody who has an account already agrees to the Terms and is at least 18, with the version and the time. Only where the operator asks (ASK_TERMS), and not_found elsewhere. The first answer stands. terms_changed when the version is not the one in force: load the session again.',
    request: z.strictObject({ agreedTo: z.string().max(40).describe('askTerms.termsVersion, once the person has ticked the box.') }),
    response: z.strictObject({ agreed: z.literal(true) }),
  },
  signOut: {
    method: 'POST',
    path: '/v1/account/sign-out',
    session: 'optional',
    summary: 'End the session and clear the cookie. Succeeds when already signed out. If the session could not be ended it answers service_unavailable and keeps the cookie: send it again.',
    request: z.strictObject({}),
    response: z.strictObject({ signedIn: z.literal(false) }),
  },
  createWorkspace: {
    method: 'POST',
    path: '/v1/workspaces',
    session: 'required',
    summary: 'Create a workspace: one private library.',
    request: z.strictObject({ name }),
    response: workspace,
  },
  createAgent: {
    method: 'POST',
    path: '/v1/agents',
    session: 'required',
    summary: 'Create an agent with a key, for one that cannot open a browser. `key` is returned this one time only and cannot be shown again.',
    request: z.strictObject({
      workspaceId,
      name,
      scopes: z
        .array(scope)
        .min(1)
        .max(2)
        .refine((scopes) => !scopes.includes('library:write') || scopes.includes('library:read'), 'library:write needs library:read as well.')
        .optional()
        .describe('Defaults to both scopes. library:read alone makes a read-only agent. library:write needs library:read: an agent that cannot search cannot follow the instructions for saving.'),
    }),
    response: z.strictObject({
      agentId,
      name,
      scopes: z.array(scope),
      mcpUrl: z.string().describe('The MCP endpoint the agent connects to, sending the key as a bearer token.'),
      key: z.string().describe('The agent key. Shown once; only its hash is stored.'),
    }),
  },
  listAgents: {
    method: 'GET',
    path: '/v1/agents',
    session: 'required',
    summary: 'The agents of one workspace, oldest first. Never returns a key.',
    request: z.strictObject({ workspaceId }),
    response: z.strictObject({
      agents: z.array(
        z.strictObject({
          agentId,
          name,
          scopes: z.array(scope),
          createdAt: timestamp,
          lastSeenAt: timestamp.nullable().describe('Last authenticated request, to the minute. Null if never used.'),
          revokedAt: timestamp.nullable(),
          connectedBy: z.enum(['key', 'sign_in']).describe('Whether it has a key or was allowed by signing in.'),
        }),
      ),
    }),
  },
  revokeAgent: {
    method: 'POST',
    path: '/v1/agents/revoke',
    session: 'required',
    summary: 'Disconnect an agent, whether it has a key or signed in. It ends at its next request and cannot be turned on again. Twice is not an error.',
    request: z.strictObject({ agentId }),
    response: z.strictObject({ agentId, revokedAt: timestamp }),
  },
  activity: {
    method: 'GET',
    path: '/v1/workspaces/activity',
    session: 'required',
    summary: 'Counts for one workspace.',
    request: z.strictObject({ workspaceId }),
    response: z.strictObject({
      characterCount: z.number().int().min(0),
      referenceCount: z.number().int().min(0),
      lastSavedAt: timestamp.nullable().describe('When the newest reference was saved, or null.'),
    }),
  },
} as const;

const redirect = z.strictObject({ url: z.string().describe('The provider’s page. Send the browser there.'), redirect: z.literal(true) });

/**
 * Signing in, and the methods of an account. The paths are the session library's own and the
 * shapes are theirs cut down to what a page needs. A route is there only when its way in is on;
 * every other path under /api/auth is 404, the library's open sign-up among them.
 */
export const SIGN_IN_ROUTES = {
  passwordSignIn: {
    method: 'POST',
    path: '/api/auth/sign-in/email',
    session: 'none',
    summary: 'Sign in with the email address and the password. A wrong address and a wrong password are both wrong_password.',
    request: z.strictObject({
      email: z.string().trim().toLowerCase().min(1).max(254),
      password,
      agentRequest: agentRequest.optional().describe('When an agent sent the person here: the query of the page, without its question mark.'),
    }),
    response: z.strictObject({ url: z.string().describe('Where the person goes now: /library, which leads on to /start when there is none yet, or /connect with the agent’s request.') }),
  },
  changePassword: {
    method: 'POST',
    path: '/api/auth/change-password',
    session: 'required',
    summary: 'Change the password. Asks for the current one (wrong_password) and ends every other browser session. Agents stay connected.',
    request: z.strictObject({ currentPassword: password, newPassword }),
    response: z.strictObject({ status: z.literal(true) }),
  },
  signIn: {
    method: 'POST',
    path: '/api/auth/sign-in/social',
    session: 'none',
    summary: 'Start signing in. The provider sends the browser back to /library, with the library and project named here, or to /login with ?error=<code>.',
    request: z.strictObject({
      provider,
      agentRequest: agentRequest.optional().describe('When an agent sent the person here: the query of the page, without its question mark. The person then comes back to /connect with it.'),
      approval: approval.optional().describe('When the person was on the way to /approve: they then come back there. Password sign-in does not take it, because the page goes on by itself.'),
      library: workspaceId.optional().describe('With project or alone: which board the person was on the way to, such as from the url an agent gave them. They come back to it, or after a refusal to /login with the same two. agentRequest and approval go first.'),
      project: projectId.optional().describe('The project of that board. Whether there is one with this id is not said here: the page shows what it shows for any such address.'),
      agreedTo: z.string().max(40).optional().describe('signUp.termsVersion, only when the person ticked “I agree to the Terms and am at least 18”, with both links beside it. While sign-up is open no account is made without it: the person then comes back with terms_not_agreed.'),
      closing: z.literal(true).optional().describe('Only where the session answer has accountPage. From /account, to sign in again before closing the account: the person then comes back there, to /account?close=account, or to /account?error=<code>.'),
    }),
    response: redirect,
  },
  connectMethod: {
    method: 'POST',
    path: '/api/auth/link-social',
    session: 'required',
    summary: 'Start connecting a second method to the signed-in account. The provider sends the browser back to /start, with ?error=<code> if it did not work.',
    request: z.strictObject({ provider }),
    response: redirect,
  },
  listMethods: {
    method: 'GET',
    path: '/api/auth/list-accounts',
    session: 'required',
    summary: 'The methods connected to the signed-in account.',
    request: z.strictObject({}),
    response: z.array(z.strictObject({ id: z.string().describe('What disconnecting takes as accountId.'), providerId: signInMethod })),
  },
  disconnectMethod: {
    method: 'POST',
    path: '/api/auth/unlink-account',
    session: 'required',
    summary: 'Disconnect one method. One that opens this account here must remain, otherwise last_sign_in_method.',
    request: z.strictObject({ accountId: z.string().min(1).max(64) }),
    response: z.strictObject({ status: z.literal(true) }),
  },
} as const;

/** What an agent that signs in may be allowed to do. */
export const access = z.enum(['read', 'read_and_save']);

/** The page that asks whether an agent may use a library. There only where agents can connect by signing in. */
export const AGENT_REQUEST_ROUTES = {
  agentRequest: {
    method: 'POST',
    path: '/v1/account/agent-request',
    session: 'required',
    summary: 'Who is asking, for what, and which workspaces could be chosen. Asked by /connect with the signed query it was opened with.',
    request: z.strictObject({ agentRequest }),
    response: z.strictObject({
      name: z.string().describe('What the agent calls itself. Any program can call itself anything: show it as text, beside returnsTo.'),
      identifiedBy: z.string().nullable().describe('The host of the address the agent identified itself with, or null for one that only registered.'),
      returnsTo: z
        .strictObject({ kind: z.enum(['web', 'computer', 'app']), name: z.string().nullable() })
        .describe('Where the answer goes: a website (name is its host), this computer (name is null) or an app (name is its own address scheme).'),
      access: access.describe('The most it asks for. read_and_save can be allowed as read.'),
      email: z.string().describe('As whom the person is signed in.'),
      workspaces: z.array(workspace).describe('Oldest first. With none, firstWorkspace makes the first one, called My characters.'),
    }),
  },
  answerAgent: {
    method: 'POST',
    path: '/v1/account/agent-request/answer',
    session: 'required',
    summary: 'Allow or cancel. Allowing makes the agent in that workspace, or finds the one it already had there. It always says which: workspaceId, or firstWorkspace. Send the browser to url.',
    request: z.strictObject({
      agentRequest,
      allow: z.boolean(),
      workspaceId: workspaceId.optional().describe('The workspace that was shown or chosen.'),
      firstWorkspace: z.literal(true).optional().describe('Instead of workspaceId, when there was none to show: make the first one. If there is one by now, nothing is allowed and the answer is workspaces_changed.'),
      access: access.optional().describe('Defaults to what the agent asks for.'),
    }).refine((answer) => !answer.allow || (answer.workspaceId === undefined) !== (answer.firstWorkspace === undefined), { path: ['workspaceId'], error: 'Allowing needs either workspaceId or firstWorkspace.' }),
    response: z.strictObject({ url: z.string().describe('The agent’s own address, or a page of this site.') }),
  },
} as const;

const names = z.array(z.string());
/** So many names are shown of what goes. Nobody reads more, and the count says how many there are. */
export const NAMES_SHOWN = 200;
/** How long after signing in somebody may close their account. */
export const FRESH_MINUTES = 10;
/** The page a person deletes on, after an agent asked with library_remove. There wherever agents are, also those with a key. */
export const APPROVAL_ROUTES = {
  approval: {
    method: 'POST',
    path: '/v1/account/approval',
    session: 'required',
    summary: 'What an agent asks to delete, by name, for /approve. Changes nothing. approval_ended for a link that was answered, ran out, was never given out or is for somebody else, all alike; approval_changed when something in it changed since. Opened again after a yes that ended with removal_not_logged, it answers that error until the deletion is finished, and then { deleted: true }.',
    request: z.strictObject({ approval }),
    response: z.union([
      z.strictObject({
        agent: z.string().describe('What the agent is called. Show it, and every other name here, as text.'),
        workspace: z.string(),
        email: z.string().describe('As whom the person is signed in.'),
        characters: names,
        scenes: names,
        files: z.array(z.strictObject({ description: z.string(), fileName: z.string().nullable(), mediaType: z.enum(['image', 'video', 'audio']) })),
        filesThatLoseThem: z.number().int().min(0).nullable().describe('Files that stay in the library and lose only those characters or scenes. Null when only files go.'),
        scenesWithoutAnchor: names.describe('Scenes that lose the picture they follow.'),
        charactersWithoutTrustedFile: names.describe('Characters that lose their last trusted file.'),
        seen: z.string().describe('Stands for exactly what this answer shows. Send it back with a yes.'),
      }),
      z.strictObject({ deleted: z.literal(true).describe('The person said yes before, and it has just been finished.') }),
    ]),
  },
  answerApproval: {
    method: 'POST',
    path: '/v1/account/approval/answer',
    session: 'required',
    summary: 'The person’s press. With delete true everything that was shown is deleted from the library for good, in one step, or nothing: approval_changed when it is not what was shown any more. With false everything stays. Either ends the link; the agent learns it from the same library_remove call.',
    request: z.strictObject({ approval, delete: z.boolean(), seen: z.string().max(64).optional() }).refine((answer) => !answer.delete || answer.seen !== undefined, { path: ['seen'], error: 'Deleting needs what was shown.' }),
    response: z.strictObject({ deleted: z.boolean() }),
  },
} as const;

const going = names.describe(`By name, oldest first, and at most ${NAMES_SHOWN}. The count beside it is of all.`);
const count = z.number().int().min(0);
/** The account page: a copy of a workspace, deleting one, and closing the account. Only for a person in a browser: an agent’s key or token opens none of it. */
export const CLOSING_ROUTES = {
  exportWorkspace: {
    method: 'POST',
    path: '/v1/account/export',
    session: 'required',
    summary: 'Addresses for a copy of one workspace, the same as library_export gives an agent. Changes nothing. Each part comes once, and has to be begun within ten minutes; asking again gives new addresses and ends the old ones.',
    request: z.strictObject({ workspaceId }),
    response: z.strictObject({
      fileCount: count,
      sizeBytes: count,
      parts: z.array(z.strictObject({ fileName: z.string(), fileCount: count, sizeBytes: count, url: z.string().describe('Open it as a link. Never store or show it.') })),
      expiresAt: timestamp,
    }),
  },
  closing: {
    method: 'POST',
    path: '/v1/account/closing',
    session: 'required',
    summary: 'What would go for good: one workspace, or without workspaceId the whole account. Names of workspaces and agents, up to 200 names each of the characters, scenes and projects of a workspace, and its files as a number and a size. Changes nothing. not_found for a workspace that is not this person’s or is gone already.',
    request: z.strictObject({ workspaceId: workspaceId.optional() }),
    response: z.strictObject({
      email: z.string().describe('As whom the person is signed in.'),
      workspaces: z.array(z.strictObject({
        workspaceId,
        name: z.string(),
        characters: going,
        characterCount: count,
        scenes: going,
        sceneCount: count,
        projects: going,
        projectCount: count,
        fileCount: count,
        sizeBytes: count,
        agents: names.describe('The agents connected to it. They lose access.'),
      })),
      plan: z.enum(['trial', 'plan']).optional().describe('Only without workspaceId, and only where the person has a trial or a plan: it ends at once with the account. Say so before the press, and that no part of what was paid is given back unless the law requires it.'),
      signedInRecently: z.boolean().describe(`Whether this browser signed in within the last ${FRESH_MINUTES} minutes. Closing an account needs that; deleting one workspace does not.`),
      seen: z.string().describe('Stands for exactly what this answer is about: this person, this workspace or the whole account, and everything in it as it is now. Send it back with the press, for the same target; it is worth nothing for another.'),
    }),
  },
  close: {
    method: 'POST',
    path: '/v1/account/closing/answer',
    session: 'required',
    summary:
      'The person’s press. Everything that was shown is out of reach from this answer on and cannot be brought back, or nothing happened: closing_changed when it is not what was shown any more, sign_in_again when an account is to be closed and the last sign-in is too long ago. ' +
      'Twice is not an error. With the account, this browser is signed out.',
    request: z.strictObject({ workspaceId: workspaceId.optional(), seen: z.string().max(64) }),
    response: z.strictObject({ finished: z.boolean().describe('True only when nothing of it is left, no stored file either. False while some of it is still being deleted, for example because the storage refused a file: that goes on by itself.') }),
  },
} as const;

/** Why /connect cannot ask, as `error` in its address. A fixed list. */
export const AGENT_REQUEST_ERRORS = {
  unknown_agent: 'The agent did not identify itself in a way that could be checked, or its registration is gone.',
  invalid_request: 'The agent’s request is incomplete or not allowed here, for example a return address it did not register.',
  too_many_tries: 'Too many tries from this client address.',
  unavailable: 'The service could not finish. Trying again later may work.',
} as const;
export type AgentRequestError = keyof typeof AGENT_REQUEST_ERRORS;

/** Why a person comes back from a provider without the result, as `error` in the address. A fixed list. */
export const SIGN_IN_ERRORS = {
  not_invited: 'The address is not invited here.',
  cancelled: 'The person cancelled at the provider.',
  not_verified: 'The sign-in took too long, was already used, began in another browser, or the provider could not confirm it.',
  email_not_verified: 'The provider account has no verified address.',
  method_in_use: 'This provider account already belongs to another account here.',
  terms_not_agreed: 'Sign-up is open and there is no account for this address, and none was made: the person did not agree to the current Terms before.',
  account_blocked: 'The operator shut this account out. The page says whom to write to.',
  account_closing: 'This account is being closed.',
  too_many_tries: 'Too many tries from this client address.',
  unavailable: 'The service could not finish. Trying again later may work.',
} as const;
export type SignInError = keyof typeof SIGN_IN_ERRORS;

export type AccountRouteName = keyof typeof ACCOUNT_ROUTES;

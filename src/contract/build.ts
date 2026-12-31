import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { BOARD_ROUTES } from '../account/board-schemas.ts';
import { UPLOAD_ROUTES } from '../account/picture-schemas.ts';
import { ACCOUNT_ROUTES, AGENT_REQUEST_ERRORS, AGENT_REQUEST_ROUTES, APPROVAL_ROUTES, CLOSING_ROUTES, SIGN_IN_ERRORS, SIGN_IN_ROUTES } from '../account/schemas.ts';
import { BILLING_ROUTES } from '../billing/schemas.ts';
import { MCP_PROTOCOL_VERSIONS } from '../http/mcp.ts';
import { ERROR_CATALOG } from '../ops/errors.ts';
import type { OperationRegistry } from '../ops/registry.ts';
import { OPERATION_NAME_MAX_LENGTH, OPERATION_NAME_PATTERN } from '../ops/registry.ts';
import { inputJsonSchema, outputJsonSchema } from '../ops/schema.ts';
import type { JsonSchema } from '../ops/schema.ts';
import { CONTRACT_VERSION } from '../version.ts';
import { examplesFor, SCENARIOS } from './examples.ts';
import type { ContractExample, ContractScenario } from './examples.ts';
import { PLANNED_ERRORS, PLANNED_OPERATIONS } from './planned.ts';

export type { ContractExample, ContractScenario } from './examples.ts';

export const CONTRACT_PATH = fileURLToPath(new URL('../../contract/model-me.contract.json', import.meta.url));

interface ContractOperationBase {
  name: string;
  summary: string;
  access: { kind: 'public' } | { kind: 'scope'; scope: string };
  mutation: boolean;
  inputSchema: JsonSchema;
  outputSchema: JsonSchema;
  examples: ContractExample[];
}

export type ContractOperation =
  | (ContractOperationBase & { status: 'implemented'; transports: ['rest', 'mcp'] })
  | (ContractOperationBase & { status: 'planned'; capability: string; owner: string });

export interface Contract {
  $comment: string;
  contract: 'model-me-core';
  contractVersion: string;
  statusLegend: { implemented: string; planned: string };
  transports: {
    rest: { invoke: string; contentType: string; authentication: string; operationName: string; contract: string; liveness: string; readiness: string; requestId: string; browsers: string };
    files: Record<string, string>;
    mcp: { endpoint: string; transport: string; stateless: true; authentication: string; signIn: string; protocolVersions: string[]; negotiation: string; browsers: string; tools: string; success: string; failure: string };
  };
  account: {
    summary: string;
    rules: Record<string, string>;
    /** The fixed codes a person may come back from a provider with, as ?error=. */
    signInErrors: Record<string, string>;
    /** The fixed codes /connect may be opened with, as ?error=. */
    agentRequestErrors: Record<string, string>;
    routes: { name: string; method: string; path: string; session: string; summary: string; requestSchema: JsonSchema; responseSchema: JsonSchema }[];
  };
  envelope: { success: JsonSchema; failure: JsonSchema };
  errors: { code: string; status: 'implemented' | 'planned'; httpStatus: number; retryable: boolean; message: string }[];
  retry: Record<string, string>;
  conventions: Record<string, string>;
  operations: ContractOperation[];
  scenarios: ContractScenario[];
}

const requestId = z.string().describe('Echo of X-Request-Id, or a generated id. Quote it when reporting a problem.');

const successEnvelope = z.strictObject({
  ok: z.literal(true),
  operation: z.string(),
  result: z.unknown().describe('Matches the operation’s outputSchema.'),
  requestId,
});

const failureEnvelope = z.strictObject({
  ok: z.literal(false),
  operation: z.string().optional().describe('Absent when the operation name itself was not recognised.'),
  error: z.strictObject({
    code: z.string().describe('One of the codes in `errors`.'),
    message: z.string().describe('Fixed text per code. Safe to show; never contains internal detail.'),
    retryable: z.boolean().describe('True when repeating the identical request later may succeed.'),
    issues: z
      .array(z.strictObject({ path: z.string(), message: z.string() }))
      .optional()
      .describe('With invalid_input, and with some not_found and version_conflict: which input fields it is about. Never echoes submitted values.'),
    retryAfterSeconds: z.number().int().min(1).optional().describe('With rate_limited, when an agent called too often: the seconds to wait. The same as Retry-After.'),
    nextStep: z.string().optional().describe('With retryAfterSeconds: that nothing was done, and what to do now, in a sentence for the agent.'),
  }),
  requestId,
});

/** Builds the contract from the same registry and schemas the transports serve. */
export function buildContract(registry: OperationRegistry): Contract {
  const names = registry.list().map((operation) => operation.name);
  const implemented: ContractOperation[] = registry.list().map((operation) => ({
    name: operation.name,
    status: 'implemented',
    summary: operation.description,
    access: operation.access,
    mutation: operation.effect.kind === 'mutation',
    transports: ['rest', 'mcp'],
    inputSchema: inputJsonSchema(operation.input),
    outputSchema: outputJsonSchema(operation.output),
    examples: examplesFor(operation.name, names),
  }));

  const planned: ContractOperation[] = PLANNED_OPERATIONS.map((operation) => ({
    name: operation.name,
    status: 'planned',
    capability: operation.capability,
    owner: operation.owner,
    summary: operation.summary,
    access: { kind: 'scope', scope: operation.scope },
    mutation: operation.mutation,
    inputSchema: inputJsonSchema(operation.input),
    outputSchema: outputJsonSchema(operation.output),
    examples: examplesFor(operation.name, names),
  }));

  return {
    $comment: 'GENERATED by `npm run contract:generate` from src/. Do not edit by hand.',
    contract: 'model-me-core',
    contractVersion: CONTRACT_VERSION,
    statusLegend: {
      implemented:
        'Callable now over REST and MCP. Examples marked reproducible are replayed against the running service in tests; the others use illustrative ids and are checked against the schemas.',
      planned:
        'Not callable: the service answers unknown_operation. Schemas and examples describe intended behaviour, are ' +
        'checked for internal consistency only, and may change until implemented.',
    },
    transports: {
      rest: {
        invoke: 'POST /v1/ops/{operation}',
        contentType: 'application/json',
        authentication: 'Authorization: Bearer <agent key>, or the access token of an agent that connected by signing in. service_status needs none. A 401 or 403 carries WWW-Authenticate, as described under mcp.',
        operationName: `${OPERATION_NAME_PATTERN.source} (at most ${OPERATION_NAME_MAX_LENGTH} characters)`,
        contract: 'GET /v1/contract',
        liveness: 'GET /healthz → 200 {"status":"ok"}',
        readiness: 'GET /readyz → 200 {"status":"ready",…} or 503 {"status":"not_ready",…} with Retry-After',
        requestId: 'Send X-Request-Id (8–64 of A-Z a-z 0-9 . _ -) to correlate; it is echoed in the header and the body.',
        browsers:
          'CORS is answered on /v1/ops/{operation} (POST) and /v1/contract (GET) only, and only for an Origin whose hostname the operator ' +
          'listed in ALLOWED_ORIGINS. The exact Origin is echoed, never a wildcard; credentials (cookies) are never allowed cross-origin. ' +
          'Allowed request headers: Content-Type, X-Request-Id. Readable response headers: X-Request-Id, Retry-After. Any other Origin gets 403 origin_not_allowed. ' +
          'The Authorization header is not allowed cross-origin: agent keys do not belong in a browser.',
      },
      files: {
        summary:
          'The file bridge. Bytes travel only over these routes, never through an operation, and operations never return bytes, paths, keys or a link that works twice. ' +
          'The way for every agent is upload_prepare, download_prepare and library_export: each returns one-time addresses and the commands to run. The file command (model-me-file) does the same for an agent with a key.',
        authentication: 'Authorization: Bearer <agent key>, or an access token. A download by reference id needs library:read. A one-time address needs nothing else, and an upload always goes to one.',
        once:
          'PUT /v1/files/once/{address} with the raw file as the body, from upload_prepare; GET /v1/files/once/{address}, from download_prepare, and from library_export, where it answers one part of the export as application/x-tar with its exact Content-Length. Each address works for one transfer, once, within ten minutes, ' +
          'only as long as its agent is connected, and only for the workspace of that agent. While a file of an upload is arriving, the addresses of its other files keep their ten minutes, so a long line of large files is not refused at its end; a new address for the same file ends the old one. It stands in for the credential of that one transfer. ' +
          'X-Content-SHA256 is optional. A refused file uses the address up, unless it was refused before its first byte (announced as too large). HEAD does not use a download up. ' +
          'Used, too late, disconnected and unknown are all 410 file_address_gone. Never store or show an address.',
        upload:
          'PUT /v1/files/once/{address} with the raw file as the body, one address for each name given to upload_prepare. Headers: Content-Length and, if you like, X-Content-SHA256 (lower-case hex of the body), which is then checked. ' +
          '201 → {"mediaType","format","sizeBytes","width","height","durationMs"}, and reference_save takes the file by the upload id and that name. It cannot be saved until the whole body arrived, ' +
          'its size (and SHA-256) matched and its content was recognised; a failed or interrupted upload leaves nothing behind but the fact that it failed. ' +
          'A refusal made while the body is still being sent (unsupported type, too large, storage failure) is answered at once with its error code: read the response even if the body has not finished sending, and stop sending.',
        download:
          'GET /v1/files/references/{referenceId} → the file, with Content-Type, Content-Length, Accept-Ranges: bytes and X-Content-SHA256. ' +
          'A single Range: bytes=… is honoured with 206; an unsatisfiable one gets 416.',
        formats:
          'PROVISIONAL. JPEG, PNG, WebP, MP4, MOV, WebM, MP3, WAV, M4A, recognised from content, never from a name or a declared type. ' +
          'The media type follows the tracks: an MP4, MOV or WebM with sound and no picture is audio (format m4a for MP4 and MOV, webm for WebM). One without a track list is unsupported_file_type.',
        limit: 'PROVISIONAL. MAX_UPLOAD_BYTES, default 2147483648 (2 GiB) per file.',
        abandoned: 'An upload that is never saved as a reference is removed after UPLOAD_ABANDON_AFTER_SECONDS (default 86400).',
        errors: 'The standard failure envelope: unauthenticated, forbidden, file_address_gone, invalid_request, payload_too_large, unsupported_file_type, checksum_mismatch, not_found, range_not_satisfiable, and service_unavailable (retryable, with Retry-After) when storage or the database fails during an upload or before a download starts. A saved file that storage no longer has is internal: retrying cannot help.',
      },
      mcp: {
        endpoint: '/mcp',
        transport: 'streamable-http',
        stateless: true,
        authentication:
          'Authorization: Bearer <agent key>, or an access token, on every request. Without a valid one every method, tools/list included, is answered 401 with ' +
          'WWW-Authenticate: Bearer. Where agents can connect by signing in, that header names resource_metadata and scope, and an MCP client goes on by itself.',
        signIn:
          'At an address with https, or on this computer. OAuth as the MCP specification of 2026-07-28 describes it: the resource is PUBLIC_URL followed by /mcp and serves its metadata at /.well-known/oauth-protected-resource, ' +
          'also with /mcp after it; the authorization server is this service itself: the issuer is PUBLIC_URL without a path, and its metadata is at /.well-known/oauth-authorization-server there. The addresses in that metadata are the website’s, below /api/auth on the first BROWSER_ORIGINS address. An agent registers or, where Google or GitHub sign-in is on, may identify itself with a client ID metadata document instead: client_id_metadata_document_supported in that metadata says which. ' +
          'Authorization code with PKCE (S256) and refresh tokens; nothing else. Scopes: library:read, library:write, offline_access. An access token lasts eight hours. A refresh token gives a new one and lasts 30 days from its last use; a used one gives the same answer again for 30 minutes, and later it ends the connection. ' +
          'A token not valid here is 401 with error=invalid_token; a permission that was not given is 403 with error=insufficient_scope.',
        protocolVersions: [...MCP_PROTOCOL_VERSIONS.modern, ...MCP_PROTOCOL_VERSIONS.legacy],
        negotiation:
          `${MCP_PROTOCOL_VERSIONS.modern.join(', ')}: per request, through server/discover and the MCP-Protocol-Version header. ` +
          `${MCP_PROTOCOL_VERSIONS.legacy.join(', ')}: through initialize. A version not listed is not served.`,
        browsers: 'Not exposed cross-origin: /mcp answers no CORS preflight and sends no CORS headers.',
        tools: 'One tool per implemented operation, with the same name, inputSchema and outputSchema as listed here.',
        success: 'structuredContent is the operation result (the REST envelope’s `result`); content[0].text is the same JSON.',
        failure: 'isError is true and content[0].text is the JSON failure envelope, identical to the REST body apart from requestId.',
      },
    },
    account: {
      summary:
        'For the owner’s browser, not for agents. Plain JSON over HTTP; not part of the operation registry and not exposed over MCP. ' +
        'A success is 200 with the body in responseSchema; a failure is the standard failure envelope.',
      rules: {
        origin:
          'Same-origin only, the one-time addresses of uploads excepted. A request carrying Origin must match one of BROWSER_ORIGINS exactly (scheme, host and port); a browser request without Origin must send ' +
          'Sec-Fetch-Site: same-origin. No CORS header is ever sent. A website on another origin forwards these paths from its own origin.',
        session:
          'An HttpOnly, host-only cookie; Secure when a browser origin is https. Nothing readable by scripts. SameSite=Lax, because the ' +
          'browser comes back from a provider’s site, and arrives from an agent.',
        signIn:
          'GET /v1/account/session says in signInWith what is on. With password: POST /api/auth/sign-in/email with the address and the password answers the page to go to; a wrong address and a wrong password are the same wrong_password. ' +
          'POST /api/auth/change-password asks for the current password and ends the other sessions. With google or github: POST /api/auth/sign-in/social answers the provider’s address; send the browser there. ' +
          'The provider returns it to /api/auth/callback/<provider> on the first BROWSER_ORIGINS address, and from there it goes to /library signed in, with the library and project that signIn was given, which leads on to /start when there is none yet, or to /login (to /start when ' +
          'connecting a second method) with ?error=<one of signInErrors>. By invitation (SIGN_UP, the default) only addresses on SIGN_IN_EMAILS get in, and whoever has the owner’s password. Where sign-up is open, the session answer has signUp: show both links and an unticked box, and send its termsVersion as agreedTo with signIn once it is ticked; without it no account is made and the person comes back with terms_not_agreed. Somebody who has an account signs in without it. ' +
          'An account that the operator blocked, and one that is being closed, gets no session: account_blocked or account_closing, and supportEmail in the session answer is where to write. The library’s sign-up route is not reachable. Under /api/auth there are otherwise only the addresses an agent uses; everything else is 404.',
        agents:
          'An agent that connects by signing in sends the browser to /connect with a signed query, or to /login with it when nobody is signed in, or to /connect with ?error=<one of agentRequestErrors>. ' +
          'Both pages pass the query on exactly as it came, without its question mark and without an added error: /login as agentRequest of signIn, which ends at /connect again, and /connect as agentRequest of agentRequest and answerAgent. ' +
          'It is good for ten minutes; changed or too old it is 410 agent_request_expired, and the person starts again from the agent. Allowing says which workspace was shown; 409 workspaces_changed means that there was none and there is one now: load the request again and ask again. ' +
          'The website forwards /api/auth to this service, and nothing under /.well-known.',
        approvals:
          'An agent deletes nothing. library_remove answers a link to /approve?approval=<id> on the first BROWSER_ORIGINS address, good for 24 hours, until it is answered or until the agent is disconnected. Only the session of the person who has the workspace opens it; for everybody else, and for an unknown id, it is the same 410 approval_ended. ' +
          'The page asks approval with that id, shows every name as text, and sends the press as answerApproval, with seen from the answer it shows. 409 approval_changed means that nothing was deleted, because it is not what was shown any more. ' +
          'Signed out, the person goes to /login with the same query; /login passes it to signIn as approval, or goes on by itself after a password.',
        pictures:
          'GET /v1/workspaces/{workspaceId}/files/{referenceId}/tiny, /small or /large → image/webp that fits 96, 480 or 1600 pixels each way: upright, sRGB, never enlarged, transparency kept. Private, for a day, with an ETag. ' +
          'They are made once, after the file arrived or when somebody first asks; a request that would wait longer than ten seconds is service_unavailable. A file that has none, such as sound or a video without a still, is not_found. ' +
          'GET …/original → the file as it is, with a single Range honoured, asked for again each time (ETag, 304); ?download=1 sends it as an attachment under the name it has in an export. ' +
          'PUT …/still → 204: one frame of a video that has no picture yet, as image/webp or image/jpeg of at most 4 MB and 1600 pixels each way, from a browser that plays it. For every other file it changes nothing. ' +
          'All need the session of the person who has that workspace; somebody else’s file and one that is not there are the same not_found. No answer may be kept on the way (CDN-Cache-Control: no-store), every refusal is Cache-Control: no-store, and signing out empties the browser’s cache.',
        uploads:
          'prepareUploads answers addresses on this service, not on the website. PUT the file there without credentials; these addresses, and only for the origins in BROWSER_ORIGINS, answer a CORS preflight for PUT with Content-Type. ' +
          'Used, too late, signed out since, and unknown are all 410 file_address_gone: ask for new ones.',
        board:
          'What the page at /library shows and changes. board answers everything of one library with an ETag and Cache-Control: private, no-cache; every other answer is no-store. changeFiles goes by the rules of reference_correct, all files or none; undo by sending back what was there. ' +
          'Deleting takes two steps: fileRemoval changes nothing and says what else would change; show that, and send its seen with removeFiles. None of these calls has a mutationKey: one that is sent again finds other versions, and nothing is done twice. Load the board to see what is there.',
        closing:
          'Only where the session answer has accountPage (ACCOUNT_PAGE, off by default); otherwise these three routes are 404, and /account says that it is not available. What was begun before it was switched off is still finished. ' +
          'A person, never an agent, deletes one of their workspaces or closes the account. closing answers what goes: names, of characters and scenes up to 200 for each workspace, and files as a number and a size. Show names as text, and send the press as close with seen from the answer that is shown, for the same workspace or the account. 409 closing_changed means that nothing was deleted, because it is not what was shown any more. ' +
          'Closing the account needs a sign-in within the last ten minutes: 403 sign_in_again otherwise, and signIn with closing: true comes back to /account?close=account. From the press on nobody gets in, and it cannot be taken back. finished is true only when nothing of it is left, no stored file either; false means that the rest goes on by itself. Nothing new begins in it: a workspace made at that moment is refused with account_closing, and a call of an agent that waited behind the press with workspace_deleted. ' +
          'exportWorkspace gives the person the same copy an agent gets from library_export.',
        plans:
          'Only in the Cloud edition; elsewhere the three routes are 404 and there is no limit on storage. /plan asks plan and shows it. Before the browser is sent to the card, the page itself shows until when cancelling costs nothing, that the card is charged after that, normally within a few hours, the amount, how often, and how to cancel, all from offer, and, where offer.taxAdded, that tax is added where it applies and that Stripe shows the total before anything is confirmed. It sends offer.trialEndsAt back with startPlan. ' +
          'Stripe sends the browser back to /plan?from=stripe; the page then asks plan with refresh=true. If the answer is not fresh, it asks once more after five seconds and until then says neither that there is no plan nor that it has ended. While plan.beingCharged is there, a charge is being taken, and the page says that and not when the one after it is. No card, name or address passes through this service.',
        bodies: 'Every POST sends Content-Type: application/json, with {} when there is nothing to send. GET parameters go in the query string.',
        setup:
          'Only where signInWith has password; elsewhere the two routes are 404. The operator runs the setup command inside the installation (node dist/cli/setup-code.js). It prints a link to /login on the first BROWSER_ORIGINS address with #code=<setup code>, valid 15 minutes and for one use; ' +
          'running it again withdraws the previous one. While firstTime is true in the session answer, POST /v1/account/setup with the code, an email address and a password makes the owner’s account and signs in. Afterwards the code is good only for POST /v1/account/password, which sets a new password, ends every browser session and signs nobody in. There is no default account. ' +
          'The code is looked at first: without a live one the answer is invalid_setup_code, or rate_limited after too many, whatever else was sent. A live one is never held back by a limit, and is used up only by what it was for. ' +
          'other_address_known means that the owner has another address already, or that this one would leave a library behind: send the address known here with the same code.',
        passwords: '15 to 128 characters of any kind, counted composed (NFC), and 15 to 256 UTF-16 units as sent, nothing trimmed and nothing required of them; the email address itself, one repeated character and common passwords are password_refused.',
        limits: 'Wrong setup codes and wrong passwords are limited per client address and overall (a live setup code never is), and other requests to /api/auth per client address; a blocked request gets 429 rate_limited with Retry-After.',
        keys: 'An agent key is returned once by POST /v1/agents and never again. Only its SHA-256 is stored. Revoking takes effect on the key’s next request. scopes with library:write and without library:read are refused as invalid_input.',
        errors: 'unauthenticated (no session), invalid_setup_code, wrong_password, password_refused, already_set_up, not_set_up, other_address_known, last_sign_in_method, account_blocked, account_closing, terms_changed, sign_in_again, closing_changed, rate_limited, invalid_input (with issues), not_found (not this owner’s, or no such file, character, scene or project, with issues), version_conflict (issues names each stale file), name_taken (a project), origin_not_allowed, unsupported_media_type, service_unavailable (retryable; on sign-out it means the session was not ended and the cookie was kept).',
      },
      signInErrors: { ...SIGN_IN_ERRORS },
      agentRequestErrors: { ...AGENT_REQUEST_ERRORS },
      routes: Object.entries({ ...ACCOUNT_ROUTES, ...SIGN_IN_ROUTES, ...AGENT_REQUEST_ROUTES, ...APPROVAL_ROUTES, ...BOARD_ROUTES, ...UPLOAD_ROUTES, ...CLOSING_ROUTES, ...BILLING_ROUTES }).map(([name, route]) => ({
        name,
        method: route.method,
        path: route.path,
        session: route.session,
        summary: route.summary,
        requestSchema: z.toJSONSchema(route.request, { io: 'input' }),
        responseSchema: z.toJSONSchema(route.response),
      })),
    },
    envelope: {
      success: z.toJSONSchema(successEnvelope),
      failure: z.toJSONSchema(failureEnvelope),
    },
    errors: [
      ...Object.entries(ERROR_CATALOG).map(([code, entry]) => ({ code, status: 'implemented' as const, ...entry })),
      ...Object.entries(PLANNED_ERRORS).map(([code, entry]) => ({ code, status: 'planned' as const, ...entry })),
    ],
    retry: {
      rule: 'Retry only when error.retryable is true or the transport itself failed. Use exponential backoff with jitter and honour Retry-After.',
      reads: 'Reads are safe to repeat at any time.',
      mutations:
        'Retry a mutation with the same mutationKey and identical input: the first result is returned with replayed=true and nothing is applied twice. ' +
        'The key is scoped to the calling agent and the operation; the caller is authorized before any stored result is consulted. ' +
        'A call that failed, or that only asked a question back, did not use its key up. library_remove is answered later, by the user: the same call gives the same link while they have not decided, a new one when it ran out, and then removed or declined, without replayed. ' +
        'The first result is kept until something it mentions was removed, or words in it were replaced or taken away. After that the same call answers already_done: it was carried out once, nothing is changed now, and a read says what is there.',
      conflicts:
        'version_conflict is not retryable as sent, and nothing was changed. Never resend it, and never try a later or guessed version. ' +
        'Read the record again and decide afresh from what it now is; for an anchor change, ask the user again. ' +
        'A new attempt is a new request: the version just read and a new mutationKey. ' +
        'reference_correct does not refuse for it: it answers changed_meanwhile, corrects the other files and returns each stale one as it is now, with any file that was to replace a stale one as the main file.',
      notReady:
        '/readyz is 503 when any of its checks fails. While the database cannot be reached, everything that needs it, checking a key included, answers service_unavailable; ' +
        'service_status without a key still answers, and with a key it answers service_unavailable too. While only the schema is not current, for example during an upgrade, ' +
        'operations still run. While only storage fails, operations still run and file transfers answer service_unavailable.',
      rateLimits:
        'Wrong, malformed or revoked keys are counted per client address; past the limit that address gets 429 rate_limited with Retry-After until the window ends. ' +
        'One agent may also call about 1000 times a minute (AGENT_CALLS_PER_MINUTE), over MCP, REST and the file routes together, one-time addresses and every message of a batch included, and all agents of a workspace together three times as often. ' +
        'It is a safeguard against a loop: an honest job does not meet it. Past it every call is rate_limited until the minute ends, with the seconds in error.retryAfterSeconds and what to do in error.nextStep: 429 with Retry-After on REST and the file routes; over MCP a tool call is answered as the result of the tool, with isError, ' +
        'and any other request with 429 and a JSON-RPC error with the same seconds in data. Nothing was done then: a mutationKey or a one-time address is not used up, and a transfer that has begun goes on. ' +
        'Limits are held in the process: PROVISIONAL numbers, not a quota.',
      open: 'How long mutation keys are remembered and request quotas are not decided yet. Today a key is remembered indefinitely.',
    },
    conventions: {
      authentication:
        'An agent connects by signing in, where that is on, or has a key. It sends its access token or key as a bearer token on MCP, REST operations and the file routes. Either belongs to exactly one ' +
        'agent in one workspace and carries scopes (library:read, library:write; writing requires reading). The workspace is taken from the credential and from nowhere else: no request can name another one. ' +
        'Disconnecting an agent counts from its next request, whatever its token says.',
      isolation:
        'Every library row carries its workspace in its primary key and in every foreign key, and PostgreSQL row level security, forced on every table, confines each ' +
        'transaction to one workspace. The service connects as a role that cannot bypass it.',
      authorizationOrder: 'Resolve operation → authorize → validate input → run. An unauthorized caller never learns whether its input was valid.',
      identifiers: 'Writes to existing records take stable ids (chr_, scn_, ref_), never names. A project has none for agents: it goes by its name, which only one project of a library has.',
      names:
        'A caller that knows only names starts with library_search, which returns matching characters and scenes with their stable ids, and projects, whose name is all it takes. ' +
        'Reads that select a character may use its name or an alias; a name matching several characters yields outcome=needs_disambiguation with a question and candidates. ' +
        'Either way the service never picks between matches: the caller asks the user and continues with an id. Scenes are always passed by id. ' +
        'Names, aliases, search words and tags are all compared by one rule: without regard to case, to how an accent is encoded or to repeated spaces. A name is shown as it was typed. ' +
        'An answer that does not hold every match says so: nextCharacterCursor, nextSceneCursor and nextCursor in library_search, nextStep there for projects, candidateCount in needs_disambiguation, moreScenes in character_inspect.',
      versions:
        'A write to an existing record sends expectedVersion: that record’s version exactly as a read returned it, never computed or guessed. ' +
        'Every read returns it beside the stable id. A successful write returns the record, or the id of the file, with its new version. ' +
        'library_remove sends one for every record that should go; what that changes in others, such as a scene that loses its anchor, gets a new version too.',
      characters: 'A character is a name and aliases. There are no character groups in this version.',
      labels: 'Per character and independent. reference_correct patches: named characters change, all others are preserved.',
      tags:
        'A tag is a category and a value supplied by the caller; there is no preset list. Tags about the whole file and tags about one character in it are kept apart, ' +
        'so in a file of two people each outfit stays with the right person. Tags are stored in lower case with single spaces. tags_in_use lists what exists, with counts.',
      roles:
        'primary_identity or secondary_context, per character. Several references may be primary for one character. A role left out when saving is secondary_context ' +
        'whatever the origin, and the answer says so: identity is never set by accident.',
      main:
        'One file for each character and media type can be marked as the main one, with main beside the role, which has to be primary_identity. The user chooses it, never the agent. ' +
        'It comes first in reference_retrieve, where without one the newest come first, and the face or voice follows it where files differ. Setting it takes it off the file that had it, which keeps its role, gets a new version and is named in noLongerMain. ' +
        'It goes with the role, the character or the file, and no other file inherits it.',
      projects:
        'What a person calls a job is the name of a project, a set of files; a tag never is. A file can be in several, and a character or a scene is in one through its files. A name counts without regard to case, accents encoded in another way or repeated spaces. ' +
        'A name that no project has is never answered with nothing: library_search and reference_save refuse it and project_update answers no_such_project, and each says which projects there are. Only project_update with create makes one. ' +
        'project_update takes no expectedVersion, because putting a file into a set is the same whoever did it first, and the old name of a renamed project finds nothing. Each file that goes in or out has a new version. Only the user removes a project, and its files stay.',
      anchors: 'Saving never changes a scene anchor. An anchor changes only through a separate, deliberate scene_anchor_set, which is independent of origin and role.',
      media:
        'Files travel only through the file routes and are named by the name they were sent by, with the id of their upload, and later by reference id. No bytes, paths or keys appear in operation inputs, results or model context, and no link but the one-time addresses of upload_prepare, download_prepare and library_export, the link of library_remove and the one to the board of a project, which carry no permission. ' +
        'The service fetches no URLs, generates no media and does no recognition, embedding or scoring: the caller labels, selects and generates elsewhere.',
      privacy: 'A workspace is private to its owner and to the agents the owner connected. There is no sharing between workspaces.',
      proposals: 'Statements marked PROVISIONAL are working defaults awaiting an owner decision, not product decisions. See docs/frontend-contract.md.',
      unknownFields: 'Rejected, never ignored.',
    },
    operations: [...implemented, ...planned],
    scenarios: SCENARIOS,
  };
}

export function serializeContract(contract: Contract): string {
  return `${JSON.stringify(contract, null, 2)}\n`;
}

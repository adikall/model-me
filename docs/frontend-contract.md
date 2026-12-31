# Frontend and agent contract

Date: 2026-12-29 · Contract version: 0.20.0 · Status: first usable private library

The contract is a generated file: [contract/model-me.contract.json](../contract/model-me.contract.json).
It is built from the same operation registry and Zod schemas that the server executes
(`npm run contract:generate`), a test fails if the committed file is stale, and a running
server returns it at `GET /v1/contract`. This page explains how to read it. Where this
page and the JSON disagree, the JSON is right.

There are three surfaces, for three callers:

| Surface | Caller | Credential |
| --- | --- | --- |
| [Account API](#account-api-for-the-website) `/v1/account/*`, `/v1/workspaces*`, `/v1/agents*`, `/api/auth/*` | a person's browser | session cookie |
| [Operations](#operations-for-agents) `POST /v1/ops/{operation}` and MCP at `/mcp` | agents | access token from [signing in](#agents-that-sign-in), or agent key |
| [Files](#files) `/v1/files*` | `curl` or the file command, run by an agent | one-time addresses; or the agent's own credential |
| [Files in the browser](#files-in-the-browser) `/v1/workspaces/…/files/…`, and one-time addresses to send to | a person's browser | session cookie; the address itself |

The owner sets things up; agents do the work. The browser never holds an agent key except
in the one response that creates it, and an agent never holds the session.

## What changed since 0.3.0

- **Subject is now character** in every name an agent or person can see: operations
  (`character_define`, `character_inspect`), ids (`chr_…`), fields (`characterId`,
  `characters`), errors and examples.
- **Character groups are gone** (deferred). `group_define` and every `group` field were removed.
- References carry a **description** and free-form **tags** (`category` and `value`,
  supplied by the caller, no preset list). Tags about the whole file are separate from tags
  about one character in it.
- New read `tags_in_use` lists the categories and values already used, with counts.
- Search covers names, aliases, descriptions, tags, scene, role, origin and media type.
- An omitted role is always `secondary_context`, whatever the origin, and the answer says so.
- Every library operation is **implemented**; none is planned any more (0.9.0).
- Authentication exists: agent keys and the owner session.

While the major version is 0, an incompatible change raises the minor version.

### 0.20.0

Open sign-up, blocking and closing, the Cloud edition and backups, in one version. 0.16.0 to 0.19.0 were never published. No tool, input or output of an operation changed.

- **Three account routes** where the operator sets `ACCOUNT_PAGE=on`, `closing`, `close` and `exportWorkspace`, and `not_found` elsewhere: see [The account page](#the-account-page).
- **The session answer** has `accountPage`, `planPage`, `signUp` and `supportEmail`, each only where it applies, and `signIn` takes `agreedTo` and `closing`.
- **One error an agent can meet** where an account is blocked, `account_blocked`, and one when its workspace was deleted while its call waited, `workspace_deleted` (410). Neither is retryable, and nothing was saved.
- **Errors of the pages**: `account_closing`, `sign_in_again` and `closing_changed`.
- **Three account routes**, `plan`, `startPlan` and `managePlan`, there only in the Cloud edition and `not_found` elsewhere: see [Plans](#plans).
- **One more account route**, `agree`, and `askTerms` in the session answer, only where the operator asks people who are here already (`ASK_TERMS`), with the error `terms_changed`.
- **The answer of `plan`** has `afterPlan` where the operator lets files be deleted after a plan, and nowhere else. **The board** has the same `afterPlan` there, but only once files are being deleted or were, and `askTerms: true` while the person still has to be asked: see [The board](#the-board).
- **What `no_plan` says to an agent** no longer promises that everything saved stays. It sends the person to `/plan`, which knows whether and until when.
- **Two errors an agent can meet** in the Cloud edition, both 409 and not retryable: `storage_full` and `no_plan`, from `upload_prepare` and from the
  address of a file. Nothing was uploaded, and everything but uploading goes on.
- **Two errors of the plan page**, 409: `plan_running` and `offer_changed`.
- **One more error, only where the operator keeps backups, or did and has not given them up**: `removal_not_logged` (503, retryable). What was to be deleted is gone from the library, but not yet written down
  for the backups. `/v1/account/approval/answer` gives it to the person who pressed, and it is then finished without them; `library_remove` gives it to the agent instead of
  `removed`, and the same call later answers `removed`. `/v1/account/approval`, opened again after it, answers the same error or `{ deleted: true }`.
- **The board and the removal log**, only where such a log was begun: the board has `removalsWaiting`, the number of deletions the log does not have yet, and `removeFiles` and `removeProject` answer with
  `waitsForLog: true` when theirs is one of them. Say that something is deleted for good only without it. See [The board](#the-board).
- **`POST /v1/workspaces/uploads`** can be refused with `storage_full` or `no_plan` in the Cloud edition, and so can a file at its address. Neither is worth trying again.
- **What a closing shows** has the projects too: `projects`, by name, and `projectCount`.
- **A workspace that is being deleted** is `not_found` for every route of the board and every picture. An address for a file is then `file_address_gone`, and so it is for somebody who was shut out.

### 0.15.0

Agents work with projects. One operation is new and answers have new required fields, so the minor version rises. For the website only the names of files differ.

- **`project_update`** puts up to 100 files into a project and takes up to 100 out, makes the project (`create: true`) and gives it another name (`rename`). It goes by the name and answers `updated`, with `added` and `removed` as lists of
  `{ referenceId, version }` of the files that really changed,
  or `no_such_project` with the projects there are, and then nothing was changed. It answers `name_taken` when another project has the new name.
- **`library_search`** takes `project`, a name, and then lists only what is in that project. An unknown one is `not_found`, and `issues` names the projects there are. The answer has two new fields:
  `projects`, a list of `{ name, filesInAll }`, newest first and at most 50, and an optional `nextStep`, there only when words of the query found a project (its files come only with `project`) or when there are more than 50.
- **`library_search`** also takes `unlabelled: true`: only the files nobody has said anything about, those that stand under New on the board.
- **`reference_correct` takes `files`,** 1 to 20, each with `referenceId`, `expectedVersion` and what changes, and one `mutationKey`. The shape for one file is gone. It answers `corrected` with `files`, a list of `{ referenceId, version }`, or
  `changed_meanwhile` when somebody changed files after they were read: those stand in `notCorrected` as they are now, and all others were corrected, except one that was to replace a main file among them: it is left as well and stands there too. It does not answer `version_conflict` any more. Whatever else is wrong refuses all of it, with a path such as `files.3.sceneId`. The board routes are as before.
- **A picture that a person added** never takes hair and clothes over from the anchor. Then `lastInScene` can be there although `previousFrame` shows the character.
- **The name of a file in which nobody was named** begins with the shoot or its own name, not with `nobody_`.
- **`url`** at a project is the address of its board, `/library?library=<workspace>&project=<project>` on the website, for the user to open. It is there in `project_update` and in `library_search` with `project`, never in a list of projects.
- **Signing in on the way to a board** ends there: `POST /api/auth/sign-in/social` takes an optional `library` and `project`, each an id and never an address. After a refusal `/login` has the same two in its query. `agentRequest` and `approval` go first.
- **`nextStep` of `reference_retrieve`** also says that the hair of somebody whom no file of the scene shows stays as in their first identity picture or video.
- **`reference_save`** takes `projects` at each file, up to 10 names that have to exist, and answers with `projects` at each file.
- **A record has `projects`**, the names of the projects the file is in. `library.json` has it too, and a list `projects` of its own with `{ name, createdAt }`.
- **No id and no version of a project** is a field of any answer to an agent. The id stands only inside `url`, and nothing takes it. The board has both, as before.

### 0.14.0

For the website only; no operation changes.

- **A signed-in person's browser sees the files**: three sizes of every picture, the original, and a way to send the still of a video.
- **It sends files too**, with `POST /v1/workspaces/uploads` and one-time addresses. A file is saved the moment it arrived.
- **Signing out** sends `Clear-Site-Data: "cache"`.
- **An upload whose last answer from the database was lost stays complete.** The agent is told `service_unavailable` as before, and
  `reference_save` then takes the file by its name; until now it could record a file that had been deleted.

### 0.13.0

New routes for the website, so the minor version rises. Nothing differs for agents.

- **The board**: `GET /v1/workspaces/board` and six routes that change what it shows, [below](#the-board).
- **`name_taken`** (409) is a new error: the library has a project of this name already. No operation answers it.
- **`issues`** can come with `version_conflict` and `not_found` too, on these routes: which files are stale or gone.

### 0.12.0

New optional fields, so the minor version rises. Without a mark nothing differs.

- **`main`** marks the main photo, video or voice of a character: one file for each character and media type, chosen by the user. It is an optional boolean beside `role` in
  `reference_save` and in `characters.set` of `reference_correct`, where `false` takes it off and leaving it out keeps it. It needs `primary_identity`; otherwise the call is `invalid_input`, and `issues`
  names the entry. So are two main files of one media type for one character in one save.
- **A record has `main: true`** at that character, and no such field otherwise. `library.json` has it the same way.
- **`noLongerMain`** in the answers of both tools lists `{ characterId, referenceId, version }` of each file that lost the mark, at its new version. The file keeps its role. The field is not there when nothing moved.
- **`reference_retrieve`** returns the main file of each media type first; without one the newest come first, as before. `library_search` keeps its order, and its description says what `main` marks. The `usage` of the main file says that the face or voice follows it.

### 0.11.0

Two operations have a new shape. 0.10.0 is the limit on calls, below.

- **`upload_prepare`** takes `fileNames`, up to 20, and answers with one `upload` id, one `command` with a line for each file, and
  `files`, each name with its own address. `windows: true` gives the command for PowerShell. With `upload` it adds names to an earlier
  upload, or gives new addresses to those that did not arrive.
- **`reference_save`** takes one `mutationKey`, the `upload` and `files`, a list also for one file. All are saved or none, and `issues` names every
  wrong entry. It answers with `files`, one `{ name, referenceId, version, defaultedRoles }` for each in the order of the call, `name` as the call gave it; `defaultedRoles` is a list of
  character ids. The records themselves come from `library_search`.
- **`mediaHandle` and `POST /v1/files` are gone.** A file goes to a one-time address and is saved by its name.
- **Files that leave the library say what they are.** `fileName` of `download_prepare` and `file` in `library.json` are
  `<who>_<identity or scene>_<own name>_<reference id>.<format>`, of a to z, 0 to 9 and `-` around the id. A part that says nothing is left out. `library_search` finds a file by its id and by that name.
- **`lastInScene`** is a new optional field of a character in `reference_retrieve`, there only when the newest picture or video of the scene does not show that
  character: their own newest `reference` there, or null, and a `usage` sentence.
- **`usage`** is a new required field of `anchor` and `previousFrame` in `reference_retrieve`: what the file is for (place, light, colours, photographic style and aspect ratio,
  never angle, distance or pose), whose hair and clothes come from it, whom of the characters asked for it does not show, and whom to keep out of the new picture. For each character exactly one `usage` says that hair
  and clothes come from its file: the newest picture or video of the scene that shows them, or the anchor when it was chosen after that. Every other `usage`, also of `lastInScene` and of the
  identity files, names that file. What one file cuts off or hides comes from another one, shoes from one with the same clothes and the floor from one with the same place. This is said once, at the anchor or, without one, at `previousFrame`, when there are at least two different files.
- **`nextStep`** is new and optional with `ready`: there when neither a file of the scene nor its anchor shows somebody who was asked for.
- **`download_prepare`** answers with one `command` for all files, a line for each, and none at each file. It takes `windows`, like `upload_prepare`.
- **`not_found`** of `character_inspect` and `reference_retrieve` has `nextStep`.

### 0.10.0

An error has two new optional fields, so the minor version rises. A client
that does not know them loses nothing: the code, the status and `Retry-After` are what they were.

- **`retryAfterSeconds`** and **`nextStep`** come with `rate_limited` when an agent calls too often. No answer to the website has them.

### 0.9.0

Answers have new required fields and one has a new outcome, so the minor version rises:

- **`library_remove`, `library_rename`, `library_export`** are new. `library_remove` and `library_export` have other
  shapes than were planned. Nothing is planned any more.
- **An agent never deletes.** `library_remove` answers `needs_approval` with a link to `/approve`, and a person's press there
  deletes. The page has two account routes and two errors, `approval_ended` (410) and `approval_changed` (409), and
  `POST /api/auth/sign-in/social` takes an optional `approval` to come back to it.
- **`already_done`** (409) is a new error: a write was carried out before and its answer is no longer kept, because something it
  mentions was removed, or words in it were replaced or taken away. Read again.
- **`reference_retrieve`** has the outcome `incomplete` beside `ready`, with the same fields and `nextStep`: a character has no
  trusted file, or the scene nothing to continue from. Every character has `trustedFiles`, a count for each media type. `usage` is
  always a sentence, never null.
- **`fileName`** is a new field of a reference, null when none was given, and optional in `reference_save` and `reference_correct`.
- **`anchorReferenceId`** takes the place of `hasAnchor` in the scenes of `library_search` and `character_inspect`.
- **`library_search` with `sceneId`** lists only the characters in that scene.
- `service_status` has no `files.command` and the answer of a save without a handle no `command`: they named the file command,
  which an agent that signed in does not have.

### 0.8.0

A value of `signInWith` changed and an answer has a new required field, so the minor version rises:

- **Email and password** wherever `signInWith` has `password`, which takes the place of `setup_code`. It is the way in without a
  provider, and stands beside Google and GitHub where the operator turned it on.
- **`firstTime`** in the session answer: nobody has an account yet, and the page makes the owner's.
- `POST /v1/account/setup` takes `email` and `password` with the code, and makes the account. The code alone opens nothing.
- New: `POST /v1/account/password`, `POST /api/auth/sign-in/email`, `POST /api/auth/change-password`, and the errors
  `wrong_password`, `password_refused`, `already_set_up`, `not_set_up`, `other_address_known`.
- `email` is always text when signed in, `list-accounts` may name `password`, and the cookie is `Lax` everywhere.
- **Agents sign in without a provider too**, there by registration only.
- Where a provider is on and `PASSWORD_SIGN_IN` is not set, only `firstTime: false` is new.

### 0.7.0

- **Agents can connect by signing in**, where Google or GitHub is on: see [below](#agents-that-sign-in). Keys
  work as before.
- **`/mcp` needs a credential for everything.** Without a valid one every method, `initialize` and
  `tools/list` included, is HTTP 401 with `WWW-Authenticate`. Until 0.6.0 the tools were listed without a key. A
  missing scope is HTTP 403. REST and the file routes send the same header.
- **Files move with one-time addresses**: `upload_prepare` and `download_prepare`, and `file_address_gone` (410).
- **The page that asks** has two account routes, `account.agentRequestErrors`, `agent_request_expired` (410) and
  `workspaces_changed` (409).
  `POST /api/auth/sign-in/social` takes an optional `agentRequest`.
- `GET /v1/account/session` adds `agentAddress` when signed in; `GET /v1/agents` adds `connectedBy`.

### 0.6.0

`signInWith` is a new required field in an answer, so the minor version rises:

- **The session answer says how to sign in.** `GET /v1/account/session` always has `signInWith`, and
  `email` when signed in.
- **Sign-in with Google or GitHub**, where the operator turned it on: four new routes under
  `/api/auth`, the codes in `account.signInErrors`, and `last_sign_in_method`. There,
  `POST /v1/account/setup` answers 404. Without a provider nothing changes.

### 0.5.0

New required fields in answers, so the minor version rises:

- **Nothing that matches is hidden.** `library_search` adds `nextCharacterCursor` and
  `nextSceneCursor` (send them back as `characterCursor` and `sceneCursor`); `limit` counts
  references only. `needs_disambiguation` adds `candidateCount`, `character_inspect` adds
  `moreScenes`. Every word of a query counts. A cursor this service did not issue is
  `invalid_input`; cursors from 0.4.1 are not valid any more.
- **A new shoot says what comes from an earlier one.** Each identity reference carries
  `fromEarlierShoot` and `usage`. For `new_scene`, references that belong to no scene come first, after the main one.
- **Writing requires reading.** `POST /v1/agents` refuses `["library:write"]` alone as
  `invalid_input` on `scopes`. `reference_correct` refuses a call that names no change.
- **Names and tags are compared by one rule**, whatever their case or accent encoding.
- **Sound without a picture is `audio`**, also in an MP4, MOV or WebM file.
- **A temporary failure of the database or of storage is always `503 service_unavailable`**,
  retryable, with `Retry-After`, on every route.

### 0.4.1

No shape changed. Two answers did:

- **Sign-out can fail.** `POST /v1/account/sign-out` answers `503 service_unavailable` and
  leaves the cookie in place when the session could not be ended on the server. The website
  must then keep showing the owner as signed in and offer to try again; it must not treat
  the request as done.
- **A refused upload is answered while the body is still arriving.** An unsupported type, a
  file over the limit or a storage failure gets its normal error code at once. A storage
  failure during an upload is `503 service_unavailable` (retryable), no longer `internal`.

## Account API (for the website)

Final shapes. The machine-readable copy is the `account` section of the contract file,
generated from the schemas the routes parse with (`src/account/schemas.ts`).

### Rules

- **Same origin only.** The browser calls these routes on the website's own origin. When the
  website is hosted elsewhere than the backend, the website forwards these paths to the
  backend unchanged (see [Forwarding](#forwarding-from-a-website-on-another-origin)). No
  CORS header is ever sent on these routes.
- **Session cookie.** `HttpOnly`, `Path=/`, host-only, and `Secure` whenever a
  configured browser origin is `https`. `SameSite=Lax`. JavaScript cannot read it and does not need to: send
  requests with `credentials: "same-origin"` (the `fetch` default). The cookie name is an
  implementation detail; do not depend on it.
- **JSON.** A `POST` must send `Content-Type: application/json` and a JSON object body
  (`{}` when there is nothing to send). `GET` parameters go in the query string. Unknown
  fields are rejected.
- **Success** is `200` with the plain JSON object shown below: no envelope.
- **Failure** is the standard envelope used everywhere in this service:
  `{ "ok": false, "error": { "code", "message", "retryable", "issues"? }, "requestId" }`.
  `message` is fixed text per code and safe to show.
- Responses are `Cache-Control: no-store`. The [board](#the-board) is the exception.

### Routes

| Route | Session | Request | `200` response |
| --- | --- | --- | --- |
| `POST /v1/account/setup` | none | `{ setupCode, email, password, agentRequest? }` | `{ signedIn: true, workspaces: [{ workspaceId, name }], url }` and sets the cookie: makes the owner's account, once |
| `POST /v1/account/password` | none | `{ setupCode, password }` | `{ passwordSet: true }`: a new password for the owner. Ends every session, signs nobody in |
| `GET /v1/account/session` | optional | | `{ signedIn: true, workspaces: [{ workspaceId, name }], signInWith, firstTime, email, agentAddress }`; signed out is `{ signedIn: false, workspaces: [], signInWith, firstTime }`, still `200` |
| `POST /v1/account/agreement` | required | `{ agreedTo }` | `{ agreed: true }`; only where the operator asks, otherwise `404` |
| `POST /v1/account/sign-out` | optional | `{}` | `{ signedIn: false }` and clears the cookie; succeeds when already signed out. If the session could not be ended: `503 service_unavailable`, cookie kept, send it again |
| `POST /v1/workspaces` | required | `{ name }` | `{ workspaceId, name }` |
| `POST /v1/agents` | required | `{ workspaceId, name, scopes? }` | `{ agentId, name, scopes, mcpUrl, key }` |
| `GET /v1/agents?workspaceId=…` | required | | `{ agents: [{ agentId, name, scopes, createdAt, lastSeenAt, revokedAt, connectedBy }] }` |
| `POST /v1/agents/revoke` | required | `{ agentId }` | `{ agentId, revokedAt }` |
| `GET /v1/workspaces/activity?workspaceId=…` | required | | `{ characterCount, referenceCount, lastSavedAt }` |
| `GET /v1/workspaces/board?workspaceId=…` | required | without `workspaceId`: the oldest workspace | `{ workspaces, workspaceId, characters, scenes, projects, files, fileCount }`, see [the board](#the-board) |
| `POST /v1/workspaces/files/change` | required | `{ workspaceId, changes }`, 1 to 100 | `{ files }` |
| `POST /v1/workspaces/files/removal` | required | `{ workspaceId, files: [{ referenceId, expectedVersion }] }`, 1 to 1,000 | `{ seen, scenes: [{ sceneId, name }], characters: [{ characterId, name }] }`: changes nothing |
| `POST /v1/workspaces/files/remove` | required | the same and `seen` | `{ removed }`, the ids |
| `POST /v1/workspaces/projects` | required | `{ workspaceId, name }` | `{ projectId, name, version }` |
| `POST /v1/workspaces/projects/rename` | required | `{ workspaceId, projectId, expectedVersion, name }` | `{ projectId, name, version }` |
| `POST /v1/workspaces/projects/remove` | required | `{ workspaceId, projectId, expectedVersion, expectedFiles }` | `{ projectId }`: its files stay |
| `POST /v1/account/agent-request` | required | `{ agentRequest }` | `{ name, identifiedBy, returnsTo: { kind, name }, access, email, workspaces }` |
| `POST /v1/account/agent-request/answer` | required | `{ agentRequest, allow, workspaceId?, firstWorkspace?, access? }` | `{ url }`: send the browser to `url` |
| `POST /v1/account/approval` | required | `{ approval }` | `{ agent, workspace, email, characters, scenes, files: [{ description, fileName, mediaType }], filesThatLoseThem, scenesWithoutAnchor, charactersWithoutTrustedFile, seen }` |
| `POST /v1/account/approval/answer` | required | `{ approval, delete, seen? }`, `seen` with `delete: true` | `{ deleted }` |
| `POST /v1/account/export` | required | `{ workspaceId }` | `{ fileCount, sizeBytes, parts: [{ fileName, fileCount, sizeBytes, url }], expiresAt }` |
| `POST /v1/account/closing` | required | `{ workspaceId? }` | `{ email, workspaces: [{ workspaceId, name, characters, characterCount, scenes, sceneCount, fileCount, sizeBytes, agents }], signedInRecently, seen }` |
| `POST /v1/account/closing/answer` | required | `{ workspaceId?, seen }` | `{ finished }` |
| `POST /v1/workspaces/uploads` | required | `{ workspaceId, projectId?, files: [{ name, sizeBytes }] }`, 1 to 50 | `{ files: [{ url, expiresAt }] }`, in the order given: see [Files in the browser](#files-in-the-browser) |
| `POST /api/auth/sign-in/email` | none | `{ email, password, agentRequest? }` | `{ url }`, and sets the cookie: go to `url` |
| `POST /api/auth/change-password` | required | `{ currentPassword, newPassword }` | `{ status: true }`: ends the other sessions |
| `POST /api/auth/sign-in/social` | none | `{ provider, agentRequest?, approval?, library?, project?, closing?, agreedTo? }` | `{ url, redirect: true }`: send the browser to `url` |
| `POST /api/auth/link-social` | required | `{ provider }` | the same, to connect a second method |
| `GET /api/auth/list-accounts` | required | | an array, `[{ id, providerId }]` |
| `POST /api/auth/unlink-account` | required | `{ accountId }`, an `id` from the list | `{ status: true }` |

The four routes that take a password exist only where `signInWith` has `password`, the two `social` ones only with a provider, and
the `agent-request` ones only where agents can sign in. Nothing else under `/api/auth`, the library's sign-up included, is
reachable but the two callbacks, which the provider sends the browser to, and what an agent asks
(`oauth2/authorize`, `oauth2/token`, `oauth2/revoke`, `oauth2/register`, `jwks`).

Field notes:

- `signInWith` lists what is on here, in this order: `google`, `github`, `password`.
- `firstTime` is true while `password` is on and nobody has one.
- `signUp` is there only where anybody may sign up: `{ termsVersion, termsUrl, privacyUrl }`. `supportEmail` is there where the operator named one. Both also when signed out.
- `askTerms` has the same three fields and is there only for a signed-in person who never agreed, where the operator asks them. Show the same box, and send `agree` once it is ticked. Everything goes on without an answer.
- `accountPage` is `true` where the operator switched on [the account page](#the-account-page), also when signed out, and absent everywhere else, an older service included. Absent means: no link to `/account`.
- `planPage` is `true` only in the Cloud edition, also when signed out. Absent means: no link to `/plan`.
- `email` is the account's own address. It does not change when a method with another address is connected.
- `agentAddress` is what to give an agent that signs in, or `null` where agents need a key.
- `connectedBy` is `key` or `sign_in`. Revoking works for both.
- `agentRequest`, see [the page that asks](#the-page-that-asks). `approval`, see [the page that approves a deletion](#the-page-that-approves-a-deletion).
- A new password has 15 to 128 characters, counted as a person sees them (composed, NFC), and the text as it is sent has
  15 to 256 UTF-16 units (`length` in JavaScript). Outside either is `invalid_input`. Send it exactly as typed, never trimmed.
- `provider` is `google` or `github`; `providerId` can be `password` as well, which cannot be disconnected while it is the last.
- `setupCode` is what the setup command printed, alone and after `#code=` in its link, for example `7K2MQ-9XW4T-B6HNR-3DPVC`.
  Case, spaces and hyphens do not matter. It is valid for 15 minutes and for one use.
  It is looked at before everything else: without a live one the answer is `invalid_setup_code` or `rate_limited`, whatever else
  was sent. A live one is never `rate_limited`, and is used up only by what it was for: after a refusal it still works.
- `workspaceId` is `wsp_` and 26 characters; `agentId` is `agt_` and 26 characters.
- `name` is 1 to 80 characters after trimming.
- `key` is `mmk_` and 43 characters. **It is returned this one time only.** Only its hash is
  stored; it cannot be shown again, by anyone. Show it once, with `mcpUrl`, and tell the
  owner to copy it now.
- `mcpUrl` is the address an agent connects to (the backend's public address plus `/mcp`).
  The file command uses the same address without `/mcp`.
- `scopes` is a subset of `["library:read", "library:write"]`. Leave it out for both, which
  is what an agent that saves needs. `library:write` without `library:read` is
  `invalid_input`: an agent that cannot search cannot follow the instructions for saving.
  *Addition to the agreed shape:* the optional request
  field and the `scopes` response field are new; a website that ignores both works.
- `workspaces` and `agents` are ordered oldest first.
- `createdAt`, `lastSeenAt`, `revokedAt` and `lastSavedAt` are ISO 8601 UTC strings.
  `lastSeenAt` is kept to the minute and is `null` until the key is first used. `revokedAt`
  and `lastSavedAt` are `null` when not applicable.
- Revoking takes effect on the agent's next request. Revoking twice returns the first
  `revokedAt`. A revoked agent stays in the list.

### Errors a website must handle

| Code | Status | When |
| --- | --- | --- |
| `invalid_setup_code` | 401 | wrong, expired or already used code (the answer does not say which) |
| `wrong_password` | 401 | the address or the password is wrong (the answer does not say which); on a change, the current one |
| `password_refused` | 400 | the new password is the address itself, one character repeated, or a common one |
| `already_set_up` | 409 | the code is live, but there is an owner's account: sign in, or set a new password |
| `not_set_up` | 409 | the code is live, but there is no account yet to set a password for |
| `other_address_known` | 409 | the owner has another address already, or this one would leave a library behind: use the address known here, with the same code |
| `agent_request_expired` | 410 | the agent's request was changed, is over ten minutes old or was answered: start again from the agent |
| `workspaces_changed` | 409 | the first workspace was to be made for an agent, and there is one by now, or the chosen one is gone: load the request again and ask again |
| `approval_ended` | 410 | the link to a deletion was answered, is over 24 hours old, belongs to somebody else or never existed; the answer does not say which |
| `approval_changed` | 409 | something changed since the agent asked or since it was shown: nothing was deleted, ask the agent again |
| `version_conflict` | 409 | a file, a project or what a deletion would do is different by now: nothing was changed. `issues` names each stale file, such as `changes.3.expectedVersion`; without `issues` it is the project, or something else that was shown before deleting. Load the board again |
| `name_taken` | 409 | the library has a project of this name, in whatever case |
| `account_blocked` | 403 | the operator shut the account out; right password, no session. Show where to write (`supportEmail`) |
| `account_closing` | 409 | the account is being closed: nobody gets in any more |
| `sign_in_again` | 403 | closing an account needs a sign-in from the last ten minutes; nothing was deleted |
| `terms_changed` | 409 | another version of the texts is in force than the one that was shown: nothing was kept, load the session again |
| `closing_changed` | 409 | something changed since it was shown: nothing was deleted, load it again and ask again |
| `plan_running` | 409 | Cloud only: there is a plan already, or its first payment is still being processed, so no second one was started: load the plan again |
| `offer_changed` | 409 | Cloud only: the end of the trial or the terms that were shown cannot be kept, and nothing was started: load the plan again and show them before the person decides |
| `removal_not_logged` | 503 | deleted, but not yet written into the removal log: say that it is not finished and goes on by itself; opening the link again shows how far it is |
| `last_sign_in_method` | 409 | disconnecting would leave no method that is on here |
| `rate_limited` | 429 | too many wrong setup codes, wrong passwords or sign-in tries; wait `Retry-After` seconds, or use a new setup code, which works at once |
| `unauthenticated` | 401 | no session, or it ended: show the sign-in page |
| `invalid_input` | 400 | a field is missing or malformed; `issues` lists `{ path, message }` |
| `invalid_request` | 400 | the body is not JSON |
| `unsupported_media_type` | 415 | a `POST` without `Content-Type: application/json` |
| `not_found` | 404 | the workspace or agent does not exist for this owner; on the board also a file, character, shoot or project, which `issues` names |
| `origin_not_allowed` | 403 | the request did not come from a configured browser origin |
| `method_not_allowed` | 405 | wrong method; `Allow` names the right one |
| `service_unavailable` | 503 | the database is unreachable or too slow; retry after `Retry-After`. On sign-out the owner is **still signed in** |

### Sign-in flow

1. On load, `GET /v1/account/session`. If `signedIn`, show the workspaces.
2. With `google` or `github` in `signInWith`, show a button for each. Pressed, it asks
   `POST /api/auth/sign-in/social` and sends the browser to the `url` in the answer.
   - The person comes back to `/library`, signed in, or to `/login?error=<code>`. After
     `link-social` it is `/start` or `/start?error=<code>`. These pages are fixed; a
     request cannot name another one.
   - The codes are below and in the contract under `account.signInErrors`. Show your own sentence for a
     known code and one general sentence for any other, never text from the address.
3. With `password`, show the form below the buttons, or alone. It asks `POST /api/auth/sign-in/email`; go to the `url` in the answer.
4. While `firstTime` is true the page makes the account instead: email address, password and code to `POST /v1/account/setup`.
   - The code comes with the link that `docker compose exec app node dist/cli/setup-code.js` prints, as `/login#code=…`. Read
     it, take it out of the address with `history.replaceState` at once, and never store or send it anywhere else.
   - Without one, name the command and offer a field for the code.
5. The same link while `firstTime` is false sets a new password: `POST /v1/account/password`, then show the sign-in form.

| Code in the address | Meaning |
| --- | --- |
| `not_invited` | the address is not invited, and the method is not connected to anyone |
| `terms_not_agreed` | nobody has an account with this address, and the request carried no current `agreedTo`: none was made |
| `account_blocked` | the operator shut this account out |
| `account_closing` | this account is being closed |
| `cancelled` | the person cancelled at the provider |
| `not_verified` | took too long, was already used, began in another browser, or could not be confirmed |
| `email_not_verified` | the provider account has no verified address |
| `method_in_use` | this provider account belongs to another account here |
| `too_many_tries` | too many tries from this client address |
| `unavailable` | the service could not finish; trying again later may work |

Where the session answer has `signUp`, show both links and a box that is not ticked beforehand, “I agree to the Terms and am at least 18”. Send `termsVersion` as `agreedTo` only when the person ticked it, and hold nobody up who did not:
whoever has an account signs in without it, and whoever has none comes back with `terms_not_agreed`.
A new person then gets an account and a first workspace, called My characters. Somebody who has an account needs neither.

A session lasts seven days and is extended while in use.

### The board

What the page at `/library` shows and changes. The full shapes are in the contract under `board`, `changeFiles`, `fileRemoval`, `removeFiles` and the three for projects.

- **One read has everything**: `files` newest first, at most 5,000, and `fileCount` for how many there are. Characters, shoots (`scenes`) and projects are oldest first. A file names them by id.
  Without a workspace every list is empty and `workspaceId` is null.
- **Asking again is cheap.** The answer has an `ETag` and `Cache-Control: private, no-cache`: the browser keeps it, asks each time and gets a 304 when nothing changed. `fetch` does this by itself.
  It is compressed with Brotli or gzip. A service that was started anew answers in full once.
- **A file** has its shape (`width`, `height`), `colour` and `hue` for before its picture is there, and `picture`: `made`, `not_yet` or `none`. `name` is what to copy for an agent: `library_search`
  finds the file by it. `savedBy` is the name of the agent that saved it, or null for a file the person added.
- **Changing**: each entry has `referenceId`, `expectedVersion` and at least one of `origin`, `sceneId` (null takes it off), `tags`, `characters`, `projects`. `tags`, `projects` and the tags of a character take `add` and `remove`,
  `characters` takes `set` and `remove`. All are done or none. The answer has the files as they are now, in the order of the call, then any other file whose version moved.
- **`main`** of a character in `set` is true, false or `if_free`. True takes the mark from the file that has it, which comes back at the end of `files`. `if_free` leaves another file's mark alone and does the rest: send it to undo.
- **Undoing** is a change like any other: send back what was there, with the version that the answer to that change gave. A newer version from the board means that somebody has changed the file since: leave it as it is then. Taking a character off a file takes its role, mark and tags there with it, so keep them.
- **Removing a project**: `expectedFiles` is how many files of the board are in it, as the person was told. With another number by now it is `version_conflict` and nothing is done: load the board and ask the person anew.
- **Deleting** takes two steps. Ask `files/removal`, show the shoots that lose the picture they follow and the characters left without a file that defines them, and send `seen` back with the same files to `files/remove`. It cannot be undone.
- **Where backups are kept, deleting is finished when the removal log has it.** `files/remove` and `projects/remove` wait for that. If the log cannot be reached they answer 200 with `waitsForLog: true`: it is gone from the library, and a restored backup could still bring it back. The server tries
  again every minute by itself, and `removalsWaiting` of the board falls to 0 when it is done. Without either field there is nothing to wait for.
- **Files that are deleted after a plan**: from the first piece on the board has `afterPlan`, as in the answer of `plan`, with `being_deleted` and later `deleted`. Say that sentence, and not the one about `removalsWaiting`: it was not the person who deleted.
- **`askTerms: true`** is there only while the operator still has to ask this person about the terms. Then read the session answer, which has the texts, and ask as described there. Without it the page needs no second answer.
- **A lost answer**: these calls have no `mutationKey`. Sent again, a change that was made is `version_conflict`, a deletion `not_found` and a new project `name_taken`. Load the board to see what is there.

### The page that asks

An agent sends the person's browser to the backend, which sends it on to `/connect?<signed query>`, or, when
nobody is signed in, to `/login?<signed query>`.

1. `/login` passes the query, without its `?` and without our own `error`, as `agentRequest` when it starts the
   sign-in. The person then comes back to `/connect` with a fresh one.
2. `/connect` asks `POST /v1/account/agent-request` with the same string. Show `name` as text: any program can
   call itself anything. Beside it show `returnsTo`: `web` with a host, `computer` (this one) or `app`
   with its address scheme. `identifiedBy` is the host of the address it identified itself with, or `null`.
3. With one entry in `workspaces`, name it. With several, let the person choose. With none, say that allowing makes the
   first, called My characters. An answer that allows always says which it was: `workspaceId`, or `firstWorkspace: true`
   for the one to be made. Neither or both is `invalid_input`. If there is a workspace by then, `firstWorkspace` allows
   and makes nothing and gets `workspaces_changed` (409): ask step 2 again with the same string, show what is there
   now, say that it has changed, and let the person decide again.
4. `access` is `read` or `read_and_save`. The second can be answered with the first.
5. Send the browser to the `url` of the answer. It is the agent's own address, or `/login?…` or `/connect?…` when the
   person has to do something once more. Refuse any other path and any scheme that runs a script.

`/connect?error=<code>` means there is nothing to ask. The codes are in the contract under
`account.agentRequestErrors`: `unknown_agent`, `invalid_request`, `too_many_tries`, `unavailable`.

### The page that approves a deletion

`library_remove` gives the person a link to `/approve?approval=<id>`, 32 hexadecimal digits and nothing else.

1. `POST /v1/account/approval` with `{ approval }` says who asks, in which workspace, what would go by name, and what else
   changes. It changes nothing. Show every name as text. On `unauthenticated` go to `/login?approval=<id>`.
2. `/login` passes the id as `approval` when it starts a sign-in with a provider, and the person comes back to `/approve`. After an
   email address and a password, go there yourself when the `url` of the answer is `/library`.
3. `POST /v1/account/approval/answer` with `{ approval, delete: true, seen }` deletes exactly what step 1 showed; `seen` is its value,
   sent back as it came. `{ approval, delete: false }` keeps everything. The answer is `{ deleted }`, and the link has ended.
4. `removal_not_logged` means that it is gone from the library and not yet written down for the backups. The service goes on by itself. Step 1 with the same id then
   answers `removal_not_logged` until it is finished, and `{ deleted: true }` after that. Say so; do not ask the person to press again.
5. `approval_changed` deletes nothing, and neither does `approval_ended`. Both send the person back to their agent.

### The account page

`/account` is the person's own. No agent reaches any of this, with a key or a token.

It is there only where the operator sets `ACCOUNT_PAGE=on`; the session answer then has `accountPage: true`. Otherwise the three routes below are
404 `not_found`, signing in does not take `closing`, and a website that is built for both says on `/account` that this is not available here.
A closing that was begun is finished also after it was switched off.

1. `POST /v1/account/closing` with `{}` says what there is in every workspace; with `{ workspaceId }` in one. It changes nothing.
   Characters, scenes and projects come by name, at most 200 of each for a workspace, with the count of all beside them; agents all by name; files only as
   a number and a size. For the whole account `plan` is `trial` or `plan` where the person has one: say before the press that access ends at once, that it ends with the account, and that
   nothing is refunded for the time that is left unless the law requires it. Without it, say nothing of a plan. Show every name as text, and `email` with it: somebody may have signed in again with another account of theirs.
2. `POST /v1/account/closing/answer` with `seen` from step 1 deletes exactly that: one workspace, or without `workspaceId` the whole account.
   `seen` is good for that person and that target only. `closing_changed` and `sign_in_again` delete nothing. After an answer it cannot be
   taken back. `finished` is true only when nothing is left, no stored file either; otherwise the rest goes on by itself.
3. For `sign_in_again`, or when `signedInRecently` is false: start a sign-in with `closing: true`. It comes back to `/account?close=account`,
   or to `/account?error=<code>`. With a password, sign in again and stay on the page. Offer only ways that are in `signInWith`.
4. `POST /v1/account/export` gives addresses for a copy of one workspace, each for one download that begins within ten minutes. They are on the backend's address: open them as links.

### Plans

Only in the Cloud edition; elsewhere the three routes are `not_found`, and the page says that there are no plans. The exact shapes are in the generated contract.

1. `/plan` asks `GET /v1/account/plan` and shows storage, plan and next charge. `offer` is there when something can be started.
2. **Before the browser goes to the card**, the page shows from `offer`: until when cancelling costs nothing, in the reader's own time with its zone; that the card is
   charged after that, normally within a few hours; the amount, how often, and how to cancel. Where `offer.taxAdded` is true it also says that tax is added where it applies and that Stripe shows the total before anything is confirmed; where it is false it says nothing about tax. It sends `offer.trialEndsAt` back unchanged with `POST /v1/account/plan/start`; that is the moment Stripe is given as the end of the trial. `offer_changed` means: load again, show again, let the
   person decide again.
3. The answer is an address at Stripe, good for half an hour. No card, name or address passes through this service.
4. Stripe sends the browser back to `/plan?from=stripe`. The page then asks with `?refresh=true`, so that Stripe is read first. `fresh` says whether it was: not within five seconds of the last reading, and not when Stripe does not answer.
   If it is false, ask once more after those five seconds, and until then say neither that there is no plan nor that it has ended.
5. `POST /v1/account/plan/manage` answers the address of Stripe's customer portal; with `cancel: true` it opens where the plan is cancelled.

In a trial `plan.trialEndsAt` says until when cancelling costs nothing. `nextCharge` can be null for a while although something will be charged: say that it is not known, not that it is nothing.
`plan.beingCharged` is there while a bill is made and not paid, above all in the hour after a trial: say that this charge is being taken, with `amount` if it is not null, and nothing of the one after it.
`pending` is a first payment that is still being processed: uploads wait, and nothing else can be started until it worked or Stripe ended it, within 23 hours. `paused` charges nothing.
`afterPlan` is there only where the operator lets files be deleted after a plan. `keepDays` is how long they are kept after a trial or plan has ended. `files` is null while no such days run. Otherwise `state` is
`kept`, with `at` as the earliest moment of the deletion, `being_deleted` or `deleted`. Show the date wherever the plan is shown. While files are being deleted `start` answers `rate_limited`, and after it `offer_changed` until the page was loaded again, so that nobody pays to keep what is gone.
`payment_failed` is no end: everything goes on while Stripe tries again. `pending`, `unpaid`, `paused` and `ended` pause uploads and nothing else.

### Forwarding from a website on another origin

An installation whose `PUBLIC_URL` is also its first browser address serves its own pages, and nothing is forwarded.

When the website's origin differs from the backend's, the website forwards
`/api/auth/*`, `/v1/account/*`, `/v1/workspaces*` and
`/v1/agents*` to the backend, same path, same method,
and passes these through untouched: `Cookie`, `Set-Cookie`, `Origin`, `Sec-Fetch-Site`,
`Content-Type` and the body. It must not add CORS headers and must not cache: the backend's own caching headers stay.

The backend operator then sets, by name: `BROWSER_ORIGINS` to the website's exact origin
(scheme, host and port, for example `https://www.example.com`; the first one is where providers send
people back to and all may send files to one-time addresses), `PUBLIC_URL` to the
backend's own address, and, for per-address rate limits to see the real client,
`TRUSTED_PROXY_HOPS` and `BROWSER_PROXY_HOPS`. Agents, and files on their way in, do **not** go through the
website: they call the backend address directly. What a person looks at does,
so the website's host has to be told to store nothing of what it forwards.

The callbacks pass on `Location`, `Set-Cookie` and the query string as well, and are the only routes
here that a browser reaches from another site. The backend compares `Origin` with `BROWSER_ORIGINS` exactly. A request with no `Origin`
(a same-origin `GET`) is accepted when `Sec-Fetch-Site` is `same-origin` or `none`, or
absent (a non-browser client, which has no cookie to abuse).

## Agents that sign in

Wherever a person can sign in, at an `https` address or on this machine. This is OAuth 2.1 as the MCP authorization specification of 2026-07-28 describes it, so an MCP
client needs only the address:

1. A request without a credential gets `401` and `WWW-Authenticate: Bearer resource_metadata="…", scope="library:read library:write"`.
2. The metadata at `/.well-known/oauth-protected-resource/mcp` on the backend names the authorization server: the
   backend itself, `PUBLIC_URL` without a path. Its own metadata is at `/.well-known/oauth-authorization-server` there,
   and the addresses in it are the website's, below `/api/auth`. Under `/.well-known` the website serves only its own `security.txt` and forwards nothing.
3. The client registers or, only where Google or GitHub is on, identifies itself by the address of its metadata document.
   The metadata says which.
4. The person allows it in the browser. The client gets an access token for eight hours and a refresh token, which
   lasts 30 days from its last use. Every renewal gives a new one. The used one gives the same answer again for 30 minutes,
   also to several sessions that ask at the same moment; after that, using it ends the connection.

| Answer | Means |
| --- | --- |
| `401`, no `error` | no credential |
| `401`, `error="invalid_token"` | expired, not for this service, or the agent was disconnected: refresh, or ask again |
| `403`, `error="insufficient_scope"` | the person allowed reading only |

## Operations (for agents)

Over REST every operation except `service_status` needs an access token or an agent key:

```http
POST /v1/ops/library_search
Authorization: Bearer mmk_…
Content-Type: application/json

{ "query": "Mina profile" }
```

```json
{ "ok": true, "operation": "library_search", "result": { "characters": [], "nextCharacterCursor": null, "scenes": [], "nextSceneCursor": null, "projects": [], "references": [], "nextCursor": null }, "requestId": "…" }
```

MCP: connect a Streamable HTTP client to `mcpUrl`; it signs in, or sends a key in the same `Authorization` header.
Each operation is a tool with the same name and the same input and output schemas as the
contract. The endpoint is stateless. The protocol versions it serves are listed in the
contract under `transports.mcp.protocolVersions`.

| | REST | MCP |
| --- | --- | --- |
| Success | `200`, body `{ ok: true, operation, result, requestId }` | `structuredContent` is `result`; `content[0].text` is the same JSON |
| Failure | status from the error catalogue, body `{ ok: false, operation?, error, requestId }` | `isError: true`; `content[0].text` is the same failure body |

An agent belongs to one workspace. Everything an agent reads or writes is in that workspace,
and nothing in a request can name another. A wrong, revoked or malformed key is simply
unauthenticated; after 30 failed attempts in a minute from one address, that address gets
`rate_limited` until the minute passes.

An agent with a good credential may call about 1,000 times a minute, over MCP, REST and the file routes together, and all agents of
a workspace together 3,000 times (`AGENT_CALLS_PER_MINUTE`, times three). Past that every call is refused until the minute ends:

```json
{ "ok": false, "error": { "code": "rate_limited", "message": "Too many requests. Retry after the indicated delay.", "retryable": true, "retryAfterSeconds": 42, "nextStep": "Nothing was done, …" }, "requestId": "…" }
```

With `429` and `Retry-After` over REST and the file routes, as the tool's own result over MCP. Other MCP requests get `429` with a
JSON-RPC error. Nothing was done, and a `mutationKey` or a one-time address is not used up.

| Operation | Kind | Scope | Does |
| --- | --- | --- | --- |
| `service_status` | read | none | readiness, whether the key was accepted and its scopes, how files move, the operation list |
| `library_search` | read | `library:read` | find characters, scenes, projects and references by words, tags, a project and filters |
| `tags_in_use` | read | `library:read` | categories and values already used, with counts, for the workspace or one character |
| `character_inspect` | read | `library:read` | one character, their scenes and reference counts |
| `reference_retrieve` | read | `library:read` | what a shoot needs: identity, and for a continued scene its anchor and previous frame |
| `download_prepare` | read | `library:read` | one-time addresses for up to 20 references, and one command with a line of `curl` for each |
| `character_define` | mutation | `library:write` | create a character; asks when the name is taken |
| `scene_define` | mutation | `library:write` | create a scene (a shoot) |
| `upload_prepare` | mutation | `library:write` | one-time addresses for up to 20 files by name, and one command with a line of `curl` for each |
| `reference_save` | mutation | `library:write` | save up to 20 uploaded files, all or none, each with description, tags, characters, scene and projects |
| `reference_correct` | mutation | `library:write` | label or correct up to 20 saved files: description, file name, tags, roles, main file, characters, origin, scene |
| `project_update` | mutation | `library:write` | put up to 100 saved files into a project by its name and take up to 100 out, start a project, rename it |
| `scene_anchor_set` | mutation | `library:write` | set or clear a scene's anchor, on purpose |
| `library_rename` | mutation | `library:write` | rename a character or a scene; add or take off a character's aliases |
| `library_remove` | mutation | `library:write` | ask the person to delete files, characters or scenes from the library for good; deletes nothing itself |
| `library_export` | read | `library:read` | one-time addresses for the whole library, as plain tar files |

### The model in brief

- A **character** is a name and aliases, nothing else.
- A **reference** is one saved file (image, video or audio) with a **description**, **tags**
  about the whole file, and one entry per **character** in it. Each entry has that
  character's **role** and that character's own tags, so in a photo of two people one
  person's `outfit: cream dress` is not the other's.
- **Role** is `primary_identity` (a trusted likeness that defines the character) or
  `secondary_context` (shows them; does not define them). Several primary references are
  allowed. **A role left out is always `secondary_context`**, whatever the origin, and the
  answer lists the character in `defaultedRoles` of that file and explains it in `notice`. Identity is only ever set
  on purpose.
- **Main**: one primary file for each character and media type can be marked as the main one, by the user's choice. It comes first
  in `reference_retrieve`, and decides who they are where files differ.
- **Origin** is `captured`, `generated` or `unknown`, which is for a file whose origin nobody has said.
- **Tags** are free-form `{ category, value }`. They are stored in lower case with single
  spaces and one accent encoding, so `Outfit: Cream  Dress` and `outfit: cream dress` are one term. Call
  `tags_in_use` first and reuse existing words.
- A **scene** is one shoot. Its **anchor** is one reference chosen deliberately with
  `scene_anchor_set`. **Saving never sets or changes an anchor.**
- A **project** is a set of files for one job, such as Nike spring, and what a person calls that job is its name. A tag never is. A file can be in several; a character or a scene is in it through its files. Agents know a
  project by its name alone, in any case. A name that no project has is refused, or answered without a change, together with the projects there are; only `create: true` makes one. Only the person removes one, and its files stay.
- **Continuing a scene** (`reference_retrieve` with `continue_scene`) returns each
  character's identity references, the scene's anchor and its newest picture
  or video, or its newest recording when it has nothing else. When that one does not show a chosen character, the character has `lastInScene`, their own
  newest picture or video of the scene. A recording says nothing about what can be seen, also as the anchor. `anchor` and `previousFrame` each have a `usage`, which says what comes from them, whoever they do not show and whoever is to be
  kept out. Clothes come from the newest picture an agent saved of somebody, until the user chooses the anchor again; one that the user added takes nothing over from the anchor. So nobody ends up in somebody else's clothes. When nothing shows a character, `nextStep` says what to ask, also with `ready`. **A new shoot** (`new_scene`) returns identity only, no anchor and no frame.
  After the main one, identity references that belong to no scene come first; one that belongs to a scene only
  fills a place that is left, per media type, and is marked `fromEarlierShoot: true`. Every
  identity reference has a `usage` sentence: use it for who the character is, not for outfit,
  accessories, setting, light or mood, unless the same file is also the anchor, `previousFrame` or `lastInScene`: then what stands there counts. Its tags stay visible, because they name what to leave out.
- **Search results are enough to choose without downloading**: description, tags,
  characters with roles and their tags, media type and format, width and height or duration
  when known, size, origin, scene, projects and version. `limit` counts references. Characters and
  scenes come up to 50 at a time, and a cursor that is not null means that more match. Projects come up to 50 too, and `nextStep` says when there are more.
- **Names can be ambiguous.** Reads that select a character by name answer
  `needs_disambiguation` with candidates; the service never picks. Writes take ids, except for a project, whose name only one has. At most
  20 candidates are listed and `candidateCount` says how many match; `library_search` with
  the name reaches them all.
- **Corrections patch.** `reference_correct` changes what it names in up to 20 files and leaves everything
  else, and a file without a change makes the call `invalid_input`. The reference id and the file do not change; the version goes up by one.
- **Versions come from reads.** `expectedVersion` is the record's `version` exactly as a
  read returned it. A stale one is refused with `version_conflict`: read again and decide
  afresh with a new `mutationKey`. Only `reference_correct` goes on without the stale files and gives them back as they are now (`changed_meanwhile`).
- **Removing** takes things out of the library for good, and only a person does it. One call names up to 50 files, 20 characters and 20 scenes, all or none, and
  answers `needs_approval` with a link and with what would go and change. The same call with the same `mutationKey` then
  answers the same link, `removed` or `declined`, never with `replayed`. Characters or scenes with files that are not in the call answer
  `files_remain` first, with counts; `keepFiles: true` keeps those files, which lose only the character or scene. Kept files keep their words, so a
  search for the name still finds those that hold it. `filesThatLoseThem` counts them, and is null when only files are named.
- **Renaming** keeps the old name of a character as an alias, unless `dropOldName` is true.
- **Mutations are safe to retry** with the same `mutationKey` and identical input: the
  original result comes back with `replayed: true`. The same key with different input is
  `mutation_key_reused`. `already_done` means that it was carried out and its answer is no longer kept.
- **`workspace_deleted`** (410): the person deleted this workspace while the call was waiting. Nothing was saved or changed; do not try again, and tell
  the user. Later calls answer `unauthenticated`, because the agent went with it.

### Worked scenarios

The contract's `scenarios` array holds complete request and response pairs, checked by
`test/unit/contract.test.ts` and `test/unit/versions.test.ts`:

| Scenario | Shows |
| --- | --- |
| `two_shoots` | Continuing Mina on the rooftop returns identity, the anchor and the previous frame. A new shoot returns the same identity and nothing from the rooftop. |
| `find_by_name_and_choose_without_downloading` | An agent that knows only a name searches and chooses a file from its description, tags and size. |
| `two_people_one_photo` | Each person keeps their own role and tags; an omitted role is defaulted and reported; one person's tag is corrected without uploading again; a stale writer changes nothing, gets the file as it is now and decides afresh. |
| `reuse_terms_before_inventing` | `tags_in_use` first, then a save that reuses the existing words. |
| `anchor_changes_only_on_purpose` | Saving into a scene leaves the anchor alone; a deliberate `scene_anchor_set` changes it. |
| `one_main_photo` | The user says which portrait is the right one. One correction marks it, the file that had the mark is named with its new version, and every later agent gets the portrait first. |
| `a_project_by_its_name` | A project is started with a file in it, searched by its name in another case, and renamed. |
| `put_a_name_right` | A character is renamed with the version just read, and the old name stays as an alias. |
| `name_ambiguity` | An ambiguous name asks; the follow-up uses an id. |
| `safe_retry` | A retried save replays; a reused key with different input is refused. |

## Files

Files never travel through an operation, in either direction: no bytes, paths, keys or reusable
links appear in anything a model reads. An agent asks for a command and runs it:

1. `upload_prepare` with up to 20 `fileNames` answers with `upload`, `command`, `files` (`name` and `url` of each) and `expiresAt`. The command has a line
   for each file, `curl --fail-with-body -sS -g -T ./'<name>' … "<url>"`, to run in the folder of the files; a path can take the place of `./`. Each
   prints the answer of the route below, then the HTTP status and the name. A file that is refused or missing does not stop the others. It runs in
   sh, bash and zsh, and with `windows: true` in PowerShell and Git Bash. `reference_save` then takes the `upload` and the names.
2. `download_prepare` with up to 20 `referenceIds` answers with one `command` and `files`, each with `url`, `fileName`, `sizeBytes` and `sha256`. The command has a line for
   each file and prints the HTTP status, the name and the size; `windows: true` is as above. The name is
   such as `mina-park_identity_img-2037_ref_01….webp` or `mina-park_pink-gallery_final-07_ref_01….webp`, from the names as they are at that moment, the file's own one included; the id in it stays
   right. Whoever renames the file should keep the `ref_` part, because `library_search` finds the file by it.

3. `library_export` answers with one `url`, `command` and `fileName` for each part of the whole library. A part is
   `application/x-tar`, made while it is sent, with its exact `Content-Length`. All parts unpack into the folder `model-me-library`;
   the first holds `library.json`. A file that storage no longer has is named in `missing-files-<part>-of-<parts>.txt`. A person
   can open the address in a browser.

Such an address works for one file or one part, once, within ten minutes, and ends when the agent is disconnected. While one file of an upload is
arriving, the unused addresses of the same upload keep their ten minutes, so many large files one after the other all get their turn; one that has
already run out stays so. A new address for a name ends the one before. Asking for the headers
(`HEAD`) uses nothing up. A used, late or unknown address is `410 file_address_gone`: ask for a new one. It is a
secret while it lasts.

With a key there is also the file command that ships in this repository:

```sh
export MODEL_ME_URL=http://127.0.0.1:8787     # mcpUrl without /mcp
export MODEL_ME_KEY=mmk_…                      # or a private config file; never an argument
bin/model-me-file upload ./mina-side.png ./mina.wav   # up to 20; prints a line for each and last the upload id, upl_…
bin/model-me-file download ref_… ./side.png    # writes the file, SHA-256 verified
```

| Route | Does |
| --- | --- |
| `PUT /v1/files/once/{address}` | Body is the raw file. `X-Content-SHA256` (hex) is optional and then checked. Answers `201` `{ mediaType, format, sizeBytes, width, height, durationMs }`. The address is the permission. |
| `GET /v1/files/references/{referenceId}` | The file of a saved reference. Supports `Range` (one range). Sends `X-Content-SHA256`, `Content-Length`, `Accept-Ranges`. Needs `library:read`. |

- The type is decided by the file's content, never by its name: JPEG, PNG, WebP, MP4, MOV,
  WebM, MP3, WAV, M4A. Anything else is `unsupported_file_type`. **Provisional list.**
  The media type follows the tracks: an MP4, MOV or WebM with sound and no picture is
  `audio`. A container without a track list is refused.
- The size limit is `MAX_UPLOAD_BYTES`, default 2 GB per file. **Provisional default.**
  Over it is `payload_too_large`.
- An upload is unusable until all of it arrived and its size and SHA-256 matched
  (`checksum_mismatch` otherwise). It is then saved with `reference_save`, once.
  Uploads never finished or never saved are removed after a day, whether or not the
  workspace still has a key.
- A refusal can arrive before the body has been sent in full. A client must read the
  response as soon as it comes and stop sending; the file command does. The service keeps
  the connection open for a few seconds so the answer is read, then closes it.
- A storage or database failure during an upload, or before a download starts, is
  `service_unavailable`: send the file, or ask for it, again later. An upload that failed
  cannot be saved. A saved file that storage no longer has is `internal`.
- A download is by reference id, or by a one-time address for one. There are no public or reusable links, whether files
  are on local disk or in a private bucket (`MEDIA_STORE=s3`); clients cannot tell which.
- An agent that calls `reference_save` without an `upload` gets `outcome:
  "file_bridge_required"`, which names `upload_prepare` as the next step.

## Files in the browser

For the person who has the library, on the website's own origin with the session cookie. Every request asks whether that session is still
good; none renews it. Somebody else's file, one that was deleted and one that never was are the same `404 not_found`.

| Route, below `/v1/workspaces/{workspaceId}/files/{referenceId}` | Does |
| --- | --- |
| `GET /tiny`, `/small`, `/large` | `image/webp` that fits 96, 480 or 1600 pixels each way: upright, sRGB, without camera data, transparency kept, never enlarged. `404` for what has none: sound, a video without a still, a photo that is damaged or has more than 110 million pixels. `503` when making it takes longer than ten seconds: ask again. |
| `GET /original` | The file as it is, with one `Range`, so that a video plays and seeks from there. `?download=1` sends it as an attachment under the name it has in an export. |
| `PUT /still` | `204`. One frame of a video that has no picture yet: `image/webp` or `image/jpeg`, at most 4 MB and 1600 pixels each way. For any other file, and for a second still, nothing changes. A body that is no picture is `415`. |

- **Kept by the browser.** The three sizes: `private, max-age=86400`. The original: `private, no-cache`. Both have an `ETag`, and a later
  request that brings it gets `304`, after the same checks as a `200`. Every refusal is `no-store`. An `<img>` that the browser still has
  shows for up to a day after its file was deleted; `fetch(address, { cache: 'reload' })` puts that right.
- **Kept by nobody else.** Every answer has `CDN-Cache-Control: no-store`.

Sending files: `POST /v1/workspaces/uploads` with 1 to 50 names and sizes, then `PUT` each file as it is to its own `url`, with
`credentials: 'omit'`. The `url` is on the backend's own address, which answers the preflight for the website's origins. For a page that the service
serves itself it is the address that the page was opened at. A project that is not there any more is no error. `201` is
`{ alreadyThere, file }`, where `file` is what the board shows of it, and means that it is saved: own name, origin unknown, no label, in
`projectId` if there was one and it is still there.

- **The same bytes are one file.** `alreadyThere` is then `true`, `file` is the one there was, and it joins the project. So a file whose
  answer was lost is simply sent again, with a new address.
- **An address** works once, for ten minutes, and ends with the session that asked for it. While one file of a request arrives, the others keep
  their ten minutes. `410 file_address_gone`: ask for a new one.
- `409 storage_full` and `409 no_plan`, in the Cloud edition only, from the request and from an address: the account takes no new file. Say so with the way to `/plan`, and do not send it again. Everything else on the board goes on.
- `413 payload_too_large` for the request names every file over the limit in `issues` (`files.<n>.sizeBytes`); then no file has an address.
- `web/src/client/files` does all of this: `createUploads`, `createStills`, `stillOf`.

## Errors and validation

`error` is `{ code, message, retryable, issues? }`. `message` is fixed text per code and is
safe to show. `issues` appears for `invalid_input` (and some `not_found` and `version_conflict` answers) and lists
`{ path, message }`. Submitted values are not echoed, except the names of files: `reference_save` says which file each entry is about.

Checks run in a fixed order: resolve the operation, authorize, validate input, run. An
unauthorized caller gets `unauthenticated` or `forbidden` and learns nothing about its input.

The full list of codes with HTTP status is in the contract under `errors`.

## Retrying

- Retry when `error.retryable` is `true` or the connection failed. Back off with jitter and
  honour `Retry-After`.
- `GET /readyz` returns `503` with `Retry-After` while the database is unreachable, its
  schema is not current or storage is not usable. While nobody uses the service it says about the
  database what was last found, for an hour at most. `service_status` without a key still
  answers and reports the same facts; with a key it answers `503 service_unavailable` while
  the database is down, because the key cannot be checked. While only the schema is not
  current, operations still run: an upgrade is not an outage.
- Reads are always safe to repeat. Mutations are safe to repeat with the same `mutationKey`.
- `version_conflict` is not retryable as sent. Read again and decide afresh.

## Calling operations from a browser

Not needed by the website today (it uses the account API). It remains possible: a frontend
on a listed origin can call `POST /v1/ops/{operation}` and `GET /v1/contract` cross-origin
without credentials, as in 0.3.0 (`ALLOWED_ORIGINS`; exact-origin echo, never `*`, never
credentials).

## Provisional and undecided

Marked provisional in the contract and cheap to change: the list of file formats, the 2 GB
default file limit, the one-day cleanup of abandoned uploads, and the rate limits (5 wrong
setup codes or passwords per address and 30 overall per 15 minutes, which never hold back a live code; 30 wrong keys per address per
minute; 1,000 calls per agent and 3,000 per workspace per minute; 10 sign-in starts and 30 callbacks per address per minute). Nothing is erased after a plan ends; do not promise a number of days on a page yet. Tax outside the US is undecided.

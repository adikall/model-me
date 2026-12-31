# Model Me

Model Me is character memory for agents. Whoever makes pictures and videos with an agent loses the character, the look
and the last shot with every new chat and every new tool. Model Me keeps them in a private library on your own machine: who the character
is, what belongs to one shoot only, and which file the next one has to match. Your agent finds and saves them itself, over
MCP or REST.

It makes no pictures and recognises nobody. Your agent describes, chooses and generates with its own tools; Model Me remembers.

This is the Community edition: one owner, on your own computer or server, with a database and a disk. It needs no account
at any company, has no payment and no trial, and calls nobody unless you configure it.

You need Docker with Compose, and Node 24 for the first command. Run everything in this folder.

## Private install (Community, Docker)

Needs Docker with Compose, and Node 24 for the first command. No account at any company, no API key, no mail
service, and no outbound call unless you configure one.

```sh
npm run local:init && docker compose up -d --build --wait     # start (the first part once: random secrets under .local/)
docker compose exec app node dist/cli/setup-code.js           # print the link
```

Open the link. The page asks for an email address and a password of at least 15 characters, and you are signed
in: name a workspace, give your agent the address `http://127.0.0.1:8787/mcp` and press Allow. From then on you sign in
at `http://127.0.0.1:8787` with the address and the password. The address is only a name here; nothing is sent to it.

- The link is good for fifteen minutes and once.
- **Port 8787 is taken?** Put `MODEL_ME_PORT=8788` in a file named `.env` next to `compose.yaml` and start again. The link and
  the agent's address follow.
- **Forgot the password?** The same command prints a link that sets a new one. It ends all browser sessions; agents stay
  connected.

```sh
docker compose down          # stop; the db-data and media-data volumes are kept
docker compose down -v       # stop and delete all data
```

**A server without a browser**: on your own computer run `ssh -L 8787:127.0.0.1:8787 you@server`, leave it open, and open
the printed link there. The port has to be the same on both sides, because the service answers only at its own address.

The app is published on loopback only and the database is not published at all.

What it costs you: nothing but the machine. Building the image downloads packages from npm and two images from Docker Hub.
After that the service needs no network but yours.

## Connect the first agent

The agent needs the address and nothing else. It opens a browser, the person signs in and presses Allow:

```sh
claude mcp add --transport http model-me http://127.0.0.1:8787/mcp && claude mcp login model-me
```

The start page has the steps for other agents. This works on this machine and at an `https` address. Disconnect on the same page ends an agent
at its next request.

**With a key** from the start page, for agents that cannot open a browser and for plain `http` to another machine, as a bearer
header:

```sh
# MCP (Streamable HTTP, stateless). Any MCP client that can send a header works; for example:
claude mcp add --transport http model-me http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer $MODEL_ME_KEY"

# Files move with a curl command the agent asks for (upload_prepare, download_prepare).
# With a key there is also a file command. The key comes from the environment or a private file, never from an argument.
export MODEL_ME_URL=http://127.0.0.1:8787
export MODEL_ME_KEY=mmk_…          # or ~/.config/model-me/config.json {"url": "...", "key": "..."}, mode 600
bin/model-me-file upload ./mina-face.jpg ./mina-voice.wav   # up to 20; prints the upload id, upl_…, for reference_save
bin/model-me-file download ref_… ./mina-side.png
```

The file command needs Node 24 and this checkout, nothing else. The tool descriptions are
written to be enough on their own; [SKILL.md](SKILL.md) is the same guidance on one page for
agents that load skills. REST is the same registry: `POST /v1/ops/{operation}` with the
same bearer header.

### Behind a reverse proxy

To serve other machines, put your own TLS reverse proxy in front of `127.0.0.1:8787`, name
the public host and say what address people and agents use. Several hosts are separated by
commas.

```sh
MODEL_ME_ALLOWED_HOSTS=models.example.com MODEL_ME_PUBLIC_URL=https://models.example.com \
  docker compose up -d --build --wait
```

- The proxy must pass the original `Host` header through.
- Only the listed hosts are served. Loopback names are then refused, so a direct check on
  the machine needs the header: `curl -H 'Host: models.example.com' http://127.0.0.1:8787/readyz`.
- The container's own health probe keeps working: it sends the first listed host.
- Use `https`. Over plain `http` to another machine the password can be read on the way, and agents cannot sign in.
- `MODEL_ME_PUBLIC_URL` is what the printed link and `mcpUrl` are built from and, unless
  `MODEL_ME_BROWSER_ORIGINS` says otherwise, the one origin the owner's browser may use.
- Rate limits count per client address. Behind a proxy every client looks like the proxy
  unless `MODEL_ME_TRUSTED_PROXY_HOPS` says how many proxies to trust in
  `X-Forwarded-For`. It is 0 by default: forwarded headers are ignored unless configured.
- A browser frontend on a different origin that calls operations also needs
  `MODEL_ME_ALLOWED_ORIGINS` (hostnames). MCP is not opened to other origins.

An installation serves its own pages. So in the next section “the website” is the address of your installation, and
`BROWSER_ORIGINS` can stay unset.

## Sign-in with Google or GitHub

Off unless you set it up. Where it is on, invited people press Continue with Google or Continue
with GitHub on the website, and there is no password unless you add [the owner's](#the-owners-password-beside-a-provider). You make one client at each
provider you want, for the website's address (`https://www.example.com` here):

| Provider | Where | Callback address, exactly |
| --- | --- | --- |
| Google | Google Cloud console, Google Auth Platform, Clients: an OAuth client of type *Web application*. Audience *External*. Scopes: only `openid`, `email` and `profile`. | `https://www.example.com/api/auth/callback/google` (Authorized redirect URI) |
| GitHub | Settings, Developer settings, OAuth Apps: a new *OAuth App* (not a GitHub App). | `https://www.example.com/api/auth/callback/github` (Authorization callback URL) |

Then set the ID and secret of each on the backend, `SIGN_IN_EMAILS` to the invited addresses, and
`BROWSER_ORIGINS` with the website's address **first**, and restart.

- Half a pair, or a provider without `SIGN_IN_EMAILS`, refuses to start and names the setting.
- Invite one address for each person. If theirs differs at the other provider, they sign in with
  the invited one and connect the other on the account page; both then open the same library.
- Taking an address off the list ends that person's access to the account after the restart.
  Agents that signed in end with it. Keys keep working until they are disconnected, so do that first.
- **Agents can sign in as well** from then on, without another setting: at `PUBLIC_URL` followed by
  `/mcp`, if both addresses are `https` (or on this machine). They read how at the
  backend's own address, so the website forwards nothing for it beyond the account routes.
  Changing `PUBLIC_URL` later means connecting every agent again; changing the first of
  `BROWSER_ORIGINS` means it for agents that remember where they signed in.
- Providers' tokens are not stored.
- Turning it on for an installation with an owner's password: put the owner's own address on the list, and their Google
  or GitHub account opens the same library. An owner from before there were passwords sets one first.

### Open sign-up, and shutting somebody out

`SIGN_UP=open` lets anybody with a verified Google or GitHub address in. It starts only together with `ACCOUNT_PAGE=on`, because
whoever can make an account has to be able to close it. Before an account is made the person ticks
a box on the sign-in page, that they agree to your terms and are at least 18, beside the links to both texts; the version and the time are kept with the account. `SIGN_IN_EMAILS` then decides nothing.
Setting it back to `invitation` makes the list decide again: accounts that are not on it stay stored, but nobody gets in and their agents are disconnected.

The list no longer ends somebody's access, so a command does, beside the running service and whatever `ACCOUNT_PAGE` says:

```sh
docker compose exec app node dist/cli/account.js block <email address> <reason>
docker compose exec app node dist/cli/account.js unblock <email address>
docker compose exec app node dist/cli/account.js blocks
```

The reason is one of `abuse`, `illegal_content`, `fraud`, `security`, `legal_order`, `other`. From the next request on the browser,
agents and keys of that account get nothing. Nothing is deleted, and unblocking gives it all back but the browser sessions and the plan.
`blocks` lists every block there was, with its time and reason. In the Cloud edition a trial or plan ends at Stripe with the block, and `blocks` says when Stripe confirmed it. Where files are deleted after a plan (`DELETE_AFTER_PLAN`), a block stops that, and after it is lifted all 30 days begin anew.

### The account page

`ACCOUNT_PAGE=on` (`MODEL_ME_ACCOUNT_PAGE` in Compose) lets a person see their workspaces on `/account`, get a copy of each, delete one, or close
their account. Both are for good: files and records are deleted, and there is no undo. A copy cannot be put back either.
It is off by default. Then the start page has no link to it, the page says that it is not available, and its routes answer `not_found`. A closing that
was begun while it was on is finished all the same, unless the service lacks what it needs since: then it
[waits and says so](docs/operations/backup.md#when-a-closing-waits-for-settings). With [backups](docs/operations/backup.md) of Model Me, what is deleted here is written down beside them first, so
that a restored backup does not bring it back. A copy that you make in another way still has everything. In the Cloud edition a plan is ended first, and the page needs backups: without `BACKUP_STORE` the service does not start.

### The owner's password beside a provider

`PASSWORD_SIGN_IN=on` (`MODEL_ME_PASSWORD_SIGN_IN` in Compose) adds the owner's email address and password to the buttons, set up with the link as
above. Without a provider it is always on.

To run the acceptance walk-through against such an installation, sign in with a browser and hand
over its session cookie (the one whose name ends in `session_token`). It creates two workspaces in
that account and signs the session out at the end:

```sh
read -rs MODEL_ME_SESSION_COOKIE && export MODEL_ME_SESSION_COOKIE    # paste <name>=<value>
node test/acceptance/compose.ts https://www.example.com
```

## What is served

| Path | Purpose |
| --- | --- |
| `/mcp` | MCP Streamable HTTP transport for the operation registry (agent that signed in, or key) |
| `POST /v1/ops/{operation}` | REST transport for the same registry (the same) |
| `GET /v1/files/references/{referenceId}` | Streaming download, with `Range` (the same) |
| `PUT /v1/files/once/{address}`, `GET` | One upload, one download or one part of an export, with the one-time address an operation returned |
| `/v1/account/*`, `/v1/workspaces*`, `/v1/agents*` | Account API for the owner's browser (session cookie, same origin) |
| `/`, `/library`, `/login`, `/start`, `/connect`, `/approve`, `/account`, `/assets/*` | The installation's own pages, there only when `PUBLIC_URL` is also the first browser address |
| `POST /v1/billing/stripe-events` | Stripe's signed messages; there only in the Cloud edition |
| `/api/auth/*` | The listed sign-in routes, for people and for agents; anything else under it is 404 |
| `/.well-known/oauth-protected-resource`, `…/mcp`, `/.well-known/oauth-authorization-server` | Where an agent reads how to sign in; there with `https` or on this machine |
| `GET /v1/contract` | The machine-readable contract this build serves |
| `GET /healthz` | Liveness: the process is up |
| `GET /readyz` | Readiness: database reachable as a role that cannot bypass isolation, schema current, file store usable. While nobody uses the database its last good answer counts for up to an hour, so that it can sleep |

Operations: `library_search`, `tags_in_use`, `character_inspect`, `reference_retrieve`,
`download_prepare`, `library_export` (read); `character_define`, `scene_define`, `upload_prepare`, `reference_save`, `reference_correct`,
`project_update`, `scene_anchor_set`, `library_rename`, `library_remove` (write); `service_status` (public).

## What is missing

Said plainly, so nobody plans around something that is not there.

- **No undo and no import.** An agent can only ask for a deletion; a person decides on `/approve`, and what they delete there is
  gone from the library. What `library_export` gives is made to build a library again one day; nothing reads it back yet.
- **Deleting a workspace or closing the account is off until you set `ACCOUNT_PAGE=on`.** Then the page `/account` does both, for good. With `BACKUP_STORE` set, a restored backup does not bring it back. A copy you made yourself still has it all.
- **No sharing.** With Google or GitHub each invited person has their own workspaces and nobody else's. With a password
  there is one owner, whose address cannot be changed later.
- **No library browser and no thumbnails.** The pages set things up; agents do the rest.
- **Backups are off until you give them a place.** Then `backup create`, `check` and `restore` are there, and a deletion survives a restore;
  [docs/operations/backup.md](docs/operations/backup.md) says how. Without them, copy the database and the media volume (or bucket) yourself, and
  know that bringing such a copy back also brings back what was deleted since.
- **An interrupted upload starts over.** Very large files hold one connection open for their whole length.
- **Files are not encrypted by Model Me** beyond what your disk or bucket does. Whoever has the machine has the library.
- **Rate limits live in the process's memory.** They reset on restart and are per instance.
- **Provisional:** the list of file formats, the 2 GB default file limit, the one-day cleanup of abandoned uploads, and the rate limits.
- `MODEL_ME_EDITION=cloud` is what the hosted service runs with: a trial and a paid plan through Stripe, a limit on storage, and mails through Resend. Its code
  is here because it is part of the same program. You do not need it, and without this setting none of it is loaded.

## Configuration

The app needs the runtime database address and a session secret. Everything else has a
safe default. In Compose the secrets are files under `.local/` and the names below take a
`MODEL_ME_` prefix where noted.

| Setting | Default | Notes |
| --- | --- | --- |
| `APP_DATABASE_URL` *or* `DB_HOST`, `DB_NAME`, `DB_APP_PASSWORD_FILE` (`DB_PORT`) | none | Required by the app. The user must be `model_me_app`, the role that cannot bypass isolation. May be a pooled address. Parameters that would override the user, password, host, port or database are refused. |
| `DATABASE_URL` *or* `DB_HOST`, `DB_NAME`, `DB_USER`, `DB_PASSWORD_FILE` (`DB_PORT`) | none | Required by `migrate` only: the database owner, on a direct connection. Given `APP_DATABASE_URL` or `DB_APP_PASSWORD_FILE` as well, `migrate up` sets the app role's password from it. |
| `AUTH_SECRET` *or* `AUTH_SECRET_FILE` | none | Required. At least 32 characters. Signs the owner's session cookie. |
| `GOOGLE_CLIENT_ID` with `GOOGLE_CLIENT_SECRET` (or `_FILE`) | none | Turns on Continue with Google. Both or neither. In Compose this and the next two are `MODEL_ME_…`, without the `_FILE` form. |
| `GITHUB_CLIENT_ID` with `GITHUB_CLIENT_SECRET` (or `_FILE`) | none | Turns on Continue with GitHub. Both or neither. |
| `SIGN_IN_EMAILS` | none | Invited addresses, separated by commas, in any case. Required as soon as a provider is on, unless `SIGN_UP` is `open`. No wildcards. |
| `SIGN_UP` | `invitation` | `open`: whoever signs in with Google or GitHub gets an account and a first private workspace. Needs a provider, `ACCOUNT_PAGE=on` and the next four. See [Open sign-up](#open-sign-up-and-shutting-somebody-out). In Compose this and the next four rows are `MODEL_ME_…`. |
| `TERMS_VERSION`, `TERMS_URL`, `PRIVACY_URL` | none | What a new person agrees to: a version of your own, such as a date, and the two `https` addresses. Required with `SIGN_UP=open` and with `ASK_TERMS=on`. |
| `ASK_TERMS` | `off` | `on` asks people who had an account before, once, on `/library` and `/start`, to agree to these texts. Nothing waits for their answer. |
| `ACCOUNT_PAGE` | `off` | `on`: people delete their workspaces and close their account on `/account`, for good. Required with `SIGN_UP=open`. In the Cloud edition it needs `BACKUP_STORE`. See [The account page](#the-account-page). |
| `SUPPORT_EMAIL` | none | Who a person who is shut out can write to. Shown on the sign-in page. Required with `SIGN_UP=open`. |
| `PASSWORD_SIGN_IN` | on without a provider, off with one | `on` adds the owner's email and password beside a provider. In Compose: `MODEL_ME_PASSWORD_SIGN_IN`. |
| `HOST`, `PORT` | `127.0.0.1`, `8787` | A non-loopback `HOST` requires `ALLOWED_HOSTS` and `PUBLIC_URL`. |
| `ALLOWED_HOSTS` | loopback names | Hostnames accepted in `Host`. In Compose: `MODEL_ME_ALLOWED_HOSTS`. |
| `ALLOWED_ORIGINS` | same as `ALLOWED_HOSTS` | Hostnames accepted in a browser `Origin` on the operation routes, answered with CORS on REST. In Compose: `MODEL_ME_ALLOWED_ORIGINS`. |
| `PUBLIC_URL` | the loopback address | The address agents use; builds `mcpUrl`. In Compose: `MODEL_ME_PUBLIC_URL`. |
| `BROWSER_ORIGINS` | `PUBLIC_URL` | Exact origins (scheme, host, port) the owner's browser may call the account API from. No wildcards. Sign-in with a provider works at the first one. In Compose: `MODEL_ME_BROWSER_ORIGINS`. |
| `TRUSTED_PROXY_HOPS`, `BROWSER_PROXY_HOPS` | `0`, `0` | How many `X-Forwarded-For` entries to trust: in front of the app, and additionally on the website's forwarding path. In Compose: `MODEL_ME_…`. |
| `MEDIA_STORE` | `local` | Must be set when any `S3_…` setting is present, so that files never land on the container's own disk by mistake. `s3` for a private S3-compatible bucket; then `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` (or `_FILE` forms) are required and `S3_REGION` defaults to `auto`. The endpoint must be `https` unless it is on this machine. |
| `MEDIA_ROOT` | `./.local/media` | Local file directory (a volume in Compose). Unused with `MEDIA_STORE=s3`. |
| `MAX_UPLOAD_BYTES` | `2147483648` | Per-file limit. Provisional default. In Compose: `MODEL_ME_MAX_UPLOAD_BYTES`. |
| `UPLOAD_ABANDON_AFTER_SECONDS` | `86400` | Uploads never finished or never saved are removed after this long. Provisional. |
| `DB_POOL_MAX` | `10` | 1–50 connections. |
| `DB_CONNECTION_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS` | `5000`, `15000` | Apply to the server and to `migrate up` and `migrate status`. |
| `MIGRATION_STATEMENT_TIMEOUT_MS` | `300000` | Limit for one statement inside a migration file. A second `migrate up` waits 60 s for the first; if it gives up (`lock_timeout`, exit 1) it changed nothing, so run it again. |
| `SHUTDOWN_GRACE_MS` | `10000` | How long in-flight requests may finish after SIGTERM. |
| `AGENT_CALLS_PER_MINUTE` | `1000` | How often one agent may call in a minute, on all ways in together, from 10 to 1000000; all agents of a workspace together three times as often. A safeguard against an agent in a loop, not a quota. In Compose: `MODEL_ME_AGENT_CALLS_PER_MINUTE`. |
| `MAX_BODY_BYTES` | `65536` | JSON request body bound, both transports. File uploads use `MAX_UPLOAD_BYTES`. |
| `SENTRY_DSN` | none | Turns on error reports to Sentry. In Compose this and the next four are `MODEL_ME_…`. |
| `SENTRY_ENVIRONMENT`, `SENTRY_RELEASE` | `production`, `model-me-core@<version>` | Labels on each report. |
| `POSTHOG_KEY` | none | Turns on usage counts to PostHog. The project key (`phc_…`), never a personal one. |
| `POSTHOG_HOST` | `https://us.i.posthog.com` | For example `https://eu.i.posthog.com`. |
| `MODEL_ME_EDITION` | `community` | `cloud` adds storage limits, trial and billing, and needs the settings below. |
| `BACKUP_STORE` and the other `BACKUP_…` settings | none | Backups and the removal log, in a folder or a second bucket. Off unless set. All of them are in [docs/operations/backup.md](docs/operations/backup.md#set-it-up). |

### The Cloud edition

Community reads none of these. With `MODEL_ME_EDITION=cloud` the service refuses to start and names what is missing. It also needs `MEDIA_STORE=s3` and
sign-in with Google or GitHub. Stripe has to have one product with two prices, an endpoint for its messages and the customer portal, and Resend a domain
that is verified.

| Setting | Default | Notes |
| --- | --- | --- |
| `STRIPE_SECRET_KEY` *or* `STRIPE_SECRET_KEY_FILE` | none | A key of Stripe's test environment (`sk_test_…` or `rk_test_…`). |
| `STRIPE_LIVE_PAYMENTS` | none | **Needs the owner's approval.** A live key is refused unless this is exactly `approved-by-owner`. With it, real cards are charged. |
| `STRIPE_WEBHOOK_SECRET` *or* `…_FILE` | none | The secret (`whsec_…`) of the endpoint at `<PUBLIC_URL>/v1/billing/stripe-events`. |
| `STRIPE_PRICE_MONTHLY`, `STRIPE_PRICE_YEARLY` | none | The ids (`price_…`) of $29 every month and $276 every year. Another amount at Stripe sends nobody to pay. |
| `STRIPE_AUTOMATIC_TAX` | `off` | `on` lets Stripe add tax where it applies, and says so on `/plan`. It needs the tax settings and registrations at Stripe, and prices without tax in them. |
| `RESEND_API_KEY` *or* `…_FILE`, `MAIL_FROM` | none | For the mails about storage, at 80 and 95 percent, and those of `DELETE_AFTER_PLAN`. For example `Model Me <hello@example.com>`. |
| `DELETE_AFTER_PLAN` | `off` | **`on` deletes files for good**: 30 days after a trial or plan has ended, after two mails, of which the later one was accepted seven days before. It needs `ACCOUNT_PAGE=on`, and with it backups. `node dist/cli/account.js countdowns` lists what is due and deletes nothing. The website has to say it too, with `MODEL_ME_DELETE_AFTER_PLAN=on`. |
| `BILLING_CHECK_SECONDS` | `60` | How soon it is looked again while something is due: a plan to check with Stripe, a mail, a deletion. With nothing due the database is asked about once an hour, 1 to 3600. |
| `STRIPE_API_URL`, `RESEND_API_URL` | the services themselves | For tests: a stand-in on this machine, and nowhere else. |

`npm run storage:recount` (in a container `node dist/cli/storage-recount.js`) works out again what every workspace stores, in every edition.

## Monitoring

Off unless you set it up. `SENTRY_DSN` sends reports of faults to a Sentry project of yours, `POSTHOG_KEY` sends counts of outcomes to a
PostHog project of yours. Neither ever sends names, descriptions, tags, search words, file names, media, keys, codes, addresses or
the message of an error. [docs/monitoring.md](docs/monitoring.md) lists every event and field.

## Develop

Needs Node 24 and Docker.

```sh
npm ci
npm run lint && npm run typecheck
npm test                 # unit tests, without a database
npm run test:pg          # integration tests against a disposable PostgreSQL
npm run test:s3          # the private object store against a disposable S3-compatible server
npm run build
npm run smoke:compose && npm run acceptance:compose    # a clean install in Docker, and an owner with two agents on it
cd web && npm ci && npx playwright install chromium && npm run check    # the pages an installation serves
```

Running without Docker: `DATABASE_URL=postgres://… APP_DATABASE_URL=postgres://model_me_app:…@… npm run migrate up`,
then `APP_DATABASE_URL=… AUTH_SECRET_FILE=… node src/server.ts`,
and `APP_DATABASE_URL=… npm run setup:code` for the link. The pages are built once with `cd web && npm ci && npm run build:installed`.

- [docs/frontend-contract.md](docs/frontend-contract.md): the API, for whoever writes a client
- [SKILL.md](SKILL.md): one page of guidance for agents using a library
- [CONTRIBUTING.md](CONTRIBUTING.md): how to change things, and what to do with a change of yours
- [SECURITY.md](SECURITY.md): how to report a security problem

## License

[GNU Affero General Public License, version 3 only](LICENSE). You may use, change and pass on this program, also for money. If you
pass it on, or let others use a changed version over a network, you have to offer them your source under the same license.

**The Model Me name and logo are not covered by the license.** [NOTICE](NOTICE) has the details and the work of others that
is in here; [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists the packages it uses.

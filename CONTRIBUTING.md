# Contributing

Reports of what goes wrong are welcome, and so are questions. Say what you did, what you expected and what happened, with the
version (`service_status` shows it). Never put a key, a password, a setup link or somebody's picture into a report. A security
problem goes to the address in [SECURITY.md](SECURITY.md) and not into a public report.

**We cannot take code from outside yet.** It is not decided on what terms, and code taken before that could not be sorted out
afterwards. Until this page says otherwise, please describe the change instead of sending it. Your own copy is yours to
change under the [license](LICENSE).

## How this repository comes about

It is a copy of the part of our repository that a self-hosted installation needs, without its history and without the hosted
website. Some comments point at things that stayed there:

- `decision 0009`, `docs/wiki/decisions/…` and `AGENTS.md`: our own records. What they say about how the code behaves is also in the code
  and its tests.
- `AGE-130` and the like: numbers of our tasks.
- `web/` holds only the pages an installation serves: sign in, start, connect and approve.

## Rules that the code keeps

- **Protected operations fail closed.** No development bypass, no shared token, no default administrator.
- **The database keeps workspaces apart**, with forced row-level security under the role `model_me_app`. Never connect the service as another role.
- **One registry, two transports.** An operation is listed in `src/ops/index.ts`, and REST and MCP both call it through `executeOperation`.
- **Nothing sensitive leaves the process**, in an answer or in a log. A failure is logged through `src/diagnostics.ts`.
- **No outbound call unless the operator configures one.** `test/unit/community.test.ts` and `test/integration/alone.test.ts` hold this.
- **Migrations are only ever added.** Changing one that ran makes every installation refuse the next update.

## Working on it

Write the failing test first, make it pass, tidy. Before you share a change, run:

```sh
npm ci && npm run lint && npm run typecheck && npm test \
  && npm run contract:check && npm run links:check && npm run test:pg && npm run test:s3 \
  && npm run build && npm run smoke:compose && npm run smoke:compose:proxy \
  && npm run acceptance:compose
```

`npm run links:check` needs a git repository. For the pages: `cd web && npm ci && npx playwright install chromium && npm run check`.

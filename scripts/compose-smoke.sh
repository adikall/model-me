#!/usr/bin/env bash
# Clean Compose smoke test. Builds the image and starts an isolated stack (own project
# name, own volumes, own password, own loopback port), then proves:
#   initial migrations · both transports · loopback-only exposure · non-root runtime ·
#   no credentials in image, environment or logs · database outage and recovery ·
#   restart with persistent database and media volumes · graceful stop.
#
# Two modes, both run in CI:
#   scripts/compose-smoke.sh                 default hosts (localhost, 127.0.0.1)
#   MODEL_ME_SMOKE_HOSTS=a.test,b.test ...   behind-a-proxy hosts that exclude loopback:
#                                            the stack must still become healthy, every
#                                            listed host is served, loopback names are refused
#
# Everything it creates is removed on exit. It never touches another Compose project.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

project="model-me-smoke-$$"
work="$(mktemp -d)"
export MODEL_ME_SECRETS_DIR="$work/secrets"
export MODEL_ME_PORT="${MODEL_ME_SMOKE_PORT:-$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")}"
base="http://127.0.0.1:${MODEL_ME_PORT}"
# The Host every request carries. In proxy mode it is the first configured public name,
# sent to the loopback port exactly as a reverse proxy on this machine would.
custom_hosts="${MODEL_ME_SMOKE_HOSTS:-}"
if [ -n "$custom_hosts" ]; then
  export MODEL_ME_ALLOWED_HOSTS="$custom_hosts"
  primary_host="${custom_hosts%%,*}"
  mode="custom hosts ($custom_hosts)"
else
  unset MODEL_ME_ALLOWED_HOSTS
  primary_host="127.0.0.1"
  mode="default hosts"
fi
unset MODEL_ME_GOOGLE_CLIENT_ID MODEL_ME_GOOGLE_CLIENT_SECRET MODEL_ME_GITHUB_CLIENT_ID MODEL_ME_GITHUB_CLIENT_SECRET MODEL_ME_SIGN_IN_EMAILS MODEL_ME_PASSWORD_SIGN_IN MODEL_ME_SIGN_UP MODEL_ME_ACCOUNT_PAGE
# Off by default, and switched on through Compose in the other mode.
account_page=off
if [ -n "$custom_hosts" ]; then account_page=on; export MODEL_ME_ACCOUNT_PAGE=on; fi
unset MODEL_ME_SENTRY_DSN MODEL_ME_SENTRY_ENVIRONMENT MODEL_ME_SENTRY_RELEASE MODEL_ME_POSTHOG_KEY MODEL_ME_POSTHOG_HOST
unset MODEL_ME_ALLOWED_ORIGINS
dc() { docker compose -p "$project" "$@"; }
# grep -q that reads its input to the end. Plain "command | grep -q" stops at the first match, the
# command can then fail on the closed pipe, and pipefail turns a match into a failure (or hides a leak).
has() { local text; text="$(cat)"; grep -q "$@" <<<"$text"; }

step() { printf '\n== %s\n' "$*"; }
fail() { printf 'SMOKE FAILED: %s\n' "$*" >&2; exit 1; }

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    echo "--- compose ps" >&2; dc ps -a >&2 || true
    echo "--- app and migrate logs (tail)" >&2; dc logs --no-color --tail 60 app migrate >&2 || true
  fi
  dc down --volumes --remove-orphans --rmi local >/dev/null 2>&1 || true
  rm -rf "$work"
  exit "$status"
}
trap cleanup EXIT

req() { curl -s --max-time 5 -H "Host: $primary_host" "$@"; }
http_code() { req -o /dev/null -w '%{http_code}' "$@" || true; }
# Like http_code, but with the Host given as the first argument.
http_code_as() { local as="$1"; shift; curl -s --max-time 5 -o /dev/null -w '%{http_code}' -H "Host: $as" "$@" || true; }
smoke_client() { MODEL_ME_KEY="$agent_key" node scripts/smoke-client.mjs "$base" "$1" "$primary_host"; }
wait_for_code() { # url expected-code seconds
  for _ in $(seq 1 "$3"); do
    [ "$(http_code "$1")" = "$2" ] && return 0
    sleep 1
  done
  fail "$1 did not return $2 within $3s (last: $(http_code "$1"))"
}
psql_db() { dc exec -T db psql -U modelme -d modelme -qtAc "$1"; }

step "mode: $mode"

step "prepare an isolated installation"
scripts/init-local.sh >/dev/null
password="$(cat "$MODEL_ME_SECRETS_DIR/db_password")"
app_password="$(cat "$MODEL_ME_SECRETS_DIR/db_app_password")"
auth_secret="$(cat "$MODEL_ME_SECRETS_DIR/auth_secret")"
[ "${#password}" -ge 32 ] && [ "${#app_password}" -ge 32 ] && [ "${#auth_secret}" -ge 32 ] || fail "secret files were not created"
leaks() { has -F -e "$password" -e "$app_password" -e "$auth_secret"; }

step "build and start from nothing; --wait requires the app's own health probe to pass"
dc up -d --build --wait --quiet-pull
[ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q app)")" = healthy ] || fail "app container is not healthy"

step "initial migrations ran once, through the explicit migrate step"
dc logs --no-color migrate | has '"event":"migrate.complete","applied":\["V0001__foundation","V0002__access","V0003__library","V0004__media_cleanup","V0005__text_folding","V0006__sign_in_methods","V0007__agent_sign_in","V0008__password_sign_in","V0009__file_names","V0010__export_addresses","V0011__answers_of_a_reference","V0012__removal_requests","V0013__uploads_of_several_files","V0014__main_files","V0015__projects","V0016__pictures","V0018__removal_outbox","V0019__open_sign_up","V0020__closing","V0021__storage_used","V0022__billing","V0023__plan_endings","V0024__after_plan","V0025__certain_readings","R__set_updated_at"\]' \
  || fail "migrate did not report the initial migrations"
ledger_before="$(psql_db "SELECT string_agg(name || '@' || applied_at, ',' ORDER BY name) FROM model_me_meta.schema_migrations")"
instance_before="$(psql_db "SELECT instance_id FROM model_me.instance")"
[ -n "$ledger_before" ] && [ -n "$instance_before" ] || fail "ledger or instance row missing"

step "health, readiness and both transports"
[ "$(http_code "$base/healthz")" = 200 ] || fail "healthz"
[ "$(req "$base/readyz")" = '{"status":"ready","checks":{"database":"ok","schema":"current","media":"ok"}}' ] || fail "readyz body"
owner() { req -b "$work/cookies" -c "$work/cookies" -H 'Sec-Fetch-Site: same-origin' -H 'content-type: application/json' --data-binary @- "$base$1"; }
setup_code="$(dc exec -T app node dist/cli/setup-code.js | sed -n 's/^Setup code: //p' | tr -d '\r')"
owner_password="five quiet harbours in the rain"
printf '{"setupCode":"%s","email":"smoke@example.test","password":"%s"}' "$setup_code" "$owner_password" | owner /v1/account/setup | has '"signedIn":true' || fail "the setup code did not make the owner's account"
printf '{"email":"smoke@example.test","password":"%s"}' "$owner_password" | owner /api/auth/sign-in/email | has '"url":"/library"' || fail "the email address and the password did not sign the owner in"
workspace_id="$(printf '{"name":"Smoke"}' | owner /v1/workspaces | sed -n 's/.*"workspaceId":"\([^"]*\)".*/\1/p')"
closing="$(printf '{"workspaceId":"%s"}' "$workspace_id" | owner /v1/account/closing)"
if [ "$account_page" = on ]; then
  has '"name":"Smoke"' <<<"$closing" || fail "the account page is on, and does not say what a workspace holds"
else
  has '"code":"not_found"' <<<"$closing" || fail "the account page must be off by default"
fi
agent_key="$(printf '{"workspaceId":"%s","name":"Smoke"}' "$workspace_id" | owner /v1/agents | sed -n 's/.*"key":"\([^"]*\)".*/\1/p')"
[ -n "$agent_key" ] || fail "no agent key was made"
smoke_client ready
for page in login start connect; do
  [ "$(http_code "$base/$page")" = 200 ] || fail "the page /$page is not served"
done
req -D - -o /dev/null "$base/login" | has -i "^content-security-policy: default-src 'none'; script-src 'self'" || fail "the pages carry no content security policy"
script="$(req "$base/login" | grep -o '/assets/app/start-[A-Z0-9]*\.js' | head -n 1)"
[ -n "$script" ] && [ "$(http_code "$base$script")" = 200 ] || fail "the script of the pages is not served"

step "host allowlist: every configured host is served, nothing else is"
if [ -n "$custom_hosts" ]; then
  IFS=',' read -r -a host_list <<< "$custom_hosts"
  [ "${#host_list[@]}" -ge 2 ] || fail "proxy mode needs at least two hosts to prove that all of them work"
  for host in "${host_list[@]}"; do
    [ "$(http_code_as "$host" "$base/readyz")" = 200 ] || fail "configured host $host is not served"
    [ "$(http_code_as "$host:443" "$base/healthz")" = 200 ] || fail "configured host $host with a port is not served"
  done
  # Loopback names are not in the list, so they are refused: the health probe did not open a side door.
  for host in "127.0.0.1:${MODEL_ME_PORT}" localhost "[::1]"; do
    [ "$(http_code_as "$host" "$base/readyz")" = 403 ] || fail "unlisted loopback Host $host was not refused on readyz"
    [ "$(http_code_as "$host" "$base/healthz")" = 403 ] || fail "unlisted loopback Host $host was not refused on healthz"
  done
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 "$base/readyz")" = 403 ] || fail "a plain loopback request must be refused in proxy mode"
  [ "$(http_code -H "Origin: https://${host_list[1]}" "$base/healthz")" = 200 ] || fail "origin of a configured host"
  [ "$(http_code -H "Origin: http://127.0.0.1:${MODEL_ME_PORT}" "$base/healthz")" = 403 ] || fail "loopback origin must be refused in proxy mode"
else
  [ "$(http_code_as "localhost:${MODEL_ME_PORT}" "$base/readyz")" = 200 ] || fail "localhost is a default host"
  [ "$(http_code_as "models.example.test" "$base/readyz")" = 403 ] || fail "an unlisted host must be refused"
fi
dc exec -T app node dist/cli/healthcheck.js || fail "the container health probe failed"

step "invalid requests are rejected with sanitized errors"
[ "$(http_code -X POST -H 'content-type: application/json' -d '{"x":1}' "$base/v1/ops/service_status")" = 400 ] || fail "invalid input"
[ "$(http_code -X POST -H 'content-type: application/json' -d '{nope' "$base/v1/ops/service_status")" = 400 ] || fail "malformed json"
[ "$(http_code -X POST -H 'content-type: application/json' -d '{}' "$base/v1/ops/no_such_operation")" = 404 ] || fail "unknown operation must be 404"
[ "$(http_code -X POST -H 'content-type: application/json' -d '{}' "$base/v1/ops/library_search")" = 401 ] || fail "a library operation without a key must be 401"
[ "$(http_code -X POST -H 'content-type: application/json' -H 'Authorization: Bearer mmk_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' -d '{}' "$base/v1/ops/library_search")" = 401 ] || fail "an unknown key must be 401"
[ "$(http_code "$base/v1/files/references/ref_00000000000000000000000000")" = 401 ] || fail "a file download without a key must be 401"
[ "$(http_code "$base/v1/workspaces/activity?workspaceId=wsp_00000000000000000000000000")" = 401 ] || fail "an account route without a session must be 401"
[ "$(http_code -X POST -H 'content-type: application/json' -H 'Origin: https://evil.example' -d '{}' "$base/v1/account/setup")" = 403 ] || fail "an account route from another origin must be refused"
[ "$(http_code_as evil.example "$base/healthz")" = 403 ] || fail "host allowlist"
[ "$(http_code -H 'Origin: https://evil.example' "$base/healthz")" = 403 ] || fail "origin allowlist"

step "exposure: app on loopback only, database not published"
[ "$(dc port app 8787)" = "127.0.0.1:${MODEL_ME_PORT}" ] || fail "app is not bound to loopback only: $(dc port app 8787)"
published="$(docker ps --filter "label=com.docker.compose.project=$project" --format '{{.Label "com.docker.compose.service"}}={{.Ports}}')"
echo "$published" | grep '^db=' | grep -q -- '->' && fail "database port is published: $published"
echo "$published" | grep -Eq '0\.0\.0\.0:|\[::\]:' && fail "a port is published beyond loopback: $published"

step "runtime is unprivileged with a read-only root filesystem"
[ "$(dc exec -T app id -u)" != 0 ] || fail "app runs as root"
dc exec -T app sh -c 'touch /app/probe 2>/dev/null' && fail "application directory is writable"

step "no credentials in the image, the container environment or the logs"
app_id="$(dc ps -q app)"
docker inspect "$app_id" | leaks && fail "a secret is present in container configuration"
docker history --no-trunc --format '{{.CreatedBy}}' model-me-core:local | leaks && fail "a secret is present in image history"
docker run --rm --entrypoint sh model-me-core:local -c 'env; cat /app/package.json; ls -R /app/dist /app/migrations /app/contract /app/pages' | has -iE "$password|password=|secret=|token=" \
  && fail "credential-like material in image"
dc logs --no-color | leaks && fail "a secret is present in logs"

step "least privilege: the app holds only the restricted role, which cannot bypass row level security"
[ "$(dc exec -T app ls /run/secrets | sort | tr '\n' ' ')" = "auth_secret db_app_password " ] || fail "the app container holds a secret it should not: $(dc exec -T app ls /run/secrets | tr '\n' ' ')"
[ "$(psql_db "SELECT rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb FROM pg_roles WHERE rolname = 'model_me_app'")" = f ] || fail "the application role is privileged"
[ "$(psql_db "SELECT count(*) FROM pg_stat_activity WHERE application_name = 'model-me-core' AND usename <> 'model_me_app'")" = 0 ] || fail "the app is connected as a role other than model_me_app"
[ "$(psql_db "SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'model_me' AND c.relkind = 'r' AND c.relname IN ('workspaces','agents','characters','scenes','media','refs','ref_labels','ref_tags','ref_character_tags','mutations') AND c.relrowsecurity AND c.relforcerowsecurity")" = 10 ] || fail "row level security is not forced on every workspace table"

step "the owner setup command runs as a one-off inside the running container and prints a code"
dc exec -T app node dist/cli/setup-code.js | has -E '^Setup code: [0-9A-Z]{5}(-[0-9A-Z]{5}){3}$' || fail "no setup code was printed"
dc logs --no-color app | has -E '[0-9A-Z]{5}(-[0-9A-Z]{5}){3}|smoke@|harbours' && fail "a setup code, the email address or the password reached the service log"

step "database outage: live, not ready, no diagnostics; then recovery"
dc stop db >/dev/null
wait_for_code "$base/readyz" 503 30
[ "$(http_code "$base/healthz")" = 200 ] || fail "healthz must stay 200 during a database outage"
outage="$(req -D - "$base/readyz")"
echo "$outage" | grep -qi '^retry-after: 5' || fail "readyz 503 lacks Retry-After"
echo "$outage" | grep -q '"database":"unavailable","schema":"unknown"' || fail "readyz outage body"
echo "$outage" | grep -qiE 'ECONN|ENOTFOUND|EAI_|getaddrinfo|5432|stack|modelme' && fail "readyz leaks diagnostics"
smoke_client not-ready
dc exec -T app node dist/cli/healthcheck.js && fail "the health probe must fail while the database is down"
dc start db >/dev/null
wait_for_code "$base/readyz" 200 60

step "persistence across a full restart"
dc exec -T app sh -c 'echo persisted > /var/lib/model-me/media/.smoke-marker'
dc stop app >/dev/null
[ "$(docker inspect -f '{{.State.ExitCode}}' "$app_id")" = 0 ] || fail "app did not stop gracefully (exit $(docker inspect -f '{{.State.ExitCode}}' "$app_id"))"
dc logs --no-color app | has '"event":"server.stopped"' || fail "no graceful shutdown log"
dc down >/dev/null
dc up -d --wait --quiet-pull
[ "$(psql_db "SELECT instance_id FROM model_me.instance")" = "$instance_before" ] || fail "database volume did not persist"
[ "$(psql_db "SELECT string_agg(name || '@' || applied_at, ',' ORDER BY name) FROM model_me_meta.schema_migrations")" = "$ledger_before" ] \
  || fail "migrations were re-applied on restart"
dc logs --no-color migrate | has '"event":"migrate.complete","applied":\[\]' || fail "second migrate run was not a no-op"
[ "$(dc exec -T app cat /var/lib/model-me/media/.smoke-marker)" = persisted ] || fail "media volume did not persist"
wait_for_code "$base/readyz" 200 30
smoke_client ready

step "no credentials in logs after the whole run"
dc logs --no-color | leaks && fail "a secret is present in logs"

step "the image holds the pages and nothing else of the website"
of_pages="$(docker run --rm --entrypoint sh model-me-core:local -c 'find /app/pages -type f; ls /app')"
printf '%s' "$of_pages" | has -E 'study|index|privacy|terms|\.webp|^web$' && fail "the image holds more of the website than its pages: $of_pages"

step "the image holds the guidance for agents, byte for byte"
docker run --rm --entrypoint cat model-me-core:local /app/SKILL.md | cmp - SKILL.md || fail "SKILL.md in the image is not the one of this checkout"

printf '\nCOMPOSE SMOKE PASSED (%s)\n' "$mode"

#!/usr/bin/env bash
# The acceptance test for a first usable private library, on a clean Compose installation
# with real files. It builds the image, starts an isolated stack from nothing (own project
# name, own volumes, own secrets, own loopback port), and then walks through what a real
# owner and real agents do, using only what they have:
#
#   the owner   the setup command inside the running container, then the account API
#   agents      the official MCP client connected by signing in or with an agent key, the file command and the curl commands it is given
#
# With MODEL_ME_ACCEPTANCE_BROWSER=1 the first time happens in a real browser, as it does for a
# person: web/tests/installed/walk.spec.ts opens the link, makes the account and allows an agent.
# That needs `npm ci` and Chromium for Playwright in web/. CI does it this way.
#
# The steps and their assertions are in test/acceptance/flow.ts. Everything this script
# creates is removed on exit. It never touches another Compose project.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"

project="model-me-acceptance-$$"
work="$(mktemp -d)"
export MODEL_ME_SECRETS_DIR="$work/secrets"
export MODEL_ME_PORT="${MODEL_ME_ACCEPTANCE_PORT:-$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")}"
unset MODEL_ME_GOOGLE_CLIENT_ID MODEL_ME_GOOGLE_CLIENT_SECRET MODEL_ME_GITHUB_CLIENT_ID MODEL_ME_GITHUB_CLIENT_SECRET MODEL_ME_SIGN_IN_EMAILS MODEL_ME_PASSWORD_SIGN_IN MODEL_ME_SIGN_UP MODEL_ME_ACCOUNT_PAGE
unset MODEL_ME_SENTRY_DSN MODEL_ME_SENTRY_ENVIRONMENT MODEL_ME_SENTRY_RELEASE MODEL_ME_POSTHOG_KEY MODEL_ME_POSTHOG_HOST
unset MODEL_ME_ALLOWED_HOSTS MODEL_ME_ALLOWED_ORIGINS MODEL_ME_PUBLIC_URL MODEL_ME_BROWSER_ORIGINS MODEL_ME_TRUSTED_PROXY_HOPS MODEL_ME_BROWSER_PROXY_HOPS MODEL_ME_MAX_UPLOAD_BYTES
base="http://127.0.0.1:${MODEL_ME_PORT}"
dc() { docker compose -p "$project" "$@"; }
# grep -q that reads its input to the end. Plain "command | grep -q" stops at the first match, the
# command can then fail on the closed pipe, and pipefail turns a match into a failure (or hides a leak).
has() { local text; text="$(cat)"; grep -q "$@" <<<"$text"; }
fail() { printf 'ACCEPTANCE FAILED: %s\n' "$*" >&2; exit 1; }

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

printf '== clean install: secrets, image, database, migrations\n'
scripts/init-local.sh >/dev/null
dc up -d --build --wait --quiet-pull
[ "$(docker inspect -f '{{.State.Health.Status}}' "$(dc ps -q app)")" = healthy ] || fail "app container is not healthy"

# Six files are saved, and the walk-through ends by removing one of them.
saved=5
if [ "${MODEL_ME_ACCEPTANCE_BROWSER:-}" = 1 ]; then
  printf '\n== the first time, in a browser\n'
  export MODEL_ME_OWNER_EMAIL="acceptance@example.test" MODEL_ME_OWNER_PASSWORD="six quiet lanterns over water"
  (cd web && MODEL_ME_INSTALLATION_URL="$base" MODEL_ME_SETUP_COMMAND="docker compose --project-directory '$root' -p '$project' exec -T app node dist/cli/setup-code.js" \
    npx playwright test -c playwright.installed.config.ts --output "$work/browser")
  saved=6
fi
node test/acceptance/compose.ts "$base" docker compose -p "$project" exec -T app node dist/cli/setup-code.js

printf '\n== after the run: what was written down, and what was not\n'
logs="$(dc logs --no-color)"
# Nothing an owner or agent supplied may appear in any log: codes, keys, names, descriptions, tags or file names.
if printf '%s' "$logs" | has -Ei 'mmk_|[0-9A-Z]{5}(-[0-9A-Z]{5}){3}|acceptance@|lanterns|mina|ilse|kitchen|studio|rooftop|cream|dusk|portrait|face\.jpg|side\.png|clip\.mp4|voice\.wav|still\.webp'; then
  fail "user-supplied text, a key or a code reached the logs"
fi
for name in db_password db_app_password auth_secret; do
  printf '%s' "$logs" | has -F "$(cat "$MODEL_ME_SECRETS_DIR/$name")" && fail "$name reached the logs"
done
echo "logs contain no key, code, email address, password, name, description, tag, file name or secret"
# Beside each picture lie the small ones made from it, under its name and an ending.
files="$(dc exec -T app sh -c 'find /var/lib/model-me/media -type f ! -name "*.*" | wc -l')"
[ "$files" -eq "$saved" ] || fail "expected the $saved saved files in the media volume, found $files"
orphans="$(dc exec -T app sh -c 'find /var/lib/model-me/media -type f -name "*.*" | while read -r small; do [ -f "${small%.*}" ] || echo "$small"; done | wc -l')"
[ "$orphans" -eq 0 ] || fail "$orphans small pictures are left without their file"
dc exec -T app sh -c 'find /var/lib/model-me/media -type f' | has -Ei 'mina|face|side|clip|voice|still|\.(jpg|png|mp4|wav|webp)$' && fail "a stored file is named after what it holds"
echo "media volume holds exactly the $saved saved files, under opaque names; the refused upload and the removed file left nothing behind"

printf '\nCOMPOSE ACCEPTANCE PASSED\n'

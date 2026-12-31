#!/usr/bin/env bash
# The way of docs/operations/backup.md on a clean Compose install: set up backups, save, back up,
# remove, lose the whole installation, restore into an empty one, and see that the removed file
# stays away. Everything it creates is removed on exit.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$root"
work="$(mktemp -d)"
project="model-me-backup-$$"
export COMPOSE_FILE=compose.yaml:compose.backup.yaml
export MODEL_ME_SECRETS_DIR="$work/secrets" MODEL_ME_BACKUP_DIR="$work/backups"
export MODEL_ME_PORT="$(node -e "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()})")"
base="http://127.0.0.1:${MODEL_ME_PORT}"
dc() { docker compose -p "$project" "$@"; }
backup() { dc run --rm -T backup "$@"; }
# The files in the place belong to user 1000 and nobody else may read them, so only that user can look at them or delete them.
as_their_owner() { docker run --rm --user 1000:1000 --network none -v "$MODEL_ME_BACKUP_DIR:/place" --entrypoint "$1" model-me-core:local "${@:2}"; }
step() { printf '\n== %s\n' "$*"; }
fail() { printf 'BACKUP TRIAL FAILED: %s\n' "$*" >&2; exit 1; }
cleanup() {
  status=$?
  [ "$status" -eq 0 ] || dc logs --no-color --tail 40 app migrate >&2 || true
  dc --profile backup down --volumes --remove-orphans >/dev/null 2>&1 || true
  as_their_owner find /place -mindepth 1 -delete >/dev/null 2>&1 || true
  rm -rf "$work" || true
  exit "$status"
}
trap cleanup EXIT
owner() { curl -s --max-time 10 -b "$work/cookies" -c "$work/cookies" -H 'Sec-Fetch-Site: same-origin' -H 'content-type: application/json' --data-binary @- "$base$1"; }
op() { curl -s --max-time 10 -H "Authorization: Bearer $key" -H 'content-type: application/json' --data-binary @- "$base/v1/ops/$1"; }
field() { sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }
connect() { key="$(printf '{"workspaceId":"%s","name":"Trial"}' "$workspace" | owner /v1/agents | field key)"; [ -n "$key" ] || fail "no agent key"; }
save() { # file name, mutation key
  local prepared url upload
  prepared="$(printf '{"fileNames":["%s"]}' "$1" | op upload_prepare)"
  url="$(printf '%s' "$prepared" | grep -o "$base/v1/files/once/[A-Za-z0-9_-]*" | head -n 1)"
  upload="$(printf '%s' "$prepared" | grep -o 'upl_[0-9a-z]*' | head -n 1)"
  [ "$(curl -s -o /dev/null -w '%{http_code}' -T "test/fixtures/media/$1" "$url")" = 201 ] || fail "upload of $1"
  printf '{"mutationKey":"%s","upload":"%s","files":[{"name":"%s","origin":"captured"}]}' "$2" "$upload" "$1" | op reference_save | grep -o 'ref_[0-9a-z]*' | head -n 1
}
password="five quiet harbours in the rain"

step "set up, with a key and a folder for backups"
scripts/init-local.sh >/dev/null
(umask 077 && openssl rand -base64 32 > "$MODEL_ME_SECRETS_DIR/backup_key") && chmod 644 "$MODEL_ME_SECRETS_DIR/backup_key"
mkdir "$MODEL_ME_BACKUP_DIR" && chown 1000:1000 "$MODEL_ME_BACKUP_DIR"
dc up -d --build --wait --quiet-pull
code="$(dc exec -T app node dist/cli/setup-code.js | sed -n 's/^Setup code: //p' | tr -d '\r')"
printf '{"setupCode":"%s","email":"trial@example.test","password":"%s"}' "$code" "$password" | owner /v1/account/setup | grep -q '"signedIn":true' || fail "no account"
workspace="$(printf '{"name":"Trial"}' | owner /v1/workspaces | field workspaceId)"
connect
stays="$(save face.jpg trial:backup:save:0001)"
goes="$(save side.png trial:backup:save:0002)"
[ -n "$stays" ] && [ -n "$goes" ] || fail "nothing was saved"

step "back up, then delete one file for good"
backup create
approval="$(printf '{"mutationKey":"trial:backup:remove:0001","references":[{"referenceId":"%s","expectedVersion":1}]}' "$goes" | op library_remove | sed -n 's/.*approval=\([0-9a-f]*\).*/\1/p')"
seen="$(printf '{"approval":"%s"}' "$approval" | owner /v1/account/approval | field seen)"
printf '{"approval":"%s","delete":true,"seen":"%s"}' "$approval" "$seen" | owner /v1/account/approval/answer | grep -q '"deleted":true' || fail "not deleted"
backup check
[ "$(as_their_owner find /place/media -type f | wc -l)" = 2 ] || fail "the two files are not in the backups"
looked=0
as_their_owner grep -rq -e "$goes" -e "$stays" -e trial@example.test /place || looked=$?
[ "$looked" = 1 ] || fail "something can be read in the backups, or they could not be looked at"
backup restore latest 2>/dev/null && fail "a restore over a running installation must be refused"

step "lose everything but the backups and the secrets, and restore"
dc down --volumes >/dev/null 2>&1
backup list
backup restore latest
dc up -d --wait --quiet-pull
rm -f "$work/cookies"
printf '{"email":"trial@example.test","password":"%s"}' "$password" | owner /api/auth/sign-in/email | grep -q '"url"' || fail "the owner cannot sign in with the old password"
[ "$(printf '{}' | op library_search | field code)" = unauthenticated ] || fail "the old key still opens the library"
connect
found="$(printf '{}' | op library_search)"
printf '%s' "$found" | grep -q "$stays" || fail "the file that stays is not back"
printf '%s' "$found" | grep -q "$goes" && fail "the deleted file came back"
curl -s --max-time 10 -H "Authorization: Bearer $key" "$base/v1/files/references/$stays" | cmp - test/fixtures/media/face.jpg || fail "the file is not the one that was saved"
backup create

printf '\nBACKUP TRIAL PASSED\n'

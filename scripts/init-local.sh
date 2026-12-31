#!/usr/bin/env bash
# Prepares a local Community installation: random database passwords and a session secret
# in files that are ignored by git, and a media directory for running without Docker.
# Prints no secrets and never overwrites an existing one, so it is safe to run again.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
secrets_dir="${MODEL_ME_SECRETS_DIR:-$root/.local/secrets}"

mkdir -p "$secrets_dir" "$root/.local/media"
# The directory is private to you. The file itself is world-readable *inside* that
# directory so the container's unprivileged user can read the mounted secret.
chmod 700 "$secrets_dir"

# db_password      the database owner: used by PostgreSQL itself and by the migrate step
# db_app_password  the restricted role the running service connects as
# auth_secret      signs the owner's session cookie
for name in db_password db_app_password auth_secret; do
  if [ -s "$secrets_dir/$name" ]; then
    echo "kept existing $secrets_dir/$name"
  else
    (umask 077 && head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$secrets_dir/$name")
    chmod 644 "$secrets_dir/$name"
    echo "created $secrets_dir/$name"
  fi
done

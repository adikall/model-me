#!/usr/bin/env bash
# Runs a command against a disposable PostgreSQL container: the exact image, tag and digest
# that compose.yaml runs, read from that file so the two cannot drift apart.
# The container listens on a random loopback port, uses a random password that is never
# printed, keeps its data in memory and is removed when the command exits.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

root="$(cd "$(dirname "$0")/.." && pwd)"
image="$(sed -n 's/^[[:space:]]*image: \(postgres:[^[:space:]]*\)$/\1/p' "$root/compose.yaml" | head -n 1)"
if [ -z "$image" ]; then
  echo "could not read the PostgreSQL image from compose.yaml" >&2
  exit 1
fi
name="model-me-test-pg-$$-$(date +%s)"
password="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" \
  -e POSTGRES_PASSWORD="$password" \
  -e POSTGRES_USER=modelme_test \
  -e POSTGRES_DB=postgres \
  --tmpfs /var/lib/postgresql/data \
  -p 127.0.0.1::5432 \
  "$image" >/dev/null

port="$(docker port "$name" 5432/tcp | head -n 1 | sed 's/.*://')"

ready=0
for _ in $(seq 1 60); do
  # The image restarts PostgreSQL once during initialisation; require a real TCP login.
  if docker exec -e PGPASSWORD="$password" "$name" psql -h 127.0.0.1 -U modelme_test -d postgres -qtAc 'select 1' >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "disposable PostgreSQL did not become ready" >&2
  exit 1
fi

export TEST_DATABASE_URL="postgres://modelme_test:${password}@127.0.0.1:${port}/postgres"
"$@"

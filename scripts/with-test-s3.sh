#!/usr/bin/env bash
# Runs a command against a disposable S3-compatible server (Versity S3 Gateway over a
# temporary directory), pinned by tag and digest. It listens on a random loopback port, uses
# random credentials that are never printed, keeps its data in an anonymous volume (the
# gateway needs extended attributes, which an in-memory mount lacks) and is removed with
# that volume when the command exits. Nothing here is, or talks to, a real storage account.
set -euo pipefail

if [ "$#" -eq 0 ]; then
  echo "usage: $0 <command> [args...]" >&2
  exit 2
fi

image="versity/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158"
name="model-me-test-s3-$$-$(date +%s)"
access="$(head -c 12 /dev/urandom | od -An -tx1 | tr -d ' \n')"
secret="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"

cleanup() { docker rm -f -v "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT

docker run -d --name "$name" \
  -e ROOT_ACCESS_KEY="$access" \
  -e ROOT_SECRET_KEY="$secret" \
  -v /data \
  -p 127.0.0.1::7070 \
  "$image" posix /data >/dev/null

port="$(docker port "$name" 7070/tcp | head -n 1 | sed 's/.*://')"

ready=0
for _ in $(seq 1 60); do
  # Any HTTP answer means it is listening; an unsigned request is answered 403.
  code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 "http://127.0.0.1:${port}/" || true)"
  if [ "$code" != 000 ] && [ -n "$code" ]; then
    ready=1
    break
  fi
  sleep 1
done
if [ "$ready" -ne 1 ]; then
  echo "disposable S3 server did not become ready" >&2
  exit 1
fi

export TEST_S3_ENDPOINT="http://127.0.0.1:${port}"
export TEST_S3_REGION="us-east-1"
export TEST_S3_ACCESS_KEY_ID="$access"
export TEST_S3_SECRET_ACCESS_KEY="$secret"
"$@"

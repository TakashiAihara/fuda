#!/usr/bin/env bash
# Runs a built fuda binary the way a person would: alone in an empty
# directory, keeping its data in a directory, stopped and started again.
#
#   scripts/smoke-binary.sh [dist/fuda]
#
# Passes when the screen and the API answer, and an item written before the
# restart is found by search after it.
set -euo pipefail

binary=$(realpath "${1:-dist/fuda}")
work=$(mktemp -d)
mkdir "$work/tmp"
port=${FUDA_SMOKE_PORT:-18787}
pid=

cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "smoke: $*" >&2
  echo "--- server log" >&2
  cat "$work/log" >&2 || true
  exit 1
}

start() {
  (cd "$work" && TMPDIR="$work/tmp" FUDA_DATA_DIR="$work/data" FUDA_PORT="$port" exec "$binary") >>"$work/log" 2>&1 &
  pid=$!

  for _ in $(seq 1 120); do
    curl -sf "http://localhost:$port/health" >/dev/null && return 0
    kill -0 "$pid" 2>/dev/null || fail "the server exited before it was healthy"
    sleep 0.5
  done

  fail "the server was not healthy within 60s"
}

stop() {
  kill -TERM "$pid"
  wait "$pid" || true
  pid=
}

start

# What the binary unpacks to start is removed once it has started.
[ -z "$(ls -A "$work/tmp")" ] || fail "left files behind in TMPDIR: $(ls -A "$work/tmp")"

curl -sf "http://localhost:$port/" | grep -q '<div id="root">' || fail "/ did not answer the screen"

curl -sf -X POST "http://localhost:$port/api/items" -H 'content-type: application/json' \
  -d '{"summary":"written before the restart","sender":"session:smoke","sections":[{"kind":"report","body":{"text":"x"}}]}' \
  >/dev/null || fail "writing an item failed"

stop
start

found=$(curl -sf "http://localhost:$port/api/items?state=all&search=restart")
grep -q '"summary":"written before the restart"' <<<"$found" || fail "the item was not found after the restart: $found"

stop
echo "smoke: ok"

#!/usr/bin/env bash
# Runs a built fuda binary the way a person would: alone in an empty
# directory, keeping its data in a directory, stopped and started again.
#
#   scripts/smoke-binary.sh [dist/fuda]
#
# Passes when the screen and the API answer, a second server on the same data
# directory is refused, and an item written before the restart is found by
# search after it.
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

# Every request has a deadline, so a server that accepts and never answers
# fails the run instead of hanging it.
http() { curl -sf -m 5 "$@"; }

fail() {
  echo "smoke: $*" >&2
  echo "--- server log" >&2
  cat "$work/log" >&2 || true
  exit 1
}

start() {
  # Otherwise a server already on the port would pass for this one.
  if http "http://localhost:$port/health" >/dev/null; then fail "something already answers on port $port"; fi

  (cd "$work" && TMPDIR="$work/tmp" FUDA_DATA_DIR="$work/data" FUDA_PORT="$port" exec "$binary") >>"$work/log" 2>&1 &
  pid=$!

  for _ in $(seq 1 120); do
    http "http://localhost:$port/health" >/dev/null && return 0
    kill -0 "$pid" 2>/dev/null || fail "the server exited before it was healthy"
    sleep 0.5
  done

  fail "the server was not healthy within 60s"
}

# A screen keeps the event stream open, so one is held open across every stop:
# the server has to close it and exit 0 within the deadline, not wait for it.
stop() {
  curl -sN -m 30 "http://localhost:$port/api/events" >/dev/null 2>&1 &
  local stream=$!
  sleep 1

  kill -TERM "$pid"

  local code=0
  for _ in $(seq 1 20); do
    kill -0 "$pid" 2>/dev/null || break
    sleep 0.5
  done
  if kill -0 "$pid" 2>/dev/null; then fail "the server did not stop within 10s of SIGTERM with an event stream open"; fi
  wait "$pid" || code=$?
  kill "$stream" 2>/dev/null || true
  [ "$code" -eq 0 ] || fail "the server exited $code on SIGTERM"
  pid=
}

start

# What the binary unpacks to start is removed once it has started.
[ -z "$(ls -A "$work/tmp")" ] || fail "left files behind in TMPDIR: $(ls -A "$work/tmp")"

page=$(http "http://localhost:$port/") || fail "/ did not answer"
grep -q '<div id="root">' <<<"$page" || fail "/ did not answer the screen"

# The page alone proves little: a screen whose script is missing is blank.
script=$(grep -o 'src="/assets/[^"]*\.js"' <<<"$page" | head -1 | cut -d'"' -f2)
[ -n "$script" ] || fail "the page names no script"
type=$(curl -sf -m 5 -o /dev/null -w '%{content_type}' "http://localhost:$port$script") || fail "$script did not answer"
[[ "$type" == text/javascript* ]] || fail "$script answered as $type"

# A second server on the same directory would overwrite the first one's
# writes; it has to stop at start instead.
second=0
(cd "$work" && TMPDIR="$work/tmp" FUDA_DATA_DIR="$work/data" FUDA_PORT="$((port + 1))" timeout -k 5 60 "$binary") \
  >"$work/second.log" 2>&1 || second=$?
[ "$second" -ne 0 ] && [ "$second" -ne 124 ] || fail "a second server on the same data directory was not refused (exit $second)"
grep -q 'is in use by process' "$work/second.log" || fail "the second server failed for another reason: $(cat "$work/second.log")"

http -X POST "http://localhost:$port/api/items" -H 'content-type: application/json' \
  -d '{"summary":"written before the restart","sender":"session:smoke","sections":[{"kind":"report","body":{"text":"x"}}]}' \
  >/dev/null || fail "writing an item failed"
http -X POST "http://localhost:$port/api/items" -H 'content-type: application/json' \
  -d '{"summary":"an unrelated item","sender":"session:smoke","sections":[{"kind":"report","body":{"text":"x"}}]}' \
  >/dev/null || fail "writing the second item failed"

stop
start

found=$(http "http://localhost:$port/api/items?state=all&search=restart")
grep -q '"summary":"written before the restart"' <<<"$found" || fail "the item was not found after the restart: $found"
# And the search filtered: the other item, which does not match, is left out.
if grep -q 'an unrelated item' <<<"$found"; then fail "the search returned an item that does not match: $found"; fi

stop
echo "smoke: ok"

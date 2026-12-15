#!/bin/sh
# A Claude Code UserPromptSubmit hook: at the start of every turn, take the
# requests waiting for this agent, if FUDA_PICKUP_MIN_INTERVAL has passed since
# it last wrote or took one, and put them in front of the agent.
#
# Whatever this prints becomes context for the turn, so it prints nothing when
# nothing was taken, and nothing at all when fuda cannot be reached: a hook that
# fails must not hold the prompt up (exit 0 either way).
out=$(fuda pickup --if-stale 2>/dev/null) || exit 0
[ "$out" = "nothing to pick up" ] && exit 0
printf 'fuda: these requests were waiting for you and are now yours (fuda finish <section-id> when done):\n%s\n' "$out"

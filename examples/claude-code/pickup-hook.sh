#!/bin/sh
# A Claude Code UserPromptSubmit hook: at the start of every turn, take the
# requests waiting for this session, if FUDA_PICKUP_MIN_INTERVAL has passed
# since it last wrote or took one, and put them in front of the agent.
#
# Who takes them is found by fuda: FUDA_SENDER when set, otherwise the sender of
# the `fuda mcp` this same agent runs, otherwise session:<the session's id> from
# the JSON Claude Code passes on stdin. The second is not the third after a
# clear, which gives the hook a new id and leaves `fuda mcp` running as before.
#
# Whatever this prints becomes context for the turn, so it prints only when
# something was taken (those lines start with "  ["), and nothing when fuda
# cannot be reached: a hook that fails must not hold the prompt up (exit 0
# either way).
id=$(sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)

taken=$(fuda pickup --if-stale --session "$id" 2>/dev/null) || exit 0
printf '%s\n' "$taken" | grep -q '^  \[' || exit 0

# The requests are now held by this sender, and only this sender can report on
# them or finish them. The fuda_* tools already are it; a command is too, unless
# there is no `fuda mcp` to ask.
sender=$(printf '%s\n' "$taken" | sed -n '1s/^held by \(.*\) now:$/\1/p')
printf 'fuda: these requests were waiting for you and are now held by %s. Report with fuda activity <text> --section <section-id>, and settle each with fuda finish <section-id>, or use the fuda_activity and fuda_finish tools. If a command says FUDA_SENDER is missing, run it with FUDA_SENDER=%s.\n%s\n' "$sender" "$sender" "$taken"

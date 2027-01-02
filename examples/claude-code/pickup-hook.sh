#!/bin/sh
# A Claude Code UserPromptSubmit hook: at the start of every turn, take the
# requests waiting for this session, if FUDA_PICKUP_MIN_INTERVAL has passed
# since it last wrote or took one, and put them in front of the agent, with what
# the person wrote to it from the mind map and it has not answered.
#
# Who takes them is found by fuda: FUDA_SENDER when set, otherwise the sender of
# the `fuda mcp` this same agent runs, otherwise session:<the session's id> from
# the JSON Claude Code passes on stdin. The second is not the third after a
# clear, which gives the hook a new id and leaves `fuda mcp` running as before.
#
# Whatever this prints becomes context for the turn, so it prints only when
# there is something (those lines start with "  ["), and nothing when fuda
# cannot be reached: a hook that fails must not hold the prompt up (exit 0
# either way).
id=$(sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)

pulled=$(fuda pickup --if-stale --session "$id" 2>/dev/null) || exit 0
printf '%s\n' "$pulled" | grep -q '^  \[' || exit 0

# The requests are now held by this sender, and only this sender can report on
# them, finish them or answer a message. The fuda_* tools already are it; a
# command is too, unless there is no `fuda mcp` to ask.
sender=$(printf '%s\n' "$pulled" | sed -n -e 's/^held by \(.*\) now:$/\1/p' -e 's/^written to \(.*\), waiting for a reply:$/\1/p' | head -n 1)

printf 'fuda, for %s:\n' "$sender"
if printf '%s\n' "$pulled" | grep -q '^held by '; then
  printf '%s\n' '- The requests held by you were waiting for you. Report with fuda activity <text> --section <section-id>, and settle each with fuda finish <section-id>, or use the fuda_activity and fuda_finish tools.'
fi
if printf '%s\n' "$pulled" | grep -q '^written to '; then
  printf '%s\n' '- The person wrote to you and waits for a reply. Answer each with the fuda_reply tool, or with fuda reply <section-id> and {"text": "..."} on its stdin. Until then it comes again.'
fi
printf -- '- If a command says FUDA_SENDER is missing, run it with FUDA_SENDER=%s.\n%s\n' "$sender" "$pulled"

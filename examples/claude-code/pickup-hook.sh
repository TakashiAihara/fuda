#!/bin/sh
# A Claude Code UserPromptSubmit hook: at the start of every turn, take the
# requests waiting for this session, if FUDA_PICKUP_MIN_INTERVAL has passed
# since it last wrote or took one, and put them in front of the agent.
#
# The sender is FUDA_SENDER when set, otherwise session:<the session's id>, read
# from the JSON Claude Code passes on stdin, so two sessions in one project do
# not share a sender and take each other's requests.
#
# Whatever this prints becomes context for the turn, so it prints only the taken
# requests (their lines start with "  ["), and nothing when fuda cannot be
# reached: a hook that fails must not hold the prompt up (exit 0 either way).
if [ -z "$FUDA_SENDER" ]; then
  id=$(sed -n 's/.*"session_id"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1)
  [ -n "$id" ] || exit 0
  FUDA_SENDER="session:$id"
  export FUDA_SENDER
fi

taken=$(fuda pickup --if-stale 2>/dev/null | grep '^  \[') || exit 0
# The requests are now held by this sender, and only this sender can report on
# them or finish them, so the agent is told which sender to use.
printf 'fuda: these requests were waiting for you and are now held by %s. Run fuda as that sender (FUDA_SENDER=%s fuda activity <text> --section <section-id>, FUDA_SENDER=%s fuda finish <section-id>):\n%s\n' "$FUDA_SENDER" "$FUDA_SENDER" "$FUDA_SENDER" "$taken"

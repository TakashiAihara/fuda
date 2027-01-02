#!/bin/sh
# What `fuda hand-runner` can run for each task handed over from the screen: a
# Claude Code session of its own, in a new window of the tmux that is running.
#
#   export FUDA_SPAWN_COMMAND='["/path/to/start-in-tmux.sh", "/path/to/your/projects"]'
#   fuda hand-runner
#
# The task is in this script's environment. A window is opened by the tmux server,
# which has an environment of its own from when it was started, so what the session
# needs is passed on with -e (tmux 3.2 or later). The same holds for anything else
# that opens a terminal for you instead of being one. A FUDA_SENDER there is taken
# away, because every session has to write as itself.
#
# FUDA_TOKEN is not passed on: other users of the machine can read a command line.
# Where fuda asks for one, have it in the environment tmux is started with, or
# where `fuda mcp` is configured.
#
# The prompt is the same for every task. Its title and note are read by the
# session through fuda, and are in no command line.
#
# An exit other than 0 is shown on the task, as the reason nothing was started.
set -eu

: "${FUDA_TASK_ID:?is set by fuda hand-runner}"
cd "${1:-$HOME}"
# tmux itself does not say when what it was to run is not there.
command -v claude >/dev/null

tmux new-window -d -n "fuda ${FUDA_TASK_ID%%-*}" -c "$PWD" \
  -e "FUDA_TASK_ID=$FUDA_TASK_ID" \
  -e "FUDA_URL=${FUDA_URL:-http://localhost:8787}" \
  env -u FUDA_SENDER \
  claude "Work on the fuda task whose id is $FUDA_TASK_ID. Take it first, with the fuda_task_take tool, then read it with fuda_node_show."

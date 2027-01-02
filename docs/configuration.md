# Configuration

Everything is an environment variable. Nothing assumes a host, a platform or a machine. On the server only the database connection has no default; the command and `fuda mcp` also need `FUDA_SENDER`, except under Claude Code (below). Durations are written `<int><s|m|h|d>` (`30s`, `30m`, `4h`, `30d`), must be over zero, and are at most `365d` unless the table says otherwise. An invalid value stops the server at start with a message naming the variable.

`.env.example` has the same list, commented, ready to copy. Nothing loads a `.env` file; export the values. `docker compose up` passes every server setting below to the container from the environment it runs in, so exporting them before it is enough.

## Server

| Variable | Default | What it does |
|---|---|---|
| `FUDA_DATABASE_URL` | — (required) | PostgreSQL connection. Migrations run against it on start |
| `FUDA_PORT` | `8787` | port the API, the event stream and the screen are served on |
| `FUDA_BASE_URL` | `http://localhost:8787` | the address people open; it is the link notifications carry, and one fuda answers to |
| `FUDA_ALLOWED_HOSTS` | — | what else people open it by: `host[:port]`, comma-separated, as the address bar shows it. See below |
| `FUDA_TOKEN` | — | the one credential, 32 to 1000 characters. When set, every request needs it. See below |
| `FUDA_PERSON_IDENTITY` | `person` | the sender stamped on everything the browser sends. Writes and pickups by this identity take no requests |
| `FUDA_PICKUP_MIN_INTERVAL` | `30m` | `fuda pickup --if-stale` takes nothing until this long after the sender last wrote an item or took a request |
| `FUDA_PICKUP_STALE_AFTER` | `30m` | a taken request with no activity line by its taker for this long goes back to waiting |
| `FUDA_NOTIFY_TARGET` | `none` | `none` sends nothing (and still marks what it would have sent); `webhook` POSTs JSON to `FUDA_NOTIFY_WEBHOOK_URL` |
| `FUDA_NOTIFY_WEBHOOK_URL` | — | required when the target is `webhook`; `http` or `https`. An empty value counts as unset. Never written to the log, since it is often the secret |
| `FUDA_NOTIFY_CONTENT` | `count` | `count` sends a count and the link; `summary` adds the item summaries. Keep `count` for a shared or public target |
| `FUDA_NOTIFY_BATCH_WINDOW` | `60s` | how often the notification worker runs; everything that became due in between goes out as one message. At most `24h` |
| `FUDA_NOTIFY_REMINDER_AFTER` | `4h` | a question still unanswered this long after its item was written gets one reminder, once |
| `FUDA_ACTIVITY_RETENTION` | `30d` | activity lines older than this are deleted, and a sender that has been quiet for this long is no longer offered to write to. May not be shorter than `FUDA_PICKUP_STALE_AFTER`, which reads them |
| `FUDA_TASK_STALL_AFTER` | `3d` | a task an agent holds is marked as stalled after this long without an item or an activity line from it. Nothing acts on the mark |
| `FUDA_HAND_TIMEOUT` | `2m` | how long a task handed to a new session waits before it can be handed again. A hand runner has this long to claim it, and the session this long to start |
| `FUDA_TIME_ZONE` | `UTC` | where a day begins and ends, for a repeating task's dates. A name like `Asia/Tokyo` |

A request addressed to an agent is never pushed; an agent takes it when it writes or runs `fuda pickup`. Answers to what an agent asked and the outcome of its suggestions are pushed to it while `fuda mcp` runs, when the agent supports it (see the README).

## Who may ask

fuda answers only to an address it knows: the base URL's, `localhost`, `127.0.0.1` and `[::1]` (on `FUDA_PORT` or the base URL's port), and what `FUDA_ALLOWED_HOSTS` lists. Anything else gets a 421 that says so; a fuda opened by a LAN address, or called by its compose service name, needs that address in one of the two. A write has to be JSON, a request from a page is taken only from a page at one of the same addresses, and no page can show fuda in a frame. This is what keeps a page you visit elsewhere from reading or writing to a fuda on your machine, and it holds without a token. What listens as an agent or as a hand runner also has to send the header `x-fuda-client`, which `fuda` does.

With `FUDA_TOKEN` set, everything else needs it too, except `/health` and the screen's own files, which hold nothing of yours. The command, `fuda mcp` and the pickup hook send it from their own `FUDA_TOKEN`. The screen asks for it once per browser and keeps a cookie made from it, until the browser is closed or the token is changed. `openssl rand -hex 32` makes one; replacing it is changing the value and restarting.

- It gives full trust: whoever has it can do what you can, since a sender is recorded and never verified
- Away from a network you trust, put fuda behind TLS and set `FUDA_BASE_URL` to the `https` address; the cookie is then kept to https, so the screen cannot be signed in to over plain `http`
- Over plain `http`, the cookie also goes to anything else you open on the same host name, whatever its port, and is as good as the token there until the token is changed. Do not share the host with something you do not trust
- Ten wrong tokens given to the screen in a minute from one address make that address wait. Behind a proxy everybody has the proxy's address, so there somebody guessing keeps you from signing in meanwhile; a browser or a command that already has it goes on

## The webhook message

```json
{ "kind": "new", "count": 2, "url": "http://localhost:8787", "text": "2 new sections are waiting for you: http://localhost:8787" }
```

`kind` is `new` or `reminder`. `text` is one readable line, which is what Slack- and Mattermost-style incoming webhooks show. With `FUDA_NOTIFY_CONTENT=summary` the message also carries `items: [{ "id", "summary" }]`, one per item. Only a 2xx answer counts as delivered; redirects are not followed, and a failed delivery is sent again on the next run.

## The command and `fuda mcp`

| Variable | Default | What it does |
|---|---|---|
| `FUDA_URL` | `http://localhost:8787` | where the server is |
| `FUDA_SENDER` | found, or required | who this agent is, e.g. `session:01K6Ss`. Sent on everything it writes, answers or takes |
| `FUDA_TOKEN` | — | the server's, where it has one |
| `KANEO_URL`, `KANEO_API_KEY` | — | which Kaneo `fuda import kaneo` reads, and with what key. Nothing else uses them |

One sender is one session: it is who holds a task. So set `FUDA_SENDER` only for an agent that is not a Claude Code session, and give each session its own. When it is unset:

- `fuda mcp` writes as `session:<id>`, from the `CLAUDE_CODE_SESSION_ID` Claude Code gives it, for as long as it runs. Without that variable it refuses to start
- Every other `fuda` command writes as the `fuda mcp` of the agent it was run by. `fuda mcp` notes its sender and the process that started it in `$XDG_STATE_HOME/fuda/senders/` (`~/.local/state/fuda/senders/`), and a command looks for that process among the ones above itself. It finds nothing from a terminal beside the agent, and then it needs `FUDA_SENDER`
- Clearing a session gives it a new id but leaves `fuda mcp` running, so the sender stays. A new session, or one resumed after a clear, is a new sender; what the old one held is the person's to release

In a container where the agent is process 1, set `FUDA_SENDER`: every process there is under process 1, so being under it does not say which agent a command belongs to.

The agent has to be what starts `fuda mcp`: a wrapper in between has to `exec` it, as the launcher in the README does. Processes are read from `/proc`, and with `ps` where there is none (macOS; checked on Linux only).

## Picking up from Claude Code

`examples/claude-code/pickup-hook.sh` runs `fuda pickup --if-stale` at the start of every turn and puts what it took in front of the agent, with what the person wrote to it from the mind map and it has not answered; it prints nothing when there is neither or fuda is unreachable. It takes them as the sender above; when there is neither `FUDA_SENDER` nor a `fuda mcp` to ask, as `session:<the session's id>` from what Claude Code passes the hook (`fuda pickup --session <id>`). Only the sender that took a request can report on it and finish it, so the hook's output names the sender. `examples/claude-code/settings.json` shows where it goes, with a 10 s timeout; the command needs `fuda` on PATH.

## Starting a session on a task

`fuda hand-runner` runs on the machine where sessions run, until it is stopped. For each task the person hands over from the screen it runs one command. The server only says which task: what runs is set here and nowhere else.

| Variable | Default | What it does |
|---|---|---|
| `FUDA_SPAWN_COMMAND` | — | the command, as a JSON array: a program and its arguments, run without a shell |
| `FUDA_URL`, `FUDA_TOKEN` | as above | where to listen, and the token where there is one |

The command gets the runner's own environment, without `FUDA_SENDER`, and with:

| Variable | What it is |
|---|---|
| `FUDA_TASK_ID` | the task's id |
| `FUDA_TASK_TITLE` | its text, at most 1000 characters. Somebody else may have written it: do not put it in a command line |
| `FUDA_TASK_PROJECT_ID`, `FUDA_TASK_PROJECT` | the nearest project above it, empty when there is none |

What the command has to do:

- Start a session that takes the task (`fuda task take`), and pass on to it what it needs of these variables; the id is enough, since it can read the rest through fuda. A command that asks a running program for a window, as with tmux, has to do that by hand: the new window has that program's environment and not the command's, a `FUDA_SENDER` in it included, which the session must not get. `examples/hand-runner/start-in-tmux.sh` does it for Claude Code in tmux
- Keep `FUDA_TOKEN` off command lines, which every user of the machine can read
- Exit with 0, or go on running as the session itself. Any other exit, before the task is taken, is shown on the task as the reason nothing was started

With several runners connected, one of them gets each task. Stopping the runner leaves the sessions running. Whoever can hand a task over can have this command run, which without `FUDA_TOKEN` is whoever reaches fuda.

## An agent that runs somewhere else

An agent that cannot run `fuda mcp` speaks MCP to the server itself, at `<FUDA_BASE_URL>/mcp`. It is served only when `FUDA_TOKEN` is set, and the token goes with every request as the header `Authorization: Bearer <token>`. It has the same tools as `fuda mcp`, without the push into a running session.

The server has to be reachable from where the agent runs, which for a hosted assistant is the internet: put it behind TLS and set `FUDA_BASE_URL` to the `https` address. The token is then all that stands between the internet and everything in fuda, and it lets whoever has it hand a task to a hand runner, which runs a command. Give `/mcp` alone a public address where your proxy can do that, and the rest of fuda none.

- Each call says who it is from, in the argument `sender`, because one connection may carry many conversations. The agent chooses the name; fuda asks it to go by one per conversation
- A client that is one agent, like a script, can send the header `X-Fuda-Sender` instead, in plain ASCII. A sender named in a call wins over it
- A page in a browser cannot use it from another site

Claude Code on another machine:

```bash
claude mcp add --transport http fuda https://fuda.example.com/mcp --header 'Authorization: Bearer ${FUDA_TOKEN}'
```

The single quotes matter: what is stored is the name of the variable, which Claude Code reads each time it starts, so the token is neither on the command line nor in its configuration.

Where `fuda mcp` can run, prefer it: there each session has its name by itself, and hears of answers while it works.

Whether a hosted assistant can be connected depends on whether it lets you give a fixed header. As of 2026-10, claude.ai has request headers for custom connectors in beta, for some organizations only, and otherwise takes OAuth or no sign-in at all; ChatGPT takes OAuth. fuda has no OAuth.

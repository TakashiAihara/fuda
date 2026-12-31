# Configuration

Everything is an environment variable. Nothing assumes a host, a platform or a machine. On the server only the database connection has no default; the command and `fuda mcp` also need `FUDA_SENDER`. Durations are written `<int><s|m|h|d>` (`30s`, `30m`, `4h`, `30d`), must be over zero, and are at most `365d` unless the table says otherwise. An invalid value stops the server at start with a message naming the variable.

`.env.example` has the same list, commented, ready to copy. Nothing loads a `.env` file; export the values. `docker compose up` passes every server setting below to the container from the environment it runs in, so exporting them before it is enough.

## Server

| Variable | Default | What it does |
|---|---|---|
| `FUDA_DATABASE_URL` | — (required) | PostgreSQL connection. Migrations run against it on start |
| `FUDA_PORT` | `8787` | port the API, the event stream and the screen are served on |
| `FUDA_BASE_URL` | `http://localhost:8787` | the address people open; it is the link notifications carry |
| `FUDA_PERSON_IDENTITY` | `person` | the sender stamped on everything the browser sends. Writes and pickups by this identity take no requests |
| `FUDA_PICKUP_MIN_INTERVAL` | `30m` | `fuda pickup --if-stale` takes nothing until this long after the sender last wrote an item or took a request |
| `FUDA_PICKUP_STALE_AFTER` | `30m` | a taken request with no activity line by its taker for this long goes back to waiting |
| `FUDA_NOTIFY_TARGET` | `none` | `none` sends nothing (and still marks what it would have sent); `webhook` POSTs JSON to `FUDA_NOTIFY_WEBHOOK_URL` |
| `FUDA_NOTIFY_WEBHOOK_URL` | — | required when the target is `webhook`; `http` or `https`. An empty value counts as unset. Never written to the log, since it is often the secret |
| `FUDA_NOTIFY_CONTENT` | `count` | `count` sends a count and the link; `summary` adds the item summaries. Keep `count` for a shared or public target |
| `FUDA_NOTIFY_BATCH_WINDOW` | `60s` | how often the notification worker runs; everything that became due in between goes out as one message. At most `24h` |
| `FUDA_NOTIFY_REMINDER_AFTER` | `4h` | a question still unanswered this long after its item was written gets one reminder, once |
| `FUDA_ACTIVITY_RETENTION` | `30d` | activity lines older than this are deleted. May not be shorter than `FUDA_PICKUP_STALE_AFTER`, which reads them |
| `FUDA_TASK_STALL_AFTER` | `3d` | a task an agent holds is marked as stalled after this long without an item or an activity line from it. Nothing acts on the mark |
| `FUDA_TIME_ZONE` | `UTC` | where a day begins and ends, for a repeating task's dates. A name like `Asia/Tokyo` |

What is addressed to an agent is never pushed yet; an agent takes it when it writes or runs `fuda pickup`. The requirements add a channel that pushes answers, the outcome of suggestions and mind map messages; until it ships, this holds.

## The webhook message

```json
{ "kind": "new", "count": 2, "url": "http://localhost:8787", "text": "2 new sections are waiting for you: http://localhost:8787" }
```

`kind` is `new` or `reminder`. `text` is one readable line, which is what Slack- and Mattermost-style incoming webhooks show. With `FUDA_NOTIFY_CONTENT=summary` the message also carries `items: [{ "id", "summary" }]`, one per item. Only a 2xx answer counts as delivered; redirects are not followed, and a failed delivery is sent again on the next run.

## The command and `fuda mcp`

| Variable | Default | What it does |
|---|---|---|
| `FUDA_URL` | `http://localhost:8787` | where the server is |
| `FUDA_SENDER` | — (required) | who this agent is, e.g. `session:01K6Ss`. Sent on everything it writes, answers or takes |

## Picking up from Claude Code

`examples/claude-code/pickup-hook.sh` runs `fuda pickup --if-stale` at the start of every turn and puts what it took in front of the agent; it prints nothing when nothing was taken or fuda is unreachable. Its sender is `FUDA_SENDER` if set, otherwise `session:<the session's id>` from what Claude Code passes the hook, so sessions in one project do not share a sender. Only the sender that took a request can report on it and finish it, so the hook's output names the sender and tells the agent to run `fuda` as it. An agent on `fuda mcp` has the sender fixed when the server starts; set the same `FUDA_SENDER` for the hook (in the settings `env`), or it takes requests the MCP tools cannot finish. `examples/claude-code/settings.json` shows where it goes, with a 10 s timeout; the command needs `fuda` on PATH.

## Planned

Settings the design for projects, tasks and the mind map (`docs/design/03-mind-map-and-tasks.md`) adds. None of them is read yet.

| Variable | Default | What it will do |
|---|---|---|
| `FUDA_TOKEN` | — | server and every client: the one credential. When set, every request needs it (except the token page, its static files, `/health` and the token exchange), and MCP over HTTP is served |
| `FUDA_ALLOWED_HOSTS` | — | server: `host[:port]` accepted, besides the base URL's and the loopback names, by the Host and Origin checks. A fuda opened by a LAN address needs that address here or as `FUDA_BASE_URL` |
| `FUDA_HAND_TIMEOUT` | `2m` | server: how long a hand request blocks another for the same task |
| `FUDA_SPAWN_COMMAND` | — | `fuda hand-runner`: the command, as a JSON array (argv, no shell), it runs for a handed task |

`FUDA_SENDER` will become optional for `fuda mcp` and every `fuda` command under the same agent: without it, `fuda mcp` uses `session:<id>` for the session it was started in, and the others reuse that. Until then, as above: the command and `fuda mcp` require it, and the hook falls back to `session:<id>` from its input.

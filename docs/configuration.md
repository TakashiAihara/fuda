# Configuration

Everything is an environment variable. Nothing assumes a host, a platform or a machine. On the server only where the data lives has no default; the command and `fuda mcp` also need `FUDA_SENDER`. Durations are written `<int><s|m|h|d>` (`30s`, `30m`, `4h`, `30d`), must be over zero, and are at most `365d` unless the table says otherwise. An invalid value stops the server at start with a message naming the variable.

`.env.example` has the same list, commented, ready to copy. Nothing loads a `.env` file; export the values. `docker compose up` passes every server setting below except `FUDA_DATA_DIR` to the container from the environment it runs in, so exporting them before it is enough. Compose brings its own PostgreSQL; `FUDA_DATA_DIR` is for running without one.

## Server

| Variable | Default | What it does |
|---|---|---|
| `FUDA_DATABASE_URL` | — | PostgreSQL connection. Migrations run against it on start. Set this or `FUDA_DATA_DIR`, not both |
| `FUDA_DATA_DIR` | — | directory the embedded PostgreSQL keeps its files in, created (readable by its owner only) if missing. For running without a database server, as the single binary does. See [The embedded store](#the-embedded-store) |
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

What is addressed to an agent is never pushed; an agent takes it when it writes or runs `fuda pickup`.

## The embedded store

With `FUDA_DATA_DIR`, PostgreSQL runs inside the server process ([PGlite](https://pglite.dev), PostgreSQL 19 compiled to WebAssembly) and keeps its files in that directory.

- One server per directory. A second server, or `db:migrate`, on a directory in use stops at start, naming the process that holds it; the lock is `fuda.lock` inside the directory. A lock left by a killed server is taken over, including one restarted with the same process id, as in a container
- One connection, so queries run one at a time, in the same thread as everything else: a slow query holds up every request until it finishes
- A write the server has answered survives a killed process. It is not flushed to the disk (PGlite runs with `fsync` off), so a power loss or a host crash can lose the most recent writes
- To back up, stop the server and copy the directory. The files are PostgreSQL 19's, so they cannot be opened by the PostgreSQL 18 that compose runs; there is no move between the two yet
- About 560 MB of memory when idle, against the size of the binary on disk (about 130 MB) and an empty directory (39 MB)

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

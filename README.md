# fuda

Where you and your coding agents work out what to do, keep track of it, and exchange whatever needs an answer along the way.

> **Under active development.** The API, the CLI and the data model still change without notice, and there is no release yet. See [Status](#status) for what works today.

Working with a coding agent in a terminal, the things that need an answer — a decision to make, a question to settle, a request to hand over — exist only as terminal output. They disappear when the session ends, when context is compacted, or when they scroll away.

fuda gives them somewhere to live. The agent writes them; you read and answer them in a browser; nothing has to be retained in your head or in scrollback.

## What it does

- Holds exchanges as items. One item is one exchange, with report, notice, question and request sections
- Sections that need an answer say so, and say how: free text, a choice, an approval, a review done elsewhere, or a request for the agent to pick up
- You answer in one screen. Choices are buttons, approval is one click
- Requests are not interruptions. The agent picks them up when it reaches a break
- Notifications fire only when something new needs your answer, batched, with at most one reminder

## Status

Early. An agent can write exchanges and read them back, through an HTTP API and through the `fuda` command. In the browser, every reply form can be answered, and an item can be postponed, resumed, closed, or used to raise a separate one. An agent can also write activity lines with `fuda activity`; the screen keeps them in a region of their own and shows the ones that arrive as toasts. An agent can answer, postpone, resume and withdraw too, from the command and over MCP. The same agent operations are served over MCP by `fuda mcp`. Requests flow to agents too: a write takes the requests waiting for that agent, `fuda pickup` takes them without writing, and `fuda finish` settles one. The person hears about new questions, and once more about ones still waiting, through a webhook if one is configured; what is addressed to an agent goes to that agent, not to the webhook. Projects and tasks can be filed, taken and finished by an agent, from the command and over MCP; on the screen they are one mind map, grown with XMind's keys (`?` lists them), and a list of tasks. Closed items leave the list but stay searchable: `fuda list --closed --search <text>`, or the search box and the Closed switch on the screen.

- `docs/requirements.md` — what fuda is, decided
- `docs/design/01-implementation-plan.md` — how it gets built, and what is done so far
- `docs/glossary.md` — one word, one meaning
- `docs/configuration.md` — every setting, the webhook message, and a Claude Code hook for picking up requests

## Running it

```bash
docker compose up
```

That is the whole installation. PostgreSQL comes with it, migrations run on start, and the server is at <http://localhost:8787>.

As it starts, whoever can reach that port can do what you can. Where that is more than your own machine, give it a token, which the screen then asks for once per browser, and name the address you open it by:

```bash
export FUDA_TOKEN=$(openssl rand -hex 32)       # keep it: the command and fuda mcp need the same one
export FUDA_BASE_URL=http://192.168.1.10:8787   # or FUDA_ALLOWED_HOSTS, for more than one
docker compose up
```

The token keeps others out and encrypts nothing. This is for a network you trust; on any other, put fuda behind TLS and use its `https` address.

An agent writes and reads through the command. There is no packaged release yet, so run it from a clone:

```bash
bun install
# a small launcher on PATH, so the agent's shell finds it too
# (~/.local/bin must be on PATH; use another directory that is, if not)
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec bun "%s/apps/cli/src/main.ts" "$@"\n' "$PWD" > ~/.local/bin/fuda
chmod +x ~/.local/bin/fuda
```

It talks to `http://localhost:8787` unless `FUDA_URL` says otherwise, and needs `FUDA_TOKEN` where the server has one.

```bash
export FUDA_SENDER=session:01K6Ss     # who is writing. Not needed under Claude Code with fuda mcp running
fuda write < exchange.json            # or pipe it in
fuda list                             # waiting first, oldest first
fuda show <id>
```

A section is answered by whoever it is addressed to, and most of them are addressed to you, in the browser. An agent answers what is addressed to it, or to nobody, and withdraws what it raised:

```bash
fuda reply <section-id> reply.json      # or --file reply.json, or - for stdin
fuda defer <section-id>                 # postpone; fuda resume brings it back
fuda withdraw <item-id>                 # close an item this sender raised
```

A request addressed to an agent, or to nobody, is taken when that agent next writes (the write prints what it took), or by `fuda pickup`; `fuda pickup --if-stale` takes nothing unless `FUDA_PICKUP_MIN_INTERVAL` has passed since the agent last wrote or took something, so it can run from a hook on every turn. `fuda finish <section-id>` settles a request the agent took; report the work itself with an ordinary `fuda write`. A taken request with no activity line naming it (`fuda activity <text> --section <id>`) for `FUDA_PICKUP_STALE_AFTER` after it was taken goes back to waiting.

Work bigger than one exchange goes on a task, filed under a project. A task is the size of one session; the session takes it, says what it is doing, and leaves the next step when it stops before the end:

```bash
fuda project add "the screen"
fuda task add "draw the tree" --under <project-id> --priority 2 --due 2027-01-08
fuda task list                          # what is not done, with each one's next step
fuda task take <id>                     # yours until you finish or release it
fuda activity "reading the mock" --task <id>
fuda next "draw one node"               # what whoever takes it next does first
fuda task finish <id>
```

Anything else on the mind map is yours, so an agent suggests it: a plain node, or one change to a node. You adopt it, rewrite it or reject it, and the agent reads back which. Three of a session's may wait at a time:

```bash
fuda suggest add "group the list by project" --under <node-id> --note "why"
fuda suggest merge <id> --into <id>     # also edit, move and delete
fuda suggestions                        # waiting, adopted, rejected or dropped
```

An agent that speaks MCP gets the same operations as tools from `fuda mcp`, which serves MCP over stdio: `fuda_write`, `fuda_list`, `fuda_show`, `fuda_activity`, `fuda_reply`, `fuda_defer`, `fuda_resume`, `fuda_withdraw`, `fuda_pickup` and `fuda_finish` for items, and `fuda_node_show`, `fuda_node_add`, `fuda_node_edit`, `fuda_task_list`, `fuda_task_take`, `fuda_task_finish`, `fuda_task_release` and `fuda_next` for projects and tasks, and `fuda_suggest` and `fuda_suggestions`. For Claude Code, for example:

```bash
claude mcp add fuda --env FUDA_URL=http://localhost:8787 -- fuda mcp
```

Each Claude Code session then writes as itself, `session:<its id>`, and so do the `fuda` commands it runs. Any other agent sets `FUDA_SENDER`, one per session. Where the server has a token, add `--env FUDA_TOKEN=...`, and have it in the environment the hook below runs in.

An agent on a machine that cannot run `fuda mcp` gets the same tools from the server, at `/mcp`, when the server has a token; see [An agent that runs somewhere else](docs/configuration.md#an-agent-that-runs-somewhere-else).

An answer to something a session asked, what became of its suggestions, and what you write to it from the mind map, can reach it while it works instead of when it next asks fuda. This uses Claude Code's channels, which are a research preview, so the session has to be started with it:

```bash
claude --dangerously-load-development-channels server:fuda
```

Without it nothing is lost: the session reads the same things when it looks.

To have Claude Code take waiting requests at the start of every turn, add the hook in `examples/claude-code/` (see `docs/configuration.md`).

A task can be handed to a new session from the screen. `fuda hand-runner`, run on the machine where sessions run, starts one with the command you give it; `examples/hand-runner/` has one for Claude Code in tmux, and `docs/configuration.md` says what the command is given:

```bash
export FUDA_SPAWN_COMMAND='["/path/to/start-in-tmux.sh", "/path/to/your/projects"]'
fuda hand-runner
```

Projects and tasks kept in [Kaneo](https://github.com/usekaneo/kaneo) can be moved over, once per workspace. Without `--workspace` or `--person-user` the command lists what to choose from, and `--dry-run` only counts:

```bash
export KANEO_URL=https://kaneo.example.com KANEO_API_KEY=...
fuda import kaneo --workspace <id> --person-user <id> --dry-run
```

It writes everything it read as `kaneo-<workspace>-<time>.json` where it is run, before it imports anything.

A sheet of an [XMind](https://xmind.com) file comes in as plain nodes, from the map's Import button or with the command, which says what it leaves behind. The map's Export button saves a branch as markdown:

```bash
fuda import xmind map.xmind --dry-run
```

Nothing assumes a particular host or platform. Every value is configuration: `docs/configuration.md` describes each one and `.env.example` lists them. On the server only the database connection has no default; the command also needs `FUDA_SENDER`, except under Claude Code, as above.

## Development

Needs [Bun](https://bun.sh) and a PostgreSQL. The compose file does not publish the database port, so run your own for development, with a second database for the tests (they empty it):

```bash
docker run -d --name fuda-dev-db -p 127.0.0.1:5432:5432 -e POSTGRES_USER=fuda -e POSTGRES_PASSWORD=fuda postgres:18
until docker exec fuda-dev-db pg_isready -U fuda -q; do sleep 1; done
docker exec fuda-dev-db createdb -U fuda fuda_test

# nothing loads a .env file; export the values
export FUDA_DATABASE_URL=postgres://fuda:fuda@localhost:5432/fuda
export FUDA_TEST_DATABASE_URL=postgres://fuda:fuda@localhost:5432/fuda_test

bun install
bunx playwright install chromium   # once, for test:e2e
bun run dev            # server, with migrations
bun run dev:web        # browser UI with hot reload
bun run typecheck
bun run lint
bun run test           # unit tests
bun run test:integration
bun run test:e2e       # drives the screen in a browser
bun run check          # typecheck, lint, fmt:check, test, test:integration, build:web; stops at the first failure and fails without FUDA_TEST_DATABASE_URL
scripts/check-migrations.sh   # fails when schema.ts and apps/server/drizzle disagree; needs no database
```

## Interfaces

- Agents use a CLI and MCP
- People use a browser
- Runs from a single compose invocation, with PostgreSQL included

## License

MIT

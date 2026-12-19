# fuda

A shared task queue between you and your coding agent.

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

Early. An agent can write exchanges and read them back, through an HTTP API and through the `fuda` command. In the browser, every reply form can be answered, and an item can be postponed, resumed, closed, or used to raise a separate one. An agent can also write activity lines with `fuda activity`; the screen keeps them in a region of their own and shows the ones that arrive as toasts. An agent can answer, postpone, resume and withdraw too, from the command and over MCP. The same agent operations are served over MCP by `fuda mcp`. Requests flow to agents too: a write takes the requests waiting for that agent, `fuda pickup` takes them without writing, and `fuda finish` settles one. The person hears about new questions, and once more about ones still waiting, through a webhook if one is configured; what is addressed to an agent is never pushed. Closed items leave the list but stay searchable: `fuda list --closed --search <text>`, or the search box and the Closed switch on the screen.

- `docs/requirements.md` — what fuda is, decided
- `docs/design/01-implementation-plan.md` — how it gets built, and what is done so far
- `docs/glossary.md` — one word, one meaning
- `docs/configuration.md` — every setting, the webhook message, and a Claude Code hook for picking up requests

## Running it

```bash
docker compose up
```

That is the whole installation. PostgreSQL comes with it, migrations run on start, and the server is at <http://localhost:8787>.

Or as one file, with no database server: the server, the screen and an embedded PostgreSQL ([PGlite](https://pglite.dev)) in a single executable of about 130 MB (about 560 MB of memory when idle) that keeps its data in a directory; `docs/configuration.md` says what that store does and does not promise. There is no published binary yet; build it from a clone (`--target bun-linux-arm64`, `bun-darwin-arm64` and so on build for another platform):

```bash
bun install
bun run build:binary                  # writes dist/fuda
FUDA_DATA_DIR=~/.local/share/fuda dist/fuda
```

An agent writes and reads through the command. There is no packaged release yet, so run it from a clone:

```bash
bun install
# a small launcher on PATH, so the agent's shell finds it too
# (~/.local/bin must be on PATH; use another directory that is, if not)
mkdir -p ~/.local/bin
printf '#!/bin/sh\nexec bun "%s/apps/cli/src/main.ts" "$@"\n' "$PWD" > ~/.local/bin/fuda
chmod +x ~/.local/bin/fuda
```

It talks to `http://localhost:8787` unless `FUDA_URL` says otherwise.

```bash
export FUDA_SENDER=session:01K6Ss     # who is writing. Required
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

An agent that speaks MCP gets the same operations as tools (`fuda_write`, `fuda_list`, `fuda_show`, `fuda_activity`, `fuda_reply`, `fuda_defer`, `fuda_resume`, `fuda_withdraw`, `fuda_pickup`, `fuda_finish`) from `fuda mcp`, which serves MCP over stdio. It takes the same two variables. For Claude Code, for example:

```bash
claude mcp add fuda --env FUDA_URL=http://localhost:8787 --env FUDA_SENDER=session:01K6Ss -- fuda mcp
```

To have Claude Code take waiting requests at the start of every turn, add the hook in `examples/claude-code/` (see `docs/configuration.md`).

Nothing assumes a particular host or platform. Every value is configuration: `docs/configuration.md` describes each one and `.env.example` lists them. On the server only where the data lives (`FUDA_DATABASE_URL` or `FUDA_DATA_DIR`) has no default; the command also needs `FUDA_SENDER`, as above.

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
bun run test:integration:embedded   # the same suites against the embedded store, in memory; needs no database
bun run test:e2e       # drives the screen in a browser
bun run check          # typecheck, lint, fmt:check, test, test:integration, test:integration:embedded, build:web; stops at the first failure and fails without FUDA_TEST_DATABASE_URL
scripts/check-migrations.sh   # fails when schema.ts and apps/server/drizzle disagree; needs no database
```

## Interfaces

- Agents use a CLI and MCP
- People use a browser
- Runs from a single compose invocation, with PostgreSQL included, or as one executable with an embedded PostgreSQL

## License

MIT

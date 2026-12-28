# Mind map, projects and tasks: design

Status: draft, 2026-12-29. Not built.

Scope: how the 2026-12-28 revision of `docs/requirements.md` becomes running code — the mind map, projects and tasks, suggestions, messages, the channel, handing a task to a session, the bearer token, and the Kaneo and XMind imports. `01-implementation-plan.md` covers everything before that revision and stays the reference for items, sections, activity, pickup and notifications; this document only adds to it. Where the two disagree with the requirements, the requirements win.

This document also answers the open points of issue #83 (section 13 maps each one to where it is answered). Names it introduces are proposed until approved (section 14).

## 1. Shape

Nothing new runs. The server, the web bundle, the CLI and `fuda mcp` gain routes, views and commands; PostgreSQL gains tables.

```
agent ──cli──────────┐
                     ├──HTTP──▶ server ──▶ PostgreSQL
agent ──fuda mcp─────┤            │
   ▲   (stdio)       │            ├──SSE──▶ web (browser)
   └── channel ◀─────┘            │
                       ◀──SSE─────┘  (fuda mcp listens as its sender)
connector ──MCP over HTTP──▶ server   (only when FUDA_TOKEN is set)
person ──browser──▶ server
server ──spawn──▶ FUDA_SPAWN_COMMAND  (handing a task)
```

The server stays the only thing that talks to PostgreSQL, for the reason `01` gives: taking a task, adopting a suggestion and marking a repeat's next round are conditional updates that must not race.

## 2. Data model

### nodes

One row per node of the single tree.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `parent_id` | uuid null | null for a top-level node. Self-reference, restrict on delete (deletion is the server's, below) |
| `position` | text | fractional index among siblings, so a move rewrites one row |
| `text` | text | the node's line |
| `note` | text null | |
| `links` | jsonb | `[{ "url", "title"? }]` |
| `markers` | text[] | `priority-1`..`priority-4`, `doing`, `done`, `flag`, `star`, `question`. Checked; priority values exclude each other, as do `doing` and `done`; `doing`/`done` refused on a task |
| `collapsed` | bool | |
| `role` | text null | `project` \| `task` \| null |
| `task_state` | text null | `not_started` \| `in_progress` \| `done`; non-null exactly when `role = 'task'` |
| `recipient` | text null | a task's recipient |
| `held_by`, `held_at` | text null, timestamptz null | the holder; both null unless `task_state = 'in_progress'` |
| `worked_since` | timestamptz null | when the task was first taken, first advanced, or first finished. Never cleared |
| `moved_at` | timestamptz null | the holder's newest advancing write |
| `finished_by`, `finished_at` | text null, timestamptz null | set on finishing; cleared on reopening |
| `due_on` | date null | |
| `planned_on`, `planned_time` | date null, time null | `planned_time` only with `planned_on` |
| `repeat` | jsonb null | see section 4 |
| `next_round_id` | uuid null | set null when that round is deleted or made plain |
| `added_by`, `added_at` | text, timestamptz | |
| `changed_by`, `changed_at` | text, timestamptz | |
| `person_edited_at` | timestamptz null | when the person last changed the text or note. What decides whether an agent may still edit what it wrote |
| `imported_from` | jsonb null | `{ "source": "kaneo", "workspace", "project", "task", "number" }`, for finding old references. Not the re-import guard |

Checks keep the role columns honest: task columns are null unless `role = 'task'`. A trigger refuses a `parent_id` that would make a node its own ancestor (a recursive check over the new parent's ancestors; the tree is shallow enough that this is cheap, and measured before step 2 lands).

Indexes: `(parent_id, position)`, `(role, task_state)`, `(held_by) where held_by is not null`, `(planned_on) where role = 'task'`.

### suggestions

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `sender` | text | the agent's sender; the cap counts these |
| `kind` | text | `add` \| `edit` \| `move` \| `merge` \| `delete` |
| `node_id` | uuid null | the node to change; for `add`, the parent (null for top level) |
| `other_node_id` | uuid null | `move`: the new parent; `merge`: the node merged into |
| `payload` | jsonb | the proposed text, note, links |
| `state` | text | `waiting` \| `adopted` \| `adopted_rewritten` \| `rejected` \| `dropped` |
| `created_at`, `settled_at` | timestamptz | |
| `adopted_node_id` | uuid null | the node an adoption created or changed |

The node references are plain uuids without foreign keys, so a settled suggestion keeps them after the node goes. When the server deletes nodes, in the same transaction it moves every waiting suggestion whose `node_id` or `other_node_id` is among them to `dropped`. A top-level `add` is told apart from a dropped one by its state, not by a null.

The cap is a conditional insert: `insert … select … where (select count(*) from suggestions where sender = $1 and state = 'waiting') < 3`.

### imports

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `source` | text | `kaneo` |
| `source_key` | text | the Kaneo workspace id. Unique with `source` |
| `counts` | jsonb | what each side counted |
| `backup_path` | text | where the importer wrote its backup |
| `imported_at` | timestamptz | |

This is the re-import guard: it survives deleting every node the import created.

### Changes to existing tables

| Table | Column | Notes |
|---|---|---|
| items | `task_node_id` uuid null | the task the item advances. Set null when the node goes (it cannot go while advanced, but a plain node a message came from can) |
| items | `origin_node_id` uuid null | the node a message was written from. Set null on delete |
| activity | `task_node_id` uuid null | the task the line advances |
| senders | new table: `sender` text pk, `first_written_at`, `last_written_at`, `via` (`api` \| `import`) | the list the person picks a message's recipient from. Only `via = 'api'` senders seen within the activity retention window are offered; imported `kaneo:<user>` senders never are |

## 3. Task rules

### Transitions

All are conditional updates; a refused one answers 409 with the current state.

| Operation | From | To | Allowed for |
|---|---|---|---|
| take | `not_started`, `held_by is null` | `in_progress`, holder set | an agent when `recipient` is it or null; the person always |
| take over | `in_progress` | `in_progress`, holder replaced | the person only (it releases the previous holder) |
| finish | `in_progress` | `done` | the holder or the person |
| finish unheld | `not_started` | `done` | the person |
| release | `in_progress` | `not_started`, holder cleared | the holder or the person |
| reopen | `done` | `not_started` | the person; clears `finished_by`/`finished_at`, keeps `worked_since` |

`worked_since` is set (once) by take, by the first item or activity line advancing the task, and by finish. A task is protected when `worked_since is not null or task_state = 'done'`.

`moved_at` is updated by an item or activity line advancing the task only when its sender is the holder. Imported comments do not touch it.

A task is marked stalled when `held_by` is an agent's sender and `now() - greatest(held_at, moved_at) > FUDA_TASK_STALL_AFTER` (default 3 days). Nothing acts on the mark.

An agent may advance (name in `task_node_id`) only a task it holds; the server refuses otherwise.

### Deleting and changing a node's role

- Deleting a node deletes its subtree. Refused when any node in it is protected. In the same transaction: waiting suggestions pointing into it become `dropped`; `next_round_id`, `items.origin_node_id` pointing into it are set null
- Making a task plain or a project: refused when it is protected. Otherwise its task columns are cleared, and any `next_round_id` pointing at it is set null
- Making a plain node or project into a task: allowed whatever its descendants are. Role changes look at the node itself only; deletion looks at the subtree

### The next step

The task views show, as the next step, the last `notice` section (by position) of the newest item advancing the task that has one.

### Who may edit what

An agent may edit the text or note of a node when `added_by` is its sender and `person_edited_at is null`. Taking, finishing and releasing update `changed_by` but never `person_edited_at`, so they do not hand edit rights back.

## 4. Repeating tasks

`repeat` is one of:

```json
{ "every": 3, "unit": "day" | "week" | "month" }
{ "weekdays": [1, 4] }
{ "monthDay": 31 }
```

Marking a round done, in the same transaction:

1. If `next_round_id` points at an existing node, stop: the next round exists
2. Create the next round as the next sibling: copy `text`, `note`, `links`, `markers`, `recipient`, `repeat`, `planned_time`; `added_by` copied from the previous round (the author stays the author); `changed_by` the finisher; `task_state = 'not_started'`
3. Dates, in `FUDA_TIME_ZONE` (default `UTC`), with "today" the current date there:
   - With a planned date: step it by the interval until it is today or later. A `monthDay` or monthly step past the month's end lands on its last day, and the next step goes back to the anchor day (31 → 28 → 31), because the anchor is kept in `repeat`, not read from the last date. A due date moves by the same number of steps, keeping its distance from the planned date
   - Without a planned date: the next round has none either. Its due date, if the round had one, steps by the interval until it is today or later
4. Set `next_round_id`

## 5. HTTP API

New routes. Every write takes a `sender` (filled in for the browser). Refusals follow the rules above.

| Method | Path | Effect |
|---|---|---|
| `GET` | `/api/nodes?root=:id&depth=n` | a subtree; `root` absent means the top |
| `GET` | `/api/nodes/:id` | one node with its task fields, next step, and the items advancing it |
| `POST` | `/api/nodes` | add a node. Agents: only a project (top or under a project) or a task under a project |
| `PATCH` | `/api/nodes/:id` | text, note, links, markers, dates, recipient, repeat. Agents: text and note of what they wrote and the person has not edited; priority of a task they filed, at filing only |
| `POST` | `/api/nodes/:id/move` | new parent and position. Person only |
| `DELETE` | `/api/nodes/:id` | delete the subtree. Person only |
| `POST` | `/api/nodes/:id/role` | `project` \| `task` \| `null`. Person only; on a subtree with `leaves: true` |
| `POST` | `/api/tasks/:id/take` \| `/finish` \| `/release` \| `/reopen` | section 3 |
| `POST` | `/api/tasks/:id/hand` | section 7. Person only |
| `GET` | `/api/tasks?state=&holder=&recipient=&planned_from=&planned_to=` | the task view and the calendar |
| `GET` | `/api/suggestions?state=&sender=` | |
| `POST` | `/api/suggestions` | an agent proposes; 409 at the cap |
| `POST` | `/api/suggestions/:id/adopt` | person only; body may carry the rewritten text |
| `POST` | `/api/suggestions/:id/reject` | person only |
| `GET` | `/api/senders` | who a message can go to: listening ones flagged |
| `POST` | `/api/messages` | the person writes to a sender from a node: an item with one `question` / `free_text` section, `recipient` set, `origin_node_id` set |
| `POST` | `/api/session` | exchanges the token for the cookie (section 8) |
| `POST` | `/mcp` | MCP over HTTP; mounted only when `FUDA_TOKEN` is set |

`POST /api/items` and `POST /api/activity` accept `taskNodeId`.

The XMind import and the markdown export are routes too (`POST /api/import/xmind`, `GET /api/nodes/:id/export.md`); the Kaneo import is a CLI command (section 9), since it reads another service and writes a backup file.

## 6. CLI and MCP

`fuda` gains: `node add | edit | show`, `project add`, `task add | list | show | take | finish | release`, `suggest`, `suggestions`, `next` (leave the next step: an item advancing the held task with one notice section), and `--task <id>` on `write` and `activity`. MCP gets the same as tools (`fuda_task_take`, …). `fuda import kaneo` and `fuda import xmind` are CLI only.

### The sender

When `FUDA_SENDER` is unset:

- `fuda mcp` reads `CLAUDE_CODE_SESSION_ID` from its environment at start (present in the environment of stdio MCP servers Claude Code starts; observed 2026-12-29 on five running servers on one host, names only) and uses `session:<id>` for its whole life. Without it, it exits with an error naming `FUDA_SENDER`
- It writes that sender to `$XDG_STATE_HOME/fuda/senders/<parent pid>` (the Claude Code process), removed on exit
- The pickup hook, also a child of that process, reads the file for its parent pid and uses that sender; only when there is none does it fall back to `session:<id>` from its own input. So a clear, which gives the hook a new id but keeps `fuda mcp` running, does not split the agent into two senders
- A resumed session keeps its session id and so its sender. A fork has a new id and is a new sender

The README's `claude mcp add … --env FUDA_SENDER=…` example changes to omit the variable.

## 7. Channel and handing

### Channel

`fuda mcp` declares the `claude/channel` capability and opens `GET /api/events?listen=<sender>` for its life. The server keeps the open listeners in memory (`GET /api/senders` marks them) and sends that stream, besides the usual changes, these events:

- an answer to a section in an item this sender wrote
- a suggestion of this sender's settled
- a message addressed to this sender

`fuda mcp` turns each into a channel notification. Nothing is stored for delivery: the same things are in the database and the pull path reads them. A sender with several listeners gets every event on each.

### Handing a task

`POST /api/tasks/:id/hand`, person only, allowed when the task is `not_started` with no holder. In one transaction it clears `recipient`. Then the server runs `FUDA_SPAWN_COMMAND`, a JSON array taken as argv (no shell), with an environment of exactly:

- `PATH`, `HOME` from the server's
- `FUDA_URL` (the base URL) and, when set, `FUDA_TOKEN`: the new session is an agent like any other, and every agent needs both to reach fuda
- `FUDA_TASK_ID`, `FUDA_TASK_TITLE` (cut to 1000 characters), `FUDA_TASK_PROJECT_ID`

Never `FUDA_DATABASE_URL`, the webhook URL or any other server setting. The note is not passed; the session reads it with `fuda task show`. The spawn's exit is not waited on past 10 s; a failure to start answers 502 and the recipient is restored.

## 8. Access

| Check | Applies to | Rule |
|---|---|---|
| Host | every request | the base URL's host, `localhost`, `127.0.0.1`, `::1`, and `FUDA_ALLOWED_HOSTS` (comma-separated). Else 421 |
| Origin | `POST`, `PUT`, `PATCH`, `DELETE` | if present, must be the base URL's origin. If absent and the request is authenticated by the cookie, refused; absent with the bearer header, or with no token configured from a non-browser client, allowed |
| Token | every request when `FUDA_TOKEN` is set | `Authorization: Bearer` or the cookie; constant-time compare. Except `GET /` and `POST /api/session` |

`POST /api/session` takes the token in the body and sets `fuda_session` (HttpOnly, SameSite=Strict, Secure when the base URL is https, no expiry beyond the browser session). The cookie carries an HMAC of the token, not the token, so it stops working when the token changes.

`FUDA_BASE_URL` keeps its default `http://localhost:8787`; a fuda opened by LAN address needs that address in `FUDA_BASE_URL` or `FUDA_ALLOWED_HOSTS` (and in `FUDA_BASE_URL` for browser writes to pass the Origin check). The upgrade note says so.

## 9. Kaneo import

`fuda import kaneo --workspace <id> [--done-column <name>]…`, run by the person, reading Kaneo through its API with a key from the environment.

1. Refuse if `imports` has `(kaneo, workspace)`
2. Read everything: projects, tasks, comments. Write it as one JSON file (`kaneo-<workspace>-<timestamp>.json`) next to the current directory before anything else
3. One transaction on the server (`POST /api/import/kaneo`, person only, the file's content as body): a project node for the workspace, project nodes under it, task nodes under those. Comments become items advancing their task, one `report` section, `created_at` the comment's time, sender the person when the author is the person's Kaneo user (`--person-user`), else `kaneo:<user>`, recorded in `senders` with `via = 'import'`
4. Done (and `--done-column`) tasks: `done`, `finished_by` the person, `finished_at` Kaneo's last update, `worked_since` the same. In-progress tasks: `in_progress`, held by the person, `held_at` and `worked_since` Kaneo's last update; the command prints them by title. Others: `not_started`, `worked_since` null — imported comments do not set it
5. Count on both sides (workspace, projects, tasks, comments); any difference rolls back. Insert the `imports` row
6. Print what was not carried over (labels, assignees, attachments, time entries) with counts

## 10. XMind import and markdown export

As eda does today (`src/xmind.ts`, which becomes the reference): XMind 2020+ `content.json` and XMind 8 `content.xml`, one sheet, each topic's title, children and priority marker (`priority-1`..`9`, above 4 becoming 4). Everything else counted and reported. A topic with no title stops the import. The new subtree goes under the node the person chose.

Export writes nested bullets with links and the note as a quote, for one subtree, and is never read back.

## 11. Web

The left region switches between the list, the mind map, the task view and the calendar (the calendar is kaneo fuda#17's, and is not designed here). The mind map takes the full width and the detail and activity regions are closed until a node is opened. The interaction is eda's (`web/app.ts`): its keys, drill-down and level limit carry over. A static mock of the mind map with the detail open comes before step 3, as `02-one-screen.html` did for the list.

## 12. Delivery

| # | Contents | Working means |
|---|---|---|
| 1 | Tables and migrations; core schemas; node and task rules as pure functions with tests | the rules are tested without HTTP |
| 2 | Node and task routes, `fuda task` / `project` / `node`, MCP tools, `--task` on write and activity | an agent files, takes, advances and finishes a task end to end |
| 3 | The mind map on the screen (after the mock), the task view | the person grows the tree and works tasks on the screen |
| 4 | Suggestions: routes, CLI/MCP, on the map | an agent suggests and reads the outcome |
| 5 | Repeat | finishing a round creates the next |
| 6 | Sender derivation and the hook's file; channel; messages | answers and messages arrive in a running session |
| 7 | Access: Host, Origin, token, cookie, MCP over HTTP | reachable from a connector |
| 8 | Handing | a task starts a session |
| 9 | XMind import and export; Kaneo import | the move off Kaneo can be made |

Steps 1 and 2 give agents the board-level use first, because that is what the move off Kaneo needs and what an agent does all day; the screen follows.

## 13. Answers to issue #83

| Point in #83 | Answered in |
|---|---|
| README / configuration still require a fixed `FUDA_SENDER` | 6 (the example drops it); configuration.md marks it as today's behaviour |
| `FUDA_BASE_URL` drives three checks; `FUDA_ALLOWED_HOSTS` unnamed | 8 |
| "started" collides with `not_started` | 2, 3 (`worked_since`, "worked on") |
| finished unheld then reopened becomes deletable | 3 (finish sets `worked_since`; reopen clears only `finished_*`) |
| "the person has not changed it since" undecidable | 2, 3 (`person_edited_at`) |
| next round's author gives an agent edit rights | 4 (the author is copied) |
| repeat: no planned date, past due dates, month end, time zone default | 4 |
| Kaneo comments make tasks undeletable; finished-by and held time of imported tasks | 3, 9 |
| revision entry wording | requirements, this PR |
| `imported_from` vs re-import guard; import record; `added_by` projects; token row | 2, glossary, this PR |
| message's node not recorded; its fate on delete | 2, 3 |
| "would erase that the task was started" | requirements, this PR |
| the person taking a held task | 3 (take over) |
| message targets: which time, `kaneo:<user>` | 2 (`senders`) |
| `suggestions.node_id` for move and merge; top-level add | 2 |
| next step tie-break | 3 |
| "changes something" by method; cookie without Origin | 8 |
| converting a worked task into a project; demoting an untouched parent | 3 |
| hand-off variable names, project id, argv | 7 |
| handed session cannot reach fuda with a token | 7 (it gets `FUDA_URL` and `FUDA_TOKEN`) |
| handing a done task | 7 (`not_started` only) |
| demoting a next round leaves the link | 3 |
| dropped missing from the first outcome list | requirements, this PR |
| due date when several planned dates are skipped | 4 (same number of steps) |
| a new process vs a resumed session | 6 |
| hand-off authentication; hand-off condition | 7 |

## 14. Names to approve

Taken from the requirements and glossary unchanged: node, project, task, role, holder, suggestion, adopt, dropped, message, channel, listening session, hand to a session, bearer token.

Introduced here:

| Name | Where | What it means |
|---|---|---|
| `worked_since` / "worked on" | nodes | when a task was first taken, advanced or finished; what protects it from deletion. Replaces "started", which collides with `not_started` |
| `person_edited_at` | nodes | when the person last changed a node's text or note |
| `other_node_id` | suggestions | the second node of a move or merge |
| `imports` | table | one row per import, the re-import guard |
| `senders` | table | who has written to fuda, and how |
| take over | task operation | the person taking a task someone holds |
| `FUDA_TASK_STALL_AFTER` | config | how long without movement marks an agent-held task (default 3 days) |
| `FUDA_TIME_ZONE` | config | the day boundary for planned and due dates and repeats (default UTC) |
| `FUDA_ALLOWED_HOSTS` | config | hosts accepted besides the base URL's and loopback |
| `FUDA_SPAWN_COMMAND` | config | argv as a JSON array |
| `FUDA_TASK_ID`, `FUDA_TASK_TITLE`, `FUDA_TASK_PROJECT_ID` | spawn environment | what a handed session is told |
| `fuda_session` | cookie | the browser's proof of the token |

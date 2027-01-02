# Mind map, projects and tasks: design

Status: built, the calendar aside, which is designed elsewhere. Section 12 is the delivery plan; as in `01`, it is the thing to update (✅ per step) as steps land.

Scope: how the 2026-12-28 revision of `docs/requirements.md` becomes running code — the mind map, projects and tasks, suggestions, messages, the channel, handing a task to a session, the bearer token, and the Kaneo and XMind imports. `01-implementation-plan.md` covers everything before that revision and stays the reference for items, sections, activity, pickup and notifications; this document only adds to it. The requirements were brought in line with this document in the same change, so the two agree; if they ever disagree, the requirements win.

This document also answers the open points of issue #83 (section 13 maps each one to where it is answered). The names it introduces (section 14) were approved on 2026-12-29; the requirements and glossary use them too, so a later rename changes all three.

## 1. Shape

One new process kind, the hand runner; everything else gains routes, views and commands, and PostgreSQL gains tables.

```
agent ──cli──────────┐
                     ├──HTTP──▶ server ──▶ PostgreSQL
agent ──fuda mcp─────┤            │
   ▲   (stdio)       │            ├──SSE──▶ web (browser)
   └── channel ◀─────┘            │
                       ◀──SSE─────┤  (fuda mcp listens as its sender)
                       ◀──SSE─────┘  (fuda hand-runner listens for hand requests)
connector ──MCP over HTTP──▶ server   (only when FUDA_TOKEN is set)
person ──browser──▶ server
fuda hand-runner ──spawn──▶ the configured command, on the machine where sessions run
```

The server stays the only thing that talks to PostgreSQL, for the reason `01` gives. The hand runner exists because the server usually runs in a container (compose) where no agent session can start; the command has to run where the person's sessions run.

## 2. Data model

### nodes

One row per node of the single tree.

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `parent_id` | uuid null | null for a top-level node. Self-reference, restrict on delete (deletion is the server's, section 3) |
| `position` | text `collate "C"` | fractional index among siblings, compared byte-wise (postgres:18's default `en_US.utf8` orders `a0 A1 b0 Zz`, which breaks the index). Unique with `parent_id` (`nulls not distinct`); inserts and moves are serialized by the tree lock (section 3), so two never pick the same key |
| `text` | text | the node's line |
| `note` | text null | |
| `links` | jsonb | `[{ "url", "title"? }]`; `url` must be `http` or `https`, refused otherwise |
| `markers` | text[] | `priority-1`..`priority-4`, `doing`, `done`, `flag`, `star`, `question`. Checked; priorities exclude each other, as do `doing` and `done`; `doing`/`done` refused on a task |
| `collapsed` | bool | |
| `role` | text null | `project` \| `task` \| null |
| `task_state` | text null | `not_started` \| `in_progress` \| `done`; non-null exactly when `role = 'task'` |
| `recipient` | text null | a task's recipient |
| `held_by`, `held_at` | text null, timestamptz null | non-null exactly when `task_state = 'in_progress'` |
| `worked_since` | timestamptz null | when the task was first taken, advanced or finished. Never cleared |
| `moved_at` | timestamptz null | the current holder's newest advancing write; cleared on take, take over and release |
| `finished_by`, `finished_at` | text null, timestamptz null | non-null exactly when `task_state = 'done'` |
| `hand_id`, `handed_at`, `hand_from` | uuid null, timestamptz null, text null | the open hand request, when it was made, and the recipient it cleared; see section 7. Null unless `not_started`: taking or finishing the task clears them, so a stale hand cannot start a session on it |
| `hand_state`, `hand_error` | text null | how far the hand has come: `asked`, `claimed`, `started` or `failed`, and why it failed. Null when there is no hand |
| `due_on` | date null | |
| `planned_on`, `planned_time` | date null, time null | `planned_time` only with `planned_on` |
| `repeat` | jsonb null | section 4 |
| `next_round_id` | uuid null | set null when that round is deleted or stops being a task |
| `added_by`, `added_at` | text, timestamptz | |
| `changed_by`, `changed_at` | text, timestamptz | |
| `person_edited_at` | timestamptz null | when the person last changed the text or note, adopting a rewritten suggestion included. Ends an agent's right to edit (section 3) |
| `imported_from` | jsonb null | `{ "source": "kaneo", "workspace", "project", "key", "task", "number" }`, `key` the project's short name (`fuda` in `fuda-20`), for finding old references. Not the re-import guard |

Checks keep the role columns honest: every task column is null unless `role = 'task'`, and the pairs above are "exactly when", not "unless".

Indexes: `(parent_id, position)` unique, `(role, task_state)`, `(held_by) where held_by is not null`, `(planned_on) where role = 'task'`, `(due_on) where role = 'task'`.

### suggestions

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `sender` | text | the agent's sender; the cap counts these |
| `kind` | text | `add` \| `edit` \| `move` \| `merge` \| `delete` |
| `node_id` | uuid null | the node to change; for `add`, the parent (null meaning top level) |
| `other_node_id` | uuid null | `move`: the new parent; `merge`: the node merged into |
| `payload` | jsonb | `add`/`edit`: text, note, links; `move`: place (`first` \| `last` \| `after: <id>`); for all, the texts its nodes had then, since a settled suggestion outlives them |
| `state` | text | `waiting` \| `adopted` \| `adopted_rewritten` \| `rejected` \| `dropped` |
| `outcome_note` | text null | why the last adoption was refused, while it waits or once rejected. Cleared when a later one succeeds |
| `created_at` | timestamptz | |
| `settled_at` | timestamptz null | |
| `adopted_node_id` | uuid null | the node an adoption created or changed |

The node references are plain uuids without foreign keys, so a settled suggestion keeps them after the node goes. When nodes are deleted, in the same transaction every waiting suggestion whose `node_id` or `other_node_id` is among them becomes `dropped`. A top-level `add` (`node_id` null, `waiting`) is not confused with a dropped one, since dropping changes the state and never the reference.

Index: `(sender) where state = 'waiting'`, which the cap reads.

A suggestion is stored only when it could be adopted as things are: the change is made in a savepoint and taken back, so an agent hears at once that a move would make a cycle or that a node holds work, and the person is not handed a change they cannot accept.

The cap holds under concurrency because suggesting takes the tree's lock (section 3) first, then counts and inserts in the same transaction. The same lock keeps a suggestion from landing on a node that is being deleted, where it would wait forever and hold one of the three places. A plain `insert … where count < 3` does not: measured at read committed, two concurrent inserts left four waiting.

Adopting applies the same rules as doing it directly, as the person:

| Kind | On adoption |
|---|---|
| `add` | a node under `node_id`, `added_by` the suggesting sender, `person_edited_at` set when rewritten |
| `edit` | the node's text, note, links replaced; `person_edited_at` set |
| `move` | the move route's rules (no cycles, section 3). When the sibling it was to follow has gone, it goes last |
| `merge` | the source's children move under the target (after its last child), the source's note is appended to the target's, its links that the target does not have are added, and the source is deleted, with the delete route's cleanup, under the tree lock. Refused when the source is protected, or when the target is the source or under it |
| `delete` | the delete route's rules: refused when the subtree holds protected work |

The author of an adopted `add` stays its author, so if the person later makes that node a task, the agent may edit it under section 3's rule as it may one it filed. That is intended: the words are the agent's until the person changes them.

A refused adoption leaves the suggestion `waiting` and answers 409 with the reason; the person may reject it instead.

### imports

| Column | Type | Notes |
|---|---|---|
| `id` | uuid v7 | |
| `source` | text | `kaneo` |
| `source_key` | text | the Kaneo workspace id. Unique with `source` |
| `counts` | jsonb | what each side counted |
| `backup_name` | text | the backup file's name as the importer reported it |
| `imported_at` | timestamptz | |

The re-import guard: it survives deleting every node the import created.

### senders

| Column | Type | Notes |
|---|---|---|
| `sender` | text pk | |
| `via` | text | `api` \| `import`. An `api` row is never turned into `import` |
| `last_written_at` | timestamptz | the last write under `/api` that went through, asking for work included; updated at most once a minute per sender, so activity does not write it on every line |

The message recipient list (`GET /api/senders`) is the union of senders listening now (in memory) and `via = 'api'` senders whose `last_written_at` is within the activity retention window, without the person's identity. Rows older than the window are deleted by the same sweep that deletes activity. The migration fills it from existing items and activity.

### Changes to existing tables

| Table | Column | Notes |
|---|---|---|
| items | `task_node_id` uuid null | the task the item advances. Indexed. Restrict on delete: a task an item advances is protected, and a delete that raced past that check stops here |
| items | `origin_node_id` uuid null | the node a message was written from. Set null when the node is deleted |
| activity | `task_node_id` uuid null | the task the line advances. Indexed. Set null when the node is deleted; lines are a month's commentary and do not protect |

## 3. Task rules

### Transitions

All are conditional updates; a refused one answers 409 with the current state.

| Operation | Route | From | To | Allowed for |
|---|---|---|---|---|
| take | `take` | `not_started`, unheld | `in_progress`, holder set | an agent when `recipient` is it or null; the person |
| take over | `take-over` | `in_progress` | `in_progress`, holder replaced | the person only |
| finish | `finish` | `in_progress` | `done` | the holder or the person |
| finish unheld | `finish` | `not_started` | `done` | the person |
| release | `release` | `in_progress` | `not_started`, unheld | the holder or the person |
| reopen | `reopen` | `done` | `not_started` | the person; clears `finished_*`, keeps `worked_since` |

Take and take over are separate routes, so the person taking a task that someone took a moment earlier gets 409 rather than silently replacing them. Take and take over set `held_at`; release and finish clear `held_by` and `held_at`; all four clear `moved_at`.

`worked_since` is set (once) by take, by the first item or activity line advancing the task, whoever wrote it, and by finish. Imported comments do not set it.

A task is **protected** when `worked_since is not null`, or `task_state = 'done'`, or an item advances it (imported comments included, so deleting a task never orphans its history).

`moved_at` is updated by an item or activity line advancing the task when its sender is the holder.

A task is marked stalled when its holder is an agent's sender and `now() - greatest(held_at, moved_at) > FUDA_TASK_STALL_AFTER`. The default is 3 days, so a task an agent took and went quiet on over a weekend is marked on the next working day; nothing acts on the mark.

An agent may name in `task_node_id` only a task it holds. When an item or line names a task the sender no longer holds (the person took it over), the write succeeds without the link and the answer says so (`unlinkedTaskNodeId`); the work is not lost. A sender that never held it named the wrong task and is refused (409). Taking a task writes an activity line in the agent's name, as picking a request up does, and that line, or anything else it wrote on the task, is what tells the two apart.

### Moving, deleting, changing a role

- Everything that changes the tree's shape takes `pg_advisory_xact_lock(hashtext('tree'))` for its transaction: adding, moving, deleting, changing a role, and finishing (which may add the next round). They are short and rare, so serializing them costs nothing measurable. It keeps an agent from filing under a project that is being deleted, two nodes from picking the same position, and it is what makes the ancestor check safe: measured without it, two concurrent moves passed the check and made a cycle
- A move is refused when the new parent is the node or one of its descendants (a recursive query under the lock)
- Deleting a node deletes its subtree. Under the lock, the subtree's task rows are locked (`for update`) and rechecked, so a take committed between the check and the delete is seen. Refused when any node in it is protected. In the same transaction: waiting suggestions pointing into it become `dropped`; `next_round_id`, `items.origin_node_id`, `activity.task_node_id` pointing into it are set null
- Making a task plain or a project: refused when it is protected. Otherwise its task columns are cleared and any `next_round_id` pointing at it is set null
- Making a node a task drops its `doing` and `done` markers and starts it `not_started`. Role changes look at the node itself; deletion looks at the subtree
- The subtree form (`leaves: true`) exists only for making tasks: each leaf that is not already a project or a task becomes a task, the rest are skipped and reported

### The next step

`fuda next` writes an item advancing the held task with one `notice` section marked `next: true` in its body. The task views show the newest such section as the next step. Other notices are history and do not replace it.

### Who may edit what

An agent may edit the text or note of a node when the node is a project or a task, `added_by` is its sender, and `person_edited_at is null`. Taking, finishing and releasing update `changed_by` but never `person_edited_at`, so they do not hand edit rights back. An adopted plain node is never editable by the agent.

## 4. Repeating tasks

`repeat` is one of (weekdays numbered ISO, 1 = Monday):

```json
{ "every": 3, "unit": "day" | "week" }
{ "every": 1, "unit": "month", "anchorDay": 31 }
{ "weekdays": [1, 4] }
{ "monthDay": 31 }
```

`every` is 1 to 1000 for each unit, months included. `anchorDay` is written when a monthly repeat is set, from the planned date then (or the due date when there is none), so a month-end task returns to the 31st after a short month. A task with neither date gets it when the round is finished, from the finish day.

Marking a round done, in the same transaction:

1. If `next_round_id` points at an existing task, stop: the next round exists
2. Create the next round as the next sibling: copy `text`, `note`, `links`, `markers`, `recipient`, `repeat`, `planned_time`, `added_by` (the author stays the author) and `person_edited_at` (an agent's edit rights do not return with a new round); `changed_by` the finisher; `not_started`
3. Dates, in `FUDA_TIME_ZONE` (default `UTC`), "today" being the current date there:
   - The next planned date, for a round that had one, is the first date of the interval strictly after the previous planned date that is also today or later. A round with neither date gets the first date of the interval after the finish day. At least one step is always taken. A monthly or `monthDay` date past a month's end is that month's last day; the next step goes back to `anchorDay` (or `monthDay`)
   - With a planned date, the due date (when there was one) is the new planned date plus the old (due − planned) in days, so the distance is kept exactly. A round with a due date and no planned date gets no planned date: its due date is stepped by the rule above instead, measured from the previous due date
4. Set `next_round_id`

The interval is set where the task is open, each choice saved as it is made; a new one starts from the task's date. The day a monthly one returns to is shown and can be changed, since moving one round's date does not move it. A done round leads to its next one.

## 5. HTTP API

New routes. Every write takes a `sender` (filled in for the browser) and must be `Content-Type: application/json`.

| Method | Path | Effect |
|---|---|---|
| `GET` | `/api/nodes?root=:id&depth=n` | a subtree, flat, siblings in order; `root` absent means the whole tree. `depth` counts the levels below the first |
| `GET` | `/api/nodes/:id` | one node with its task fields, next step, and the items advancing it |
| `POST` | `/api/nodes` | add a node. Agents: a project at the top or under a project, with text and note; or a task under a project (any depth below it), with text, note, priority, due date, planned date and time; nothing else |
| `PATCH` | `/api/nodes/:id` | text, note, links, markers, dates, recipient, repeat. Agents: text and note only, under section 3's rule |
| `POST` | `/api/nodes/:id/move` | `parentId` and `place` (`first`, `last`, or `{ "after": id }`). Person only. Adding takes the same `place` |
| `DELETE` | `/api/nodes/:id` | delete the subtree. Person only |
| `POST` | `/api/nodes/:id/role` | `project` \| `task` \| `null`; `leaves: true` only with `task`. Person only |
| `POST` | `/api/tasks/:id/take` \| `take-over` \| `finish` \| `release` \| `reopen` | section 3 |
| `POST` | `/api/tasks/:id/hand` | section 7. Person only |
| `POST` | `/api/tasks/:id/hand/claim` \| `hand/result` | section 7. The hand runner, with the hand id |
| `GET` | `/api/tasks?state=&holder=&recipient=&planned_from=&planned_to=&stalled=true&under=&limit=` | the task view and the calendar. `under` narrows to what is below a node |
| `GET` | `/api/suggestions?state=&sender=` | |
| `POST` | `/api/suggestions` | an agent proposes; 409 at the cap, and when it could not be adopted as things are |
| `POST` | `/api/suggestions/:id/adopt` | person only; body may carry another text, note or links, for `add` and `edit` |
| `POST` | `/api/suggestions/:id/reject` | person only |
| `GET` | `/api/senders` | message recipients, listening ones flagged |
| `POST` | `/api/messages` | the person writes to a sender from a node: an item with one `question` / `free_text` section, `recipient` set, `origin_node_id` set. 409 when the recipient is not in the list above. Person only |
| `GET` | `/api/export.md?root=:id` | nested markdown of the subtree, or the whole tree without `root`, as a file to save |
| `POST` | `/api/import/xmind` | `{ parentId, nodes }`, what section 10 read from the file: each node with its text, its priority and which one before it it is under. Person only; body limit 50 MB |
| `GET` | `/api/import/kaneo?workspace=` | when that workspace was imported, or null |
| `POST` | `/api/import/kaneo` | section 9. Person only; body limit 50 MB |
| `POST` | `/api/session` | exchanges the token for the cookie (section 8) |
| `POST` | `/mcp` | MCP over HTTP (streamable, nothing kept between requests, so a `GET` is answered with 405); 404 (`no_token`) when `FUDA_TOKEN` is not set |

`POST /api/items` and `POST /api/activity` accept `taskNodeId`; `GET /api/activity` filters by it. `POST /api/items` and `POST /api/pickup` also answer `messages`: what the person wrote to that sender and it has not answered, oldest first, each time until it does. `GET /api/nodes/:id` has the messages written from that node, with their replies.

## 6. CLI and MCP

`fuda` gains: `node add | edit | show`, `project add`, `task add | list | show | take | finish | release`, `suggest`, `suggestions`, `next` (on the one task the sender holds, or `--task <id>`), `--task <id>` on `write` and `activity`, `hand-runner`, `import kaneo`, `import xmind`. `fuda mcp` gets the same as tools except the runner and the imports, with fewer names: `fuda_node_show` reads a task too, and `fuda_node_add` files projects and tasks alike.

### The sender

When `FUDA_SENDER` is unset:

- `fuda mcp` reads `CLAUDE_CODE_SESSION_ID` from its environment at start and uses `session:<id>` for its life. Measured with Claude Code 2.1.358 on 2026-12-31: its value equals the `session_id` its hooks are given, and after a clear the hooks get a new one while `fuda mcp` is neither restarted nor told. Without the variable, `fuda mcp` exits with an error naming `FUDA_SENDER`
- `fuda mcp` writes its sender, with its parent's (the Claude Code process's) pid and start time, to `${XDG_STATE_HOME:-$HOME/.local/state}/fuda/senders/<pid>`
- Every other `fuda` command (the CLI the agent runs, the pickup hook's) walks its own ancestor processes, and uses a sender file only when the process that file names (pid and start time) is one of them: the Claude Code process that started both, however many shells sit in between. Sharing some other ancestor (init, tmux, herdr) is not enough, so a terminal or another session never picks up a sender. A file whose process is gone or whose start time differs is ignored; only `fuda mcp` removes its own file, on exit. Processes are read from `/proc`, or with `ps` where there is none. Only when none is found does the hook fall back to `session:<id>` from its input (`fuda pickup --session <id>`), and the plain CLI to failing with the same error as today
- When `FUDA_SENDER` is set, it is used everywhere and no file is written or read

So a clear, which gives the hook a new id but keeps `fuda mcp` running, does not split the agent into two senders. A resumed session starts a new `fuda mcp` with the session's id at resume. When the session was cleared before, that id is the cleared one, not the one `fuda mcp` had used, so the resumed session is a new sender; what the old sender held is released by the person. This is the accepted edge; `requirements.md` says a resumed session keeps its sender, which holds for sessions that were not cleared.

### MCP over HTTP

`/mcp` has the tools `fuda mcp` has, from the same code (`packages/agent`): it asks the HTTP API in its own process, with the token, so what an agent elsewhere may do is decided where it is for every other agent. It has no channel. What the person answers or writes comes with the next write or pickup.

One connection carries every conversation of a hosted assistant, so who is asking is an argument of the call and not of the connection (issue #88): every tool but `fuda_list`, `fuda_show` and `fuda_node_show`, which read the same for everybody, takes a required `sender`. It is trimmed, one line, 200 characters at most, and not the person's identity however it is written. The instructions the server gives a client ask it to choose the name at its first call, after what it is and what the conversation is about, and to keep it. The header `X-Fuda-Sender` is for a client that is one agent, like a script: calls that name no sender are from it, and the tools then do not require one.

What issue #88 left open:

- A call without a sender is refused, unless the connection has the header
- A conversation keeps its name when the session behind it is replaced, because the name is in the conversation and not taken from the session
- What was taken under a name nobody knows any more is released by the person, as for any sender that is gone. Letting one name release what another holds would undo what the names are for

## 7. Channel and handing

### Channel

`fuda mcp` declares the `claude/channel` capability and opens `GET /api/events?listen=<sender>` for its life, reconnecting with `Last-Event-ID`. The server keeps open listeners in memory and, besides the usual change events, sends this listener `word` events:

- `answer`: a section in an item this sender wrote was answered, by somebody else (the item's id and summary, and the section with its reply)
- `suggestion`: one of this sender's suggestions was settled, dropped ones included
- `message`: a message addressed to this sender (item id, the section a reply goes to, text, the node's id and text)

`fuda mcp` turns each into a channel notification. The last 500 are kept in memory for a listener whose connection broke, which goes on from the last one it heard; a restart of the server forgets them, and hands over what was told since it. Nothing else is stored for delivery; the same things are in the database and the pull path reads them, so an event may also come back at the next pull. That duplicate is accepted: the agent sees the same answer twice, never none. A sender with several listeners gets every event on each.

Claude Code loads a channel only when the session was started with it enabled (today `--dangerously-load-development-channels server:fuda`, since channels are a research preview), which is why nothing depends on it.

### Handing a task

`POST /api/tasks/:id/hand`, person only. Allowed when the task is `not_started`, unheld, and there is no hand, or it failed, or it is older than `FUDA_HAND_TIMEOUT` (default 2 minutes; a double click or retry within it is refused). Taking a task clears its hand, so one taken and released can be handed again at once. In one transaction it sets a new `hand_id`, moves `recipient` into `hand_from` and clears it, and sets `handed_at`; then it emits a `hand` event with the hand id, task id, title and nearest ancestor project (id and text; empty when there is none). The previous recipient stays in the row, not in the event. The hand id is in the event and in no other answer, because it is what a runner claims the hand with. Addressing the task to somebody while a hand is open ends the hand, since a new session could not take it. A repeating task that was handed is addressed to nobody in its next rounds either.

`fuda hand-runner`, run by the person on the machine where sessions run (it needs `FUDA_URL`, the token when set, and `FUDA_SPAWN_COMMAND`), listens for `hand` events (`GET /api/events?hands=true`, which carries nothing else). When it connects it is first offered what is `asked` and not older than `FUDA_HAND_TIMEOUT`, so a connection that broke for a moment loses nothing. For each it runs `FUDA_SPAWN_COMMAND`, a JSON array used as argv with no shell, detached, with stdio to its log. Before spawning, the runner claims the hand (`POST /api/tasks/:id/hand/claim` with the hand id and `as`, an id of its own, which the hand has from then on), which succeeds for exactly one runner, again when that one did not hear the answer, and starts the time of `FUDA_HAND_TIMEOUT` over; a runner that loses does nothing, so two connected runners never spawn twice, and not for a hand older than `FUDA_HAND_TIMEOUT`, which the person may have given up on. The runner is a client like the CLI: it needs the token when one is set, and a page in a browser cannot act as one. Its environment is the runner's own (so herdr, tmux, a repository's directory and the like keep working), without `FUDA_SENDER` (each handed session must get its own sender, not the runner's), with `FUDA_TASK_ID`, `FUDA_TASK_TITLE` (cut to 1000 characters), `FUDA_TASK_PROJECT_ID` and `FUDA_TASK_PROJECT` added. The note is not passed; the session reads it with `fuda task show`. The runner never sees the server's settings, because it is not the server.

The runner reports back with `POST /api/tasks/:id/hand/result` and the id it claimed with, trying for about a minute when fuda is away: `{ "error": null }` once the command has started, or the error when it could not. A command that starts and then exits with anything but 0 is reported as failed too, whenever that is: until the task is taken, it is a launcher that could not open its window. A result whose id is not the row's current one is ignored, so a failure changes nothing once the task is taken or addressed. Otherwise the server restores `hand_from` as the recipient, and keeps the error for the screen. Taking the task clears the hand columns. With no runner connected, the hand route answers 409 (`no_runner`) instead of recording anything; not 503, which a proxy also answers when nobody knows what happened.

The screen says on the task how far its hand has come and since when, until a session takes it: no runner took it up, a runner is starting one, one was started and has not taken the task, or why none was. It does not say when a hand is given up on; handing it again works from then on, and is refused with the reason before.

The variables reach what the runner starts. A launcher that has a running program open a window (tmux, herdr) has to pass them on itself, since that window has the program's environment. `docs/configuration.md` has what a launcher has to do, and `examples/hand-runner/` has one.

## 8. Access

| Check | Applies to | Rule |
|---|---|---|
| Host | every request | host and port must be the base URL's, `localhost`, `127.0.0.1`, `[::1]` on the listening port or the base URL's (compose can publish another port), or listed in `FUDA_ALLOWED_HOSTS` (`host[:port]`, comma-separated). Else 421 |
| Content type | `POST`, `PUT`, `PATCH`, `DELETE` | a request with a body: exactly `application/json`; a request without one (close, defer, take, `DELETE`): no content type. A cross-site form cannot send JSON without a preflight fuda never answers |
| Origin | every request; the absent case below only `POST`, `PUT`, `PATCH`, `DELETE` | when present, it must be the base URL's origin, one of the allowed hosts over http or https, or the loopback address the request itself was sent to (another port of the machine is another program); `Origin: null` is refused. When absent: allowed with the bearer header or with no token configured (the CLI, MCP, a connector send none); refused when the request carries the cookie, since every browser that sends the cookie also sends Origin on these methods |
| Token | every request when `FUDA_TOKEN` is set | the bearer header or the cookie, compared in constant time. Except `GET /` (the screen, which shows a token field when its first question is refused: a cookie that is SameSite=Strict is missing when the person comes by a link, so the server cannot tell who has one), `GET /assets/*` (the static bundle, no data in it) and `GET /health`, which compose's healthcheck calls, and `POST /api/session`, which checks the token in its body |

`POST /api/session` takes the token in the body and, when it matches, sets `fuda_session_<port>` (the port fuda was asked on, because cookies are not separated by port and two fudas on one host would take each other's): HttpOnly, SameSite=Strict, Secure when the base URL is https, no `Max-Age`. Its value is HMAC-SHA256 keyed with the token over a fixed label, so the cookie is not the token (a leaked cookie does not reveal it) and stops matching when the token changes. It is refused after 10 failures a minute from one address, which behind a proxy is the proxy's for everybody; what keeps a token from being guessed is its length, so one under 32 characters is refused at start.

Under `/api`, a request the browser marks as coming from another site or another port (`Sec-Fetch-Site`) is refused whatever its method, and so is one to `/mcp`: a page elsewhere gets no answer to read, but asking can still do something, as `GET /api/events?listen=` does. Over plain http the browser sends no `Sec-Fetch-Site`, so `listen=` and `hands=` also need the header `x-fuda-client`, which a page elsewhere cannot send without a preflight. And every answer forbids being framed, since a click stolen through a frame comes from fuda's own page.

`FUDA_BASE_URL` keeps its default `http://localhost:8787`. A fuda opened by another address needs that address either as the base URL or in `FUDA_ALLOWED_HOSTS`; both are accepted by the Host and Origin checks alike.

The requirements' "a request with no Origin passes" is narrowed here to requests without the cookie, and the requirements say so.

## 9. Kaneo import

`fuda import kaneo --workspace <id> --person-user <kaneo user id> [--done-column <name>]… [--dry-run]`, run by the person. It reads Kaneo at `KANEO_URL` with `KANEO_API_KEY`. Leaving `--workspace` or `--person-user` out lists the ones there are, and a person who is not in the workspace is refused, and `--dry-run` reads everything, says what each state would become and what stays behind, and writes nothing.

1. Ask fuda whether `(kaneo, workspace)` was imported (`GET /api/import/kaneo?workspace=`, `{ "importedAt" }`); refuse if so
2. Read everything: projects (archived ones too), tasks (planned and archived ones too), comments. A project Kaneo counts more tasks in than it gives stops the import: Kaneo leaves out a task whose column no longer exists, and says so only in the count. A key may ask 100 times a minute and each task takes one request, so a thousand tasks take ten minutes; when Kaneo says to wait, the command waits. Write every answer as `kaneo-<workspace>-<timestamp>.json` in the current directory, mode 0600, before anything is sent to fuda
3. `POST /api/import/kaneo` with `{ personUser, doneColumns, backupName, data }`, `data` being the workspace as `kaneoWorkspaceSchema` in core has it. In one transaction: a project node for the workspace, project nodes under it (an archived one collapsed), task nodes under those, `added_by` the person. Text from the task title, note from the description, priority by `urgent/high/medium/low → 1..4`, due date the day it was in the zone it was picked in
4. Comments become items advancing their task, one `report` section (reply-free, so nothing is listed as waiting and nothing notifies), `created_at` the comment's time, sender the person when the author is `--person-user`, else `kaneo:<name>`, added to `senders` with `via = 'import'`. The item's summary is the comment's first line that is not markup
5. Done (and `--done-column`) tasks: `done`, `finished_by` the person, `finished_at` and `worked_since` the last change of state in the task's history, since Kaneo gives no time of the last update (when it was made, for one that never changed state). In-progress tasks: `in_progress`, held by the person, `held_at` and `worked_since` the same time; the command prints them by title. Others, a review column and Kaneo's planned and archived tasks included: `not_started`. `--done-column archived` makes the archived ones done
6. Read back what was stored and compare it with what was sent: projects and tasks in total, and per task its parent project, state, priority and number of comments. Any difference rolls back. Insert the `imports` row
7. Print what was not carried over (labels, assignees, attachments, external links, start dates, repeats, subtask links) with counts. Time entries are named but not counted: Kaneo gives them one task at a time, which would double the reading

## 10. XMind import and markdown export

Ported from eda's `src/xmind.ts`: XMind 2020+ `content.json` and XMind 8 `content.xml`, the sheet the person picks (the first by default), each topic's title and children. One difference from eda: priority markers are carried (`priority-1`..`9`, above 4 becoming 4); eda drops all markers. Everything else is counted and reported; a topic with no title keeps its sheet from being imported, and not the file's other sheets. So does a sheet more than 1000 levels deep. The new subtree goes under the chosen node, or at the top.

The file is read where it is, in the browser or by `fuda import xmind <file> [--under <id>] [--sheet <n>] [--dry-run]`, and only what is carried over is sent, as the Kaneo import does. What stays behind is then shown before anything is written, and the server neither unpacks an archive nor takes a body that is not JSON. Both use one reader in core, with its own small zip and XML parts: a browser has an XML parser and the command has none.

Export writes nested bullets, a task's with a box, with links and the note as a quote, for a subtree or the whole tree, and is never read back.

eda's own maps (`eda.json`) are not imported: the owner decided the existing maps are not worth carrying (kaneo fuda#13, D-07).

## 11. Web

The left region switches between the list, the mind map, the task view and the calendar (the calendar is kaneo fuda#17's, not designed here). Which one, what is open in it and what it is narrowed to are in the address (`view`, `item`, `node`, `under`), so a link leads to a node as it does to an item. Links are rendered only for `http`/`https`.

The mind map takes the full width; the detail and activity regions stay closed until a node is opened, and then stand beside it, the activity being the task's. What is open follows the selection. The top of the tree is drawn as a node called "Everything" that cannot be changed: fuda has one tree with several nodes at its top, where eda had one map with one root.

The interaction is eda's (`web/app.ts`), and through it XMind's: its keys, drill-down and level limit carry over. Differences from eda:

- The whole map holds the focus and the selected node is its active descendant (`role="tree"`), so nothing drawn again takes the focus away. Escape gives the focus back to the page
- `F4` opens and closes the node (XMind's notes), a double click changes its text, `Alt+↑`/`Alt+↓` move it, and a node can be dragged under another one or beside it. All XMind's
- Clicking elsewhere keeps the line being written, as in XMind; eda gave it up
- `4` is priority 4. On a task, `d` takes, finishes and reopens it, since the task's state stands for doing and done
- A change is drawn at once and sent after the one before it, and a key pressed while something is being saved waits for that: it may be about a node that has no id yet

A square on a node is a task and shows its state; a circle is a marker the person put on it. A node an agent wrote is marked, with its sender.

Waiting suggestions stand above the map, only while there are any, oldest first: what would happen, who suggests it, and Adopt, Rewrite (for the ones with words) and Reject. On the map a suggested node is drawn dashed where it would go, and a node a suggestion would change is marked; both lead to the suggestion. They are not nodes, so the map's keys pass them by. An adoption that is refused keeps its card, with why.

Messages are written and read where a node is open: to whom (listening ones first, the holder or whoever filed the node chosen when it can be written to, nobody when it is not clear), what was said, and the reply under it. One that waits can be taken back.

The task view lists the same nodes by state, then priority, then date, each with its project and next step, open ones first and the done ones behind a switch. It can be narrowed to what is under a project.

The mock this section asked for before step 4 was not drawn. The browser tests of the map take pictures of the real screen instead (`e2e/map.spec.ts`), light and dark, which every CI run keeps.

## 12. Delivery

| # | Contents | Working means |
|---|---|---|
| 1 ✅ | Tables and migrations; core schemas; task, repeat and tree rules as pure functions with tests | the rules are tested without HTTP |
| 2 ✅ | Sender derivation (`fuda mcp`, the sender file, the CLI and hook reading it); node and task routes; `fuda task` / `project` / `node` / `next`; MCP tools; `--task` | an agent files, takes, advances and finishes a task end to end, under its own session's sender |
| 3 ✅ | Kaneo import | the move off Kaneo can be made, once the board-level use of step 2 works |
| 4 ✅ | The mind map on the screen, the task view | the person grows the tree and works tasks on the screen |
| 5 ✅ | Suggestions | an agent suggests and reads the outcome |
| 6 ✅ | Repeat | finishing a round creates the next |
| 7 ✅ | Channel and messages | answers and messages arrive in a running session |
| 8 ✅ | Access: Host, content type, Origin, token, cookie, MCP over HTTP | reachable from a connector |
| 9 ✅ | Hand runner and handing; XMind import and export | a task starts a session; maps come in from XMind |

Sender derivation comes first in step 2, because tasks are held by sender and two sessions sharing one could finish each other's work. The Kaneo import follows straight after, because the board-level use is what an agent does all day and what replacing Kaneo needs.

## 13. Answers to issue #83

| Point in #83 | Answered in |
|---|---|
| README / configuration still require a fixed `FUDA_SENDER` | 6; configuration.md and README mark it as today's behaviour |
| `FUDA_BASE_URL` drives three checks; `FUDA_ALLOWED_HOSTS` unnamed | 8 |
| "started" collides with `not_started` | 2, 3 (`worked_since`, "worked on") |
| finished unheld then reopened becomes deletable | 3 (finish sets `worked_since`; reopen keeps it) |
| "the person has not changed it since" undecidable | 2, 3 (`person_edited_at`) |
| next round's author gives an agent edit rights | 4 (author and `person_edited_at` copied) |
| repeat: no planned date, past due dates, month end, time zone default | 4 |
| Kaneo comments make tasks undeletable; finished-by and held time of imported tasks | 3 (an advanced task is protected, deliberately), 9 |
| revision entry wording | requirements, this PR (a new entry, not an edit of the old one) |
| `imported_from` vs re-import guard; import record; `added_by` projects; token row | 2, glossary |
| message's node not recorded; its fate on delete | 2 |
| "would erase that the task was started" | requirements, this PR |
| the person taking a held task | 3 (take over, its own route) |
| message targets: which time, `kaneo:<user>` | 2 (`senders`) |
| `suggestions.node_id` for move and merge; top-level add | 2 |
| next step tie-break; incidental notices | 3 (`next: true`) |
| "changes something" by method; cookie without Origin | 8 |
| converting a worked task into a project; demoting an untouched parent | 3 |
| hand-off variable names, project id, argv | 7 |
| handed session cannot reach fuda with a token | 7 (the runner's own environment) |
| handing a done task | 7 (`not_started` only) |
| demoting a next round leaves the link | 2, 3 |
| dropped missing from the first outcome list | requirements, this PR |
| due date when several planned dates are skipped | 4 (the distance is kept) |
| a new process vs a resumed session | 6 |
| hand-off authentication; hand-off condition | 7 |

## 14. Names to approve

Taken from the requirements and glossary unchanged: node, project, task, role, holder, suggestion, adopt, dropped, message, channel, listening session, hand to a session, bearer token.

Introduced here:

| Name | Where | What it means |
|---|---|---|
| `worked_since` / "worked on" | nodes | when a task was first taken, advanced or finished. Replaces "started", which collides with `not_started` |
| protected | task rule | worked on, done, or advanced by an item: cannot be deleted, made plain or a project |
| `person_edited_at` | nodes | when the person last changed a node's text or note |
| `hand_id`, `handed_at`, `hand_from`, `hand_state`, `hand_error` | nodes | the open hand request, its time, the recipient it cleared, how far it has come, and why it failed |
| `origin_node_id` | items | the node a message was written from |
| `other_node_id`, `outcome_note` | suggestions | the second node of a move or merge; why an adoption was refused |
| `anchorDay` | repeat | the day a monthly repeat returns to |
| `imports` | table | one row per import, the re-import guard |
| `senders` | table | who has written to fuda, and how |
| take over | task operation, route `take-over` | the person taking a task someone holds |
| `fuda next` | cli | leaving the next step |
| `fuda hand-runner` | cli | runs the spawn command where sessions run |
| `FUDA_TASK_STALL_AFTER` | config | default 3 days |
| `FUDA_TIME_ZONE` | config | default UTC |
| `FUDA_ALLOWED_HOSTS` | config | hosts accepted besides the base URL's and loopback |
| `FUDA_SPAWN_COMMAND` | runner config | argv as a JSON array |
| `FUDA_HAND_TIMEOUT` | config | default 2 minutes |
| `FUDA_TASK_ID`, `FUDA_TASK_TITLE`, `FUDA_TASK_PROJECT_ID`, `FUDA_TASK_PROJECT` | spawn environment | what a handed session is told |
| `X-Fuda-Sender` | header | on `/mcp`, the sender of calls that name none |
| `sender` | argument of the tools on `/mcp` | who the call is from: the conversation or the piece of work |
| `fuda_session` | cookie | the browser's proof of the token |

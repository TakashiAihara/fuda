# fuda requirements

Where a person and their coding agents work out what to do, keep track of it, and exchange whatever needs an answer along the way.

This document is the decided specification. The deliberation that produced it (options considered, rejected alternatives, and why) is kept outside this repository; only the conclusions and their reasons live here.

## Problem

Working with a coding agent in a terminal has two costs. One is that the terminal is hard to read. The other is the round trips themselves: switching between the terminal and a browser is a cost that grows with every exchange.

The second cost is the one this project addresses. Reports, decisions, questions and requests that need an answer currently exist only as terminal output. They disappear when the session ends, when context is compacted, when history is rewound, or simply when they scroll away. There is no place to put them.

An inline markdown review tool solves a neighbouring problem — comments on a document — but not this one. A request like "also check that other file", raised while reviewing a design document, has nothing to do with the document on screen.

Above the exchanges sits the work they belong to. Which projects to take on, what each one needs, which piece a session should do next: that usually lives in a separate task board and a separate mind map tool, and an exchange in fuda cannot say which piece of work it advances. fuda takes those in, so the breakdown, the tasks and the exchanges are one thing seen at three sizes.

## What fuda is

- The surface where a person and an agent exchange anything that needs an answer or needs to survive
- Storage that does not evaporate, and a place where replies are completed
- The place where projects and tasks are managed: a mind map to work out what to do, tasks cut from it at the size of one session, and the exchanges that happen while a session does one. All of it is kept. The one exception is activity (see Activity), which is a running commentary kept for a month
- Not where results live. Conclusions, investigations and designs are artifacts, written to a repository or a notes vault as part of the work, and fuda points at them with a link in an item's or a node's text. This is the same line a task board draws
- Closing an item must be possible without returning to the terminal

## Mind map, projects and tasks

There is one mind map. It is a single tree, and every project, every task and every half-formed idea is a node in it.

- A node can be made a **project**. Drilling down to a project node shows the tree under it as that project's mind map. The levels above project nodes are where projects themselves are worked out, so working out which projects to take on needs no second tool. Projects may sit under projects
- A node can be made a **task** with one action, on the node or on a subtree (each leaf that is not already a project or a task becomes one). A task is work at the size of one session, not one exchange: a session doing it will raise many items along the way
- A node is a project, a task, or neither, never both. A task may have children (notes, sub-ideas); they are not tasks unless made so
- Nothing becomes a task without that action. A node is often a thought in progress, and turning nodes into tasks implicitly would fill the task views with things that are not work
- A task carries a state (not started, in progress, done), a priority (the node's priority marker, so there is only one), a due date, a planned date (when to start it: a day, and a time when one is given), a recipient, and the session holding it. A node made a task starts not started, and its doing and done markers are dropped
- A task may repeat. It then carries an interval (every month on the 1st, every Monday), and marking it done creates the next one: the same text and note, not started, planned for the next date in the interval. The done one stays done, so the record of each round is kept
- An item records the task it advances, when it advances one, and so does an activity line. Neither can be reconstructed afterwards, so both are recorded from the start
- A task stays a node. Every view of tasks (the task view, the calendar) shows the same nodes; there is no copy to keep in step
- A task can be handed to a new session: fuda runs a configured command, on the host where its server runs, with the task passed as separate arguments (its id and fields), never interpolated into a shell string. Only the person can trigger it, from the screen, and it is off unless the command is configured. What the command starts is outside fuda
- Nodes can be moved anywhere in the tree; a task keeps its items when moved. A node that is a task with items, or that has such a task under it, cannot be deleted; it is finished instead. Making a task back into a plain node is allowed only while no item advances it

An agent works on the tree in two ways, and the writer tells them apart: every write carries its sender, so what an agent wrote is marked on the screen.

- Directly, through the CLI and MCP, at the level a task board offers an agent: file a task under a project (title, description, priority, due date, planned date), take one, leave the next step on it, change its state, release it. This is what an agent does today on a task board, and fuda replacing the board must not take it away
- By suggestion, when the agent wants the person to decide: one node, or one change to a node. A session has at most three waiting at a time; a fourth is refused
- The person adopts a suggestion as it is, rewrites it and adopts it, or rejects it
- Suggestions appear on the mind map, not in the list. They are a part of the tree in waiting, not an exchange owed an answer
- The outcome (adopted, adopted as rewritten, rejected) stays on the suggestion and is what the agent reads back, by pulling or through a channel. Rejected suggestions are kept, so the agent does not offer the same thing again
- A suggestion waits until the person acts on it, even after its session ends. A suggestion whose node has been deleted is dropped
- Adopted nodes record who put them there: the person, or the agent and its session, also when the person rewrote the text
- Later, an agent may also suggest that an existing node become a task. Adopting it would be the same one action. This is a future goal, not part of the first stage
- Beyond the board level (reshaping the tree: moving, merging or deleting nodes it did not write), an agent suggests rather than writes

Nodes carry a note, links, and markers the person sets (priority 1 to 4, doing or done, flag, star, question). Four levels, so a board's urgent, high, medium and low come over as they are; an XMind priority above 4 becomes 4. Markers are the person's; an agent sets only the priority of a task it files, and otherwise reads them. On a task node the task's state takes the place of the doing and done markers, which remain for nodes that are not tasks.

An XMind file (XMind 2020 and later, and XMind 8) can be imported as a new subtree: each topic's text and its subtopics, one sheet at a time. What it does not carry over (notes, links, markers, images, floating topics, relationships) is counted and reported. The tree, or any subtree, can be exported as nested markdown, which is written and never read back.

## Structure

One item is one exchange. It mirrors how an agent already structures a written reply.

- An item holds sections: report, notice, question, request. Sections may be absent. A single section may be much longer than the rest
- Each section optionally carries a reply form. No reply form means no reply is needed

Reply forms, extensible:

| Reply form    | How it is answered                    |
| ------------- | ------------------------------------- |
| free text     | written answer                        |
| choice        | pick one of the offered options       |
| approval      | confirm whether to proceed            |
| external tool | done elsewhere, then closed on return |
| pickup        | the agent pulls it and starts work    |

Combinations are not restricted by the schema. Some combinations do not occur in practice — a report does not carry choices — but encoding prohibitions pushes the agent into workarounds when an exception appears. Whether a reply form is attached is decided per section, at the time of writing.

## Direction and pickup

Every item records who wrote it, and every section may record who it is for. Both are drawn from one set of identities: the person, and whatever identifies an agent.

- The sender is required on anything written, including a reply. An agent names itself; the browser has it filled in on the person's behalf
- The recipient sits on the section and is optional. Absent means anyone

Recording a sender is not authenticating one. There are no logins here, so a sender is a claim; the server compares it against the recipient to prevent accidents, not to prove anything. A fuda whose only entrance was a browser would be no different, having nothing to check a name against either.

Direction is the pair, not the kind of actor involved, so agent to agent is as ordinary as the rest:

- Agent to person: decisions, questions, choices. The writer cannot proceed until answered
- Person to agent: requests. Not delivered as an interruption. Picked up at a break
- Agent to agent: either of the above, between two sessions

A break is defined as the moment the agent writes an item to fuda. Writing an item is itself the statement that a unit of work finished, so no separate definition is needed, and the write and the pickup happen in one operation.

This leaves a gap: during long stretches with no writes, nothing gets picked up. A minimum interval closes it — if enough time has passed since the last pickup, the agent picks up anyway. Turn count is not used, because it does not correlate with how much work happened.

Picked-up requests are not started silently. The next item the agent writes says what was picked up, and work starts after that. The agent decides the order; the person can correct it in a reply.

## Activity

Items are written at breaks. Between two breaks nothing is visible, and the place to find out what is happening is the terminal — which is the thing this project exists to remove. Answering everything without the terminal is not enough if watching still requires it.

So an agent also writes activity: single lines, as the work happens.

- Activity is not items. It never joins the list, never asks for an answer, and is never sent to a notification target. Reply-free lines accumulating in the list is precisely what the list's ordering exists to prevent
- A line belongs to its sender, to the request it advances when there is one (a section with the pickup reply form), and to the task it advances when there is one
- Writing a line is the movement that keeps a taken request from going stale. There is no second signal to send and forget
- Kept for a month. It is the most volatile thing fuda holds, and keeping it indefinitely would make it most of the database. A month outlasts a long-running session and still leaves something for a later review to read
- The person can raise a request while watching. It is picked up at the next break, so watching never turns into interrupting

## Channel

An agent that asked something is waiting for the answer, and pulling at a break means it reads the answer only when it next writes or picks up. Where the agent supports a push channel (Claude Code's MCP channel), fuda pushes through it instead.

- What is pushed: answers to sections the agent itself raised, the outcome of its suggestions, and what the person writes to a session from the mind map screen
- What the person writes from the mind map is a message: an item with one question section, with the free text reply form, addressed to that session's sender and to the session itself (a recipient session alongside the recipient). It is stored like any other item, it is what an agent pulls at a break along with requests addressed to it, and the agent settles it by replying to it. Pushing it is only faster delivery; a session that is not listening reads it at its next pull. Only the named session may reply to it
- What is not pushed, for now: request sections with the pickup reply form addressed to an agent. They are still picked up at a break. Whether to push them is a separate decision
- The pull path stays complete on its own. An agent without a channel loses nothing but the wait
- A session with a channel connects to fuda under its sender and names its session, so fuda knows which sessions are listening, and several sessions under one sender stay apart. Answers are pushed to the session the asking item came from. The person picks which session to write to: one that is listening, or any session that has written to fuda, which then reads it at its next pull. There is no fixed pairing between the mind map and one session
- There is one channel for all of this. The answers and the mind map conversation do not get separate mechanisms
- The channel is a research preview in the one agent that has it today, which is why the pull path is not allowed to depend on it

## State

State lives on sections, and on task nodes (below). The item's state is derived: an item is open while any section is unsettled. Settled means answered, done, or carrying no reply form. Deferred is not settled — postponing is not finishing — so an item with nothing but deferred sections stays open, sits below the unanswered ones, and is never reminded about. The item additionally carries a single closed flag, which wins when set — this keeps derivation as the default while still allowing an item to be dismissed with sections outstanding.

- Sections with a reply form: unanswered, answered
- Request sections: not started, in progress, done
- Tasks: not started, in progress, done. A session takes a task, which records it as the holder, and the holder finishes or releases it. Unlike a request section, a task is not taken automatically at a break: a session is handed one or takes one by name
- The person may do anything to a task: take it, finish it, release it from its holder, and reopen a done one. A task view is the person's own board, and the recipient rule below exists to keep agents from settling each other's work, not to lock the person out of theirs
- A task does not return to not started on its own. A session doing one waits on the person for long stretches, and taking the task away from it then does more harm than a stuck task. Returning it would also erase two things worth knowing: that the task was started, and where it stopped
- A task with no movement for a long time (no activity line and no item advancing it, from its holder) is marked as such in the task views, together with when it was started and its last movement (the newest item, activity line or next step). The person decides what to do with it
- Deferred is a state of its own, not a variety of unanswered. Unanswered means the agent is waiting; deferred means the person chose to postpone. Without the distinction the agent cannot tell whether to keep waiting, and reminders cannot be suppressed for the deferred case
- Read is not a state. Making it one leaves every reply-free report piling up as unread, which buries the things that actually need a reply. Read belongs in the list as a mark, not in the state machine

State only advances through the action of the actor who owns it, and ownership follows the recipient rather than the kind of actor.

| Transition                         | Advanced by                                            | Trigger              |
| ---------------------------------- | ------------------------------------------------------ | -------------------- |
| unanswered to answered             | the recipient                                          | replied              |
| unanswered to deferred, and back   | the recipient                                          | postponed, resumed   |
| not started to in progress to done | whoever took it                                        | picked up, finished  |
| item closes (derived)              | nobody                                                 | all sections settled |
| item closes (explicit)             | the person, or the sender withdrawing what they raised | closed flag set      |

Nobody settles what was addressed to someone else. An agent does not answer what is waiting on the person, and the person does not mark an agent's request done. An unaddressed section may be answered by anyone, which is what makes it unaddressed.

The sender may withdraw an item it raised, because asking a question and then finding the answer yourself is ordinary, and leaving it standing wastes the recipient's attention. Withdrawal is the same closed flag; nothing else distinguishes it.

## Scope and attribution

- Every item records where it came from. Attribution cannot be backfilled, so it is recorded from the start
- Attribution is a set of arbitrary labels rather than fixed columns. A Claude Code session supplies session, repository and branch; another agent supplies whatever identifies it
- The sender is not one of those labels. It is required and single, which a set of optional labels cannot express, and it is the counterpart of the recipient. Attribution stays what it is: the axis the list filters on and the join to anything outside
- The default view spans everything, with attribution available as a filter
- Any section may carry a recipient. Unaddressed sections may be answered, or picked up, by anyone
- Picking up records which session took it and moves the section to in progress. A request left in progress without movement returns to not started. Since the session that took it is recorded, this can stay simple

## Closing

Nothing is deleted on closing, and nothing is written out of fuda on closing. Projects, tasks, the mind map and the exchanges inside a session are all kept, short-lived ones included.

- Closed items leave the list but remain searchable. Done tasks stay on the mind map as done
- Artifacts are not produced by closing. They are written to a repository or a vault while the work happens, and an item or a task points at them
- Retention is indefinite

## Notifications

- Fired only when something new becomes unanswered. Reply-free reports and notices are not announced, and neither is a completed request — completion appears as a report
- Only what is waiting on the person, or on nobody, is announced. What is addressed to an agent is never a notification; it is pulled at a break, and some of it also arrives through a channel (see Channel), which is not a notification either
- The mind map and tasks do not notify, for now: not a due date, not a task addressed to the person, not a waiting suggestion
- Batched over a short window into one message. Firing per item floods when several agent sessions run in parallel
- One reminder at most for a long-unanswered item. Deferred items are never reminded
- How much content a notification carries is configurable. The default is a count and a link only, because the notification service may be a shared public instance
- The notification target is pluggable. Composition and delivery are separated so further targets can be added

## Interface

- The agent reads, writes and replies through a CLI and through MCP. It replies only to what is addressed to it or to nobody. Through the same CLI and MCP it reads the mind map, makes suggestions and reads their outcome, lists tasks, takes, finishes and releases a task, and names the task an item or an activity line advances
- MCP is served over stdio by the local command, and over HTTP by the server, so an agent hosted elsewhere (a connector in a hosted assistant) can reach it (see Reach from outside)
- The person uses a browser. Viewing, choosing and replying all complete there, and the sender is filled in rather than typed

One screen: a list, the selected item, and the activity arriving. Navigation between screens is itself a round trip, and round trips are what this project exists to remove.

The list of items, the mind map, and views of tasks (the task view, and a calendar laid out by planned date) are views of that one screen, switched in place without leaving the page. While the mind map is shown it is the subject and takes the whole width; the detail and activity regions stay closed until a node is opened, and closing them returns to the mind map alone. Opening a task node shows the task, the items that advance it and their activity. The mind map is operated with the keys and mouse of established mind map tools (XMind), not with keys of its own. Those keys act only while the mind map has focus, and Escape gives focus back to the page, so a keyboard user is never trapped in it.

- Replies happen inside the detail pane. Choices are buttons, approval is one click, free text is a field
- Next to the reply field is a way to raise a separate item, so an unrelated thought can be captured without leaving
- An external tool opens by link, not embedded, when it has one. Some work done elsewhere has no address — signing in, confirming with someone — so the link is optional. When the work is done, one click marks the section answered
- Activity arrives twice over: as a toast that passes, and into a region that keeps it. A toast alone would make it unreviewable, and being able to look back at it is most of the reason it is kept at all

A toast is not a notification. Notifications leave the browser for a pluggable target and fire only when something new becomes unanswered; a toast is the open screen showing what just arrived. Activity produces toasts and never notifications, or a month of it would arrive on someone's phone.

The list puts unanswered items first, oldest first within that group, because the purpose is to stop things from being lost. Who a section is addressed to does not affect ordering of the whole list; a recipient exists to say whose answer is owed and to stop two sessions from taking the same request, which is a different concern. A list filtered by recipient counts and orders by that recipient's sections only, so an agent's unanswered section in the same item neither adds to the person's "waiting" count nor moves the item up their list. Filters are attribution, state and recipient. The person's screen defaults to what is waiting on them or on nobody. Filtering by section kind is deliberately absent — an item is a group of sections, so filtering by kind would cut items in half.

The list does not suggest what to do next. The core of this project is not losing what needs a reply, which ordering and filtering already deliver.

## Recorded because the interface asks for it

The interface can be changed later. What the interface requires to be recorded cannot be reconstructed later, so it is in the schema from the start.

- Which item and section an item was raised from, for items created through the raise-a-separate-item path
- The time a section became unanswered, since ordering is by that and not by creation time
- The link an external tool section points at, when it has one
- When a notification was last sent, needed both for batching and for capping reminders
- Which sender each activity line came from, and which request section it advances when it advances one. Neither can be worked out afterwards from the line's text
- Which task an item advances, and which task an activity line advances, when they advance one
- Which session a message from the mind map is for
- Who put each node on the mind map: the person, or an agent and its session, for adopted suggestions

## Storage

PostgreSQL with JSONB. The settled axes — section kind, state, sender, recipient, attribution — are columns; section bodies and overflow are JSON. Activity is its own table rather than a kind of section: it is written at a different rate, read in a different place, and thrown away on a schedule of its own.

The mind map is stored one node per row, not as one document. A node's parent, position, role, and its task's state, recipient and holding session are columns, because taking and releasing a task are conditional updates over them, the same as for request sections. A node's note, links and markers are the varying part. Suggestions are their own table, with their state a column, because adopting one is a conditional update on that state (it is adopted once, and never after it was rejected).

The reason for not going fully schemaless: only the section bodies vary. Making the settled axes loose as well would push their consistency into the application, and the operations that matter here (returning a stalled request, preventing two sessions from taking the same one) are conditional updates over state and attribution.

The connection is supplied by configuration. Nothing assumes a particular host or platform.

## Importing from Kaneo

fuda can take over from Kaneo, an open source task board. The import is meant to be run once, followed by writing to fuda only; running both side by side is not supported.

- What comes over: workspaces and projects as project nodes, tasks as task nodes under them, with their title, description (as the node's note), state, priority (urgent, high, medium, low as 1 to 4), due date and comments (as the node's note, after the description), and the task's Kaneo number kept on the node so old references can be found
- Before the import, the importer refuses to run without a fresh export of the Kaneo data written next to it, so a backup always exists
- After the import it reports what it counted on each side, and a difference stops the switch
- A move off Kaneo is ready when fuda covers what Kaneo was being used for. For an agent that means taking a task, leaving the next step on it, and filing a new one; leaving the next step is an item advancing the task

## Reach from outside

An agent hosted elsewhere (a connector in a hosted assistant) cannot reach a fuda on a local network, and cannot run its local command. For that one case fuda knows a single credential.

- One shared bearer token, supplied by configuration. When it is set, every HTTP request without it is refused, except the page that asks for it. When it is not set, fuda behaves as before, which is meant only for a local network
- A connector sends it as a fixed header. It has no expiry, so a connector does not stop silently
- A browser cannot send a header on a page load or on the event stream, so the screen asks for the token once and exchanges it for an HttpOnly, SameSite=Strict cookie, which then goes with every request, the event stream included. The token never appears in a URL, where it would land in history and proxy logs
- The token grants full trust. Since a sender is never verified, whoever holds it can act as the person: answer, adopt suggestions, edit the tree, and hand a task to a new session, which runs the configured command. Hand it only to something trusted that much
- Outside the local network it travels only over TLS. fuda can sit behind a proxy that terminates TLS
- Replacing it is changing the configuration and restarting. A leaked token stops working at the restart
- The connector's sender is whatever it claims, as for any agent

## Distribution

Runs from a single compose invocation. Requiring PostgreSQL is acceptable because compose ships it.

## Out of scope

- Multi-tenancy and per-user authentication. fuda is published as open source; it is not operated as a hosted service. A sender is recorded, never verified. OAuth is out of scope; the one credential fuda knows is described under Reach from outside
- Structuring free text into items automatically
- Suggesting which item to handle next

Both of the latter belong to a later stage, where the agent takes a larger planning role. Managing projects and tasks is no longer out of scope (see Mind map, projects and tasks); choosing among them for the person still is.

## Constraints

- Items do not share a shape. Some carry no report, no notice and no question; some are almost entirely one long section
- The structure cannot be settled completely up front, and must remain changeable while in use
- Nothing assumes the author's own environment. Environment-specific values are configuration

## Revisions

- 2026-08-12 — Activity added. An agent writes single lines as work happens, so the terminal is not the only place to watch from. Activity is not items and never notifies; writing a line is also the movement that keeps a taken request from going stale; it is kept for a month. The screen gains a third region for it, and a toast is named as distinct from a notification.

- 2026-08-12 — Direction became a pair of identities. A sender is required on everything written, a recipient is optional on every section, and both come from one set, so agent to agent needs no special case. State ownership moved from the kind of actor to the recipient; the person may still be the only one who dismisses an item, joined by a sender withdrawing what they raised. A request's `target` became a section's `recipient`, leaving `target` to mean a notification's destination and nothing else. Replying joined the CLI and MCP, which previously had no way to answer at all.

- 2026-12-28 — fuda took in project and task management and the mind map. The premise of temporary retention is gone: projects, tasks, the mind map and every exchange are kept, and closing no longer promotes anything out of fuda; artifacts are written to a repository or vault during the work and pointed at. One tree holds everything; a node becomes a project or, by one action, a task the size of one session, and an item records the task it advances. An agent files and works tasks directly at the level a task board offers, and suggests anything beyond that (each suggestion one node or one change, three waiting at most per session). Answers to an agent's own sections and the mind map conversation are pushed through a channel where the agent has one, and are stored so the pull path loses nothing. Tasks do not go stale on their own, and the person may change any task's state. Reach from outside the network takes one shared bearer token over TLS, and MCP is also served over HTTP. Kaneo can be imported once, behind a backup.

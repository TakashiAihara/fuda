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
- The place where projects and tasks are managed: a mind map to work out what to do, tasks cut from it at the size of one session, and the exchanges that happen while a session does one. Nothing is thrown away on its own: closing keeps, finishing keeps. Two things do go: activity, a running commentary kept for a month (see Activity), and nodes the person deletes. Deleting is refused for anything holding work that was worked on or finished (see below)
- Not where results live. Conclusions, investigations and designs are artifacts, written to a repository or a notes vault as part of the work, and fuda points at them with a link in an item's or a node's text. This is the same line a task board draws
- Closing an item must be possible without returning to the terminal

## Mind map, projects and tasks

There is one mind map. It is a single tree, and every project, every task and every half-formed idea is a node in it.

- A node can be made a **project**. Drilling down to a project node shows the tree under it as that project's mind map. The levels above project nodes are where projects themselves are worked out, so working out which projects to take on needs no second tool. Projects may sit under projects
- A node can be made a **task** with one action, on the node or on a subtree (each leaf that is not already a project or a task becomes one). A task is work at the size of one session, not one exchange: a session doing it will raise many items along the way
- A node is a project, a task, or neither, never both. A task may have children (notes, sub-ideas); they are not tasks unless made so
- Nothing becomes a task without that action. A node is often a thought in progress, and turning nodes into tasks implicitly would fill the task views with things that are not work
- A task carries a state (not started, in progress, done), a priority (the node's priority marker, so there is only one), a due date, a planned date (when to start it: a day, and a time when one is given), a recipient, and who holds it. A node made a task starts not started, and its doing and done markers are dropped
- A task may repeat. It then carries an interval: every N days, weeks or calendar months, a set of weekdays, or a day of the month. Marking it done creates the next round as the next sibling of the done one: a copy of its text, note, links, markers, recipient, interval and planned time, not started, with no holder and no children, keeping the previous round's author (and the person's edits, so an agent's edit rights do not come back with a new round)
- The next round's planned date, when the round had one, is the first date in the interval after the previous planned date that is today or later, and its due date keeps the same distance from the planned date as before. A round with a due date and no planned date gets no planned date; its due date steps by the interval instead. A round with neither gets a planned date: the first in the interval after the day it was finished. Days are counted in fuda's configured time zone (`FUDA_TIME_ZONE`), not the host's
- The done one stays done, so the record of each round is kept. A round creates its next round once: reopening a done round and finishing it again does not create a second one while the first still exists. If the person deleted that next round (it was untouched), finishing again creates a new one
- An item records the task it advances, when it advances one, and so does an activity line. Neither can be reconstructed afterwards, so both are recorded from the start
- A task stays a node. Every view of tasks (the task view, the calendar) shows the same nodes; there is no copy to keep in step
- A task can be handed to a new session. The server does not start it: it usually runs where no session can start (a container), and it holds settings no session should see. A hand runner, a small fuda process the person runs on the machine where sessions run, receives the request and runs a configured command there, with no shell, its own environment, and the task passed only through environment variables (its id, title and project; the session reads the rest through fuda), never on the command line, so no field can be read as an option or a shell word. Only the person can trigger it, from the screen, and it is off unless a runner is connected. What the command starts is outside fuda
- Handing does not take the task: the new session's sender is not known until it first writes, and it takes the task by name then. A task can be handed only while it is not started and nobody holds it (the person releases it first), and handing clears its recipient, so the new session is allowed to take it. Another agent taking it first is possible and visible: the task shows who holds it
- Nodes can be moved anywhere in the tree except under themselves or their own descendants; a task keeps its items when moved
- A task records when it was first worked on (first taken, first advanced by an item or an activity line, or first finished), and that record is never cleared, by releasing, reopening or the month after which activity lines go. Imported comments do not count as working on it. A node cannot be deleted while it or any node under it is a task that was worked on, is done, or has any item advancing it (imported comments included, so no task's history is orphaned), and such a task cannot be made a plain node or a project. Such work is finished instead, and stays
- An agent's right to edit the text and note of what it wrote ends when the person edits them; taking, finishing and releasing a task do not give it back
- A node records who put it there and who last changed it, and when: the person, or an agent's sender. This covers tasks and projects an agent filed, suggestions adopted as they are or rewritten, and changes to a task's state, priority or holder. Who finished a task, and when, is recorded separately, so a later edit does not lose it

An agent works on the tree in two ways, and the writer tells them apart: every write carries its sender, so what an agent wrote is marked on the screen.

- Directly, through the CLI and MCP, at the level a task board offers an agent: create a project (at the top or under a project), file a task under a project (title, description, priority, due date, planned date), edit the text and note of a project or task it wrote as long as the person has not changed it since, take a task addressed to it or to nobody, and, on a task it holds, write items and activity that advance it, leave the next step, finish it or release it. This is what an agent does today on a task board, and fuda replacing the board must not take it away
- By suggestion, when the agent wants the person to decide: one node, or one change to a node. A session has at most three waiting at a time; a fourth is refused
- The person adopts a suggestion as it is, rewrites it and adopts it, or rejects it
- Suggestions appear on the mind map, not in the list. They are a part of the tree in waiting, not an exchange owed an answer
- The outcome (adopted, adopted as rewritten, rejected, dropped) stays on the suggestion and is what the agent reads back, by pulling or through a channel. Rejected suggestions are kept, so the agent does not offer the same thing again
- A suggestion waits until the person acts on it, even after its session ends. A waiting suggestion whose node (the node to change, or the parent a new node would go under) has been deleted, directly or with an ancestor, becomes dropped, a fourth outcome the agent reads back like the others; settled suggestions stay as they were, and keep their text when their node is gone
- Later, an agent may also suggest that an existing node become a task. Adopting it would be the same one action. This is a future goal, not part of the first stage
- Everything beyond that list (adding plain nodes, moving, merging or deleting nodes, editing what it did not write) an agent suggests rather than writes. Making an existing node a project or a task stays the person's in the first stage; suggesting it is the future goal above
- The cap of three waiting suggestions is there so the person is never handed a pile to sort. It bounds what one session asks at once; direct filing is not capped, because filing is the agent's own work, not a question to the person

Nodes carry a note, links, and markers the person sets (priority 1 to 4, doing or done, flag, star, question). Four levels, so a board's urgent, high, medium and low come over as they are. Markers are the person's; an agent sets only the priority of a task it files, and otherwise reads them. On a task node the task's state takes the place of the doing and done markers, which remain for nodes that are not tasks.

An XMind file (XMind 2020 and later, and XMind 8) can be imported as a new subtree: each topic's text, its subtopics and its priority marker (XMind's priorities above 4 become 4), one sheet at a time. What it does not carry over (notes, links, other markers, images, floating topics, relationships) is counted and reported. The tree, or any subtree, can be exported as nested markdown, which is written and never read back.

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
- What the person writes from the mind map is a message: an item with one question section, with the free text reply form, addressed to that session's sender, recording the node it was written from. It is stored like any other item, it is what an agent pulls at a break along with requests addressed to it, and the agent settles it by replying to it. Pushing it is only faster delivery; a session that is not listening reads it at its next pull. As with any addressed section, only that sender may reply to it
- What is not pushed, for now: request sections with the pickup reply form addressed to an agent. They are still picked up at a break. Whether to push them is a separate decision
- The pull path stays complete on its own. An agent without a channel loses nothing but the wait
- An agent's sender names one session, and it is what lets a sender stand for a session everywhere: as the holder of a task, the writer of a node, the one a message is for, the one whose suggestions count against the cap. When no sender is configured, the sender is `session:<id>` for the session id `fuda mcp` saw when it started, and the pickup hook uses the sender `fuda mcp` announced for the same agent process rather than the id it is handed itself. `fuda mcp` keeps running through a clear, so a clear inside one process keeps the sender, and the hook and the MCP tools never act as two different senders. With neither a configured sender nor a session id, `fuda mcp` refuses to start instead of falling back to a shared one. A fixed sender is for an agent that is not such a session, like a script. Over MCP over HTTP each call names its sender (below)
- Two sessions under one sender are one session to fuda
- A hosted assistant reaches fuda over one connection for all its conversations, so a connection does not say who is asking. Each call does: every tool that acts as somebody, or reads what is somebody's, takes the sender, and a call without one is refused unless the connection was given one to fall back on. The name stands for the conversation or the piece of work, chosen by the agent at its first call and kept for every later one, and not for a session id, which a hosted assistant may replace behind a conversation. An agent that goes on with work begun under an earlier name uses that name when it knows it; otherwise the person releases what is held. Nobody can go by the person's name there, since what is sent under it counts as the person's
- A new session id (a fork, a new session) is a new sender; resuming a session keeps its id and its sender. What the old one held stays held, is marked when it stalls, and the person releases it; a message to the old sender stays on the screen to be read or withdrawn
- The `session` label in an item's attribution is for filtering and joining outwards; where fuda acts on a session, it acts on the sender
- A session with a channel connects to fuda under its sender, so fuda knows which senders are listening. Answers are pushed to the sender that wrote the asking item, to every connection it has. The person picks which session to write to: one that is listening, or a sender that has written to fuda within the activity retention window, which then reads it at its next pull. There is no fixed pairing between the mind map and one session
- There is one channel for all of this. The answers and the mind map conversation do not get separate mechanisms
- The channel is a research preview in the one agent that has it today, which is why the pull path is not allowed to depend on it

## State

State lives on sections, and on task nodes (below). The item's state is derived: an item is open while any section is unsettled. Settled means answered, done, or carrying no reply form. Deferred is not settled — postponing is not finishing — so an item with nothing but deferred sections stays open, sits below the unanswered ones, and is never reminded about. The item additionally carries a single closed flag, which wins when set — this keeps derivation as the default while still allowing an item to be dismissed with sections outstanding.

- Sections with a reply form: unanswered, answered
- Request sections: not started, in progress, done
- Tasks: not started, in progress, done. Taking a task is allowed only while it is not started and nobody holds it (the person may also take it over, below); it records the holder (an agent's sender, or the person) and moves it to in progress. The holder finishes it (done) or releases it (back to not started, holder cleared, its items and activity kept). Unlike a request section, a task is not taken automatically at a break: a session takes one by name, also after being handed it. An agent may take only a task addressed to it or to nobody
- The person may do anything to a task: take it (taking it over from a holder too), finish it (held or not), release it from its holder, and reopen a done one (back to not started, with no holder). A task view is the person's own board, and the recipient rule below exists to keep agents from settling each other's work, not to lock the person out of theirs
- A task does not return to not started on its own. A session doing one waits on the person for long stretches, and taking the task away from it then does more harm than a stuck task. Returning it would also hide where it stopped, and who was working on it
- A task held by an agent with no movement for a long time (no activity line and no item advancing it, from its holder) is marked as such in the task views, together with when it was taken and its last movement. "No movement" is counted from whichever is later, the take or the holder's last movement, so a task taken again after a release is not marked for its previous holder's silence. The time of the last movement is kept on the task itself, because the activity line it came from is deleted after a month. A task the person holds is never marked: the person does not write activity. The person decides what to do with a marked task
- Leaving the next step on a task is writing an item that advances it with a notice section marked as the next step; the newest such notice is what the task views show as its next step. Other notices are history and do not replace it. There is no separate kind of record for it, so a task's history is its items, in order
- Deferred is a state of its own, not a variety of unanswered. Unanswered means the agent is waiting; deferred means the person chose to postpone. Without the distinction the agent cannot tell whether to keep waiting, and reminders cannot be suppressed for the deferred case
- Read is not a state. Making it one leaves every reply-free report piling up as unread, which buries the things that actually need a reply. Read belongs in the list as a mark, not in the state machine

State only advances through the action of the actor who owns it, and ownership follows the recipient rather than the kind of actor.

| Transition                         | Advanced by                                            | Trigger              |
| ---------------------------------- | ------------------------------------------------------ | -------------------- |
| unanswered to answered             | the recipient                                          | replied              |
| unanswered to deferred, and back   | the recipient                                          | postponed, resumed   |
| not started to in progress to done | whoever took it                                        | picked up, finished  |
| task: not started to in progress   | an agent, for a task addressed to it or to nobody and held by no one; or the person | taken |
| task: in progress to done, or back to not started | the holder, or the person          | finished, released   |
| task: not started to done          | the person                                             | finished unheld      |
| task: done to not started          | the person                                             | reopened             |
| item closes (derived)              | nobody                                                 | all sections settled |
| item closes (explicit)             | the person, or the sender withdrawing what they raised | closed flag set      |

Nobody settles what was addressed to someone else. An agent does not answer what is waiting on the person, and the person does not mark an agent's request section done. Tasks are the one exception, and only for the person (above): a task belongs to the person's board. An unaddressed section may be answered by anyone, which is what makes it unaddressed.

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

- The agent reads, writes and replies through a CLI and through MCP. It replies only to what is addressed to it or to nobody. Through the same CLI and MCP it reads the mind map, makes suggestions and reads their outcome, creates projects, files tasks and edits what it wrote, lists tasks, takes, finishes and releases a task, and names the task an item or an activity line advances, for a task it holds (see Mind map, projects and tasks for the exact list)
- MCP is served over stdio by the local command, and over HTTP by the server when a token is set, so an agent hosted elsewhere (a connector in a hosted assistant) can reach it (see Reach from outside)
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
- The time of a task's last movement, and when it was first worked on, since the activity lines they may come from do not last
- When the person last edited a node's text or note, which ends an agent's right to edit it
- Which node a message was written from
- Who finished a task and when, and the round a repeating task created
- Who put each node on the mind map and who last changed it, for tasks an agent filed and for changes to a task's state, priority or holder as well as adopted suggestions

## Storage

PostgreSQL with JSONB. The settled axes — section kind, state, sender, recipient, attribution — are columns; section bodies and overflow are JSON. Activity is its own table rather than a kind of section: it is written at a different rate, read in a different place, and thrown away on a schedule of its own.

The mind map is stored one node per row, not as one document. A node's parent, position, role, and its task's state, recipient and holder are columns, because taking and releasing a task are conditional updates over them, the same as for request sections. A node's note, links and markers are the varying part. Suggestions are their own table, with their state a column, because adopting one is a conditional update on that state (it is adopted once, and never after it was rejected or dropped).

The reason for not going fully schemaless: only the section bodies vary. Making the settled axes loose as well would push their consistency into the application, and the operations that matter here (returning a stalled request, preventing two sessions from taking the same one) are conditional updates over state and attribution.

The connection is supplied by configuration. Nothing assumes a particular host or platform.

## Importing from Kaneo

fuda can take over from Kaneo, an open source task board. The import is meant to be run once, followed by writing to fuda only; running both side by side is not supported.

- What comes over: workspaces and projects as project nodes, tasks as task nodes under them, with their title, description (as the node's note), priority (urgent, high, medium, low as 1 to 4; none stays none), due date, and the Kaneo ids and the task's number kept on each node so old references can be found
- Comments come over as items advancing the task, in their original order and with their original time, so a task's history is in one place: its items. That is also where every next step written in fuda goes. Each is one reply-free report section, so nothing joins the list as waiting and nothing notifies; its sender is the person when the comment's author is the person's Kaneo user, and `kaneo:<user>` otherwise; it does not count as the task's movement
- State: tasks in Kaneo's done status, and in any column the person names as done when running the import, stay done. Tasks in progress come over in progress, held by the person, since Kaneo does not say which session held them; the import lists them by name so the person can release them, and then take them again or hand them on. Everything else becomes not started
- The importer first reads everything it will import from Kaneo's API and writes that as a backup file before writing anything to fuda, so a backup always exists and is as fresh as the import
- The import is one transaction. After writing, it compares what it counted on each side (workspaces, projects, tasks, comments) and rolls back on any difference, so a failed import leaves nothing behind. fuda keeps a record of each import, keyed on the Kaneo workspace, and refuses to import a workspace again, whatever has since been deleted
- It reports what it did not carry over (labels, assignees, attachments, time entries), as the XMind import does
- A move off Kaneo is ready when fuda covers what Kaneo was being used for. For an agent that means creating a project, filing a task, taking it, leaving the next step on it (an item advancing the task), and finishing it

## Reach from outside

An agent hosted elsewhere (a connector in a hosted assistant) cannot reach a fuda on a local network, and cannot run its local command. For that one case fuda knows a single credential.

- One shared bearer token, supplied by configuration. When it is set, every HTTP request without it is refused, except the page that asks for it. When it is not set, fuda behaves as before, which is meant only for a local network, and MCP over HTTP is not served at all: a hosted connector is the reason it exists, and there is no reason to open it unguarded. Without a token, anyone who can reach fuda can do what the person can, handing a task to a session included; keeping fuda on a trusted network is what makes that acceptable
- An agent elsewhere sends it as a fixed header. It has no expiry, so a connection does not stop silently. Whether a hosted assistant lets a person give it a fixed header is the assistant's to decide, and some take only a sign-in of their own kind (OAuth), which fuda does not have
- A browser cannot send a header on a page load or on the event stream, so the screen asks for the token once and exchanges it for an HttpOnly, SameSite=Strict cookie, which then goes with every request, the event stream included. The cookie is also Secure when the base URL (`FUDA_BASE_URL`, the address people open) is https. The token never appears in a URL, where it would land in history and proxy logs
- A request that changes something must be JSON, which a page elsewhere cannot send without asking fuda first, and when it carries an Origin, that Origin must be the base URL's or one fuda is told to accept, with or without a token: without one, this is what stops a page the person visits elsewhere from writing to a fuda on localhost. A request with no Origin passes this check only without the cookie (the CLI, MCP, a connector send none; a browser sending the cookie always sends one); with a token set it still needs the token
- Every request, reading or writing, is refused when its Host is not one fuda answers to: the base URL's host, the loopback names (`localhost`, `127.0.0.1`, `::1`) that the local CLI, hook and healthcheck use, and any further hosts the operator lists (a LAN address, a compose service name). This is what stops a page whose name is rebound to fuda's address from reading it
- The token grants full trust. Since a sender is never verified, whoever holds it can act as the person: answer, adopt suggestions, edit the tree, and hand a task to a new session, which runs the configured command. Hand it only to something trusted that much
- Outside the local network it travels only over TLS. fuda cannot tell local from outside, so this is the operator's to arrange: fuda sits behind a proxy that terminates TLS, and the base URL is https
- Replacing it is changing the configuration and restarting. A leaked token stops working at the restart
- The sender in a call over MCP over HTTP is whatever it claims, as for any agent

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

- 2026-12-28 — The second review round's open points were settled. An agent's sender names one session, which replaces a separate session record. Task transitions (take, finish, release, reopen) are in the State table, an agent takes only what is addressed to it or to nobody, and a task's last movement is kept on the node. Touched tasks cannot be deleted or made plain; dropped is a suggestion outcome. A repeating round creates its next round once and carries its fields. The Kaneo import is one transaction, maps every non-done status to not started, and brings comments over as items. MCP over HTTP needs the token; changing requests also check their Origin. XMind priority markers are imported. An agent may also create projects and edit what it wrote while the person has not changed it; a node records who added it, who last changed it and who finished it. Handing a task passes it in environment variables and does not take it. Without a token, browser requests are still checked against the base URL's Origin.

- 2026-12-29 — The design document `docs/design/03-mind-map-and-tasks.md` answered the open points left after the second round. "Started" became "worked on" (it collided with not started); finishing counts as working on a task; an agent's right to edit what it wrote ends when the person edits it; only a not started, unheld task is handed; a resumed session keeps its sender; the person may take over a held task; a message records the node it came from. Corrections to the 2026-12-28 entry above, which is left as written: the Kaneo import brings in-progress tasks over held by the person, and "touched" is now "worked on". A hand runner, not the server, starts a handed session; a write must be JSON, and a request with no Origin passes only without the cookie; a repeat's next round keeps its author and the person's edits; a task any item advances is protected from deletion.

- 2027-01-03 — Over MCP over HTTP each call names its sender, instead of one sender for everything a hosted connector does (issue #88). Conversations that share a connection no longer hold each other's tasks, share one cap on suggestions, or are handed each other's messages (anybody can still read any item, as before). This replaces "a hosted connector is one sender for all its conversations", whose reason was a header fixed per connection.

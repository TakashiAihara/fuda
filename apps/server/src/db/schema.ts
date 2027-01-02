import {
  ANSWERING_STATES,
  type HandState,
  type Marker,
  MARKERS,
  NODE_ROLES,
  type NodeLink,
  type NodeRole,
  POSITION_PATTERN,
  PRIORITY_MARKERS,
  PROGRESS_MARKERS,
  type Repeat,
  REPLY_FORMS,
  REQUEST_STATES,
  SECTION_KINDS,
  type SectionBody,
  SUGGESTION_KINDS,
  SUGGESTION_STATES,
  type SuggestionKind,
  type SuggestionState,
  TASK_STATES,
  type TaskState,
} from '@fuda/core';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  boolean,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  text,
  time,
  timestamp,
  unique,
  uuid,
} from 'drizzle-orm/pg-core';

/** `'a', 'b', 'c'` — for a check constraint built from the domain's own list. */
const quoted = (values: readonly string[]) => sql.raw(values.map((v) => `'${v}'`).join(', '));

/**
 * uuid v7 rather than v4: time-ordered, so the primary key already sorts by
 * creation and nothing has to carry a separate sequence. PostgreSQL 18
 * generates it, which keeps id generation in one place instead of split
 * between the database and whichever client happened to insert.
 */
const id = () =>
  uuid('id')
    .primaryKey()
    .default(sql`uuidv7()`);

/**
 * Text compared byte by byte. The default collation of the postgres image puts
 * `a0` before `A1`, and positions only work in the order they were made in.
 */
const byteOrderedText = customType<{ data: string }>({ dataType: () => 'text collate "C"' });

/**
 * One row per node of the mind map, which is a single tree. A project and a
 * task are nodes with a role, not tables of their own, so every view of the
 * tasks reads the same rows the mind map does.
 */
export const nodes = pgTable(
  'nodes',
  {
    id: id(),
    // Null at the top. Restrict, because deleting a subtree is the server's to
    // do after checking what is in it, never a side effect of losing a parent.
    parentId: uuid('parent_id').references((): AnyPgColumn => nodes.id, { onDelete: 'restrict' }),
    position: byteOrderedText('position').notNull(),
    text: text('text').notNull(),
    note: text('note'),
    links: jsonb('links').$type<NodeLink[]>().notNull().default([]),
    markers: text('markers').array().$type<Marker[]>().notNull().default([]),
    collapsed: boolean('collapsed').notNull().default(false),
    role: text('role').$type<NodeRole>(),
    // From here to next_round_id: null unless the node is a task.
    taskState: text('task_state').$type<TaskState>(),
    recipient: text('recipient'),
    heldBy: text('held_by'),
    heldAt: timestamp('held_at', { withTimezone: true }),
    workedSince: timestamp('worked_since', { withTimezone: true }),
    // Kept here because the activity line it came from is deleted after a month.
    movedAt: timestamp('moved_at', { withTimezone: true }),
    finishedBy: text('finished_by'),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    handId: uuid('hand_id'),
    handedAt: timestamp('handed_at', { withTimezone: true }),
    handFrom: text('hand_from'),
    handState: text('hand_state').$type<HandState>(),
    handError: text('hand_error'),
    dueOn: date('due_on', { mode: 'string' }),
    plannedOn: date('planned_on', { mode: 'string' }),
    plannedTime: time('planned_time'),
    repeat: jsonb('repeat').$type<Repeat>(),
    nextRoundId: uuid('next_round_id').references((): AnyPgColumn => nodes.id, { onDelete: 'set null' }),
    addedBy: text('added_by').notNull(),
    addedAt: timestamp('added_at', { withTimezone: true }).notNull().defaultNow(),
    changedBy: text('changed_by').notNull(),
    changedAt: timestamp('changed_at', { withTimezone: true }).notNull().defaultNow(),
    personEditedAt: timestamp('person_edited_at', { withTimezone: true }),
    importedFrom: jsonb('imported_from').$type<ImportedFrom>(),
  },
  (table) => [
    // Nulls not distinct, or the nodes at the top could share a place.
    unique('nodes_parent_id_position_key').on(table.parentId, table.position).nullsNotDistinct(),
    index('nodes_role_task_state_idx').on(table.role, table.taskState),
    index('nodes_held_by_idx')
      .on(table.heldBy)
      .where(sql`${table.heldBy} is not null`),
    index('nodes_planned_on_idx')
      .on(table.plannedOn)
      .where(sql`${table.role} = 'task'`),
    index('nodes_due_on_idx')
      .on(table.dueOn)
      .where(sql`${table.role} = 'task'`),
    // Deleting a node clears the links to it, which without this reads them all.
    index('nodes_next_round_id_idx')
      .on(table.nextRoundId)
      .where(sql`${table.nextRoundId} is not null`),
    // A key ending in zero has nothing in front of it to insert at.
    check('nodes_position_check', sql`${table.position} ~ ${sql.raw(`'${POSITION_PATTERN}'`)}`),
    // Longer cycles are refused under the tree's lock; a check sees one row.
    check('nodes_parent_id_check', sql`${table.parentId} <> ${table.id}`),
    check('nodes_role_check', sql`${table.role} in (${quoted(NODE_ROLES)})`),
    check(
      'nodes_markers_check',
      sql`
        ${table.markers} <@ array[${quoted(MARKERS)}]
        and array_position(${table.markers}, null) is null
        and ${sql.raw(PRIORITY_MARKERS.map((marker) => `('${marker}' = any("nodes"."markers"))::int`).join(' + '))} <= 1
        and not ${table.markers} @> array[${quoted(PROGRESS_MARKERS)}]
      `,
    ),
    // On a task its state says this instead, and two answers could disagree.
    check(
      'nodes_task_markers_check',
      sql`${table.role} is distinct from 'task' or not ${table.markers} && array[${quoted(PROGRESS_MARKERS)}]`,
    ),
    check(
      'nodes_task_state_check',
      sql`
        (${table.role} is not distinct from 'task') = (${table.taskState} is not null)
        and (${table.taskState} is null or ${table.taskState} in (${quoted(TASK_STATES)}))
      `,
    ),
    check(
      'nodes_task_columns_check',
      sql`
        ${table.role} is not distinct from 'task'
        or num_nonnulls(
          ${table.recipient}, ${table.workedSince}, ${table.dueOn}, ${table.plannedOn}, ${table.repeat},
          ${table.nextRoundId}
        ) = 0
      `,
    ),
    // Exactly when, not unless: a task in progress that nobody holds could be
    // neither taken nor finished.
    check(
      'nodes_held_check',
      sql`
        num_nonnulls(${table.heldBy}, ${table.heldAt})
          = case when ${table.taskState} = 'in_progress' then 2 else 0 end
        and (${table.movedAt} is null or ${table.heldBy} is not null)
      `,
    ),
    check(
      'nodes_finished_check',
      sql`
        num_nonnulls(${table.finishedBy}, ${table.finishedAt})
          = case when ${table.taskState} = 'done' then 2 else 0 end
      `,
    ),
    // What keeps a worked task from being deleted has to be there on every one.
    check(
      'nodes_worked_since_check',
      sql`${table.taskState} is null or ${table.taskState} = 'not_started' or ${table.workedSince} is not null`,
    ),
    // An open hand starts a session, so it cannot outlive the task being free
    // to take.
    check(
      'nodes_hand_check',
      sql`
        (${table.handId} is null) = (${table.handedAt} is null)
        and (${table.handId} is null) = (${table.handState} is null)
        and (${table.handState} is null or ${table.handState} in ('asked', 'claimed', 'started', 'failed'))
        and (${table.handError} is null or ${table.handState} is not distinct from 'failed')
        and (${table.handFrom} is null or ${table.handId} is not null)
        and (${table.handId} is null or ${table.taskState} is not distinct from 'not_started')
      `,
    ),
    check('nodes_planned_time_check', sql`${table.plannedTime} is null or ${table.plannedOn} is not null`),
  ],
);

/** Where an imported node came from, so an old reference can still be found. */
export type ImportedFrom = {
  source: 'kaneo';
  workspace: string;
  project?: string;
  /** The project's short name, which old references are written with: `fuda` in `fuda-20`. */
  key?: string;
  task?: string;
  number?: number;
};

/**
 * What an agent proposed for the mind map, kept after it is settled so the
 * agent can read the outcome and does not offer a rejected one again.
 *
 * The nodes are plain uuids rather than foreign keys: a settled suggestion
 * keeps saying what it was about after that node is gone.
 */
export const suggestions = pgTable(
  'suggestions',
  {
    id: id(),
    sender: text('sender').notNull(),
    kind: text('kind').$type<SuggestionKind>().notNull(),
    // For `add` the parent, where null means the top; otherwise the node itself.
    nodeId: uuid('node_id'),
    // The new parent of a move (null for the top), or the node merged into.
    otherNodeId: uuid('other_node_id'),
    payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
    state: text('state').$type<SuggestionState>().notNull().default('waiting'),
    outcomeNote: text('outcome_note'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    adoptedNodeId: uuid('adopted_node_id'),
  },
  (table) => [
    // What the cap counts.
    index('suggestions_waiting_sender_idx')
      .on(table.sender)
      .where(sql`${table.state} = 'waiting'`),
    check('suggestions_kind_check', sql`${table.kind} in (${quoted(SUGGESTION_KINDS)})`),
    check('suggestions_state_check', sql`${table.state} in (${quoted(SUGGESTION_STATES)})`),
    check(
      'suggestions_nodes_check',
      sql`
        (${table.kind} = 'add' or ${table.nodeId} is not null)
        and (${table.kind} <> 'merge' or ${table.otherNodeId} is not null)
        and (${table.kind} in ('move', 'merge') or ${table.otherNodeId} is null)
      `,
    ),
    check('suggestions_settled_check', sql`(${table.state} = 'waiting') = (${table.settledAt} is null)`),
    check(
      'suggestions_adopted_check',
      sql`${table.adoptedNodeId} is null or ${table.state} in ('adopted', 'adopted_rewritten')`,
    ),
  ],
);

/**
 * One row per import. What refuses a second one of the same workspace, so it
 * has to outlive every node the import made.
 */
export const imports = pgTable(
  'imports',
  {
    id: id(),
    source: text('source').$type<'kaneo'>().notNull(),
    sourceKey: text('source_key').notNull(),
    counts: jsonb('counts').$type<Record<string, unknown>>().notNull(),
    backupName: text('backup_name').notNull(),
    importedAt: timestamp('imported_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    unique('imports_source_source_key_key').on(table.source, table.sourceKey),
    check('imports_source_check', sql`${table.source} in ('kaneo')`),
  ],
);

/** Who has written to fuda: the senders the person can write to. */
export const senders = pgTable(
  'senders',
  {
    sender: text('sender').primaryKey(),
    // An imported sender never wrote here itself, so it is never offered.
    via: text('via').$type<'api' | 'import'>().notNull(),
    lastWrittenAt: timestamp('last_written_at', { withTimezone: true }).notNull(),
  },
  (table) => [check('senders_via_check', sql`${table.via} in ('api', 'import')`)],
);

/**
 * Declared before `items` on purpose. The two reference each other — sections
 * belong to an item, and an item records the section it was raised beside — and
 * TypeScript cannot infer both sides of a cycle. Sections points back lazily
 * through `AnyPgColumn`, which lets items refer to this table concretely.
 */
export const sections = pgTable(
  'sections',
  {
    id: id(),
    itemId: uuid('item_id')
      .notNull()
      .references((): AnyPgColumn => items.id, { onDelete: 'cascade' }),
    position: integer('position').notNull(),
    kind: text('kind').notNull(),
    // Null means no answer is owed. That, and not the kind, is what makes a
    // section reply-free.
    replyForm: text('reply_form'),
    // Who owes the answer. Null means anyone.
    recipient: text('recipient'),
    body: jsonb('body').$type<SectionBody>().notNull(),
    // Null exactly when reply_form is null.
    state: text('state'),
    // The list orders by this, not by creation time.
    unansweredSince: timestamp('unanswered_since', { withTimezone: true }),
    settledAt: timestamp('settled_at', { withTimezone: true }),
    reply: jsonb('reply'),
    answeredBy: text('answered_by'),
    claimedBy: text('claimed_by'),
    claimedAt: timestamp('claimed_at', { withTimezone: true }),
    notifiedAt: timestamp('notified_at', { withTimezone: true }),
    remindedAt: timestamp('reminded_at', { withTimezone: true }),
  },
  (table) => [
    index('sections_item_id_idx').on(table.itemId),
    index('sections_unanswered_since_idx').on(table.unansweredSince),
    index('sections_recipient_idx').on(table.recipient),
    // What the composite foreign key from items.origin_* points at.
    unique('sections_item_id_id_key').on(table.itemId, table.id),
    // Without it two sections of one item can share a place, and the order the
    // item is read back in is then undefined.
    unique('sections_item_id_position_key').on(table.itemId, table.position),
    // Checked text, not an enum. The reply forms are meant to grow, and adding
    // to a check constraint is a migration where altering an enum in use is a
    // fight.
    check('sections_kind_check', sql`${table.kind} in (${quoted(SECTION_KINDS)})`),
    check(
      'sections_reply_form_check',
      sql`${table.replyForm} is null or ${table.replyForm} in (${quoted(REPLY_FORMS)})`,
    ),
    // Not just "is this a state" but "is this a state the section can be in".
    // Without it a pickup section can sit in `unanswered` and an approval in
    // `not_started`: values the state machine has no transition out of, and
    // which make item_list count the wrong things.
    check(
      'sections_state_check',
      sql`
        ${table.state} is null
        or (${table.replyForm} = 'pickup' and ${table.state} in (${quoted(REQUEST_STATES)}))
        or (${table.replyForm} <> 'pickup' and ${table.state} in (${quoted(ANSWERING_STATES)}))
      `,
    ),
    // A section owes an answer exactly when it has a state to be in. Letting
    // these drift would make "settled" mean two different things.
    check(
      'sections_state_matches_reply_form_check',
      sql`(${table.replyForm} is null) = (${table.state} is null)`,
    ),
    // The list is ordered by when a section started owing an answer. An
    // unanswered section without that time cannot be placed, and would sit in
    // the list in an order nobody chose.
    check(
      'sections_unanswered_since_check',
      sql`${table.state} <> 'unanswered' or ${table.unansweredSince} is not null`,
    ),
  ],
);

export const items = pgTable(
  'items',
  {
    id: id(),
    summary: text('summary').notNull(),
    // Required, never verified. See docs/glossary.md.
    sender: text('sender').notNull(),
    attribution: jsonb('attribution').$type<Record<string, string>>().notNull().default({}),
    // Which item and section this was raised beside. Recorded from the start
    // because it cannot be reconstructed afterwards.
    originItemId: uuid('origin_item_id'),
    originSectionId: uuid('origin_section_id'),
    // The task this item advances, recorded because it cannot be worked out
    // later. Restrict: a task with an item is protected, and a delete that
    // raced past that check stops here instead of orphaning its history.
    taskNodeId: uuid('task_node_id').references(() => nodes.id, { onDelete: 'restrict' }),
    // The node a message was written from. The message outlives it.
    originNodeId: uuid('origin_node_id').references(() => nodes.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    // A mark, not a state. It never decides whether an item is open.
    readAt: timestamp('read_at', { withTimezone: true }),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    // The summary and every section body as one text. Sections are immutable
    // once written, so it is computed at write time rather than kept by a
    // trigger, and searching reads this instead of joining them back together.
    searchText: text('search_text').notNull(),
  },
  (table) => [
    // Attribution is filtered with @>, which is what a GIN index is for.
    index('items_attribution_idx').using('gin', table.attribution),
    index('items_sender_idx').on(table.sender),
    index('items_task_node_id_idx').on(table.taskNodeId),
    index('items_origin_node_id_idx')
      .on(table.originNodeId)
      .where(sql`${table.originNodeId} is not null`),
    // ILIKE over the whole text is a trigram match, not a prefix one.
    index('items_search_text_idx').using('gin', table.searchText.op('gin_trgm_ops')),
    // An origin is a pair. Half of one names an item without saying which
    // section, or a section with no item to find it in.
    check(
      'items_origin_pair_check',
      sql`(${table.originItemId} is null) = (${table.originSectionId} is null)`,
    ),
    // And the section has to be one of that item's own, which one column
    // pointing at sections could not say. On delete both columns clear
    // together, which is the only way to keep satisfying the pair check.
    foreignKey({
      columns: [table.originItemId, table.originSectionId],
      foreignColumns: [sections.itemId, sections.id],
      name: 'items_origin_fk',
    }).onDelete('set null'),
  ],
);

/**
 * What agents say they are doing, one line at a time. Its own table rather
 * than a kind of section: it is written at a different rate, read in a
 * different place, and deleted on its own schedule. It never asks for an
 * answer and never notifies.
 */
export const activity = pgTable(
  'activity',
  {
    id: id(),
    // Required and stamped by whoever wrote it, exactly like an item's sender.
    sender: text('sender').notNull(),
    // The section this line advances, when it advances one. The item is read
    // off the section rather than stored twice, and a deleted section leaves
    // the line behind with nothing to point at — the line is the record, the
    // section was only ever a reference.
    sectionId: uuid('section_id').references(() => sections.id, { onDelete: 'set null' }),
    // The task this line advances. A month's commentary, so unlike an item it
    // neither protects the task nor goes with it.
    taskNodeId: uuid('task_node_id').references(() => nodes.id, { onDelete: 'set null' }),
    text: text('text').notNull(),
    writtenAt: timestamp('written_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (table) => [
    // The region reads the newest lines with no sender filter, so it is
    // ordered by time then id — the id breaks a tie on the time so the order
    // is total. sql expressions rather than .desc() because the column methods
    // always write an explicit NULLS clause the stored definition does not
    // need — neither column can be null.
    index('activity_written_at_id_idx').on(sql`${table.writtenAt} desc`, sql`${table.id} desc`),
    // The sender filter narrows by sender first, then the same newest-first
    // order inside it.
    index('activity_sender_written_at_idx').on(table.sender, sql`${table.writtenAt} desc`),
    // The stale sweep asks for the newest line per section it is weighing.
    index('activity_section_id_written_at_idx').on(table.sectionId, table.writtenAt),
    index('activity_task_node_id_written_at_idx').on(table.taskNodeId, table.writtenAt),
  ],
);

/**
 * The list reads this rather than the tables, except that a list filtered by
 * recipient counts that recipient's sections itself.
 *
 * An item's state is derived, never stored, so the two can never disagree. The
 * ordering key is the oldest unanswered section, which is an aggregate — hence
 * a view and not a generated column.
 *
 * Deferred counts as neither settled nor unanswered: it keeps an item open
 * without putting it at the top, which is exactly what postponing means.
 */
export const itemList = pgView('item_list', {
  id: uuid('id').notNull(),
  summary: text('summary').notNull(),
  sender: text('sender').notNull(),
  attribution: jsonb('attribution').$type<Record<string, string>>().notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull(),
  readAt: timestamp('read_at', { withTimezone: true }),
  closedAt: timestamp('closed_at', { withTimezone: true }),
  oldestUnansweredAt: timestamp('oldest_unanswered_at', { withTimezone: true }),
  unansweredCount: integer('unanswered_count').notNull(),
  deferredCount: integer('deferred_count').notNull(),
  openRequestCount: integer('open_request_count').notNull(),
  sectionCount: integer('section_count').notNull(),
}).as(sql`
  select
    i.id,
    i.summary,
    i.sender,
    i.attribution,
    i.created_at,
    i.read_at,
    i.closed_at,
    min(s.unanswered_since) filter (where s.state = 'unanswered') as oldest_unanswered_at,
    count(s.id) filter (where s.state = 'unanswered')::int as unanswered_count,
    count(s.id) filter (where s.state = 'deferred')::int as deferred_count,
    count(s.id) filter (where s.state in ('not_started', 'in_progress'))::int as open_request_count,
    count(s.id)::int as section_count
  from items i
  left join sections s on s.item_id = i.id
  group by i.id
`);

import { ANSWERING_STATES, REPLY_FORMS, REQUEST_STATES, SECTION_KINDS, type SectionBody } from '@fuda/core';
import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  pgView,
  text,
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

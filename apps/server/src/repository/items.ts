import { type Item, initialStateFor, type SectionState } from '@fuda/core';
import { and, asc, desc, eq, isNotNull, isNull, type SQL, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client.ts';
import { itemList, items, sections } from '../db/schema.ts';

type ItemRow = typeof items.$inferSelect;

export type StoredSection = typeof sections.$inferSelect;
// search_text feeds the search filter; it is not part of the item a caller is given.
export type StoredItem = Omit<ItemRow, 'searchText'>;
export type ItemWithSections = StoredItem & { sections: StoredSection[] };
export type ListedItem = typeof itemList.$inferSelect;

export const stripSearchText = ({ searchText: _searchText, ...item }: ItemRow): StoredItem => item;

export type ListQuery = {
  /** Labels every returned item must carry. Matched with `@>`. */
  attribution?: Record<string, string> | undefined;
  /**
   * Absent means no filter. A list narrows to items holding a section
   * addressed to any of them, where `null` stands for addressed to nobody.
   *
   * A list rather than one value because the view that matters most — the
   * person's — is "waiting on me or on nobody", and one value cannot say it.
   * Splitting it into two queries would break both the ordering and the limit.
   */
  recipients?: readonly (string | null)[] | undefined;
  state?: 'unanswered' | 'open' | 'all' | undefined;
  closed?: boolean | undefined;
  /** A substring of the summary or any section body, matched case-insensitively. */
  search?: string | undefined;
  limit?: number | undefined;
  /**
   * How much of that ordering to pass before it starts.
   *
   * shortcut: an offset skips or repeats a row when the list moves between two
   * asks. The screen refetches every page it holds on each change and does not
   * page while a fetch is running, so this shows only until the next change;
   * move to a keyset cursor if a client pages without refetching.
   */
  offset?: number | undefined;
};

/** The origin named is not one that can be stored: not found, not that item's own, or half of a pair. */
export class OriginRefused extends Error {
  constructor() {
    super('the origin must name a section that belongs to the item it names, and both must be given');
  }
}

/** The node an item was written from is not there. */
export class NoOriginNode extends Error {
  constructor() {
    super('there is no such node to write from');
  }
}

/** `%`, `_` and `\` are the pattern's own syntax; each is escaped so the term matches literally. */
const escapeLike = (term: string) => term.replace(/[\\%_]/g, (char) => `\\${char}`);

const ORIGIN_CONSTRAINTS = new Set(['items_origin_fk', 'items_origin_pair_check']);
const ORIGIN_NODE_CONSTRAINT = 'items_origin_node_id_nodes_id_fk';

const constraintOf = (error: unknown): string | null =>
  typeof error === 'object' &&
  error !== null &&
  'constraint_name' in error &&
  typeof error.constraint_name === 'string'
    ? error.constraint_name
    : null;

/** A write PostgreSQL refused, said as what was wrong with it. */
function refusal(error: unknown): unknown {
  // Drizzle wraps the driver's PostgreSQL error as `cause`; the error itself is
  // checked too, so an unwrapped one is not answered as a 500.
  const constraint = constraintOf(error) ?? (error instanceof Error ? constraintOf(error.cause) : null);
  if (constraint === ORIGIN_NODE_CONSTRAINT) return new NoOriginNode();
  return constraint !== null && ORIGIN_CONSTRAINTS.has(constraint) ? new OriginRefused() : error;
}

export function createItemRepository(database: Database) {
  const { db } = database;

  return {
    /**
     * An item and its sections land together or not at all. Half an exchange
     * is not a smaller exchange, it is a broken one.
     *
     * `claim` runs inside the same transaction, so what the write picked up
     * commits or rolls back with the item itself. So does `advance`, which is
     * asked for the task to store, and is what makes naming one count.
     */
    async write(
      input: Item & { originNodeId?: string },
      claim?: (tx: Transaction) => Promise<StoredSection[]>,
      advance?: (tx: Transaction, taskNodeId: string) => Promise<string | null>,
    ): Promise<ItemWithSections & { pickedUp: StoredSection[] }> {
      // What search reads, fixed here because a section's body never changes
      // once stored. Same join the migration's backfill makes.
      const searchText = [input.summary, ...input.sections.map((section) => section.body.text)].join('\n');

      return db
        .transaction(async (tx) => {
          const taskNodeId =
            input.taskNodeId === null || advance === undefined ? null : await advance(tx, input.taskNodeId);

          const [row] = await tx
            .insert(items)
            .values({
              summary: input.summary,
              searchText,
              sender: input.sender,
              attribution: input.attribution,
              originItemId: input.originItemId,
              originSectionId: input.originSectionId,
              taskNodeId,
              originNodeId: input.originNodeId ?? null,
            })
            .returning();

          if (row === undefined) throw new Error('the item was not written');

          const item = stripSearchText(row);

          const now = new Date();

          const written = await tx
            .insert(sections)
            .values(
              input.sections.map((section, position) => {
                const state = initialStateFor(section.replyForm);

                return {
                  itemId: item.id,
                  position,
                  kind: section.kind,
                  replyForm: section.replyForm,
                  recipient: section.recipient,
                  body: section.body,
                  state,
                  // Stamped here rather than defaulted in the database: the list
                  // orders by it, and a section that starts unanswered without
                  // one cannot be placed. The check constraint refuses it too.
                  unansweredSince: state === 'unanswered' ? now : null,
                };
              }),
            )
            .returning();

          const pickedUp = claim === undefined ? [] : await claim(tx);

          return { ...item, sections: written, pickedUp };
        })
        .catch((error: unknown) => {
          throw refusal(error);
        });
    },

    async read(id: string): Promise<ItemWithSections | null> {
      const [found] = await db.select().from(items).where(eq(items.id, id)).limit(1);

      if (found === undefined) return null;

      const its = await db
        .select()
        .from(sections)
        .where(eq(sections.itemId, id))
        .orderBy(asc(sections.position));

      return { ...stripSearchText(found), sections: its };
    },

    /**
     * Unanswered first, oldest first inside that group; everything else after,
     * newest first. The purpose of the list is that nothing waiting gets lost,
     * so what has been waiting longest is what it shows first.
     *
     * It does not rank and it does not suggest. Ordering and filtering are the
     * whole feature.
     */
    async list(query: ListQuery = {}): Promise<ListedItem[]> {
      const conditions = [];
      let unansweredCount: SQL<number> | typeof itemList.unansweredCount = itemList.unansweredCount;
      let oldestUnansweredAt: SQL<Date | null> | typeof itemList.oldestUnansweredAt =
        itemList.oldestUnansweredAt;
      let deferredCount: SQL<number> | typeof itemList.deferredCount = itemList.deferredCount;
      let openRequestCount: SQL<number> | typeof itemList.openRequestCount = itemList.openRequestCount;

      if (query.closed === true) conditions.push(isNotNull(itemList.closedAt));
      if (query.closed !== true) conditions.push(isNull(itemList.closedAt));

      // The open list defaults to what is still owed; a closed list has no
      // such default, so closed=true alone lists every closed item and only
      // an explicit state narrows it there.
      const state = query.state ?? (query.closed === true ? 'all' : 'open');

      if (state === 'unanswered') {
        conditions.push(sql`${itemList.unansweredCount} > 0`);
      }

      if (state === 'open') {
        // Parenthesised deliberately. `and` binds tighter than `or`, so an
        // unwrapped disjunction here escapes the conjunction it was meant to
        // join and silently widens the whole query — every other filter stops
        // applying to the items this clause lets through.
        conditions.push(
          sql`(${itemList.unansweredCount} > 0 or ${itemList.deferredCount} > 0 or ${itemList.openRequestCount} > 0)`,
        );
      }

      if (query.attribution !== undefined && Object.keys(query.attribution).length > 0) {
        conditions.push(sql`${itemList.attribution} @> ${JSON.stringify(query.attribution)}::jsonb`);
      }

      if (query.search !== undefined) {
        // Asked of the items table rather than the view so the trigram index
        // can answer it; the view is then narrowed to the ids it names.
        conditions.push(
          sql`${itemList.id} in (select ${items.id} from ${items} where ${items.searchText} ilike ${`%${escapeLike(query.search)}%`})`,
        );
      }

      if (query.recipients !== undefined && query.recipients.length > 0) {
        // A recipient filter is about the sections, so it reaches back into
        // them. One condition, so ordering and the limit stay on the outer
        // query where they belong.
        const named = query.recipients.filter((r): r is string => r !== null);
        const wantsUnaddressed = query.recipients.includes(null);

        const alternatives = [
          ...(named.length > 0 ? [sql`${sections.recipient} in ${named}`] : []),
          ...(wantsUnaddressed ? [sql`${sections.recipient} is null`] : []),
        ];

        // The state is asked of the section the recipient matched, not of the
        // item: the reader is listed for what is still waiting on them, not for
        // what waits on somebody else in the same item. A section that owes
        // nothing has a null state, which no state list matches.
        const wanted: readonly SectionState[] =
          state === 'all'
            ? []
            : state === 'unanswered'
              ? ['unanswered']
              : ['unanswered', 'deferred', 'not_started', 'in_progress'];

        // Asked of the sections the filter matched, so what waits on somebody
        // else in the same item neither counts, nor places it, nor shows as
        // theirs to take. Without a filter the view's totals stand.
        const ofMine = (aggregate: SQL) =>
          sql`(select ${aggregate} from ${sections}
            where ${sections.itemId} = ${itemList.id}
              and (${sql.join(alternatives, sql` or `)}))`;
        unansweredCount = sql<number>`${ofMine(sql`count(*) filter (where ${sections.state} = 'unanswered')::int`)}`;
        oldestUnansweredAt = sql<Date | null>`${ofMine(
          sql`min(${sections.unansweredSince}) filter (where ${sections.state} = 'unanswered')`,
        )}`.mapWith(itemList.oldestUnansweredAt);
        deferredCount = sql<number>`${ofMine(sql`count(*) filter (where ${sections.state} = 'deferred')::int`)}`;
        openRequestCount = sql<number>`${ofMine(
          sql`count(*) filter (where ${sections.state} in ('not_started', 'in_progress'))::int`,
        )}`;

        conditions.push(
          sql`exists (
            select 1 from ${sections}
            where ${sections.itemId} = ${itemList.id}
              and (${sql.join(alternatives, sql` or `)})
              ${wanted.length > 0 ? sql`and ${sections.state} in ${wanted}` : sql``}
          )`,
        );
      }

      return db
        .select({
          id: itemList.id,
          summary: itemList.summary,
          sender: itemList.sender,
          attribution: itemList.attribution,
          createdAt: itemList.createdAt,
          readAt: itemList.readAt,
          closedAt: itemList.closedAt,
          oldestUnansweredAt,
          unansweredCount,
          deferredCount,
          openRequestCount,
          sectionCount: itemList.sectionCount,
        })
        .from(itemList)
        .where(conditions.length > 0 ? and(...conditions) : undefined)
        .orderBy(
          // Unanswered items first, oldest first; an item with nothing
          // unanswered has no oldest time, so nulls last puts it after them.
          sql`${oldestUnansweredAt} asc nulls last`,
          desc(itemList.createdAt),
          // A unique last key, so an offset cannot land between two rows that
          // tie on everything above and show one twice and the other never.
          // Descending, to agree with created_at desc for the rows that reach
          // it. Inside the unanswered group a tie on the oldest unanswered time
          // also falls through to here, so it comes out newest first there too.
          desc(itemList.id),
        )
        .limit(query.limit ?? 100)
        .offset(query.offset ?? 0);
    },
  };
}

export type ItemRepository = ReturnType<typeof createItemRepository>;
export type { SectionState };

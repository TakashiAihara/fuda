import { and, asc, eq, exists, isNull, max, ne, or, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client.ts';
import { activity, items, sections } from '../db/schema.ts';
import type { Advanced, Refusal } from './answering.ts';
import type { StoredSection } from './items.ts';

/**
 * Taking requests, finishing them, and giving the stale ones back.
 *
 * The claim is the only write that crosses items: one conditional UPDATE
 * decides every section at once, so two pickers racing on the same request
 * produce one taker and one loser rather than a double claim. The WHERE is
 * `canPickUp` from core expressed in SQL — the same rule has to hold inside
 * the statement, where no JavaScript can re-check it.
 */

const refuse = (reason: Refusal['reason'], message: string) => ({ ok: false, reason, message }) as const;

/**
 * `canPickUp` as a WHERE: unstarted pickup requests addressed to the picker
 * or to nobody, in an open item somebody else raised, outside `excludeItemId`
 * when one is named — the item being written never feeds its own claim.
 */
const takeable = (tx: Transaction, picker: string, excludeItemId: string | null) =>
  and(
    eq(sections.state, 'not_started'),
    eq(sections.replyForm, 'pickup'),
    or(isNull(sections.recipient), eq(sections.recipient, picker)),
    excludeItemId === null ? undefined : ne(sections.itemId, excludeItemId),
    exists(
      tx
        .select({ one: sql`1` })
        .from(items)
        .where(and(eq(items.id, sections.itemId), ne(items.sender, picker), isNull(items.closedAt))),
    ),
  );

export function createPickupRepository(database: Database, options: { staleAfterMs: number }) {
  const { db } = database;
  const { staleAfterMs } = options;

  const findSection = async (id: string) => {
    const [row] = await db
      .select({ section: sections, closedAt: items.closedAt })
      .from(sections)
      .innerJoin(items, eq(items.id, sections.itemId))
      .where(eq(sections.id, id))
      .limit(1);

    return row;
  };

  // Part of the same WHERE as the state, for the same reason answering keeps
  // it there: a close committed before the update starts refuses it.
  const itemOpen = () =>
    exists(
      db
        .select({ one: sql`1` })
        .from(items)
        .where(and(eq(items.id, sections.itemId), isNull(items.closedAt))),
    );

  const stale = (closedAt: Date | null, otherwise: string) =>
    refuse('not_now', closedAt === null ? otherwise : 'this item is closed');

  const claimOn = async (
    tx: Transaction,
    picker: string,
    excludeItemId: string | null,
    only: string | null,
  ): Promise<StoredSection[]> => {
    const now = new Date();

    const claimed = await tx
      .update(sections)
      .set({ state: 'in_progress', claimedBy: picker, claimedAt: now })
      .where(and(takeable(tx, picker, excludeItemId), only === null ? undefined : eq(sections.id, only)))
      .returning();

    if (claimed.length === 0) return claimed;

    // The line is the movement that keeps a taken request from going stale,
    // so it lands in the same transaction as the claim it records.
    await tx.insert(activity).values(
      claimed.map((section) => ({
        sender: picker,
        sectionId: section.id,
        text: `picked up: ${section.body.text.replace(/\s+/g, ' ').trim()}`,
      })),
    );

    return claimed;
  };

  /**
   * The one request a still-active picker takes next: the one waiting longest,
   * by its item's write and then its place in it. The UPDATE re-checks every
   * condition, so a claim that lost the race to another picker lands nothing.
   */
  const claimOneOn = async (tx: Transaction, picker: string): Promise<StoredSection[]> => {
    const [candidate] = await tx
      .select({ id: sections.id })
      .from(sections)
      .innerJoin(items, eq(items.id, sections.itemId))
      .where(takeable(tx, picker, null))
      .orderBy(asc(items.createdAt), asc(sections.position))
      .limit(1);

    if (candidate === undefined) return [];

    return claimOn(tx, picker, null, candidate.id);
  };

  return {
    /**
     * Every request `picker` may take, marked in progress. Inside `executor`'s
     * transaction when one is given — the item write rides its claim that
     * way, so the two land or fail together — or in a transaction of its own.
     */
    async claim(
      picker: string,
      { executor, excludeItemId }: { executor?: Transaction; excludeItemId?: string } = {},
    ): Promise<StoredSection[]> {
      const run = (tx: Transaction) => claimOn(tx, picker, excludeItemId ?? null, null);

      return executor === undefined ? db.transaction(run) : run(executor);
    },

    /**
     * The single next request for a picker that was active a moment ago —
     * taking everything at once is for the picker that has been quiet.
     */
    async claimOne(picker: string): Promise<StoredSection[]> {
      return db.transaction((tx) => claimOneOn(tx, picker));
    },

    /**
     * What `sender` is already holding: every request in progress under its
     * name. `/pickup` answers with these when it could take nothing new, so
     * the caller still learns what it has.
     */
    async held(sender: string): Promise<StoredSection[]> {
      return db
        .select()
        .from(sections)
        .where(and(eq(sections.state, 'in_progress'), eq(sections.claimedBy, sender)))
        .orderBy(asc(sections.claimedAt), asc(sections.id));
    },

    /**
     * Only the session that claimed a request finishes it, and only while it
     * is still in progress. `claimed_by` stays on the row: it is the record of
     * who took the work, and `done` does not erase it.
     */
    async finish(id: string, sender: string): Promise<Advanced<StoredSection>> {
      const found = await findSection(id);

      if (found === undefined) return refuse('not_found', 'no such section');

      const section = found.section;

      if (section.replyForm !== 'pickup') {
        return refuse('not_answerable', 'that section is not a pickup request');
      }

      if (section.state === 'done') return refuse('not_now', 'this request is already done');

      if (section.state !== 'in_progress') {
        return refuse('not_now', 'nobody has picked this up');
      }

      if (section.claimedBy !== sender) {
        return refuse(
          'not_yours',
          `this request was picked up by ${section.claimedBy ?? 'someone else'}, not by ${sender}`,
        );
      }

      const [updated] = await db
        .update(sections)
        .set({ state: 'done', settledAt: new Date() })
        .where(
          and(
            eq(sections.id, id),
            eq(sections.state, 'in_progress'),
            eq(sections.claimedBy, sender),
            itemOpen(),
          ),
        )
        .returning();

      if (updated === undefined) {
        const now = await findSection(id);

        return stale(now?.closedAt ?? null, 'this request is not in progress');
      }

      return { ok: true, value: updated };
    },

    /**
     * "Last picked up" is derived rather than stored: the sender's newest item
     * `created_at` and newest `claimed_at`. Writing and taking are both
     * activity, and the floor under `--if-stale` reads the newer of the two.
     */
    async lastPickedUp(sender: string): Promise<Date | null> {
      const [wrote] = await db
        .select({ at: max(items.createdAt) })
        .from(items)
        .where(eq(items.sender, sender));

      const [claimed] = await db
        .select({ at: max(sections.claimedAt) })
        .from(sections)
        .where(eq(sections.claimedBy, sender));

      const times = [wrote?.at, claimed?.at].filter((at): at is Date => at instanceof Date);

      if (times.length === 0) return null;

      return new Date(Math.max(...times.map((at) => at.getTime())));
    },

    /**
     * Every in-progress request whose last movement — the claim itself or the
     * newest activity line naming it — is older than the stale threshold goes
     * back to not started, claim cleared. One conditional UPDATE, so a finish
     * or a fresh line landing mid-sweep keeps its row.
     */
    async returnStale(now: Date): Promise<StoredSection[]> {
      const threshold = new Date(now.getTime() - staleAfterMs);

      return db
        .update(sections)
        .set({ state: 'not_started', claimedBy: null, claimedAt: null })
        .where(
          and(
            eq(sections.state, 'in_progress'),
            sql`greatest(
              ${sections.claimedAt},
              coalesce(
                (
                  select max(${activity.writtenAt})
                  from ${activity}
                  where ${activity.sectionId} = ${sections.id}
                ),
                ${sections.claimedAt}
              )
            ) < ${threshold.toISOString()}::timestamptz`,
          ),
        )
        .returning();
    },
  };
}

export type PickupRepository = ReturnType<typeof createPickupRepository>;

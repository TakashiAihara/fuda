import { and, asc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { activity, items, sections, senders } from '../db/schema.ts';

/**
 * What the person is told about, and the sweep that keeps activity from
 * growing forever.
 *
 * Due means a section still owed an answer — `unanswered` already leaves out
 * deferred, answered, reply-free and pickup sections — in an open item,
 * addressed to the person or to nobody. The recipient check is an
 * allow-list, not a deny-list: anything addressed to an agent is never
 * pushed, and nothing else is either.
 */
export function createNotificationRepository(
  database: Database,
  options: { personIdentity: string; reminderAfterMs: number; activityRetentionMs: number },
) {
  const { db } = database;
  const { personIdentity, reminderAfterMs, activityRetentionMs } = options;

  const due = (
    unstamped: typeof sections.notifiedAt | typeof sections.remindedAt,
    itemWrittenBefore?: string,
  ) =>
    db
      .select({ id: sections.id, itemId: sections.itemId, summary: items.summary })
      .from(sections)
      .innerJoin(items, eq(items.id, sections.itemId))
      .where(
        and(
          eq(sections.state, 'unanswered'),
          isNull(unstamped),
          isNull(items.closedAt),
          or(isNull(sections.recipient), eq(sections.recipient, personIdentity)),
          itemWrittenBefore === undefined
            ? undefined
            : sql`${items.createdAt} < ${itemWrittenBefore}::timestamptz`,
        ),
      )
      // Items oldest first, sections by position inside their item. The item
      // id only breaks a tie on the written time, which two items can share.
      .orderBy(asc(items.createdAt), asc(items.id), asc(sections.position));

  return {
    /**
     * Sections owed an answer that were never told about. `now` belongs to
     * the pass's clock rather than to the filter: being new is the absence of
     * a stamp, not an age.
     */
    async findNew(_now: Date) {
      return due(sections.notifiedAt);
    },

    /**
     * Sections that have waited past the reminder threshold, measured from
     * when their item was written — one clock for every section in it.
     */
    async findReminders(now: Date) {
      return due(sections.remindedAt, new Date(now.getTime() - reminderAfterMs).toISOString());
    },

    /**
     * Stamps exactly the sections it is given. The caller passes the ids it
     * delivered, never a fresh query: a section written while the message was
     * being sent must not be stamped by it.
     */
    async stampNotified(ids: string[], now: Date): Promise<void> {
      if (ids.length === 0) return;

      // Only still-unstamped rows move: a second pass must not overwrite the
      // first time the person was told.
      await db
        .update(sections)
        .set({ notifiedAt: now })
        .where(and(inArray(sections.id, ids), isNull(sections.notifiedAt)));
    },

    async stampReminded(ids: string[], now: Date): Promise<void> {
      if (ids.length === 0) return;

      await db
        .update(sections)
        .set({ remindedAt: now })
        .where(and(inArray(sections.id, ids), isNull(sections.remindedAt)));
    },

    /**
     * Deletes activity lines past the retention window and returns how many
     * went. Senders go by the same window: one that has been quiet for all of it
     * is no longer offered to write to.
     */
    async sweepActivity(now: Date): Promise<number> {
      const before = new Date(now.getTime() - activityRetentionMs).toISOString();
      const removed = await db
        .delete(activity)
        .where(sql`${activity.writtenAt} < ${before}::timestamptz`)
        .returning({ id: activity.id });
      await db.delete(senders).where(sql`${senders.lastWrittenAt} < ${before}::timestamptz`);

      return removed.length;
    },
  };
}

export type NotificationRepository = ReturnType<typeof createNotificationRepository>;

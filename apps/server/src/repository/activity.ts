import { desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { activity, sections } from '../db/schema.ts';

export type StoredActivity = typeof activity.$inferSelect;
export type ActivityLine = StoredActivity & { itemId: string | null };

export type ActivityQuery = {
  /** Absent means every sender. Repeatable on the wire, one list here. */
  senders?: readonly string[] | undefined;
  limit?: number | undefined;
};

/** A line may only name a pickup request — the section it is said to advance. */
export class NotARequest extends Error {
  constructor() {
    super('that section is not a pickup request');
  }
}

export function createActivityRepository(database: Database) {
  const { db } = database;

  return {
    /**
     * The section check and the insert are one transaction, and the check
     * takes `for key share` — the lock the foreign key takes on the section
     * at insert anyway. A delete of the section that has not committed holds
     * this select until it ends: committed first, the section is gone and the
     * write is refused like an unknown one; rolled back, it is still there.
     * Either way the answer is a line or a refusal, never a constraint error.
     * The item is read off the same row, and is not stored twice.
     */
    async write(input: {
      sender: string;
      text: string;
      sectionId: string | null;
    }): Promise<ActivityLine | null> {
      return db.transaction(async (tx) => {
        let itemId: string | null = null;

        if (input.sectionId !== null) {
          const [section] = await tx
            .select({ itemId: sections.itemId, replyForm: sections.replyForm })
            .from(sections)
            .where(eq(sections.id, input.sectionId))
            .limit(1)
            .for('key share');

          if (section === undefined) return null;

          if (section.replyForm !== 'pickup') throw new NotARequest();

          itemId = section.itemId;
        }

        const [written] = await tx
          .insert(activity)
          .values({ sender: input.sender, text: input.text, sectionId: input.sectionId })
          .returning();

        if (written === undefined) throw new Error('the line was not written');

        return { ...written, itemId };
      });
    },

    /**
     * Newest first. The id breaks a tie on the time, so two lines written in
     * the same instant still come back in one order rather than whatever the
     * scan happened to find.
     */
    async list(query: ActivityQuery = {}): Promise<ActivityLine[]> {
      return db
        .select({
          id: activity.id,
          itemId: sql<string | null>`${sections.itemId}`.as('item_id'),
          sectionId: activity.sectionId,
          sender: activity.sender,
          text: activity.text,
          writtenAt: activity.writtenAt,
        })
        .from(activity)
        .leftJoin(sections, eq(sections.id, activity.sectionId))
        .where(query.senders === undefined ? undefined : inArray(activity.sender, query.senders))
        .orderBy(desc(activity.writtenAt), desc(activity.id))
        .limit(query.limit ?? 100);
    },
  };
}

export type ActivityRepository = ReturnType<typeof createActivityRepository>;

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

export function createActivityRepository(database: Database) {
  const { db } = database;

  return {
    /**
     * The section is checked before the line is written, so a line for a
     * section that is not there is refused rather than stored against a
     * dangling id. The item it belongs to is read off that section — it is
     * not stored twice.
     *
     * With a section, the write is an insert-select rather than values: the
     * section is read again inside the same statement, so one deleted between
     * the check and here inserts nothing — an empty returning — instead of
     * raising a foreign-key error. The id and the time are written out
     * because the insert names every column, so the select has to answer for
     * them the way the column defaults would.
     */
    async write(input: {
      sender: string;
      text: string;
      sectionId: string | null;
    }): Promise<ActivityLine | null> {
      let itemId: string | null = null;

      if (input.sectionId !== null) {
        const [section] = await db
          .select({ itemId: sections.itemId })
          .from(sections)
          .where(eq(sections.id, input.sectionId))
          .limit(1);

        if (section === undefined) return null;

        itemId = section.itemId;
      }

      const [written] =
        input.sectionId === null
          ? await db
              .insert(activity)
              .values({ sender: input.sender, text: input.text, sectionId: null })
              .returning()
          : await db
              .insert(activity)
              .select(
                sql`select uuidv7(), ${input.sender}, ${sections.id}, ${input.text}, now() from ${sections} where ${sections.id} = ${input.sectionId}`,
              )
              .returning();

      if (written === undefined) return null;

      return { ...written, itemId };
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

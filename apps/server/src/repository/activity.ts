import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client.ts';
import { activity, items, sections } from '../db/schema.ts';

export type StoredActivity = typeof activity.$inferSelect;
export type ActivityLine = StoredActivity & { itemId: string | null; itemSummary: string | null };

export type ActivityQuery = {
  /** Absent means every sender. Repeatable on the wire, one list here. */
  senders?: readonly string[] | undefined;
  /** Only the lines advancing this task. */
  taskNodeId?: string | undefined;
  limit?: number | undefined;
};

/**
 * The characters that would break a line: everywhere one is shown — the
 * region, a toast, a terminal — it is read as a single line. The API refuses
 * them; the lines the server writes itself fold them away instead.
 */
export const ACTIVITY_LINE_BREAKS = ['\n', '\r', '\u2028', '\u2029', '\u0085', '\u000b', '\u000c'] as const;

export const ACTIVITY_LINE_MAX = 1000;

const BREAK_CLASS = new RegExp(`[${ACTIVITY_LINE_BREAKS.join('')}]`, 'g');

/**
 * Folds text into a line that obeys the activity rule: every break and run
 * of whitespace becomes one space, and the result is cut at the limit. For
 * the lines the server writes itself — a claim's — the text is the request's,
 * so it is folded rather than refused.
 */
export function foldLine(text: string): string {
  const line = text.replace(BREAK_CLASS, ' ').replace(/\s+/g, ' ').trim();

  // Counted by character, not code unit, so a surrogate pair is never split.
  let folded = '';
  for (const char of line) {
    if (folded.length + char.length > ACTIVITY_LINE_MAX) break;
    folded += char;
  }

  return folded;
}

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
     * The item and its summary are read off the joined rows, and are not
     * stored twice.
     */
    async write(
      input: { sender: string; text: string; sectionId: string | null; taskNodeId?: string | null },
      advance?: (tx: Transaction, taskNodeId: string) => Promise<string | null>,
    ): Promise<ActivityLine | null> {
      return db.transaction(async (tx) => {
        let itemId: string | null = null;
        let itemSummary: string | null = null;

        if (input.sectionId !== null) {
          const [section] = await tx
            .select({
              itemId: sections.itemId,
              itemSummary: items.summary,
              replyForm: sections.replyForm,
            })
            .from(sections)
            .innerJoin(items, eq(items.id, sections.itemId))
            .where(eq(sections.id, input.sectionId))
            .limit(1)
            .for('key share', { of: sections });

          if (section === undefined) return null;

          if (section.replyForm !== 'pickup') throw new NotARequest();

          itemId = section.itemId;
          itemSummary = section.itemSummary;
        }

        const taskNodeId =
          input.taskNodeId == null || advance === undefined ? null : await advance(tx, input.taskNodeId);

        const [written] = await tx
          .insert(activity)
          .values({ sender: input.sender, text: input.text, sectionId: input.sectionId, taskNodeId })
          .returning();

        if (written === undefined) throw new Error('the line was not written');

        return { ...written, itemId, itemSummary };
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
          itemSummary: sql<string | null>`${items.summary}`.as('item_summary'),
          sectionId: activity.sectionId,
          sender: activity.sender,
          taskNodeId: activity.taskNodeId,
          text: activity.text,
          writtenAt: activity.writtenAt,
        })
        .from(activity)
        .leftJoin(sections, eq(sections.id, activity.sectionId))
        .leftJoin(items, eq(items.id, sections.itemId))
        .where(
          and(
            query.senders === undefined ? undefined : inArray(activity.sender, query.senders),
            query.taskNodeId === undefined ? undefined : eq(activity.taskNodeId, query.taskNodeId),
          ),
        )
        .orderBy(desc(activity.writtenAt), desc(activity.id))
        .limit(query.limit ?? 100);
    },
  };
}

export type ActivityRepository = ReturnType<typeof createActivityRepository>;

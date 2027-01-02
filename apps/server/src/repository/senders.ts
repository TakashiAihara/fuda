import { and, desc, eq, gte, lt, ne, sql } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { senders } from '../db/schema.ts';

/** How long a sender's last write is left as it is, so that not every line of activity writes it again. */
const WRITTEN_AGAIN_AFTER_MS = 60_000;

/** Who has written to fuda lately, which is who will come back and read what is written to them. */
export function createSenderRepository(
  database: Database,
  options: { personIdentity: string; activityRetentionMs: number },
) {
  const { db } = database;
  // Well inside the window it is looked for in, however short that was set.
  const writtenAgainAfterMs = Math.min(WRITTEN_AGAIN_AFTER_MS, options.activityRetentionMs / 2);

  return {
    /** A sender that came over in an import and now writes here itself can be written to from then on. */
    async wrote(sender: string, now = new Date()): Promise<void> {
      const again = new Date(now.getTime() - writtenAgainAfterMs);
      await db
        .insert(senders)
        .values({ sender, via: 'api', lastWrittenAt: now })
        .onConflictDoUpdate({
          target: senders.sender,
          set: { via: 'api', lastWrittenAt: now },
          setWhere: sql`${eq(senders.via, 'import')} or ${lt(senders.lastWrittenAt, again)}`,
        });
    },

    /** The ones that wrote here within the window activity is kept for, the latest first. */
    async recent(now = new Date()): Promise<{ sender: string; lastWrittenAt: Date }[]> {
      return db
        .select({ sender: senders.sender, lastWrittenAt: senders.lastWrittenAt })
        .from(senders)
        .where(
          and(
            eq(senders.via, 'api'),
            ne(senders.sender, options.personIdentity),
            gte(senders.lastWrittenAt, new Date(now.getTime() - options.activityRetentionMs)),
          ),
        )
        .orderBy(desc(senders.lastWrittenAt), sql`${senders.sender}`);
    },
  };
}

export type SenderRepository = ReturnType<typeof createSenderRepository>;

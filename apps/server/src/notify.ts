import type { NotificationRepository } from './repository/notifications.ts';

/** A section waiting on the person, as the finder returns it. */
export type DueSection = { id: string; itemId: string; summary: string };

export type NotificationKind = 'new' | 'reminder';
export type NotifyContent = 'count' | 'summary';

export type NotificationMessage = {
  kind: NotificationKind;
  /** Sections the message covers — an item with two questions counts twice. */
  count: number;
  /** Where the person goes to answer them. */
  url: string;
  /** One entry per item, present only when the content setting asks for it. */
  items?: { id: string; summary: string }[];
  /** The same news as one line a person can read, for targets that send text. */
  text?: string;
};

export type NotificationTarget = {
  deliver(message: NotificationMessage): Promise<void>;
};

export type NotifyDeps = {
  notifications: NotificationRepository;
  target: NotificationTarget;
  baseUrl: string;
  content: NotifyContent;
};

export function composeMessage(
  kind: NotificationKind,
  sections: readonly DueSection[],
  options: { baseUrl: string; content: NotifyContent },
): NotificationMessage {
  const count = sections.length;
  const noun = count === 1 ? 'section' : 'sections';
  const message: NotificationMessage = {
    kind,
    count,
    url: options.baseUrl,
    text:
      kind === 'new'
        ? `${count} new ${noun} ${count === 1 ? 'is' : 'are'} waiting for you: ${options.baseUrl}`
        : `${count} ${noun} ${count === 1 ? 'has' : 'have'} been waiting for you: ${options.baseUrl}`,
  };

  if (options.content === 'summary') {
    const seen = new Set<string>();
    message.items = [];

    for (const section of sections) {
      if (seen.has(section.itemId)) continue;

      seen.add(section.itemId);
      message.items.push({ id: section.itemId, summary: section.summary });
    }
  }

  return message;
}

/**
 * One pass: tell the person what is new, then what has waited long enough to
 * be reminded about. Each kind is delivered and stamped on its own — a failed
 * delivery stamps nothing, so the next pass retries it, and never holds up
 * the other kind.
 */
export async function notifyOnce(
  deps: NotifyDeps,
  now: Date,
): Promise<{ notified: number; reminded: number }> {
  let notified = 0;
  let reminded = 0;

  const fresh = await deps.notifications.findNew(now);

  if (fresh.length > 0) {
    try {
      await deps.target.deliver(composeMessage('new', fresh, deps));
      await deps.notifications.stampNotified(
        fresh.map((section) => section.id),
        now,
      );
      notified = fresh.length;
    } catch (error) {
      console.error('telling the person about new sections failed', error);
    }
  }

  const waiting = await deps.notifications.findReminders(now);

  if (waiting.length > 0) {
    try {
      await deps.target.deliver(composeMessage('reminder', waiting, deps));
      await deps.notifications.stampReminded(
        waiting.map((section) => section.id),
        now,
      );
      reminded = waiting.length;
    } catch (error) {
      console.error('reminding the person about waiting sections failed', error);
    }
  }

  return { notified, reminded };
}

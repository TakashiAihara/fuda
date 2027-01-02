/**
 * What changed, told to whoever is looking.
 *
 * The payload is deliberately thin: what happened and which item. The screen
 * refetches rather than merging a patch it was handed. Merging would mean the
 * server and the browser each hold half of a reconciliation, and the half in
 * the browser is the one nobody tests.
 */

import type { StoredSection } from './repository/items.ts';
import type { Message } from './repository/messages.ts';
import type { Suggestion } from './repository/suggestions.ts';

export type Change =
  | { type: 'item.written'; itemId: string }
  | { type: 'item.closed'; itemId: string }
  | { type: 'item.read'; itemId: string }
  | { type: 'section.advanced'; itemId: string; sectionId: string }
  | { type: 'activity.written'; activityId: string }
  /** A node, or for a deletion the top of what went. */
  | { type: 'node.changed'; nodeId: string }
  /** One was made, adopted or rejected. Those a deletion drops go unsaid: the deletion says it. */
  | { type: 'suggestion.changed'; suggestionId: string };

export type Listener = (change: Change) => void;

/**
 * Something for one sender: its question answered, its suggestion decided, what
 * the person wrote to it. Whole rather than thin, because an agent acts on it as it arrives.
 */
export type Word =
  | { type: 'answer'; item: { id: string; summary: string }; section: StoredSection }
  | { type: 'suggestion'; suggestion: Suggestion }
  | { type: 'message'; message: Message };

export type Sent = { id: string; word: Word };

/** A task to start a session on, for the hand runners. */
export type Hand = {
  handId: string;
  taskId: string;
  title: string;
  /** The nearest project above it. */
  project: { id: string; text: string } | null;
};

/**
 * How many words are kept for a listener that lost its connection. Only that:
 * all of it is in the database, where an agent that never listens reads it.
 */
export const WORDS_KEPT = 500;

export type Changes = {
  publish: (change: Change) => void;
  listen: (listener: Listener) => () => void;
  /** How many screens are attached. Only useful for tests and for saying so. */
  listeners: () => number;

  /** Says something to every connection a sender listens on, if it has any. */
  tell: (sender: string, word: Word) => void;
  /**
   * Hears what is told to one sender. `after` is the last thing it heard on the
   * connection before this one; `missed` is what was told to it since. `at` is
   * where it starts from, to be handed back as the next `after`.
   */
  hear: (
    sender: string,
    listener: (sent: Sent) => void,
    after?: string,
  ) => { at: string; missed: Sent[]; stop: () => void };
  /** Who is listening now. */
  hearing: () => string[];

  /** Offers a hand to every runner that is connected. One of them claims it. */
  offer: (hand: Hand) => void;
  run: (listener: (hand: Hand) => void) => () => void;
  runners: () => number;
};

export function createChanges(): Changes {
  const listeners = new Set<Listener>();
  const hearing = new Map<string, Set<(sent: Sent) => void>>();
  const runners = new Set<(hand: Hand) => void>();
  // A number alone would name something else after a restart.
  const started = crypto.randomUUID().slice(0, 8);
  const kept: (Sent & { sender: string; number: number })[] = [];
  // Closed lately. Whoever writes a message reads it back before telling it, and it can be taken back in between.
  const closed = new Set<string>();
  let last = 0;

  return {
    publish(change) {
      // A message taken back is not handed to a listener that was away when it was sent.
      if (change.type === 'item.closed') {
        closed.add(change.itemId);
        for (const oldest of closed) {
          if (closed.size <= WORDS_KEPT) break;
          closed.delete(oldest);
        }
        const isTaken = ({ word }: Sent) => word.type === 'message' && word.message.itemId === change.itemId;
        for (let at = kept.findIndex(isTaken); at !== -1; at = kept.findIndex(isTaken)) kept.splice(at, 1);
      }
      for (const listener of listeners) {
        // One slow or broken screen must not stop the others from being told.
        try {
          listener(change);
        } catch (error) {
          console.error('a listener threw while being told about a change', error);
        }
      }
    },

    listen(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },

    listeners: () => listeners.size,

    tell(sender, word) {
      if (word.type === 'message' && closed.has(word.message.itemId)) return;

      last += 1;
      const sent = { id: `${started}-${last}`, word };
      kept.push({ ...sent, sender, number: last });
      if (kept.length > WORDS_KEPT) kept.shift();

      for (const listener of hearing.get(sender) ?? []) {
        try {
          listener(sent);
        } catch (error) {
          console.error('a listener threw while being told something', error);
        }
      }
    },

    hear(sender, listener, after) {
      const mine = hearing.get(sender) ?? new Set();
      mine.add(listener);
      hearing.set(sender, mine);

      const [run, number] = after?.split('-') ?? [];
      // From another run of this server, or from before it answered at all:
      // everything told since this one started came after it.
      const heard = run === started ? Number(number) : 0;
      const from = after === undefined ? last : Number.isInteger(heard) ? heard : 0;
      return {
        // Not past what is still to be handed over: that connection may break too.
        at: `${started}-${from}`,
        missed: kept
          .filter((sent) => sent.sender === sender && sent.number > from)
          .map(({ id, word }) => ({ id, word })),
        stop: () => {
          mine.delete(listener);
          if (mine.size === 0 && hearing.get(sender) === mine) hearing.delete(sender);
        },
      };
    },

    hearing: () => [...hearing.keys()],

    offer(hand) {
      for (const runner of runners) {
        try {
          runner(hand);
        } catch (error) {
          console.error('a hand runner threw while being offered a hand', error);
        }
      }
    },

    run(listener) {
      runners.add(listener);
      return () => runners.delete(listener);
    },

    runners: () => runners.size,
  };
}

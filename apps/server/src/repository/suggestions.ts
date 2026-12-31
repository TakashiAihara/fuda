import {
  type NewSuggestion,
  nodeInputSchema,
  type Place,
  type Rewrite,
  rewrite,
  type SuggestedContent,
  type SuggestionKind,
  type SuggestionState,
  WAITING_SUGGESTIONS_MAX,
} from '@fuda/core';
import { and, count, desc, eq, inArray } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client.ts';
import { nodes as nodeTable, suggestions } from '../db/schema.ts';
import { lockTree, type NodeRepository, type NodeResult } from './nodes.ts';

type SuggestionRow = typeof suggestions.$inferSelect;

/**
 * What was suggested, as it was suggested. The texts of the nodes it names are
 * kept with it, because it is read after they are gone: "delete" and an id says
 * nothing to the agent that wants to know what came of it.
 */
export type SuggestionPayload = SuggestedContent & {
  place?: Place;
  nodeText: string | null;
  otherNodeText: string | null;
  /** The sibling a move is to go after. */
  afterText: string | null;
};
export type Suggestion = Omit<SuggestionRow, 'payload'> & { payload: SuggestionPayload };

/** What the change itself is refused for, or what is wrong with deciding it. */
export type SuggestionResult<T> =
  | { ok: true; value: T }
  | Extract<NodeResult<T>, { ok: false }>
  | {
      ok: false;
      reason: 'too_many_waiting' | 'no_such_suggestion' | 'settled';
      message: string;
      suggestion?: Suggestion;
    };

export type SuggestionQuery = {
  states?: readonly SuggestionState[] | undefined;
  sender?: string | undefined;
  limit?: number | undefined;
};

/** What a change did, apart from settling the suggestion. */
type Done = {
  /** The node that was made or changed. Null when it was deleted. */
  nodeId: string | null;
  /** The nodes the screens are told about: this one, and a deleted one. */
  touched: string[];
  /** The other suggestions that waited on a node this deleted. */
  dropped: Suggestion[];
};

/** Carries an answer out of a transaction that is to leave nothing behind. */
class Tried extends Error {
  constructor(readonly result: NodeResult<Done>) {
    super('tried, and taken back');
  }
}

const told = (row: SuggestionRow) => row as Suggestion;

export function createSuggestionRepository(
  database: Database,
  { nodes, personIdentity: person }: { nodes: NodeRepository; personIdentity: string },
) {
  const { db } = database;

  /**
   * Makes the suggested change, as the person making it would: the same rules
   * refuse it. `id` is left out while it is only being tried.
   */
  const apply = async (
    tx: Transaction,
    suggestion: {
      id?: string;
      sender: string;
      kind: SuggestionKind;
      nodeId: string | null;
      otherNodeId: string | null;
    },
    content: SuggestedContent & { place?: Place },
    rewritten: boolean,
  ): Promise<NodeResult<Done>> => {
    const { kind, nodeId, otherNodeId } = suggestion;
    const { text, note, links, place = 'last' } = content;

    if (kind === 'add') {
      const added = await nodes.within.add(
        tx,
        nodeInputSchema.parse({ parentId: nodeId, text, note, links }),
        'last',
        { addedBy: suggestion.sender, personEditedAt: rewritten ? new Date() : null },
      );
      return added.ok
        ? { ok: true, value: { nodeId: added.value.id, touched: [added.value.id], dropped: [] } }
        : added;
    }

    // The table's own check holds this; the types cannot say it.
    if (nodeId === null) throw new Error(`a ${kind} without a node`);

    if (kind === 'delete') {
      const removed = await nodes.within.remove(tx, nodeId, suggestion.id);
      return removed.ok
        ? { ok: true, value: { nodeId: null, touched: [nodeId], dropped: removed.value.dropped } }
        : removed;
    }

    if (kind === 'merge') {
      if (otherNodeId === null) throw new Error('a merge without a node to merge into');
      const merged = await nodes.within.merge(tx, nodeId, otherNodeId, suggestion.id);
      return merged.ok
        ? {
            ok: true,
            value: { nodeId: otherNodeId, touched: [otherNodeId, nodeId], dropped: merged.value.dropped },
          }
        : merged;
    }

    const changed =
      kind === 'edit'
        ? await nodes.within.edit(tx, nodeId, { text, note, links }, person)
        : await nodes.within.move(tx, nodeId, otherNodeId, place);
    return changed.ok ? { ok: true, value: { nodeId, touched: [nodeId], dropped: [] } } : changed;
  };

  const settle = async (tx: Transaction, id: string, set: Partial<SuggestionRow>): Promise<Suggestion> => {
    const [row] = await tx
      .update(suggestions)
      .set({ ...set, settledAt: new Date() })
      .where(eq(suggestions.id, id))
      .returning();
    if (row === undefined) throw new Error('the suggestion was not settled');
    return told(row);
  };

  /** The suggestion, locked, when it still waits. */
  const waiting = async (tx: Transaction, id: string): Promise<SuggestionResult<Suggestion>> => {
    const [row] = await tx.select().from(suggestions).where(eq(suggestions.id, id)).for('update');
    if (row === undefined) return { ok: false, reason: 'no_such_suggestion', message: 'no such suggestion' };
    if (row.state !== 'waiting') {
      return {
        ok: false,
        reason: 'settled',
        message: 'this suggestion was settled already',
        suggestion: told(row),
      };
    }
    return { ok: true, value: told(row) };
  };

  return {
    /** Newest first. */
    async list({ states, sender, limit = 500 }: SuggestionQuery = {}): Promise<Suggestion[]> {
      const rows = await db
        .select()
        .from(suggestions)
        .where(
          and(
            states === undefined ? undefined : inArray(suggestions.state, [...states]),
            sender === undefined ? undefined : eq(suggestions.sender, sender),
          ),
        )
        .orderBy(desc(suggestions.createdAt), desc(suggestions.id))
        .limit(limit);
      return rows.map(told);
    },

    /**
     * Puts a suggestion before the person. Behind the tree's lock, which keeps
     * its nodes from being deleted before it is there to be dropped, and two of
     * one sender's from both being its third.
     */
    async suggest(input: NewSuggestion, sender: string): Promise<SuggestionResult<Suggestion>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);

        const [waits] = await tx
          .select({ count: count() })
          .from(suggestions)
          .where(and(eq(suggestions.sender, sender), eq(suggestions.state, 'waiting')));
        if ((waits?.count ?? 0) >= WAITING_SUGGESTIONS_MAX) {
          return {
            ok: false,
            reason: 'too_many_waiting',
            message: `${WAITING_SUGGESTIONS_MAX} of your suggestions wait for the person, which is as many as may at once`,
          };
        }

        const { kind, nodeId, ...rest } = input;
        const { otherNodeId = null, ...content } = { otherNodeId: null, ...rest };
        const suggestion = { sender, kind, nodeId, otherNodeId };

        // Tried and taken back, so what the person could not adopt as things are
        // is refused now, by the same rules, and never takes one of the three.
        const tried = await tx
          .transaction(async (attempt) => {
            throw new Tried(await apply(attempt, suggestion, content, false));
          })
          .catch((error: unknown) => {
            if (error instanceof Tried) return error.result;
            throw error;
          });
        if (!tried.ok) return tried;

        const after = input.kind === 'move' && typeof input.place === 'object' ? input.place.after : null;
        const named = await tx
          .select({ id: nodeTable.id, text: nodeTable.text })
          .from(nodeTable)
          .where(
            inArray(
              nodeTable.id,
              [nodeId, otherNodeId, after].filter((id) => id !== null),
            ),
          );
        const textOf = (id: string | null) => named.find((node) => node.id === id)?.text ?? null;

        const payload: SuggestionPayload = {
          ...content,
          nodeText: textOf(nodeId),
          otherNodeText: textOf(otherNodeId),
          afterText: textOf(after),
        };
        const [row] = await tx
          .insert(suggestions)
          .values({ ...suggestion, payload })
          .returning();
        if (row === undefined) throw new Error('the suggestion was not written');
        return { ok: true, value: told(row) };
      });
    },

    /**
     * Makes the suggested change. One that is refused goes on waiting, with why
     * on it: the person may reject it, or make room for it and try again.
     */
    async adopt(
      id: string,
      over: Rewrite = {},
    ): Promise<SuggestionResult<{ suggestion: Suggestion; touched: string[]; dropped: Suggestion[] }>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        const found = await waiting(tx, id);
        if (!found.ok) return found;
        const { payload, ...suggestion } = found.value;
        const { nodeText: _node, otherNodeText: _other, afterText: _after, place, ...suggested } = payload;

        const hasWords = suggestion.kind === 'add' || suggestion.kind === 'edit';
        if (!hasWords && Object.keys(over).length > 0) {
          return {
            ok: false,
            reason: 'not_possible',
            message: `there are no words to rewrite in a suggestion to ${suggestion.kind}`,
          };
        }
        const { content, rewritten } = rewrite(suggested, over);

        let applied = await apply(
          tx,
          suggestion,
          { ...content, ...(place === undefined ? {} : { place }) },
          rewritten,
        );
        // The one it was to go after has moved or gone. Where it goes under is
        // what was suggested; its place there is the lesser part.
        if (!applied.ok && applied.reason === 'not_a_sibling') {
          applied = await apply(tx, suggestion, content, rewritten);
        }
        if (!applied.ok) {
          await tx.update(suggestions).set({ outcomeNote: applied.message }).where(eq(suggestions.id, id));
          return applied;
        }

        const settled = await settle(tx, id, {
          state: rewritten ? 'adopted_rewritten' : 'adopted',
          adoptedNodeId: applied.value.nodeId,
          // It was refused before, and is not any more.
          outcomeNote: null,
        });
        const { touched, dropped } = applied.value;
        return { ok: true, value: { suggestion: settled, touched, dropped } };
      });
    },

    async reject(id: string): Promise<SuggestionResult<Suggestion>> {
      return db.transaction(async (tx) => {
        const found = await waiting(tx, id);
        return found.ok ? { ok: true, value: await settle(tx, id, { state: 'rejected' }) } : found;
      });
    },
  };
}

export type SuggestionRepository = ReturnType<typeof createSuggestionRepository>;

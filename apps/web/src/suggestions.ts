import type { Place, Rewrite, SuggestedContent, SuggestionKind, SuggestionState } from '@fuda/core';
import { asked } from './api.ts';
import { EVERYTHING } from './tree.ts';

/** One change an agent put before the person, as it comes off the wire. */
export type Suggestion = {
  id: string;
  sender: string;
  kind: SuggestionKind;
  /** The node it is about; for `add`, the one the new node goes under. Null is the top. */
  nodeId: string | null;
  otherNodeId: string | null;
  payload: SuggestedContent & { place?: Place; nodeText: string | null; otherNodeText: string | null };
  state: SuggestionState;
  /** Why it could not be adopted, the last time it was tried. */
  outcomeNote: string | null;
  createdAt: string;
  adoptedNodeId: string | null;
};

/** Oldest first: what an agent has waited for longest is what to look at first. */
export const listWaiting = async (): Promise<Suggestion[]> =>
  (await asked<{ suggestions: Suggestion[] }>('/api/suggestions?state=waiting')).suggestions.toReversed();

const decide = (id: string, how: 'adopt' | 'reject', body: Rewrite = {}) =>
  asked<Suggestion>(`/api/suggestions/${encodeURIComponent(id)}/${how}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

export const adopt = (id: string, over?: Rewrite) => decide(id, 'adopt', over);
export const reject = (id: string) => decide(id, 'reject');

/** Where the map shows what waits: new nodes under their parent, and a mark on the ones that would change. */
export type Shown = { added: Map<string, Suggestion[]>; changed: Map<string, Suggestion[]> };

const at = ({ nodeId }: Suggestion) => nodeId ?? EVERYTHING;

export function shownOnMap(suggestions: readonly Suggestion[]): Shown {
  return {
    added: Map.groupBy(
      suggestions.filter(({ kind }) => kind === 'add'),
      at,
    ),
    changed: Map.groupBy(
      suggestions.filter(({ kind }) => kind !== 'add'),
      at,
    ),
  };
}

/** The words the person can put in place of the suggested ones: those it has, and a note on a new node. */
export function rewritable({ kind, payload }: Suggestion): { text?: string; note?: string } {
  return {
    ...(payload.text === undefined ? {} : { text: payload.text }),
    ...(kind !== 'add' && payload.note === undefined ? {} : { note: payload.note ?? '' }),
  };
}

/**
 * What is sent for the words as the person left them: only what they changed,
 * so adopting it untouched is not told to the agent as a rewrite.
 */
export function rewritten(suggestion: Suggestion, words: { text?: string; note?: string }): Rewrite {
  const offered = rewritable(suggestion);
  const [text, note] = [words.text?.trim(), words.note?.trim()];
  return {
    ...(text === undefined || text === offered.text ? {} : { text }),
    ...(note === undefined || note === offered.note?.trim() ? {} : { note: note === '' ? null : note }),
  };
}

import { z } from 'zod';
import { idSchema } from './id.ts';
import { nodeLinkSchema, nodeNoteSchema, nodeTextSchema, placeSchema } from './node.ts';

/** One node, or one change to a node, that an agent asks the person to decide. */
export const SUGGESTION_KINDS = ['add', 'edit', 'move', 'merge', 'delete'] as const;
export type SuggestionKind = (typeof SUGGESTION_KINDS)[number];

/** `dropped` is the outcome when its node was deleted while it waited. */
export const SUGGESTION_STATES = ['waiting', 'adopted', 'adopted_rewritten', 'rejected', 'dropped'] as const;
export type SuggestionState = (typeof SUGGESTION_STATES)[number];

/**
 * How many a sender may have waiting at once, so the person is never handed a
 * pile to sort. Filing tasks is not capped: that is the agent's own work, not a
 * question to the person.
 */
export const WAITING_SUGGESTIONS_MAX = 3;

/** What an edit replaces. Absent leaves a field alone, and a null note empties it. */
const contentSchema = z
  .strictObject({
    text: nodeTextSchema,
    note: nodeNoteSchema.nullable(),
    links: z.array(nodeLinkSchema),
  })
  .partial();
export type SuggestedContent = z.infer<typeof contentSchema>;

const changesNothing = (content: SuggestedContent) =>
  content.text === undefined && content.note === undefined && content.links === undefined;

/**
 * What an agent suggests. `nodeId` is the node the change is about, and for
 * `add` the one the new node goes under, null being the top. `otherNodeId` is
 * where a move goes (null for the top), or the node a merge ends up in.
 */
export const suggestionInputSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('add'),
    nodeId: idSchema.nullable().default(null),
    text: nodeTextSchema,
    note: nodeNoteSchema.nullable().default(null),
    links: z.array(nodeLinkSchema).default([]),
  }),
  z
    .strictObject({ kind: z.literal('edit'), nodeId: idSchema, ...contentSchema.shape })
    .refine((edit) => !changesNothing(edit), { error: 'nothing to change: give text, note or links' }),
  z.strictObject({
    kind: z.literal('move'),
    nodeId: idSchema,
    otherNodeId: idSchema.nullable(),
    place: placeSchema.default('last'),
  }),
  z
    .strictObject({ kind: z.literal('merge'), nodeId: idSchema, otherNodeId: idSchema })
    .refine((merge) => merge.nodeId !== merge.otherNodeId, {
      path: ['otherNodeId'],
      error: 'a node cannot be merged into itself',
    }),
  z.strictObject({ kind: z.literal('delete'), nodeId: idSchema }),
]);
export type SuggestionInput = z.input<typeof suggestionInputSchema>;
export type NewSuggestion = z.output<typeof suggestionInputSchema>;

/** What the person puts in place of what was suggested. Only an `add` or an `edit` has words to rewrite. */
export const rewriteSchema = contentSchema;
export type Rewrite = SuggestedContent;

/**
 * The words that are adopted: the suggested ones, with the person's over them.
 * `rewritten` is whether that made a difference, since the agent reads it back
 * as an answer to what it wrote.
 */
export function rewrite<T extends SuggestedContent>(
  suggested: T,
  over: Rewrite,
): { content: T; rewritten: boolean } {
  const changed = (['text', 'note', 'links'] as const).filter(
    (field) => over[field] !== undefined && JSON.stringify(over[field]) !== JSON.stringify(suggested[field]),
  );
  return {
    content: { ...suggested, ...Object.fromEntries(changed.map((field) => [field, over[field]])) },
    rewritten: changed.length > 0,
  };
}

type Mergeable = { note: string | null; links: { url: string; title?: string | undefined }[] };

/**
 * What the node merged into carries afterwards. The other one is deleted, so
 * its note goes after this one's, and its links come along unless they are here
 * already.
 */
export function mergedInto<T extends Mergeable>(target: T, source: Mergeable): Pick<T, 'note' | 'links'> {
  const here = new Set(target.links.map((link) => link.url));
  return {
    note: [target.note, source.note].filter((note) => note !== null).join('\n\n') || null,
    links: [...target.links, ...source.links.filter((link) => !here.has(link.url))],
  };
}

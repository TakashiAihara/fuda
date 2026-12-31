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

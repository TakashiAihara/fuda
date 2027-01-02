import { rewriteSchema, SUGGESTION_STATES, suggestionInputSchema } from '@fuda/core';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import type { Suggestion, SuggestionRepository, SuggestionResult } from '../repository/suggestions.ts';
import { personOnly, readSent, unreadable, unusable } from './body.ts';
import { refusalStatus } from './nodes.ts';

export type SuggestionRoutesDependencies = {
  suggestions: SuggestionRepository;
  personIdentity: string;
  changes: Changes;
};

const querySchema = z.object({
  sender: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});
const statesSchema = z.array(z.enum(SUGGESTION_STATES));

const status = { ...refusalStatus, too_many_waiting: 409, no_such_suggestion: 404, settled: 409 } as const;

const refused = (c: Context, result: Extract<SuggestionResult<unknown>, { ok: false }>) => {
  const { ok: _ok, reason, message, ...rest } = result;
  return c.json({ error: message, reason, ...rest }, status[reason]);
};

export function createSuggestionRoutes(deps: SuggestionRoutesDependencies) {
  const routes = new Hono();
  const { suggestions, personIdentity: person, changes } = deps;

  // A malformed id would reach PostgreSQL as a uuid cast and fail there as a 500.
  routes.use('/suggestions/:id/*', async (c, next) => {
    if (!z.uuid().safeParse(c.req.param('id')).success) return c.json({ error: 'not a suggestion id' }, 400);
    return next();
  });

  const told = (suggestionId: string) => changes.publish({ type: 'suggestion.changed', suggestionId });
  const settled = (suggestion: Suggestion) =>
    changes.tell(suggestion.sender, { type: 'suggestion', suggestion });

  routes.get('/suggestions', async (c) => {
    const parsed = querySchema.safeParse(c.req.query());
    if (!parsed.success) return unusable(c, 'the query is not usable', parsed.error);
    const states = statesSchema.optional().safeParse(c.req.queries('state'));
    if (!states.success) return unusable(c, 'the query is not usable', states.error);

    return c.json({ suggestions: await suggestions.list({ ...parsed.data, states: states.data }) });
  });

  routes.post('/suggestions', async (c) => {
    const request = await readSent(c, person);
    if (request === null) return unreadable(c);
    if (request.sender === person) {
      return c.json(
        { error: 'the person changes the mind map itself, and suggests nothing', reason: 'agent_only' },
        403,
      );
    }

    const input = suggestionInputSchema.safeParse(request.body);
    if (!input.success) return unusable(c, 'the suggestion is not usable', input.error);

    const result = await suggestions.suggest(input.data, request.sender);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value, 201);
  });

  routes.post('/suggestions/:id/adopt', async (c) => {
    const request = await readSent(c, person);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'adopts a suggestion');

    const over = rewriteSchema.safeParse(request.body);
    if (!over.success) return unusable(c, 'the rewritten suggestion is not usable', over.error);

    const id = c.req.param('id');
    const result = await suggestions.adopt(id, over.data);
    if (!result.ok) {
      // Why it was refused is on it now, for the screens and the agent alike.
      told(id);
      return refused(c, result);
    }
    for (const nodeId of result.value.touched) changes.publish({ type: 'node.changed', nodeId });
    told(id);
    for (const one of [result.value.suggestion, ...result.value.dropped]) settled(one);
    return c.json(result.value.suggestion);
  });

  routes.post('/suggestions/:id/reject', async (c) => {
    const request = await readSent(c, person);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'rejects a suggestion');

    const result = await suggestions.reject(c.req.param('id'));
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    settled(result.value);
    return c.json(result.value);
  });

  return routes;
}

import {
  agentNodePatchSchema,
  filedNodeSchema,
  idSchema,
  NODE_ROLES,
  nodeInputSchema,
  nodePatchSchema,
  outlineMarkdown,
  placeSchema,
  TASK_STATES,
  type TaskOperation,
} from '@fuda/core';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import type { NodeRefusal, NodeRepository, NodeResult, TaskNotAdvanced } from '../repository/nodes.ts';
import { idOf, personOnly, readSent, unreadable, unusable } from './body.ts';

export type NodeRoutesDependencies = {
  nodes: NodeRepository;
  /** Stamped as the sender on anything arriving without one — the browser. */
  personIdentity: string;
  changes: Changes;
};

export const refusalStatus: Record<NodeRefusal, 400 | 403 | 404 | 409> = {
  not_found: 404,
  no_such_parent: 404,
  not_a_sibling: 409,
  not_a_task: 409,
  not_fileable: 403,
  not_yours: 403,
  not_possible: 400,
  under_itself: 409,
  protected: 409,
  // What a task is asked to do and may not. All one status, because all of them
  // are about the task as it is now, which the answer carries.
  wrong_state: 409,
  person_only: 409,
  not_the_holder: 409,
  addressed_to_another: 409,
  just_handed: 409,
  not_this_hand: 409,
};

const refused = (c: Context, result: Extract<NodeResult<unknown>, { ok: false }>) => {
  const { ok: _ok, reason, message, ...rest } = result;
  return c.json({ error: message, reason, ...rest }, refusalStatus[reason]);
};

/** What a write naming a task it may not advance is answered with. */
export const notAdvanced = (c: Context, error: TaskNotAdvanced) =>
  c.json({ error: error.message, reason: error.reason }, error.reason === 'not_found' ? 404 : 409);

/**
 * Said on the answer when a write named a task and was stored without it,
 * because its sender no longer holds the task. Otherwise the agent would go on
 * believing it is working on something the person took over.
 */
export const unlinked = (named: string | null, stored: string | null) =>
  named !== null && stored === null ? { unlinkedTaskNodeId: named } : {};

const roleSchema = z
  .strictObject({ role: z.enum(NODE_ROLES).nullable(), leaves: z.boolean().default(false) })
  .refine((body) => !body.leaves || body.role === 'task', {
    path: ['leaves'],
    error: 'a whole subtree can only be made tasks',
  });
const moveSchema = z.strictObject({ parentId: idSchema.nullable(), place: placeSchema.default('last') });

const handSchema = z.strictObject({ handId: idSchema });
/** `as` is the runner's own, and what it reports with: nobody else has it. */
const claimSchema = handSchema.extend({ as: idSchema });
/** `error` null for a command that started. Cut rather than refused: it is better told in part. */
const handResultSchema = handSchema.extend({
  error: z
    .string()
    .trim()
    .min(1)
    .transform((error) => error.slice(0, 2000))
    .nullable(),
});

const subtreeQuerySchema = z.object({
  root: idSchema.optional(),
  depth: z.coerce.number().int().min(0).max(100).optional(),
});
const exportQuerySchema = subtreeQuerySchema.pick({ root: true });
const taskQuerySchema = z.object({
  holder: z.string().min(1).optional(),
  recipient: z.string().optional(),
  planned_from: z.iso.date().optional(),
  planned_to: z.iso.date().optional(),
  stalled: z.literal('true').optional(),
  under: idSchema.optional(),
  limit: z.coerce.number().int().min(1).max(2000).optional(),
});
const statesSchema = z.array(z.enum(TASK_STATES));

/** The operations as they are spelled in a path. */
const OPERATIONS: [path: string, operation: TaskOperation][] = [
  ['take', 'take'],
  ['take-over', 'take_over'],
  ['finish', 'finish'],
  ['release', 'release'],
  ['reopen', 'reopen'],
];

export function createNodeRoutes(deps: NodeRoutesDependencies) {
  const routes = new Hono();
  const { nodes, personIdentity: person, changes } = deps;

  // A malformed id would reach PostgreSQL as a uuid cast and fail there as a 500.
  for (const [pattern, noun] of [
    ['/nodes/:id/*', 'node'],
    ['/nodes/:id', 'node'],
    ['/tasks/:id/*', 'task'],
  ] as const) {
    routes.use(pattern, async (c, next) => {
      if (!z.uuid().safeParse(c.req.param('id')).success) return c.json({ error: `not a ${noun} id` }, 400);
      return next();
    });
  }

  const read = (c: Context) => readSent(c, person);
  const told = (nodeId: string) => changes.publish({ type: 'node.changed', nodeId });

  routes.get('/nodes', async (c) => {
    const parsed = subtreeQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return unusable(c, 'the query is not usable', parsed.error);

    const found = await nodes.subtree(parsed.data.root ?? null, parsed.data.depth);
    return found === null ? c.json({ error: 'no such node' }, 404) : c.json({ nodes: found });
  });

  routes.get('/export.md', async (c) => {
    const parsed = exportQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return unusable(c, 'the query is not usable', parsed.error);

    const found = await nodes.subtree(parsed.data.root ?? null);
    if (found === null) return c.json({ error: 'no such node' }, 404);
    return c.body(outlineMarkdown(found), 200, {
      'content-type': 'text/markdown; charset=utf-8',
      // A file to keep, and never a page on fuda's own address.
      'content-disposition': 'attachment; filename="fuda.md"',
      'x-content-type-options': 'nosniff',
    });
  });

  routes.get('/nodes/:id', async (c) => {
    const node = await nodes.read(idOf(c));
    return node === null ? c.json({ error: 'no such node' }, 404) : c.json(node);
  });

  routes.post('/nodes', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    const { sender, body } = request;

    if (sender !== person) {
      const filed = filedNodeSchema.safeParse(body);
      if (!filed.success)
        return unusable(c, 'an agent files a project or a task, and nothing else', filed.error);

      const result = await nodes.file(filed.data, sender);
      if (!result.ok) return refused(c, result);
      told(result.value.id);
      return c.json(result.value, 201);
    }

    const { place, ...rest } = body;
    const input = nodeInputSchema.safeParse(rest);
    if (!input.success) return unusable(c, 'the node is not writable', input.error);
    const where = placeSchema.default('last').safeParse(place);
    if (!where.success) return unusable(c, 'the place is not usable', where.error);

    const result = await nodes.add(input.data, where.data);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value, 201);
  });

  routes.patch('/nodes/:id', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);

    const patch = (request.sender === person ? nodePatchSchema : agentNodePatchSchema).safeParse(
      request.body,
    );
    if (!patch.success) return unusable(c, 'the change is not usable', patch.error);

    const result = await nodes.edit(idOf(c), patch.data, request.sender);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value);
  });

  routes.post('/nodes/:id/move', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'moves a node');

    const parsed = moveSchema.safeParse(request.body);
    if (!parsed.success) return unusable(c, 'the move is not usable', parsed.error);

    const result = await nodes.move(idOf(c), parsed.data.parentId, parsed.data.place);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value);
  });

  routes.delete('/nodes/:id', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'deletes a node');

    const id = idOf(c);
    const result = await nodes.remove(id);
    if (!result.ok) return refused(c, result);
    const { deleted, dropped } = result.value;
    told(id);
    for (const suggestion of dropped) changes.tell(suggestion.sender, { type: 'suggestion', suggestion });
    return c.json({ deleted });
  });

  routes.post('/nodes/:id/role', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'changes what a node is');

    const parsed = roleSchema.safeParse(request.body);
    if (!parsed.success) return unusable(c, 'the role is not usable', parsed.error);

    const id = idOf(c);
    if (parsed.data.leaves) {
      const result = await nodes.makeLeavesTasks(id);
      if (!result.ok) return refused(c, result);
      for (const leaf of result.value.made) told(leaf.id);
      return c.json(result.value);
    }

    const result = await nodes.changeRole(id, parsed.data.role);
    if (!result.ok) return refused(c, result);
    told(id);
    return c.json(result.value);
  });

  for (const [path, operation] of OPERATIONS) {
    routes.post(`/tasks/:id/${path}`, async (c) => {
      const request = await read(c);
      if (request === null) return unreadable(c);

      const result = await nodes.operate(idOf(c), operation, request.sender);
      if (!result.ok) return refused(c, result);

      const { task, nextRound, line } = result.value;
      told(task.id);
      if (nextRound !== null) told(nextRound.id);
      if (line !== null) changes.publish({ type: 'activity.written', activityId: line.id });
      return c.json({ ...task, nextRound });
    });
  }

  routes.post('/tasks/:id/hand', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'hands a task to a new session');
    // Before anything is recorded: nothing would ever come of it.
    if (changes.runners() === 0) {
      return c.json({ error: 'no hand runner is connected to start a session', reason: 'no_runner' }, 409);
    }

    const result = await nodes.hand(idOf(c));
    if (!result.ok) return refused(c, result);
    const { task, hand } = result.value;
    told(task.id);
    changes.offer(hand);
    return c.json(task);
  });

  // These two are the runner's, which writes as nobody: the id of the hand is
  // what it was offered, and nothing else is answered with it.
  routes.post('/tasks/:id/hand/claim', async (c) => {
    const parsed = claimSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return unusable(c, 'the claim is not usable', parsed.error);

    const result = await nodes.claimHand(idOf(c), parsed.data.handId, parsed.data.as);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value);
  });

  routes.post('/tasks/:id/hand/result', async (c) => {
    const parsed = handResultSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return unusable(c, 'the result is not usable', parsed.error);

    const { handId, error } = parsed.data;
    const result = await nodes.settleHand(idOf(c), handId, error);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value);
  });

  routes.get('/tasks', async (c) => {
    const parsed = taskQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return unusable(c, 'the query is not usable', parsed.error);
    const states = statesSchema.optional().safeParse(c.req.queries('state'));
    if (!states.success) return unusable(c, 'the query is not usable', states.error);

    const { holder, recipient, planned_from, planned_to, stalled, under, limit } = parsed.data;
    const tasks = await nodes.tasks({
      states: states.data,
      holder,
      // An empty value asks for the ones addressed to nobody, as it does for items.
      recipient: recipient === '' ? null : recipient,
      plannedFrom: planned_from,
      plannedTo: planned_to,
      stalled: stalled !== undefined,
      under,
      limit,
    });
    return c.json({ tasks });
  });

  return routes;
}

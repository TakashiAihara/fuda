import {
  agentNodePatchSchema,
  filedNodeSchema,
  NODE_ROLES,
  nodeInputSchema,
  nodePatchSchema,
  placeSchema,
  TASK_STATES,
  type TaskOperation,
} from '@fuda/core';
import { type Context, Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import type { NodeRefusal, NodeRepository, NodeResult, TaskNotAdvanced } from '../repository/nodes.ts';

export type NodeRoutesDependencies = {
  nodes: NodeRepository;
  /** Stamped as the sender on anything arriving without one — the browser. */
  personIdentity: string;
  changes: Changes;
};

const status: Record<NodeRefusal, 400 | 403 | 404 | 409> = {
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
};

const refused = (c: Context, result: Extract<NodeResult<unknown>, { ok: false }>) => {
  const { ok: _ok, reason, message, ...rest } = result;
  return c.json({ error: message, reason, ...rest }, status[reason]);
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

const senderSchema = z.string().trim().min(1).optional();
const roleSchema = z
  .strictObject({ role: z.enum(NODE_ROLES).nullable(), leaves: z.boolean().default(false) })
  .refine((body) => !body.leaves || body.role === 'task', {
    path: ['leaves'],
    error: 'a whole subtree can only be made tasks',
  });
const moveSchema = z.strictObject({ parentId: z.uuid().nullable(), place: placeSchema.default('last') });

const subtreeQuerySchema = z.object({
  root: z.uuid().optional(),
  depth: z.coerce.number().int().min(0).max(100).optional(),
});
const taskQuerySchema = z.object({
  holder: z.string().min(1).optional(),
  recipient: z.string().optional(),
  planned_from: z.iso.date().optional(),
  planned_to: z.iso.date().optional(),
  stalled: z.literal('true').optional(),
  under: z.uuid().optional(),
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

const unreadable = (c: Context) =>
  c.json({ error: 'the body has to be a JSON object with a usable sender' }, 400);
const unusable = (c: Context, what: string, error: z.ZodError) =>
  c.json({ error: what, problems: error.issues }, 400);
const personOnly = (c: Context, what: string) =>
  c.json({ error: `only the person ${what}`, reason: 'person_only' }, 403);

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

  /** The body apart from its sender, which is the person's when it names none. */
  const read = async (c: Context): Promise<{ sender: string; body: Record<string, unknown> } | null> => {
    const text = await c.req.text();
    let value: unknown;
    try {
      value = text === '' ? {} : JSON.parse(text);
    } catch {
      return null;
    }
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;

    const { sender, ...body } = value as Record<string, unknown>;
    const parsed = senderSchema.safeParse(sender);
    return parsed.success ? { sender: parsed.data ?? person, body } : null;
  };

  const told = (nodeId: string) => changes.publish({ type: 'node.changed', nodeId });

  routes.get('/nodes', async (c) => {
    const parsed = subtreeQuerySchema.safeParse(c.req.query());
    if (!parsed.success) return unusable(c, 'the query is not usable', parsed.error);

    const found = await nodes.subtree(parsed.data.root ?? null, parsed.data.depth);
    return found === null ? c.json({ error: 'no such node' }, 404) : c.json({ nodes: found });
  });

  routes.get('/nodes/:id', async (c) => {
    const node = await nodes.read(c.req.param('id'));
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

    const result = await nodes.edit(c.req.param('id'), patch.data, request.sender);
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

    const result = await nodes.move(c.req.param('id'), parsed.data.parentId, parsed.data.place);
    if (!result.ok) return refused(c, result);
    told(result.value.id);
    return c.json(result.value);
  });

  routes.delete('/nodes/:id', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'deletes a node');

    const id = c.req.param('id');
    const result = await nodes.remove(id);
    if (!result.ok) return refused(c, result);
    told(id);
    return c.json(result.value);
  });

  routes.post('/nodes/:id/role', async (c) => {
    const request = await read(c);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'changes what a node is');

    const parsed = roleSchema.safeParse(request.body);
    if (!parsed.success) return unusable(c, 'the role is not usable', parsed.error);

    const id = c.req.param('id');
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

      const result = await nodes.operate(c.req.param('id'), operation, request.sender);
      if (!result.ok) return refused(c, result);

      const { task, nextRound, line } = result.value;
      told(task.id);
      if (nextRound !== null) told(nextRound.id);
      if (line !== null) changes.publish({ type: 'activity.written', activityId: line.id });
      return c.json({ ...task, nextRound });
    });
  }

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

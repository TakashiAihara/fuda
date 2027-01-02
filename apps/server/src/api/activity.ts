import { idSchema } from '@fuda/core';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import {
  ACTIVITY_LINE_BREAKS,
  ACTIVITY_LINE_MAX,
  NotARequest,
  type ActivityRepository,
} from '../repository/activity.ts';
import { type NodeRepository, TaskNotAdvanced } from '../repository/nodes.ts';
import { notAdvanced, unlinked } from './nodes.ts';

export type ActivityRoutesDependencies = {
  activity: ActivityRepository;
  nodes: NodeRepository;
  /** Stamped as the sender on anything arriving without one — the browser. */
  personIdentity: string;
  changes: Changes;
};

/**
 * One line is one line: a break is refused rather than stored, because
 * everywhere it is shown — the region, a toast, a terminal — it is read as a
 * single line. The break is checked before trimming, or a leading or trailing
 * one would be trimmed away and stored.
 */
const noBreak = (value: string) => !ACTIVITY_LINE_BREAKS.some((char) => value.includes(char));

const writeSchema = z.object({
  sender: z.string().refine(noBreak, 'a line cannot contain a line break').trim().min(1).optional(),
  text: z.string().refine(noBreak, 'a line cannot contain a line break').trim().min(1).max(ACTIVITY_LINE_MAX),
  sectionId: idSchema.nullable().optional(),
  taskNodeId: idSchema.nullable().default(null),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
  taskNodeId: idSchema.optional(),
});

export function createActivityRoutes(deps: ActivityRoutesDependencies) {
  const routes = new Hono();

  routes.post('/activity', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = writeSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'the line is not writable', problems: parsed.error.issues }, 400);
    }

    const sender = parsed.data.sender ?? deps.personIdentity;

    const written = await deps.activity
      .write(
        {
          sender,
          text: parsed.data.text,
          sectionId: parsed.data.sectionId ?? null,
          taskNodeId: parsed.data.taskNodeId,
        },
        (tx, taskNodeId) => deps.nodes.advance(tx, taskNodeId, sender),
      )
      .catch((error: unknown) => {
        if (error instanceof NotARequest || error instanceof TaskNotAdvanced) return error;
        throw error;
      });

    if (written instanceof NotARequest) return c.json({ error: written.message }, 400);
    if (written instanceof TaskNotAdvanced) return notAdvanced(c, written);
    if (written === null) return c.json({ error: 'no such section' }, 404);

    deps.changes.publish({ type: 'activity.written', activityId: written.id });
    // The line moved the task on, which is what a stalled mark is read from.
    if (written.taskNodeId !== null) {
      deps.changes.publish({ type: 'node.changed', nodeId: written.taskNodeId });
    }

    return c.json({ ...written, ...unlinked(parsed.data.taskNodeId, written.taskNodeId) }, 201);
  });

  routes.get('/activity', async (c) => {
    const parsed = listQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams.entries()));

    if (!parsed.success) {
      return c.json({ error: 'the query is not usable', problems: parsed.error.issues }, 400);
    }

    const senders = c.req.queries('sender');

    const lines = await deps.activity.list({
      ...(senders === undefined ? {} : { senders }),
      ...(parsed.data.limit === undefined ? {} : { limit: parsed.data.limit }),
      ...(parsed.data.taskNodeId === undefined ? {} : { taskNodeId: parsed.data.taskNodeId }),
    });

    return c.json({ activity: lines });
  });

  return routes;
}

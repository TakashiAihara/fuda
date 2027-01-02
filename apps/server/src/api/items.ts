import { itemInputSchema } from '@fuda/core';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import type { StoredActivity } from '../repository/activity.ts';
import type { PickupRepository } from '../repository/pickup.ts';
import { OriginRefused, type ItemRepository } from '../repository/items.ts';
import type { MessageRepository } from '../repository/messages.ts';
import { type NodeRepository, TaskNotAdvanced } from '../repository/nodes.ts';
import { pulledFor } from './messages.ts';
import { notAdvanced, unlinked } from './nodes.ts';

export type ItemRoutesDependencies = {
  repository: ItemRepository;
  pickup: PickupRepository;
  messages: MessageRepository;
  nodes: NodeRepository;
  /** Stamped as the sender on anything arriving without one — the browser. */
  personIdentity: string;
  changes: Changes;
};

/**
 * The sender is required on everything written. An agent names itself; the
 * browser leaves it out and the server fills it in, because the person does
 * not type their own name.
 */
const writeSchema = itemInputSchema.omit({ sender: true }).extend({
  sender: z.string().trim().min(1).optional(),
});

const listQuerySchema = z.object({
  state: z.enum(['unanswered', 'open', 'all']).optional(),
  closed: z
    .enum(['true', 'false'])
    .optional()
    .transform((v) => v === 'true'),
  // Trimmed before it is measured, so surrounding space is not part of the term.
  search: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

/** `?attribution=repository:fuda&attribution=branch:main` */
function parseAttribution(values: string[]): Record<string, string> {
  const labels: Record<string, string> = {};

  for (const value of values) {
    const at = value.indexOf(':');
    if (at <= 0) continue;
    labels[value.slice(0, at)] = value.slice(at + 1);
  }

  return labels;
}

export function createItemRoutes(deps: ItemRoutesDependencies) {
  const routes = new Hono();

  routes.post('/items', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = writeSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'the item is not writable', problems: parsed.error.issues }, 400);
    }

    const sender = parsed.data.sender ?? deps.personIdentity;

    // The lines the claim writes land inside the write's transaction; they
    // are told to the screens only once it has committed.
    let claimLines: StoredActivity[] = [];

    const written = await deps.repository
      .write(
        { ...parsed.data, sender },
        // Writing is also picking up: whatever the writer may take lands in
        // the same transaction, so the item and its claims cannot diverge.
        // A write is an agent's break; the person writing from the screen is
        // not taking work, so their writes claim nothing.
        sender === deps.personIdentity
          ? undefined
          : async (tx) => {
              const claimed = await deps.pickup.claim(sender, { executor: tx });
              claimLines = claimed.lines;
              return claimed.sections;
            },
        (tx, taskNodeId) => deps.nodes.advance(tx, taskNodeId, sender),
      )
      .catch((error: unknown) => {
        if (error instanceof OriginRefused || error instanceof TaskNotAdvanced) return error;
        throw error;
      });

    if (written instanceof OriginRefused) return c.json({ error: written.message }, 400);
    if (written instanceof TaskNotAdvanced) return notAdvanced(c, written);

    deps.changes.publish({ type: 'item.written', itemId: written.id });

    if (written.taskNodeId !== null) {
      deps.changes.publish({ type: 'node.changed', nodeId: written.taskNodeId });
    }

    for (const line of claimLines) {
      deps.changes.publish({ type: 'activity.written', activityId: line.id });
    }

    for (const section of written.pickedUp) {
      deps.changes.publish({ type: 'section.advanced', itemId: section.itemId, sectionId: section.id });
    }

    return c.json(
      {
        ...written,
        // A write is where an agent pulls, for what it may take and for this.
        messages: sender === deps.personIdentity ? [] : await pulledFor(deps.messages, sender),
        ...unlinked(parsed.data.taskNodeId, written.taskNodeId),
      },
      201,
    );
  });

  routes.get('/items', async (c) => {
    const parsed = listQuerySchema.safeParse(Object.fromEntries(new URL(c.req.url).searchParams.entries()));

    if (!parsed.success) {
      return c.json({ error: 'the query is not usable', problems: parsed.error.issues }, 400);
    }

    const attribution = parseAttribution(c.req.queries('attribution') ?? []);
    const recipient = c.req.queries('recipient');

    const listed = await deps.repository.list({
      ...parsed.data,
      attribution,
      // Repeatable, because the person's own view is "waiting on me or on
      // nobody" and one value cannot say that. An empty value is the request
      // for unaddressed sections, which is a different question from not
      // filtering by recipient at all.
      ...(recipient === undefined
        ? {}
        : { recipients: recipient.map((value) => (value === '' ? null : value)) }),
    });

    return c.json({ items: listed });
  });

  routes.get('/items/:id', async (c) => {
    const id = c.req.param('id');

    if (!z.uuid().safeParse(id).success) {
      return c.json({ error: 'not an item id' }, 400);
    }

    const item = await deps.repository.read(id);

    if (item === null) return c.json({ error: 'no such item' }, 404);

    return c.json(item);
  });

  return routes;
}

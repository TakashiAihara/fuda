import { Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import type { Refusal } from '../repository/answering.ts';
import type { MessageRepository } from '../repository/messages.ts';
import type { PickupRepository } from '../repository/pickup.ts';
import { pulledFor } from './messages.ts';

export type PickupRoutesDependencies = {
  pickup: PickupRepository;
  messages: MessageRepository;
  /** The floor under `ifStale`: how recently the sender may have been active. */
  pickupMinIntervalMs: number;
  /** Stamped as the sender on a finish that arrives without one — the browser. */
  personIdentity: string;
  changes: Changes;
};

/**
 * Picking up is an agent's move, so the sender is required rather than
 * defaulted: a claim recorded against the wrong name is worse than a refused
 * request. `ifStale` asks for work only once the sender has been quiet long
 * enough, which is what a periodic caller wants. What the person wrote to it is
 * handed over along with the work, each time until it is answered.
 */
const pickUpSchema = z.object({
  sender: z.string().trim().min(1),
  ifStale: z.boolean().optional(),
});

const finishSenderSchema = z.object({ sender: z.string().trim().min(1).optional() });

const status: Record<Refusal['reason'], 400 | 403 | 404 | 409> = {
  not_found: 404,
  not_yours: 403,
  not_now: 409,
  not_answerable: 400,
};

export function createPickupRoutes(deps: PickupRoutesDependencies) {
  const routes = new Hono();

  routes.post('/pickup', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = pickUpSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'the pickup is not usable', problems: parsed.error.issues }, 400);
    }

    const { sender, ifStale } = parsed.data;

    // The person does not take work — the same exclusion the item write makes.
    if (sender === deps.personIdentity) {
      return c.json({ pickedUp: [], messages: [] });
    }

    const last = await deps.pickup.lastPickedUp(sender);
    // "Last picked up" is the newer of the last write and the last claim;
    // inside the interval the picker is still mid-flow.
    const fresh = last !== null && Date.now() - last.getTime() <= deps.pickupMinIntervalMs;

    if (ifStale === true && fresh) {
      return c.json({ pickedUp: [], messages: [] });
    }

    const { sections: taken, lines } = await deps.pickup.claim(sender);

    for (const line of lines) {
      deps.changes.publish({ type: 'activity.written', activityId: line.id });
    }

    for (const section of taken) {
      deps.changes.publish({ type: 'section.advanced', itemId: section.itemId, sectionId: section.id });
    }

    return c.json({ pickedUp: taken, messages: await pulledFor(deps.messages, sender) });
  });

  routes.post('/sections/:id/finish', async (c) => {
    const id = c.req.param('id');

    if (!z.uuid().safeParse(id).success) {
      return c.json({ error: 'not a section id' }, 400);
    }

    const body = await c.req.json().catch(() => null);
    const parsed = finishSenderSchema.safeParse(body ?? {});
    const sender = (parsed.success ? parsed.data.sender : undefined) ?? deps.personIdentity;

    const finished = await deps.pickup.finish(id, sender);

    if (!finished.ok) {
      return c.json({ error: finished.message, reason: finished.reason }, status[finished.reason]);
    }

    deps.changes.publish({
      type: 'section.advanced',
      itemId: finished.value.itemId,
      sectionId: finished.value.id,
    });

    return c.json(finished.value);
  });

  return routes;
}

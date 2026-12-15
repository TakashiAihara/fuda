import { Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import { NotARequest, type ActivityRepository } from '../repository/activity.ts';

export type ActivityRoutesDependencies = {
  activity: ActivityRepository;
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
const BREAK_CHARS = ['\n', '\r', '\u2028', '\u2029', '\u0085', '\u000b', '\u000c'];

const noBreak = (value: string) => !BREAK_CHARS.some((char) => value.includes(char));

const writeSchema = z.object({
  sender: z.string().refine(noBreak, 'a line cannot contain a line break').trim().min(1).optional(),
  text: z.string().refine(noBreak, 'a line cannot contain a line break').trim().min(1).max(1000),
  sectionId: z.uuid().nullable().optional(),
});

const listQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

export function createActivityRoutes(deps: ActivityRoutesDependencies) {
  const routes = new Hono();

  routes.post('/activity', async (c) => {
    const body = await c.req.json().catch(() => null);
    const parsed = writeSchema.safeParse(body);

    if (!parsed.success) {
      return c.json({ error: 'the line is not writable', problems: parsed.error.issues }, 400);
    }

    const written = await deps.activity
      .write({
        sender: parsed.data.sender ?? deps.personIdentity,
        text: parsed.data.text,
        sectionId: parsed.data.sectionId ?? null,
      })
      .catch((error: unknown) => {
        if (error instanceof NotARequest) return error;
        throw error;
      });

    if (written instanceof NotARequest) return c.json({ error: written.message }, 400);
    if (written === null) return c.json({ error: 'no such section' }, 404);

    deps.changes.publish({ type: 'activity.written', activityId: written.id });

    return c.json(written, 201);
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
    });

    return c.json({ activity: lines });
  });

  return routes;
}

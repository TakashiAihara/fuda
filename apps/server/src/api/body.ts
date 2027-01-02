import { idSchema } from '@fuda/core';
import type { Context } from 'hono';
import { z } from 'zod';

const senderSchema = z.string().trim().min(1).optional();

/** The id a path names. The routes under it have refused one that is not an id. */
export const idOf = (c: Context): string => idSchema.parse(c.req.param('id'));

export type SentBody = { sender: string; body: Record<string, unknown> };

/** The body apart from its sender, which is the person's when it names none. Null when it is not readable. */
export async function readSent(c: Context, person: string): Promise<SentBody | null> {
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
}

export const unreadable = (c: Context) =>
  c.json({ error: 'the body has to be a JSON object with a usable sender' }, 400);
export const unusable = (c: Context, what: string, error: z.ZodError) =>
  c.json({ error: what, problems: error.issues }, 400);
export const personOnly = (c: Context, what: string) =>
  c.json({ error: `only the person ${what}`, reason: 'person_only' }, 403);

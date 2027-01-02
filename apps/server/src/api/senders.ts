import { createMiddleware } from 'hono/factory';
import type { SenderRepository } from '../repository/senders.ts';
import { readSent } from './body.ts';

/**
 * Remembers who writes, whatever it is they write: everything under `/api` that
 * changes something names its sender in the body. In one place, so that a new
 * route cannot forget it.
 */
export const recordSenders = (senders: SenderRepository, person: string) =>
  createMiddleware(async (c, next) => {
    await next();

    if (c.req.method === 'GET' || !c.res.ok) return;
    // The person's alone, and its body is a whole workspace.
    if (c.req.path.startsWith('/api/import/')) return;

    const sent = await readSent(c, person);
    if (sent === null || sent.sender === person) return;

    // What was asked is done, so this does not fail it.
    await senders.wrote(sent.sender).catch((error: unknown) => {
      console.error('the sender of a write could not be recorded', error);
    });
  });

import { idSchema } from '@fuda/core';
import { Hono } from 'hono';
import { z } from 'zod';
import type { Changes } from '../events.ts';
import { NoOriginNode } from '../repository/items.ts';
import type { Message, MessageRepository } from '../repository/messages.ts';
import type { SenderRepository } from '../repository/senders.ts';
import { personOnly, readSent, unreadable, unusable } from './body.ts';

export type MessageRoutesDependencies = {
  messages: MessageRepository;
  senders: SenderRepository;
  personIdentity: string;
  changes: Changes;
};

const messageSchema = z.strictObject({
  nodeId: idSchema,
  recipient: z.string().trim().min(1),
  text: z.string().trim().min(1),
});

/**
 * What a pull hands over beside the work it took. That work is taken by now, and
 * an answer that failed would say it was not: these come again at the next pull.
 */
export const pulledFor = (messages: MessageRepository, sender: string): Promise<Message[]> =>
  messages.waitingFor(sender).catch((error: unknown) => {
    console.error('the messages for a sender could not be read', error);
    return [];
  });

export function createMessageRoutes(deps: MessageRoutesDependencies) {
  const routes = new Hono();
  const { messages, senders, personIdentity: person, changes } = deps;

  /** Who can be written to: whoever listens now, then whoever wrote lately and reads it when it next asks. */
  const recipients = async () => {
    const listening = new Set(changes.hearing().filter((sender) => sender !== person));
    const recent = await senders.recent();
    const wrote = new Map(recent.map(({ sender, lastWrittenAt }) => [sender, lastWrittenAt]));
    return [
      ...[...listening].toSorted().map((sender) => ({
        sender,
        listening: true,
        lastWrittenAt: wrote.get(sender) ?? null,
      })),
      ...recent
        .filter(({ sender }) => !listening.has(sender))
        .map(({ sender, lastWrittenAt }) => ({ sender, listening: false, lastWrittenAt })),
    ];
  };

  routes.get('/senders', async (c) => c.json({ senders: await recipients() }));

  routes.post('/messages', async (c) => {
    const request = await readSent(c, person);
    if (request === null) return unreadable(c);
    if (request.sender !== person) return personOnly(c, 'writes a message from the mind map');

    const input = messageSchema.safeParse(request.body);
    if (!input.success) return unusable(c, 'the message is not usable', input.error);

    const { recipient } = input.data;
    // A message to a name nobody goes by would wait forever and look sent.
    if (!(await recipients()).some(({ sender }) => sender === recipient)) {
      return c.json(
        { error: `${recipient} is not listening and has not written lately`, reason: 'no_such_recipient' },
        409,
      );
    }

    const item = await messages.write(input.data).catch((error: unknown) => {
      if (error instanceof NoOriginNode) return error;
      throw error;
    });
    if (item instanceof NoOriginNode) return c.json({ error: item.message, reason: 'not_found' }, 404);

    changes.publish({ type: 'item.written', itemId: item.id });

    // It is stored and will be read either way, so failing here fails nothing.
    try {
      const [section] = item.sections;
      const message = section === undefined ? null : await messages.ofSection(section.id);
      if (message !== null) changes.tell(recipient, { type: 'message', message });
    } catch (error) {
      console.error('a message could not be pushed to whoever it is for', error);
    }

    return c.json(item, 201);
  });

  return routes;
}

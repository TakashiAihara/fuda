import { asked } from './api.ts';
import type { MapNode } from './nodes.ts';

/** What the person wrote to an agent from a node, with what came back. */
export type Message = {
  itemId: string;
  sectionId: string;
  text: string;
  recipient: string | null;
  state: string | null;
  reply: { text?: string } | null;
  createdAt: string;
  closedAt: string | null;
};

/** Somebody who can be written to. */
export type Recipient = { sender: string; listening: boolean; lastWrittenAt: string | null };

export const listRecipients = async (): Promise<Recipient[]> =>
  (await asked<{ senders: Recipient[] }>('/api/senders')).senders;

export const writeMessage = (message: { nodeId: string; recipient: string; text: string }) =>
  asked<{ id: string }>('/api/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(message),
  });

/**
 * Who a message from a node most likely goes to: whoever holds it, whoever
 * filed it, or the only one listening. Nobody when it is not clear, so that it
 * is chosen rather than sent to the wrong session.
 */
export function likelyRecipient(
  node: Pick<MapNode, 'heldBy' | 'addedBy'>,
  recipients: readonly Recipient[],
): string {
  const listening = recipients.filter((one) => one.listening);
  const likely = [node.heldBy, node.addedBy].find((name) => recipients.some(({ sender }) => sender === name));
  return likely ?? (listening.length === 1 ? listening[0]?.sender : undefined) ?? '';
}

/** How a message stands, where its reply does not say so. */
export function standing({ state, closedAt }: Pick<Message, 'state' | 'closedAt'>): string | null {
  if (state === 'answered') return null;
  if (closedAt !== null) return 'taken back';
  return state === 'deferred' ? 'put off for now' : 'waiting for a reply';
}

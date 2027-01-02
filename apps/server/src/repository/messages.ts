import { asSummary } from '@fuda/core';
import { and, asc, eq, isNull } from 'drizzle-orm';
import type { Database } from '../db/client.ts';
import { items, nodes, sections } from '../db/schema.ts';
import type { ItemRepository, ItemWithSections } from './items.ts';

/** What the person wrote to a sender, as that sender is told of it. Answered with a reply to `sectionId`. */
export type Message = {
  itemId: string;
  sectionId: string;
  text: string;
  /** The node it was written from, until that is deleted. */
  node: { id: string; text: string } | null;
  writtenAt: Date;
};

const selected = (db: Database['db']) =>
  db
    .select({
      itemId: items.id,
      sectionId: sections.id,
      body: sections.body,
      nodeId: nodes.id,
      nodeText: nodes.text,
      writtenAt: items.createdAt,
    })
    .from(sections)
    .innerJoin(items, eq(items.id, sections.itemId))
    .leftJoin(nodes, eq(nodes.id, items.originNodeId));

const asMessage = ({
  body,
  nodeId,
  nodeText,
  ...rest
}: Awaited<ReturnType<typeof selected>>[number]): Message => ({
  ...rest,
  text: body.text,
  node: nodeId === null || nodeText === null ? null : { id: nodeId, text: nodeText },
});

export function createMessageRepository(
  database: Database,
  options: { items: ItemRepository; personIdentity: string },
) {
  const { db } = database;
  const { personIdentity: person } = options;

  const messages = () => selected(db);

  return {
    /** An item like any other, so the list, search and answering need to know nothing about messages. */
    async write(input: { nodeId: string; recipient: string; text: string }): Promise<ItemWithSections> {
      const [line = ''] = input.text.trim().split('\n');
      const { pickedUp: _none, ...item } = await options.items.write({
        summary: asSummary(line.trim()),
        sender: person,
        attribution: {},
        originItemId: null,
        originSectionId: null,
        taskNodeId: null,
        originNodeId: input.nodeId,
        sections: [
          {
            kind: 'question',
            replyForm: 'free_text',
            recipient: input.recipient,
            body: { text: input.text.trim() },
          },
        ],
      });
      return item;
    },

    async ofSection(sectionId: string): Promise<Message | null> {
      const [row] = await messages().where(eq(sections.id, sectionId));
      return row === undefined ? null : asMessage(row);
    },

    /**
     * What the person asked `sender` and it has not answered, oldest first.
     *
     * Found by who wrote it and not by the node it came from: deleting that
     * node must not take the message away from whoever it was for. Only what is
     * answered in words, since that is the reply it is told to give.
     */
    async waitingFor(sender: string): Promise<Message[]> {
      const rows = await messages()
        .where(
          and(
            eq(sections.recipient, sender),
            eq(sections.state, 'unanswered'),
            eq(sections.kind, 'question'),
            eq(sections.replyForm, 'free_text'),
            eq(items.sender, person),
            isNull(items.closedAt),
          ),
        )
        .orderBy(asc(items.createdAt), asc(items.id), asc(sections.position));
      return rows.map(asMessage);
    },
  };
}

export type MessageRepository = ReturnType<typeof createMessageRepository>;

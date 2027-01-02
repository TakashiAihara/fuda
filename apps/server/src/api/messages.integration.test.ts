import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { type Changes, createChanges, type Sent } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository } from '../repository/imports.ts';
import { createItemRepository, type ItemWithSections } from '../repository/items.ts';
import { createMessageRepository, type Message } from '../repository/messages.ts';
import { createNodeRepository, type Node, type NodeDetail } from '../repository/nodes.ts';
import { createNotificationRepository } from '../repository/notifications.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const AGENT = 'session:a';
const OTHER = 'session:b';
const UNKNOWN = '019ff5f5-a041-7cae-b500-fd404389868b';
const MONTH_MS = 2_592_000_000;

type Answer<T> = { status: number; body: T & { error: string; reason?: string } };
type Pulled = { pickedUp: unknown[]; messages: Message[] };
type Recipient = { sender: string; listening: boolean; lastWrittenAt: string | null };

/** What the person writes to a session from the mind map, and how it gets there, through the HTTP entry point. */
describe.skipIf(!url)('messages over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let changes: Changes;

  const send = async <T>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await app.request(`/api${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Answer<T>['body'] };
  };
  const addNode = async (text = 'an idea') => (await send<Node>('POST', '/nodes', { text })).body;
  /** Anything at all from a sender, so that it can be written to. */
  const appear = (sender = AGENT) => send('POST', '/activity', { sender, text: 'here' });
  const write = (message: Record<string, unknown>) =>
    send<ItemWithSections>('POST', '/messages', { recipient: AGENT, text: 'why this?', ...message });
  const pull = async (sender = AGENT, more = {}) =>
    (await send<Pulled>('POST', '/pickup', { sender, ...more })).body;
  const senders = async () => (await send<{ senders: Recipient[] }>('GET', '/senders')).body.senders;
  const textsFor = async (sender = AGENT) => (await pull(sender)).messages.map(({ text }) => text);
  const age = (sender: string, ms: number) =>
    database.db.execute(
      sql`update senders set last_written_at = now() - ${`${ms} milliseconds`}::interval where sender = ${sender}`,
    );

  beforeAll(async () => {
    database = createDatabase(url as string);
    await runMigrations(database);
    const settings = { personIdentity: 'person', timeZone: 'UTC' };
    const nodes = createNodeRepository(database, {
      ...settings,
      taskStallAfterMs: 259_200_000,
      handTimeoutMs: 120_000,
    });
    const repository = createItemRepository(database);
    changes = createChanges();
    app = createApp({
      access: accessFor(),
      probeDatabase: database.probe,
      repository,
      answering: createAnsweringRepository(database),
      activity: createActivityRepository(database),
      pickup: createPickupRepository(database, { staleAfterMs: 1_800_000 }),
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
      imports: createImportRepository(database, settings),
      messages: createMessageRepository(database, { items: repository, personIdentity: 'person' }),
      senders: createSenderRepository(database, { ...settings, activityRetentionMs: MONTH_MS }),
      pickupMinIntervalMs: 1_800_000,
      changes,
      personIdentity: 'person',
    });
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  describe('writing one', () => {
    it('stores an item with one free text question for that sender, and the node it is from', async () => {
      await appear();
      const node = await addNode();

      const { status, body } = await write({ nodeId: node.id, text: '  why this?\nit looks done  ' });

      expect(status).toBe(201);
      expect(body).toMatchObject({
        summary: 'why this?',
        sender: 'person',
        originNodeId: node.id,
        taskNodeId: null,
        sections: [
          {
            kind: 'question',
            replyForm: 'free_text',
            recipient: AGENT,
            state: 'unanswered',
            body: { text: 'why this?\nit looks done' },
          },
        ],
      });
    });

    it('cuts a long first line to what a summary holds, and keeps the text', async () => {
      await appear();
      const node = await addNode();
      const text = 'x'.repeat(500);

      const { body } = await write({ nodeId: node.id, text });

      expect(body.summary).toHaveLength(200);
      expect(body.sections[0]?.body.text).toBe(text);
    });

    it('is the person’s to do', async () => {
      await appear();
      const node = await addNode();

      const { status, body } = await write({ nodeId: node.id, sender: OTHER });

      expect([status, body.reason]).toEqual([403, 'person_only']);
    });

    it('is refused to a name nobody goes by, and to the person', async () => {
      const node = await addNode();

      for (const recipient of ['nobody', 'person']) {
        const { status, body } = await write({ nodeId: node.id, recipient });
        expect([status, body.reason]).toEqual([409, 'no_such_recipient']);
      }
    });

    it('is refused from a node that is not there, and stores nothing', async () => {
      await appear();

      const { status, body } = await write({ nodeId: UNKNOWN });

      expect([status, body.reason]).toEqual([404, 'not_found']);
      expect((await pull()).messages).toEqual([]);
    });

    it.each([{}, { nodeId: 'x' }, { text: '  ' }, { recipient: '' }, { more: 1 }])(
      'is refused as %j',
      async (wrong) => {
        await appear();
        const node = Object.keys(wrong).length === 0 ? {} : { nodeId: (await addNode()).id };
        expect((await write({ ...node, ...wrong })).status).toBe(400);
      },
    );
  });

  describe('reaching the sender', () => {
    it('is pushed to whoever listens, with the node’s text', async () => {
      const heard: Sent[] = [];
      const { stop } = changes.hear(AGENT, (sent) => heard.push(sent));
      const node = await addNode('a plan');

      const { status, body } = await write({ nodeId: node.id });
      stop();

      expect(status).toBe(201);
      expect(heard.map(({ word }) => word)).toMatchObject([
        {
          type: 'message',
          message: {
            itemId: body.id,
            sectionId: body.sections[0]?.id,
            text: 'why this?',
            node: { id: node.id, text: 'a plan' },
          },
        },
      ]);
    });

    it('comes with every pull until it is answered, oldest first', async () => {
      await appear();
      const node = await addNode();
      await write({ nodeId: node.id, text: 'first' });
      await write({ nodeId: node.id, text: 'second' });

      expect(await textsFor()).toEqual(['first', 'second']);
      const [message] = (await pull()).messages;
      const reply = { sender: AGENT, reply: { text: 'because' } };
      expect((await send('POST', `/sections/${message?.sectionId}/reply`, reply)).status).toBe(200);

      expect(await textsFor()).toEqual(['second']);
    });

    it('comes with what the sender writes, which is where it pulls as well', async () => {
      await appear();
      await write({ nodeId: (await addNode()).id });

      const { body } = await send<Pulled>('POST', '/items', {
        sender: AGENT,
        summary: 'a report',
        sections: [{ kind: 'notice', body: { text: 'done' } }],
      });

      expect(body.messages.map(({ text }) => text)).toEqual(['why this?']);
    });

    it('waits, as requests do, while the sender was active too recently and asks only if stale', async () => {
      await appear();
      await write({ nodeId: (await addNode()).id });
      expect((await pull(AGENT, { ifStale: true })).messages).toHaveLength(1);

      await send('POST', '/items', {
        sender: AGENT,
        summary: 'a report',
        sections: [{ kind: 'notice', body: { text: 'done' } }],
      });

      expect((await pull(AGENT, { ifStale: true })).messages).toEqual([]);
    });

    it('is nobody else’s to read at a pull, or to answer', async () => {
      await appear();
      const { body } = await write({ nodeId: (await addNode()).id });

      expect(await textsFor(OTHER)).toEqual([]);
      const reply = { sender: OTHER, reply: { text: 'mine' } };
      expect((await send('POST', `/sections/${body.sections[0]?.id}/reply`, reply)).status).toBe(403);
    });

    it('is only what is answered in words, as the sender is told to', async () => {
      const asked = await send('POST', '/items', {
        summary: 'which way',
        sections: [
          { kind: 'question', replyForm: 'approval', recipient: AGENT, body: { text: 'this way?' } },
        ],
      });

      expect(asked.status).toBe(201);
      expect(await textsFor()).toEqual([]);
    });

    it('is gone once the person takes it back', async () => {
      await appear();
      const { body } = await write({ nodeId: (await addNode()).id });

      await send('POST', `/items/${body.id}/close`, {});

      expect(await textsFor()).toEqual([]);
    });

    it('still arrives when its node was deleted', async () => {
      await appear();
      const node = await addNode();
      await write({ nodeId: node.id });
      expect((await send('DELETE', `/nodes/${node.id}`)).status).toBe(200);

      expect((await pull()).messages).toMatchObject([{ text: 'why this?', node: null }]);
    });
  });

  it('is read on its node, with what came back', async () => {
    await appear();
    const node = await addNode();
    const { body: first } = await write({ nodeId: node.id, text: 'first' });
    await write({ nodeId: node.id, text: 'second' });
    await send('POST', `/sections/${first.sections[0]?.id}/reply`, {
      sender: AGENT,
      reply: { text: 'because' },
    });

    const { messages } = (await send<NodeDetail>('GET', `/nodes/${node.id}`)).body;

    expect(messages).toMatchObject([
      { itemId: first.id, text: 'first', recipient: AGENT, state: 'answered', reply: { text: 'because' } },
      { text: 'second', state: 'unanswered', reply: null, closedAt: null },
    ]);
  });

  describe('who can be written to', () => {
    it('is whoever listens, then whoever wrote lately, and never the person', async () => {
      await appear(OTHER);
      await appear(AGENT);
      await send('POST', '/activity', { text: 'the person' });
      await age(OTHER, 5000);
      const quiet = changes.hear('session:quiet', () => {});
      const both = changes.hear(OTHER, () => {});

      const listed = await senders();
      quiet.stop();
      both.stop();

      expect(listed).toEqual([
        { sender: OTHER, listening: true, lastWrittenAt: expect.any(String) },
        { sender: 'session:quiet', listening: true, lastWrittenAt: null },
        { sender: AGENT, listening: false, lastWrittenAt: expect.any(String) },
      ]);
      expect((await senders()).map(({ sender }) => sender)).toEqual([AGENT, OTHER]);
    });

    it('counts any write that went through, and none that was refused', async () => {
      await send('POST', '/nodes', { sender: 'files', role: 'project', text: 'a project' });
      await pull('pulls');
      await send('POST', '/activity', { sender: 'refused', text: '' });

      expect((await senders()).map(({ sender }) => sender).toSorted()).toEqual(['files', 'pulls']);
    });

    it('leaves out who only came over in an import, until it writes here itself', async () => {
      await database.db.execute(
        sql`insert into senders (sender, via, last_written_at) values (${AGENT}, 'import', now())`,
      );
      expect(await senders()).toEqual([]);

      await appear();

      expect(await senders()).toMatchObject([{ sender: AGENT }]);
    });

    it('moves the time of the last write at most once a minute', async () => {
      await appear();
      await age(AGENT, 30_000);
      const [before] = await senders();
      await appear();
      expect(await senders()).toEqual([before]);

      await age(AGENT, 90_000);
      const [old] = await senders();
      await appear();
      expect(await senders()).not.toEqual([old]);
    });

    it('ends when the window activity is kept for does, and the sweep removes it', async () => {
      await appear(AGENT);
      await appear(OTHER);
      await age(AGENT, MONTH_MS + 60_000);

      expect((await senders()).map(({ sender }) => sender)).toEqual([OTHER]);

      const sweep = createNotificationRepository(database, {
        personIdentity: 'person',
        reminderAfterMs: 1,
        activityRetentionMs: MONTH_MS,
      });
      await sweep.sweepActivity(new Date());
      const rows = await database.db.execute(sql`select sender from senders`);
      expect([...rows].map((row) => row['sender'])).toEqual([OTHER]);
    });
  });
});

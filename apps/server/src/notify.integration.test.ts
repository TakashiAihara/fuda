import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from './app.ts';
import { createDatabase, type Database } from './db/client.ts';
import { assertDisposable } from './db/disposable.ts';
import { emptyDatabase } from './db/empty.ts';
import { runMigrations } from './db/migrate.ts';
import { createChanges } from './events.ts';
import { notifyOnce, type NotificationTarget } from './notify.ts';
import { createNoneTarget, createWebhookTarget } from './notify-targets.ts';
import { createActivityRepository } from './repository/activity.ts';
import { createAnsweringRepository } from './repository/answering.ts';
import { createImportRepository } from './repository/imports.ts';
import { createItemRepository } from './repository/items.ts';
import { createMessageRepository } from './repository/messages.ts';
import { createNodeRepository } from './repository/nodes.ts';
import { createNotificationRepository } from './repository/notifications.ts';
import { createPickupRepository } from './repository/pickup.ts';
import { createSenderRepository } from './repository/senders.ts';
import { createSuggestionRepository } from './repository/suggestions.ts';
import { type FakeServer, listen, refusedUrl } from './test-support/http-server.ts';
import { accessFor } from './test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const PERSON = 'person';
const AGENT = 'session:agent-a';
const BASE = 'https://fuda.example.internal';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const REMINDER_AFTER = 4 * HOUR;
const RETENTION = 30 * DAY;

const at = (ms: number) => new Date(ms).toISOString();

type Written = { id: string; sections: { id: string; itemId: string }[] };

const question = (text: string, over: Record<string, unknown> = {}) => ({
  kind: 'question',
  replyForm: 'free_text',
  body: { text },
  ...over,
});

describe.skipIf(!url)('notifications against PostgreSQL', () => {
  // A minute ahead of the moment the test starts, so every section the test
  // writes already exists as of `T0` however a finder reads its time.
  let T0 = 0;
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let notifications: ReturnType<typeof createNotificationRepository>;

  const post = (path: string, body?: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });

  /** An item written by the agent, as the CLI would. Returns the section ids in position order. */
  const write = async (summary: string, sections: unknown[], createdAt?: number) => {
    const response = await post('/api/items', { summary, sender: AGENT, sections });

    expect(response.status).toBe(201);

    const item = (await response.json()) as Written;

    if (createdAt !== undefined) {
      await database.sql`update items set created_at = ${at(createdAt)}::timestamptz where id = ${item.id}`;
    }

    return { itemId: item.id, ids: item.sections.map((section) => section.id) };
  };

  /** One question for the person, written `age` before T0 unless it is a fresh one. */
  const ask = async (summary: string, over: Record<string, unknown> = {}, createdAt?: number) => {
    const item = await write(summary, [question(summary, over)], createdAt);

    return { itemId: item.itemId, id: item.ids[0] as string };
  };

  const stampOf = async (sectionId: string, column: 'notified_at' | 'reminded_at') => {
    // Epoch milliseconds, not the column itself: the raw client shares its
    // parsers with drizzle, which reads timestamps as strings.
    const rows = await database.sql<{ ms: string | null }[]>`
      select (extract(epoch from ${database.sql(column)}) * 1000)::bigint::text as ms
      from sections where id = ${sectionId}`;
    const ms = rows[0]?.ms ?? null;

    return ms === null ? null : new Date(Number(ms));
  };

  const newIds = async (now = new Date(T0)) =>
    (await notifications.findNew(now)).map((section) => section.id);
  const reminderIds = async (now = new Date(T0)) =>
    (await notifications.findReminders(now)).map((section) => section.id);

  beforeAll(async () => {
    database = createDatabase(url as string);
    await runMigrations(database);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);

    T0 = Date.now() + 60_000;

    const nodes = createNodeRepository(database, {
      personIdentity: 'person',
      taskStallAfterMs: 259_200_000,
      handTimeoutMs: 120_000,
      timeZone: 'UTC',
    });
    app = createApp({
      access: accessFor(),
      probeDatabase: database.probe,
      repository: createItemRepository(database),
      answering: createAnsweringRepository(database),
      activity: createActivityRepository(database),
      pickup: createPickupRepository(database, { staleAfterMs: 30 * 60_000 }),
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
      changes: createChanges(),
      personIdentity: PERSON,
      imports: createImportRepository(database, { personIdentity: 'person', timeZone: 'UTC' }),
      messages: createMessageRepository(database, {
        items: createItemRepository(database),
        personIdentity: 'person',
      }),
      senders: createSenderRepository(database, {
        personIdentity: 'person',
        activityRetentionMs: 2_592_000_000,
      }),
      pickupMinIntervalMs: 60 * 60_000,
    });

    notifications = createNotificationRepository(database, {
      personIdentity: PERSON,
      reminderAfterMs: REMINDER_AFTER,
      activityRetentionMs: RETENTION,
    });
  });

  describe('findNew', () => {
    it('finds an unanswered question for the person, for anyone, and not one for an agent', async () => {
      const anyone = await ask('for anyone');
      const person = await ask('for the person', { recipient: PERSON });
      await ask('for an agent', { recipient: AGENT });
      await ask('for another agent', { recipient: 'session:agent-b' });

      expect((await newIds()).toSorted()).toEqual([anyone.id, person.id].toSorted());
    });

    it('does not find what is already stamped', async () => {
      const stamped = await ask('already told');
      const other = await ask('not yet told');

      await database.sql`update sections set notified_at = ${at(T0)}::timestamptz where id = ${stamped.id}`;

      expect(await newIds()).toEqual([other.id]);
    });

    it('does not find a deferred section, nor a section that was answered', async () => {
      const deferred = await ask('postponed');
      const answered = await ask('settled');
      const waiting = await ask('waiting');

      expect((await post(`/api/sections/${deferred.id}/defer`, { sender: PERSON })).status).toBe(200);
      await database.sql`update sections set state = 'answered', settled_at = now() where id = ${answered.id}`;

      expect(await newIds()).toEqual([waiting.id]);
    });

    it('finds a section again once it is resumed from deferred, if it was never told', async () => {
      const section = await ask('postponed then back');

      await post(`/api/sections/${section.id}/defer`, { sender: PERSON });
      expect(await newIds()).toEqual([]);

      await post(`/api/sections/${section.id}/resume`, { sender: PERSON });
      expect(await newIds()).toEqual([section.id]);
    });

    it('does not find reply-free sections, nor a pickup request, however fresh', async () => {
      await write('only things nobody answers', [
        { kind: 'report', body: { text: 'done a thing' } },
        { kind: 'notice', body: { text: 'heads up' } },
        { kind: 'request', replyForm: 'pickup', body: { text: 'please take this' } },
      ]);
      const waiting = await ask('a real question');

      expect(await newIds()).toEqual([waiting.id]);
    });

    it('does not find a section in a closed item, nor one in an item that is closed with others open', async () => {
      const closed = await ask('closed before it was told');
      const open = await ask('open');

      expect((await post(`/api/items/${closed.itemId}/close`, { sender: PERSON })).status).toBe(200);

      expect(await newIds()).toEqual([open.id]);
    });

    it('finds every unanswered section of an item, one row each', async () => {
      const item = await write('two questions', [question('first'), question('second')]);

      expect((await newIds()).toSorted()).toEqual(item.ids.toSorted());
    });

    it('returns the item summary with each section, in the order the items were written, then by position', async () => {
      // Inserted X, Y, Z; written Z, X, Y — so neither insertion order nor id order is the answer.
      const x = await write('item x', [question('x1'), question('x2')], T0 - 2 * HOUR);
      const y = await write('item y', [question('y1')], T0 - HOUR);
      const z = await write('item z', [question('z1')], T0 - 3 * HOUR);

      const found = await notifications.findNew(new Date(T0));

      expect(found.map((section) => section.id)).toEqual([...z.ids, ...x.ids, ...y.ids]);
      expect(found.map((section) => section.summary)).toEqual(['item z', 'item x', 'item x', 'item y']);
      expect(found.map((section) => section.itemId)).toEqual([z.itemId, x.itemId, x.itemId, y.itemId]);
    });
  });

  describe('findReminders', () => {
    const old = () => T0 - REMINDER_AFTER - 1;

    it('waits for the threshold: exactly at it is not yet, a millisecond past it is due', async () => {
      const exactly = await ask('exactly at the threshold', {}, T0 - REMINDER_AFTER);
      const past = await ask('a millisecond past', {}, old());
      await ask('a millisecond short', {}, T0 - REMINDER_AFTER + 1);

      expect(await reminderIds()).toEqual([past.id]);
      expect(await reminderIds()).not.toContain(exactly.id);
    });

    it('measures from the time the item was written, using the time it is given', async () => {
      const section = await ask('measured', {}, T0 - REMINDER_AFTER);

      expect(await reminderIds(new Date(T0))).toEqual([]);
      expect(await reminderIds(new Date(T0 + 1))).toEqual([section.id]);
    });

    it('is at most one per section, ever', async () => {
      const reminded = await ask('already reminded', {}, old());
      const due = await ask('not yet reminded', {}, old());

      await database.sql`update sections set reminded_at = ${at(T0)}::timestamptz where id = ${reminded.id}`;

      expect(await reminderIds()).toEqual([due.id]);

      await notifications.stampReminded([due.id], new Date(T0));

      expect(await reminderIds(new Date(T0 + 365 * DAY))).toEqual([]);
    });

    it('does not remind a deferred section, but does after it is resumed', async () => {
      const section = await ask('postponed', {}, old());

      await post(`/api/sections/${section.id}/defer`, { sender: PERSON });
      expect(await reminderIds()).toEqual([]);

      await post(`/api/sections/${section.id}/resume`, { sender: PERSON });
      expect(await reminderIds()).toEqual([section.id]);
    });

    it('does not remind an answered section', async () => {
      const answered = await ask('settled', {}, old());
      const waiting = await ask('waiting', {}, old());

      await database.sql`update sections set state = 'answered', settled_at = now() where id = ${answered.id}`;

      expect(await reminderIds()).toEqual([waiting.id]);
    });

    it('reminds what is addressed to the person or to nobody, not what is addressed to an agent', async () => {
      const anyone = await ask('for anyone', {}, old());
      const person = await ask('for the person', { recipient: PERSON }, old());
      await ask('for an agent', { recipient: AGENT }, old());

      expect((await reminderIds()).toSorted()).toEqual([anyone.id, person.id].toSorted());
    });

    it('does not remind reply-free sections or a pickup request, however old', async () => {
      await write(
        'old but nothing owed',
        [
          { kind: 'report', body: { text: 'done a thing' } },
          { kind: 'notice', body: { text: 'heads up' } },
          { kind: 'request', replyForm: 'pickup', body: { text: 'please take this' } },
        ],
        old(),
      );
      const waiting = await ask('a real question', {}, old());

      expect(await reminderIds()).toEqual([waiting.id]);
    });

    it('does not remind a section in a closed item', async () => {
      const closed = await ask('closed', {}, old());
      const open = await ask('open', {}, old());

      await post(`/api/items/${closed.itemId}/close`, { sender: PERSON });

      expect(await reminderIds()).toEqual([open.id]);
    });

    it('returns the item summary, in the order the items were written', async () => {
      const x = await ask('item x', {}, T0 - 6 * HOUR);
      const y = await ask('item y', {}, T0 - 5 * HOUR);
      const z = await ask('item z', {}, T0 - 9 * HOUR);

      const found = await notifications.findReminders(new Date(T0));

      expect(found.map((section) => section.id)).toEqual([z.id, x.id, y.id]);
      expect(found.map((section) => section.summary)).toEqual(['item z', 'item x', 'item y']);
    });
  });

  describe('the order the finders return', () => {
    const finders = [
      ['findNew', (now: Date) => notifications.findNew(now)],
      ['findReminders', (now: Date) => notifications.findReminders(now)],
    ] as const;

    it.each(finders)('%s breaks a tie on the written time by item id', async (_name, find) => {
      const written = [];

      for (const n of [0, 1, 2]) written.push(await write(`item ${n}`, [question(`q${n}`)]));

      const byId = written.toSorted((x, y) => (x.itemId < y.itemId ? -1 : 1));
      const [first, middle, last] = byId as [(typeof byId)[0], (typeof byId)[0], (typeof byId)[0]];

      // Rewritten middle, last, first: the rows now sit in neither id order nor
      // the order they were written.
      for (const item of [middle, last, first]) {
        await database.sql`update items set created_at = ${at(T0 - 6 * HOUR)}::timestamptz where id = ${item.itemId}`;
        await database.sql`update sections set position = position where item_id = ${item.itemId}`;
      }

      expect((await find(new Date(T0))).map((section) => section.id)).toEqual([
        ...first.ids,
        ...middle.ids,
        ...last.ids,
      ]);
    });

    it.each(finders)('%s orders the sections of an item by position, not by id', async (_name, find) => {
      const item = await write(
        'three questions',
        [question('s1'), question('s2'), question('s3')],
        T0 - 6 * HOUR,
      );
      const [p, q, r] = item.ids.toSorted() as [string, string, string];

      await database.sql`update sections set position = position + 10 where item_id = ${item.itemId}`;
      await database.sql`update sections set position = 2 where id = ${p}`;
      await database.sql`update sections set position = 1 where id = ${r}`;
      await database.sql`update sections set position = 0 where id = ${q}`;

      expect((await find(new Date(T0))).map((section) => section.id)).toEqual([q, r, p]);
    });
  });

  describe('a repository built with its own reminder threshold', () => {
    it('measures its boundary from that threshold, not from the usual one', async () => {
      const short = createNotificationRepository(database, {
        personIdentity: PERSON,
        reminderAfterMs: 90 * 60_000,
        activityRetentionMs: RETENTION,
      });
      const exactly = await ask('exactly at ninety minutes', {}, T0 - 90 * 60_000);
      const past = await ask('a millisecond past ninety minutes', {}, T0 - 90 * 60_000 - 1);
      const twoHours = await ask('two hours', {}, T0 - 2 * HOUR);

      const ids = (await short.findReminders(new Date(T0))).map((section) => section.id);

      expect(ids.toSorted()).toEqual([past.id, twoHours.id].toSorted());
      expect(ids).not.toContain(exactly.id);
      expect(await reminderIds()).toEqual([]);
    });
  });

  describe('stamping', () => {
    it('stamps exactly the sections it is given, at the time it is given, and only that column', async () => {
      const a = await ask('a');
      const b = await ask('b');
      const c = await ask('c');

      await notifications.stampNotified([a.id, c.id], new Date(T0));

      expect((await stampOf(a.id, 'notified_at'))?.getTime()).toBe(T0);
      expect(await stampOf(b.id, 'notified_at')).toBeNull();
      expect((await stampOf(c.id, 'notified_at'))?.getTime()).toBe(T0);
      expect(await stampOf(a.id, 'reminded_at')).toBeNull();
      expect(await newIds()).toEqual([b.id]);
    });

    it('stamps exactly the reminders it is given and leaves the other sections waiting', async () => {
      const a = await ask('a', {}, T0 - 5 * HOUR);
      const b = await ask('b', {}, T0 - 5 * HOUR);
      const c = await ask('c', {}, T0 - 5 * HOUR);

      await notifications.stampReminded([a.id, c.id], new Date(T0));

      expect((await stampOf(a.id, 'reminded_at'))?.getTime()).toBe(T0);
      expect(await stampOf(b.id, 'reminded_at')).toBeNull();
      expect((await stampOf(c.id, 'reminded_at'))?.getTime()).toBe(T0);
      expect(await reminderIds()).toEqual([b.id]);
    });

    it('stamps reminders in the other column', async () => {
      const a = await ask('a', {}, T0 - 5 * HOUR);

      await notifications.stampReminded([a.id], new Date(T0));

      expect((await stampOf(a.id, 'reminded_at'))?.getTime()).toBe(T0);
      expect(await stampOf(a.id, 'notified_at')).toBeNull();
    });

    it('keeps the first notified stamp when the same section is stamped again later', async () => {
      const a = await ask('a');
      const b = await ask('b');

      await notifications.stampNotified([a.id], new Date(T0));
      await notifications.stampNotified([a.id, b.id], new Date(T0 + HOUR));

      expect((await stampOf(a.id, 'notified_at'))?.getTime()).toBe(T0);
      expect((await stampOf(b.id, 'notified_at'))?.getTime()).toBe(T0 + HOUR);
    });

    it('keeps the first reminded stamp when the same section is stamped again later', async () => {
      const a = await ask('a');
      const b = await ask('b');

      await notifications.stampReminded([a.id], new Date(T0));
      await notifications.stampReminded([a.id, b.id], new Date(T0 + HOUR));

      expect((await stampOf(a.id, 'reminded_at'))?.getTime()).toBe(T0);
      expect((await stampOf(b.id, 'reminded_at'))?.getTime()).toBe(T0 + HOUR);
    });

    it('does nothing, without error, for no sections', async () => {
      const a = await ask('a');

      await expect(notifications.stampNotified([], new Date(T0))).resolves.toBeUndefined();
      await expect(notifications.stampReminded([], new Date(T0))).resolves.toBeUndefined();

      expect(await stampOf(a.id, 'notified_at')).toBeNull();
    });
  });

  describe('sweepActivity', () => {
    const line = (sender: string, text: string, writtenAt: number) =>
      database.sql`insert into activity (sender, text, written_at) values (${sender}, ${text}, ${at(writtenAt)}::timestamptz)`;

    const remaining = async () =>
      (await database.sql<{ text: string }[]>`select text from activity order by text`).map(
        (row) => row.text,
      );

    it('deletes lines older than the retention window and keeps the rest, at the boundary on both sides', async () => {
      const now = T0 + 40 * DAY;

      await line(AGENT, 'a long time ago', now - 90 * DAY);
      await line(AGENT, 'one millisecond past', now - RETENTION - 1);
      await line(AGENT, 'exactly at the window', now - RETENTION);
      await line(AGENT, 'one millisecond inside', now - RETENTION + 1);
      await line(AGENT, 'just now', now);

      expect(await notifications.sweepActivity(new Date(now))).toBe(2);

      expect(await remaining()).toEqual(['exactly at the window', 'just now', 'one millisecond inside']);
    });

    it('returns zero when nothing is old, and leaves everything', async () => {
      await line(AGENT, 'fresh', T0 - DAY);

      expect(await notifications.sweepActivity(new Date(T0))).toBe(0);
      expect(await remaining()).toEqual(['fresh']);
    });

    it('is the retention it was built with that decides, not a fixed month', async () => {
      const short = createNotificationRepository(database, {
        personIdentity: PERSON,
        reminderAfterMs: REMINDER_AFTER,
        activityRetentionMs: 2 * DAY,
      });

      await line(AGENT, 'three days old', T0 - 3 * DAY);
      await line(AGENT, 'one day old', T0 - DAY);

      expect(await short.sweepActivity(new Date(T0))).toBe(1);
      expect(await remaining()).toEqual(['one day old']);
    });

    it('does not touch items or sections', async () => {
      const section = await ask('still here', {}, T0 - 100 * DAY);

      await notifications.sweepActivity(new Date(T0));

      expect(await stampOf(section.id, 'notified_at')).toBeNull();
      expect((await app.request(`/api/items/${section.itemId}`)).status).toBe(200);
    });
  });

  describe('a notify pass against a real webhook', () => {
    const open: FakeServer[] = [];
    const serve = async (...args: Parameters<typeof listen>) => {
      const server = await listen(...args);
      open.push(server);

      return server;
    };

    const pass = (target: NotificationTarget, content: 'count' | 'summary' = 'count', now = new Date(T0)) =>
      notifyOnce({ notifications, target, baseUrl: BASE, content }, now);

    afterEach(async () => {
      vi.restoreAllMocks();
      await Promise.all(open.splice(0).map((server) => server.close()));
    });

    it('sends one POST for the batch, stamps the sections it carried, and sends nothing the next time', async () => {
      const server = await serve((_, response) => response.writeHead(200).end());
      const target = createWebhookTarget({ url: server.url, timeoutMs: 5000 });
      const a = await ask('first thing');
      const b = await ask('second thing', { recipient: PERSON });
      const forAgent = await ask('not for the person', { recipient: AGENT });

      expect(await pass(target)).toEqual({ notified: 2, reminded: 0 });

      expect(server.received).toHaveLength(1);
      expect(server.received[0]?.method).toBe('POST');
      expect(server.received[0]?.headers['content-type']).toBe('application/json');
      expect(JSON.parse(server.received[0]?.body ?? '')).toEqual({
        kind: 'new',
        count: 2,
        url: BASE,
        text: `2 new sections are waiting for you: ${BASE}`,
      });

      expect((await stampOf(a.id, 'notified_at'))?.getTime()).toBe(T0);
      expect((await stampOf(b.id, 'notified_at'))?.getTime()).toBe(T0);
      expect(await stampOf(forAgent.id, 'notified_at')).toBeNull();

      expect(await pass(target)).toEqual({ notified: 0, reminded: 0 });
      expect(server.received).toHaveLength(1);
    });

    it('does not put a summary anywhere in a count message', async () => {
      const server = await serve((_, response) => response.writeHead(200).end());
      await ask('the secret plan for the launch');

      await pass(createWebhookTarget({ url: server.url, timeoutMs: 5000 }));

      expect(server.received).toHaveLength(1);
      expect(server.received[0]?.body).not.toContain('secret plan');
    });

    it('carries one summary per item when content is summary', async () => {
      const server = await serve((_, response) => response.writeHead(200).end());
      const two = await write('an item with two questions', [question('q1'), question('q2')], T0 - 2 * HOUR);
      const other = await ask('another item', {}, T0 - HOUR);
      const first = await ask('the earliest item', {}, T0 - 3 * HOUR);

      await pass(createWebhookTarget({ url: server.url, timeoutMs: 5000 }), 'summary');

      expect(JSON.parse(server.received[0]?.body ?? '')).toEqual({
        kind: 'new',
        count: 4,
        url: BASE,
        text: `4 new sections are waiting for you: ${BASE}`,
        items: [
          { id: first.itemId, summary: 'the earliest item' },
          { id: two.itemId, summary: 'an item with two questions' },
          { id: other.itemId, summary: 'another item' },
        ],
      });
    });

    it('sends a reminder once for a section that has waited, and never again', async () => {
      const server = await serve((_, response) => response.writeHead(200).end());
      const target = createWebhookTarget({ url: server.url, timeoutMs: 5000 });
      const waiting = await ask('waited a long time', {}, T0 - REMINDER_AFTER - 1);

      // Told as new first (its own message), then reminded in the same pass.
      expect(await pass(target)).toEqual({ notified: 1, reminded: 1 });

      expect(server.received.map((r) => JSON.parse(r.body).kind)).toEqual(['new', 'reminder']);
      expect((await stampOf(waiting.id, 'reminded_at'))?.getTime()).toBe(T0);

      expect(await pass(target, 'count', new Date(T0 + 30 * DAY))).toEqual({ notified: 0, reminded: 0 });
      expect(server.received).toHaveLength(2);
    });

    it('stamps nothing on a 500, and the next pass sends it again once the server recovers', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      let status = 500;
      const server = await serve((_, response) => response.writeHead(status).end());
      const target = createWebhookTarget({ url: server.url, timeoutMs: 5000 });
      const section = await ask('must not be lost');

      expect(await pass(target)).toEqual({ notified: 0, reminded: 0 });
      expect(await stampOf(section.id, 'notified_at')).toBeNull();
      expect(server.received).toHaveLength(1);

      status = 200;

      expect(await pass(target)).toEqual({ notified: 1, reminded: 0 });
      expect(server.received).toHaveLength(2);
      expect((await stampOf(section.id, 'notified_at'))?.getTime()).toBe(T0);
    });

    it('stamps nothing when the connection is refused, and does not throw', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const target = createWebhookTarget({ url: await refusedUrl(), timeoutMs: 5000 });
      const fresh = await ask('fresh');
      const old = await ask('old', {}, T0 - REMINDER_AFTER - 1);

      await expect(pass(target)).resolves.toEqual({ notified: 0, reminded: 0 });

      expect(await stampOf(fresh.id, 'notified_at')).toBeNull();
      expect(await stampOf(old.id, 'notified_at')).toBeNull();
      expect(await stampOf(old.id, 'reminded_at')).toBeNull();
    });

    it('does not follow a redirect: the target behind it gets nothing and nothing is stamped', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});

      const behind = await serve((_, response) => response.writeHead(200).end());
      const server = await serve((_, response) => response.writeHead(307, { location: behind.url }).end());
      const section = await ask('not to be forwarded');

      expect(await pass(createWebhookTarget({ url: server.url, timeoutMs: 5000 }))).toEqual({
        notified: 0,
        reminded: 0,
      });

      expect(server.received).toHaveLength(1);
      expect(behind.received).toHaveLength(0);
      expect(await stampOf(section.id, 'notified_at')).toBeNull();
    });

    it('does not stamp a section that was written while the message was being delivered', async () => {
      const early = await ask('there before the query');
      let late = '';

      const target: NotificationTarget = {
        deliver: async () => {
          late = (await ask('written during delivery')).id;
        },
      };

      expect(await pass(target)).toEqual({ notified: 1, reminded: 0 });

      expect((await stampOf(early.id, 'notified_at'))?.getTime()).toBe(T0);
      expect(late).not.toBe('');
      expect(await stampOf(late, 'notified_at')).toBeNull();

      expect(await newIds()).toEqual([late]);
    });

    it('stamps sections even when the target is none, and delivers nothing anywhere', async () => {
      const section = await ask('told to nobody');

      expect(await pass(createNoneTarget())).toEqual({ notified: 1, reminded: 0 });

      expect((await stampOf(section.id, 'notified_at'))?.getTime()).toBe(T0);
      expect(await newIds()).toEqual([]);
    });
  });
});

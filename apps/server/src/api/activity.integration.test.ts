import postgres from 'postgres';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { createChanges, type Change } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository } from '../repository/imports.ts';
import { createItemRepository } from '../repository/items.ts';
import { createMessageRepository } from '../repository/messages.ts';
import { createNodeRepository } from '../repository/nodes.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

type Line = {
  id: string;
  itemId: string | null;
  itemSummary: string | null;
  sectionId: string | null;
  sender: string;
  text: string;
  writtenAt: string;
};

const UNKNOWN_SECTION = '019ff5f5-a041-7cae-b500-fd404389868b';

/**
 * Driven through the HTTP entry point, as both the agent and the screen hold it.
 *
 * Lines are written through `POST /api/activity`. The one exception is the
 * ordering and the limit, which are about `writtenAt` and the API gives no way
 * to say when a line was written: those rows are inserted with a time of their
 * own and read back through `GET`.
 */
describe.skipIf(!url)('activity over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const published: Change[] = [];

  const post = (body: unknown) =>
    app.request('/api/activity', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  const read = async (query = '') => {
    const response = await app.request(`/api/activity${query}`);

    expect(response.status).toBe(200);

    return ((await response.json()) as { activity: Line[] }).activity;
  };

  const seed = (id: string | null, sender: string, text: string, writtenAt: string) =>
    id === null
      ? database.sql`insert into activity (sender, text, written_at) values (${sender}, ${text}, ${writtenAt}::timestamptz)`
      : database.sql`insert into activity (id, sender, text, written_at) values (${id}, ${sender}, ${text}, ${writtenAt}::timestamptz)`;

  const raiseRequest = async (summary = 'a request being worked on') => {
    const written = await app.request('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summary,
        sender: 'session:01K6Ss',
        sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy the fixtures' } }],
      }),
    });

    expect(written.status).toBe(201);

    const item = (await written.json()) as { id: string; sections: { id: string }[] };

    return { itemId: item.id, sectionId: item.sections[0]?.id ?? '' };
  };

  beforeAll(async () => {
    database = createDatabase(url as string);
    const changes = createChanges();

    changes.listen((change) => published.push(change));
    await runMigrations(database);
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
      pickup: createPickupRepository(database, { staleAfterMs: 1_800_000 }),
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
      imports: createImportRepository(database, { personIdentity: 'person', timeZone: 'UTC' }),
      messages: createMessageRepository(database, {
        items: createItemRepository(database),
        personIdentity: 'person',
      }),
      senders: createSenderRepository(database, {
        personIdentity: 'person',
        activityRetentionMs: 2_592_000_000,
      }),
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
    published.length = 0;
  });

  describe('writing a line', () => {
    it('answers 201 with the line it stored', async () => {
      const written = await post({
        sender: 'session:01K6Ss',
        text: 'rebuilt the reader behind the interface',
      });

      expect(written.status).toBe(201);

      const line = (await written.json()) as Line;

      expect(Object.keys(line).toSorted()).toEqual([
        'id',
        'itemId',
        'itemSummary',
        'sectionId',
        'sender',
        'taskNodeId',
        'text',
        'writtenAt',
      ]);
      expect(line.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
      expect(line.sender).toBe('session:01K6Ss');
      expect(line.text).toBe('rebuilt the reader behind the interface');
      expect(line.sectionId).toBeNull();
      expect(line.itemId).toBeNull();
      expect(line.itemSummary).toBeNull();
      expect(new Date(line.writtenAt).toISOString()).toBe(line.writtenAt);

      // What was answered is what is stored.
      expect(await read()).toEqual([line]);
    });

    it('stores a section explicitly given as null as no section and no item', async () => {
      const written = await post({ sender: 'session:01K6Ss', text: 'nothing to advance', sectionId: null });

      expect(written.status).toBe(201);

      const line = (await written.json()) as Line;

      expect(line.sectionId).toBeNull();
      expect(line.itemId).toBeNull();
      expect(line.itemSummary).toBeNull();
      expect(await read()).toEqual([line]);
    });

    it('tells the screens once per line written', async () => {
      const first = (await (await post({ text: 'first line' })).json()) as Line;
      const second = (await (await post({ text: 'second line' })).json()) as Line;

      expect(published).toEqual([
        { type: 'activity.written', activityId: first.id },
        { type: 'activity.written', activityId: second.id },
      ]);
    });

    it('stamps the person as sender when the browser leaves it out', async () => {
      const written = await post({ text: 'noted while reading' });

      expect(written.status).toBe(201);
      expect(((await written.json()) as Line).sender).toBe('person');
    });

    it('records which request section the line advances, and the item that section is in', async () => {
      const { itemId, sectionId } = await raiseRequest();

      const written = await post({
        sender: 'session:01K6Ss',
        text: 'half way through',
        sectionId: sectionId,
      });

      expect(written.status).toBe(201);

      const line = (await written.json()) as Line;

      expect(line.sectionId).toBe(sectionId);
      expect(line.itemId).toBe(itemId);
      expect(line.itemSummary).toBe('a request being worked on');
      expect(await read()).toEqual([line]);
    });

    it("records the section a line names when there are two, and that section's item", async () => {
      const first = await raiseRequest('the first request');
      const second = await raiseRequest('the second request');

      expect(second.sectionId).not.toBe(first.sectionId);

      const line = (await (
        await post({ sender: 'session:01K6Ss', text: 'on the second', sectionId: second.sectionId })
      ).json()) as Line;

      expect(line.sectionId).toBe(second.sectionId);
      expect(line.itemId).toBe(second.itemId);
      expect(line.itemSummary).toBe('the second request');
      expect(await read()).toEqual([line]);
    });

    it('holds the section lock until the insert, so a delete cannot slip in between the check and the insert', async () => {
      // The check must still hold its lock after it has answered: stop the
      // insert on a trigger, then try to delete the section from another
      // connection. With the check and the insert in one transaction the
      // delete waits; with the check on its own the lock is already gone.
      const { sectionId } = await raiseRequest();
      const holder = postgres(url as string, { max: 1 });
      const deleter = postgres(url as string, { max: 1 });
      // A key no other test takes, so the wait below sees only this writer.
      const PAUSE_KEY = 49_017_201;
      let writing: Promise<Response> | undefined;

      try {
        await holder`select pg_advisory_lock(${PAUSE_KEY})`;
        // A run killed mid-test leaves these behind; replace them rather than fail on the next run.
        await database.sql`drop trigger if exists pause_activity_insert on activity`;
        await database.sql
          .unsafe(`create or replace function pause_activity_insert() returns trigger language plpgsql as $$
          begin perform pg_advisory_xact_lock(${PAUSE_KEY}); return new; end $$`);
        await database.sql`create trigger pause_activity_insert before insert on activity
          for each row execute function pause_activity_insert()`;

        const posting = Promise.resolve(
          post({ sender: 'session:01K6Ss', text: 'held at the insert', sectionId }),
        );
        writing = posting;

        // The write is parked on the trigger once something waits for the advisory lock.
        const deadline = Date.now() + 5000;
        for (;;) {
          const waiting =
            await database.sql`select 1 from pg_locks where locktype = 'advisory' and not granted and objid = ${PAUSE_KEY}`;
          if (waiting.length > 0) break;
          if (Date.now() > deadline) throw new Error('the write never reached the insert');
          await new Promise((resolve) => setTimeout(resolve, 20));
        }

        await deleter`set lock_timeout = '300ms'`;

        await expect(deleter`delete from sections where id = ${sectionId}`).rejects.toMatchObject({
          code: '55P03',
        });

        await holder`select pg_advisory_unlock(${PAUSE_KEY})`;

        const answered = await posting;

        expect(answered.status).toBe(201);
        expect(((await answered.json()) as Line).sectionId).toBe(sectionId);
      } finally {
        await holder`select pg_advisory_unlock_all()`;
        // Settled even when an assertion above threw, so no request outlives the test.
        await writing?.catch(() => undefined);
        await database.sql`drop trigger if exists pause_activity_insert on activity`;
        await database.sql`drop function if exists pause_activity_insert()`;
        await holder.end({ timeout: 5 });
        await deleter.end({ timeout: 5 });
      }
    });

    it('gives two lines written with a section distinct ids and the time they were written', async () => {
      const { sectionId } = await raiseRequest();
      const before = Date.now();

      const one = (await (await post({ text: 'one', sectionId })).json()) as Line;
      const two = (await (await post({ text: 'two', sectionId })).json()) as Line;

      expect(one.id).not.toBe(two.id);

      for (const line of [one, two]) {
        expect(Math.abs(new Date(line.writtenAt).getTime() - before)).toBeLessThan(5000);
      }
    });

    it('accepts text of exactly 1000 characters', async () => {
      const written = await post({ sender: 'session:01K6Ss', text: 'a'.repeat(1000) });

      expect(written.status).toBe(201);
      expect(((await written.json()) as Line).text).toHaveLength(1000);
    });

    it('refuses a line with no text', async () => {
      const refused = await post({ sender: 'session:01K6Ss' });

      expect(refused.status).toBe(400);
      expect(typeof ((await refused.json()) as { error: unknown }).error).toBe('string');
    });

    it.each([
      ['empty text', { text: '' }],
      ['blank text', { text: '   ' }],
      ['text that is not a string', { text: 7 }],
      ['text with a line feed', { text: 'one line\nanother line' }],
      ['text with a carriage return', { text: 'one line\ranother line' }],
      ['text with a leading line feed', { text: '\nhello' }],
      ['text with a trailing line feed', { text: 'hello\n' }],
      ['text with a trailing carriage return', { text: 'hello\r' }],
      ['text of 1001 characters', { text: 'a'.repeat(1001) }],
      ['a sender with a line feed', { sender: 'session:one\ntwo', text: 'fine text' }],
      ['a blank sender', { sender: '   ', text: 'fine text' }],
      ['a sender with a leading line feed', { sender: '\nsession:one', text: 'fine text' }],
      ['a sender with a trailing line feed', { sender: 'session:one\n', text: 'fine text' }],
      ['a sender with a carriage return in the middle', { sender: 'session:one\rtwo', text: 'fine text' }],
      ['a section id that is not a uuid', { text: 'fine text', sectionId: 'not-a-uuid' }],
    ])('refuses %s with 400 and stores nothing', async (_name, body) => {
      const refused = await post(body);

      expect(refused.status).toBe(400);

      const answer = (await refused.json()) as { error: string };

      expect(answer.error.length).toBeGreaterThan(0);

      // Positive control: the line below goes in, so an always-empty read cannot
      // pass for "nothing was stored".
      expect((await post({ sender: 'session:01K6Ss', text: 'control' })).status).toBe(201);
      expect((await read()).map((line) => line.text)).toEqual(['control']);
    });

    const BREAKS = [
      ['U+2028 line separator', 0x2028],
      ['U+2029 paragraph separator', 0x2029],
      ['U+0085 next line', 0x0085],
      ['U+000B vertical tab', 0x000b],
      ['U+000C form feed', 0x000c],
    ] as const;

    it.each(
      BREAKS.flatMap(([name, code]) => {
        const c = String.fromCharCode(code);

        return [
          [`${name} in the middle of the text`, { text: `before${c}after` }],
          [`${name} leading the text`, { text: `${c}hello` }],
          [`${name} trailing the text`, { text: `hello${c}` }],
          [`${name} in the middle of the sender`, { sender: `session:one${c}two`, text: 'fine text' }],
          [`${name} leading the sender`, { sender: `${c}session:one`, text: 'fine text' }],
          [`${name} trailing the sender`, { sender: `session:one${c}`, text: 'fine text' }],
        ] as [string, Record<string, unknown>][];
      }),
    )('refuses %s with 400 and stores nothing', async (_name, body) => {
      const refused = await post(body);

      expect(refused.status).toBe(400);
      expect(published).toEqual([]);

      expect((await post({ sender: 'session:01K6Ss', text: 'control' })).status).toBe(201);
      expect((await read()).map((line) => line.text)).toEqual(['control']);
    });

    it.each([
      [
        'a question section',
        {
          summary: 'a question',
          sender: 'session:01K6Ss',
          sections: [
            { kind: 'question', replyForm: 'free_text', recipient: 'person', body: { text: 'what now?' } },
          ],
        },
      ],
      [
        'a choice section',
        {
          summary: 'a choice',
          sender: 'session:01K6Ss',
          sections: [
            {
              kind: 'question',
              replyForm: 'choice',
              recipient: 'person',
              body: {
                text: 'which?',
                options: [
                  { value: 'one', label: 'one' },
                  { value: 'two', label: 'two' },
                ],
              },
            },
          ],
        },
      ],
      [
        'a request section answered through an external tool',
        {
          summary: 'an external request',
          sender: 'session:01K6Ss',
          sections: [
            {
              kind: 'request',
              replyForm: 'external_tool',
              body: { text: 'review this', link: 'https://review.example.internal/x' },
            },
          ],
        },
      ],
      [
        'an approval section',
        {
          summary: 'an approval',
          sender: 'session:01K6Ss',
          sections: [{ kind: 'question', replyForm: 'approval', recipient: 'person', body: { text: 'ok?' } }],
        },
      ],
      [
        'a report section, which takes no reply',
        {
          summary: 'a report',
          sender: 'session:01K6Ss',
          sections: [{ kind: 'report', body: { text: 'it is done' } }],
        },
      ],
    ])('refuses a line naming %s with 400, stores nothing and tells no one', async (_name, item) => {
      const raised = await app.request('/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(item),
      });

      expect(raised.status).toBe(201);

      const sectionId = ((await raised.json()) as { sections: { id: string }[] }).sections[0]?.id ?? '';

      published.length = 0;

      const refused = await post({ sender: 'session:01K6Ss', text: 'advancing it', sectionId });

      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { error: string }).error).toContain('is not a pickup request');
      expect(published).toEqual([]);
      expect(await read()).toEqual([]);

      // The same call against a pickup section is the positive control.
      const { sectionId: pickup } = await raiseRequest();

      expect((await post({ sender: 'session:01K6Ss', text: 'control', sectionId: pickup })).status).toBe(201);
    });

    it('answers 404, not 201, for a line whose section is deleted while it is written, and stores nothing', async () => {
      const { sectionId } = await raiseRequest();
      const other = postgres(url as string, { max: 1 });

      try {
        await other`begin`;
        await other`delete from sections where id = ${sectionId}`;

        const writing = post({ sender: 'session:01K6Ss', text: 'racing the delete', sectionId });
        const timer = new Promise<'timer'>((resolve) => setTimeout(() => resolve('timer'), 200));

        expect(await Promise.race([writing, timer])).toBe('timer');

        await other`commit`;

        const answered = await writing;

        expect(answered.status).toBe(404);
        expect(await read()).toEqual([]);
      } finally {
        await other.end({ timeout: 5 });
      }
    });

    it('answers 201 keeping the section when the delete it waited on rolls back', async () => {
      const { sectionId } = await raiseRequest();
      const other = postgres(url as string, { max: 1 });

      try {
        await other`begin`;
        await other`delete from sections where id = ${sectionId}`;

        const writing = post({ sender: 'session:01K6Ss', text: 'surviving the delete', sectionId });
        const timer = new Promise<'timer'>((resolve) => setTimeout(() => resolve('timer'), 200));

        expect(await Promise.race([writing, timer])).toBe('timer');

        await other`rollback`;

        const answered = await writing;

        expect(answered.status).toBe(201);
        expect(((await answered.json()) as Line).sectionId).toBe(sectionId);
      } finally {
        await other.end({ timeout: 5 });
      }
    });

    it('refuses a body that is not JSON with 400', async () => {
      const refused = await post('{ not json');

      expect(refused.status).toBe(400);
      expect(typeof ((await refused.json()) as { error: unknown }).error).toBe('string');
    });

    it('answers 404 for a section id that names no section, and stores nothing', async () => {
      const refused = await post({
        sender: 'session:01K6Ss',
        text: 'for nothing',
        sectionId: UNKNOWN_SECTION,
      });

      expect(refused.status).toBe(404);
      expect(typeof ((await refused.json()) as { error: unknown }).error).toBe('string');

      expect((await post({ sender: 'session:01K6Ss', text: 'control' })).status).toBe(201);
      expect((await read()).map((line) => line.text)).toEqual(['control']);
    });
  });

  describe('reading lines back', () => {
    it('gives newest first, however they were inserted', async () => {
      // Inserted oldest, newest, then in between: the newest is neither the
      // first nor the last row written.
      await seed(null, 'session:a', 'ten', '2026-08-13T10:00:00Z');
      await seed(null, 'session:a', 'twelve', '2026-08-13T12:00:00Z');
      await seed(null, 'session:a', 'eleven', '2026-08-13T11:00:00Z');

      expect((await read()).map((line) => line.text)).toEqual(['twelve', 'eleven', 'ten']);
    });

    it('breaks a tie on the time by the newest id first', async () => {
      // Inserted middle id, highest id, lowest id: the one that has to come
      // first is not the first row written.
      await seed('019ff600-0000-7000-8000-000000000002', 'session:a', 'middle id', '2026-08-13T10:00:00Z');
      await seed('019ff600-0000-7000-8000-000000000003', 'session:a', 'highest id', '2026-08-13T10:00:00Z');
      await seed('019ff600-0000-7000-8000-000000000001', 'session:a', 'lowest id', '2026-08-13T10:00:00Z');

      expect((await read()).map((line) => line.text)).toEqual(['highest id', 'middle id', 'lowest id']);
    });

    it('answers an empty list when nothing was written', async () => {
      const response = await app.request('/api/activity');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ activity: [] });
    });

    it('narrows to a sender, and to several when the filter is repeated', async () => {
      await seed(null, 'session:a', 'from a', '2026-08-13T10:00:00Z');
      await seed(null, 'session:c', 'from c', '2026-08-13T12:00:00Z');
      await seed(null, 'session:b', 'from b', '2026-08-13T11:00:00Z');

      expect((await read()).map((line) => line.text)).toEqual(['from c', 'from b', 'from a']);
      expect((await read('?sender=session:b')).map((line) => line.text)).toEqual(['from b']);
      expect((await read('?sender=session:a&sender=session:c')).map((line) => line.text)).toEqual([
        'from c',
        'from a',
      ]);
      expect(await read('?sender=session:nobody')).toEqual([]);
    });

    it('cuts at the limit, keeping the newest', async () => {
      await seed(null, 'session:a', 'ten', '2026-08-13T10:00:00Z');
      await seed(null, 'session:a', 'thirteen', '2026-08-13T13:00:00Z');
      await seed(null, 'session:a', 'eleven', '2026-08-13T11:00:00Z');
      await seed(null, 'session:a', 'twelve', '2026-08-13T12:00:00Z');

      expect((await read('?limit=2')).map((line) => line.text)).toEqual(['thirteen', 'twelve']);
      expect((await read('?limit=1&sender=session:a')).map((line) => line.text)).toEqual(['thirteen']);
    });

    it('answers 100 lines when no limit is asked for, and takes up to 500', async () => {
      await database.sql`insert into activity (sender, text, written_at)
        select 'session:a', 'line ' || g, timestamptz '2026-01-01 00:00:00+00' + g * interval '1 minute'
        from generate_series(1, 501) g`;

      const byDefault = await read();

      expect(byDefault).toHaveLength(100);
      expect(byDefault[0]?.text).toBe('line 501');
      expect(byDefault[99]?.text).toBe('line 402');
      expect(await read('?limit=500')).toHaveLength(500);
    });

    it.each(['0', '501', '-1', 'many', '1.5'])('refuses ?limit=%s with 400', async (limit) => {
      const refused = await app.request(`/api/activity?limit=${limit}`);

      expect(refused.status).toBe(400);
      expect(typeof ((await refused.json()) as { error: unknown }).error).toBe('string');
    });

    it('carries the item a line advances, so the screen can link to it', async () => {
      const { itemId, sectionId } = await raiseRequest();

      await seed(null, 'session:01K6Ss', 'earlier, on nothing in particular', '2026-08-13T10:00:00Z');
      await post({ sender: 'session:01K6Ss', text: 'on the request', sectionId: sectionId });

      const lines = await read();

      expect(lines.map((line) => [line.text, line.itemId])).toEqual([
        ['on the request', itemId],
        ['earlier, on nothing in particular', null],
      ]);
    });

    it("carries the summary of the line's item, and null for a line naming no section", async () => {
      const first = await raiseRequest('summary of the first');
      const second = await raiseRequest('summary of the second');

      await seed(null, 'session:01K6Ss', 'older, no section', '2026-08-13T09:00:00Z');
      await post({ sender: 'session:01K6Ss', text: 'on the first', sectionId: first.sectionId });
      await post({ sender: 'session:01K6Ss', text: 'on the second', sectionId: second.sectionId });
      await post({ sender: 'session:01K6Ss', text: 'on the first again', sectionId: first.sectionId });

      expect((await read()).map((line) => [line.text, line.itemSummary])).toEqual([
        ['on the first again', 'summary of the first'],
        ['on the second', 'summary of the second'],
        ['on the first', 'summary of the first'],
        ['older, no section', null],
      ]);
      expect((await read('?limit=2')).map((line) => line.text)).toEqual([
        'on the first again',
        'on the second',
      ]);
    });

    it('carries no summary once the line is left behind by its item', async () => {
      const { itemId, sectionId } = await raiseRequest('about to be deleted');

      await post({ sender: 'session:01K6Ss', text: 'before the delete', sectionId });
      expect((await read())[0]?.itemSummary).toBe('about to be deleted');

      await database.sql`delete from items where id = ${itemId}`;

      const lines = await read();

      expect(lines).toHaveLength(1);
      expect(lines[0]?.sectionId).toBeNull();
      expect(lines[0]?.itemId).toBeNull();
      expect(lines[0]?.itemSummary).toBeNull();
    });
  });

  describe('what a line is not', () => {
    it('never joins the item list', async () => {
      await raiseRequest();
      await post({ sender: 'session:01K6Ss', text: 'a line, not an item' });

      const listed = await app.request('/api/items?state=all');
      const { items } = (await listed.json()) as { items: { summary: string }[] };

      // The request is the positive control: the list is not empty, and it holds
      // the item and only the item.
      expect(items.map((item) => item.summary)).toEqual(['a request being worked on']);
    });

    it('is emptied along with everything else between tests', async () => {
      await post({ sender: 'session:01K6Ss', text: 'left over' });
      expect(await read()).toHaveLength(1);

      await emptyDatabase(database);

      expect(await read()).toEqual([]);
    });
  });

  describe('telling open screens', () => {
    /** Reads the stream until `wanted` change events have arrived. */
    const listen = async (wanted: number, act: () => Promise<void>) => {
      const controller = new AbortController();
      const response = await app.request('/api/events', { signal: controller.signal });

      expect(response.status).toBe(200);

      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      const seen: unknown[] = [];

      // The opening frame first, so the act cannot happen before the stream is
      // attached.
      const opened = await reader.read();
      expect(decoder.decode(opened.value)).toContain('event: open');

      // A failing act must fail the test, not leave the read below waiting for
      // a change that will never come.
      let failure: unknown;
      let failed = false;
      const acted = act().catch((error: unknown) => {
        failed = true;
        failure = error;
        controller.abort();
      });

      try {
        while (seen.length < wanted) {
          const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true }));
          if (done) break;

          for (const frame of decoder.decode(value, { stream: true }).split('\n\n')) {
            const data = frame.split('\n').find((l) => l.startsWith('data: '));
            const event = frame.split('\n').find((l) => l.startsWith('event: '));

            if (data !== undefined && event?.includes('change') === true) {
              seen.push(JSON.parse(data.slice('data: '.length)));
            }
          }
        }

        await acted;
      } finally {
        controller.abort();
      }

      if (failed) throw failure;

      return seen;
    };

    it('says a line was written, and which', async () => {
      let id = '';

      const seen = await listen(1, async () => {
        id = ((await (await post({ sender: 'session:01K6Ss', text: 'watch this' })).json()) as Line).id;
      });

      expect(id).not.toBe('');
      expect(seen).toEqual([{ type: 'activity.written', activityId: id }]);
    });

    it('says nothing for a line that was refused', async () => {
      let id = '';

      const seen = await listen(1, async () => {
        expect((await post({ text: 'two\nlines' })).status).toBe(400);
        expect((await post({ text: 'x', sectionId: UNKNOWN_SECTION })).status).toBe(404);

        id = ((await (await post({ sender: 'session:01K6Ss', text: 'accepted' })).json()) as Line).id;
      });

      // The first thing to arrive is the accepted line's, so neither refusal
      // published anything ahead of it.
      expect(seen).toEqual([{ type: 'activity.written', activityId: id }]);
    });
  });
});

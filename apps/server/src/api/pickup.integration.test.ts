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
import { sweepStale } from '../stale-worker.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const PERSON = 'person';
const A = 'session:agent-a';
const B = 'session:agent-b';
const C = 'session:agent-c';

const MIN = 60_000;
const MIN_INTERVAL = 60 * MIN;
const STALE_AFTER = 30 * MIN;
const T0 = Date.UTC(2026, 0, 1, 12, 0, 0);

type Section = {
  id: string;
  itemId: string;
  state: string | null;
  claimedBy: string | null;
  claimedAt: string | null;
  body: { text?: string };
};
type Written = { id: string; sections: Section[]; pickedUp: Section[] };
type Line = { id: string; sectionId: string | null; itemId: string | null; sender: string; text: string };

const request = (text: string, over: Record<string, unknown> = {}) => ({
  kind: 'request',
  replyForm: 'pickup',
  body: { text },
  ...over,
});

const at = (ms: number) => new Date(ms).toISOString();

const ids = (sections: Section[]) => sections.map((section) => section.id).toSorted();

describe.skipIf(!url)('pickup over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let pickup: ReturnType<typeof createPickupRepository>;
  let published: Change[];

  const post = (path: string, body?: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });

  const write = async (
    sender: string,
    sections: unknown[] = [{ kind: 'report', body: { text: 'done a thing' } }],
  ) => {
    const response = await post('/api/items', { summary: 'an exchange', sender, sections });

    expect(response.status).toBe(201);

    return (await response.json()) as Written;
  };

  /** A request raised by `sender`, as a single-section item. Returns that section. */
  const raise = async (text: string, over: Record<string, unknown> = {}, sender = PERSON) => {
    const item = await write(sender, [request(text, over)]);

    return item.sections[0] as Section;
  };

  const pickUp = async (body: unknown) => {
    const response = await post('/api/pickup', body);

    return {
      status: response.status,
      body: (await response.json()) as { pickedUp: Section[]; error?: string },
    };
  };

  const read = async (sectionId: string, itemId: string) => {
    const response = await app.request(`/api/items/${itemId}`);
    const item = (await response.json()) as Written;

    return item.sections.find((section) => section.id === sectionId) as Section;
  };

  const stateOf = async (section: Section) => (await read(section.id, section.itemId)).state;

  const lines = async (sender: string) => {
    const response = await app.request(`/api/activity?sender=${encodeURIComponent(sender)}`);

    return ((await response.json()) as { activity: Line[] }).activity;
  };

  /** Puts a section's claim, and the line written when it was taken, at `ms`. */
  const backdateClaim = async (sectionId: string, ms: number) => {
    await database.sql`update sections set claimed_at = ${at(ms)}::timestamptz where id = ${sectionId}`;
    await database.sql`update activity set written_at = ${at(ms)}::timestamptz where section_id = ${sectionId}`;
  };

  const backdateWrites = (sender: string, ms: number) =>
    database.sql`update items set created_at = ${at(ms)}::timestamptz where sender = ${sender}`;

  const backdateClaimsBy = (sender: string, ms: number) =>
    database.sql`update sections set claimed_at = ${at(ms)}::timestamptz where claimed_by = ${sender}`;

  beforeAll(async () => {
    database = createDatabase(url as string);
    await runMigrations(database);
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);

    published = [];

    const changes = createChanges();
    changes.listen((change) => published.push(change));

    pickup = createPickupRepository(database, { staleAfterMs: STALE_AFTER });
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
      pickup,
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
      changes,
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
      pickupMinIntervalMs: MIN_INTERVAL,
    });
  });

  describe('a write that also picks up', () => {
    it('does not claim a request in a closed item', async () => {
      const closed = await raise('closed before anybody took it');
      const open = await raise('still open');

      expect((await post(`/api/items/${closed.itemId}/close`, { sender: PERSON })).status).toBe(200);

      const written = await write(A);

      expect(ids(written.pickedUp)).toEqual([open.id]);
      expect(await stateOf(closed)).toBe('not_started');
    });

    it('claims an unaddressed request raised by somebody else, and says so in the response', async () => {
      const raised = await raise('tidy the fixtures');

      const item = await write(A);

      expect(item.pickedUp).toHaveLength(1);

      const taken = item.pickedUp[0] as Section;

      expect(taken.id).toBe(raised.id);
      expect(taken.itemId).toBe(raised.itemId);
      expect(taken.state).toBe('in_progress');
      expect(taken.claimedBy).toBe(A);
      expect(taken.body).toEqual({ text: 'tidy the fixtures' });
    });

    it('records the claim on the section', async () => {
      const raised = await raise('tidy the fixtures');
      const before = Date.now();

      await write(A);

      const stored = await read(raised.id, raised.itemId);

      expect(stored.state).toBe('in_progress');
      expect(stored.claimedBy).toBe(A);
      expect(Math.abs(new Date(stored.claimedAt as string).getTime() - before)).toBeLessThan(5000);
    });

    it('writes one activity line by the claimer naming the section it took', async () => {
      const raised = await raise('tidy the fixtures');

      await write(A);

      const mine = (await lines(A)).filter((line) => line.sectionId === raised.id);

      expect(mine).toHaveLength(1);
      expect(mine[0]?.sender).toBe(A);
      expect(mine[0]?.itemId).toBe(raised.itemId);
      expect(mine[0]?.text.length).toBeGreaterThan(0);
    });

    it('takes every section it may, and leaves the one addressed to somebody else', async () => {
      const first = await raise('for nobody');
      const other = await raise('for agent b', { recipient: B });
      const mine = await raise('for agent a', { recipient: A });

      const item = await write(A);

      expect(ids(item.pickedUp)).toEqual(ids([first, mine]));
      expect(await stateOf(first)).toBe('in_progress');
      expect(await stateOf(mine)).toBe('in_progress');
      expect(await stateOf(other)).toBe('not_started');
      expect((await read(other.id, other.itemId)).claimedBy).toBeNull();
      expect((await lines(A)).filter((line) => line.sectionId === other.id)).toEqual([]);
    });

    it('takes two requests from one item', async () => {
      const item = await write(PERSON, [request('one'), request('two')]);

      const written = await write(A);

      expect(ids(written.pickedUp)).toEqual(ids(item.sections));
      expect((await lines(A)).filter((line) => line.sectionId !== null)).toHaveLength(2);
    });

    it('never claims a request the writer raised itself, unaddressed or addressed to itself', async () => {
      const own = await raise('mine, for anyone', {}, A);
      const ownAddressed = await raise('mine, for me', { recipient: A }, A);

      const item = await write(A);

      expect(item.pickedUp).toEqual([]);
      expect(await stateOf(own)).toBe('not_started');
      expect(await stateOf(ownAddressed)).toBe('not_started');
      expect(await lines(A)).toEqual([]);
    });

    it('lets somebody else take what the writer raised', async () => {
      const own = await raise('from a', {}, A);

      const item = await write(B);

      expect(ids(item.pickedUp)).toEqual([own.id]);
      expect((await read(own.id, own.itemId)).claimedBy).toBe(B);
    });

    it('claims nothing from the item it is writing, addressed to it or not', async () => {
      const item = await write(A, [
        { kind: 'report', body: { text: 'finished' } },
        request('a follow-up for anyone'),
        request('a follow-up for me', { recipient: A }),
      ]);

      expect(item.pickedUp).toEqual([]);

      for (const section of item.sections) {
        expect(section.state === 'not_started' || section.state === null).toBe(true);
        expect(section.claimedBy).toBeNull();
      }
    });

    it('claims from other items while writing a request of its own', async () => {
      const raised = await raise('from the person');

      const item = await write(A, [request('and one from me')]);

      expect(ids(item.pickedUp)).toEqual([raised.id]);
      expect(item.sections[0]?.state).toBe('not_started');
    });

    it('returns an empty list when there is nothing to take', async () => {
      const item = await write(A);

      expect(item.pickedUp).toEqual([]);
    });

    it('does not re-claim a request that is in progress or done', async () => {
      const taken = await raise('taken by b');
      const finished = await raise('finished by c');

      await write(B, [{ kind: 'report', body: { text: 'b writes' } }]);

      // b took both, so b can finish one of them.
      expect((await finishAs(finished, B)).status).toBe(200);

      const item = await write(A);

      expect(item.pickedUp).toEqual([]);
      expect((await read(taken.id, taken.itemId)).claimedBy).toBe(B);
      expect(await stateOf(finished)).toBe('done');
      expect((await read(finished.id, finished.itemId)).claimedBy).toBe(B);
    });

    it('does not claim sections that are not pickup requests', async () => {
      const q = await write(PERSON, [
        { kind: 'question', replyForm: 'free_text', body: { text: 'which?' } },
        {
          kind: 'request',
          replyForm: 'external_tool',
          body: { text: 'rotate the key', link: 'https://example.com/x' },
        },
        { kind: 'notice', body: { text: 'fyi' } },
      ]);

      const item = await write(A);

      expect(item.pickedUp).toEqual([]);

      const stored = (await (await app.request(`/api/items/${q.id}`)).json()) as Written;

      expect(stored.sections.map((section) => section.state)).toEqual(['unanswered', 'unanswered', null]);
      expect(stored.sections.map((section) => section.claimedBy)).toEqual([null, null, null]);
    });

    it('claims nothing when the write itself is refused', async () => {
      const raised = await raise('waiting');

      const refused = await post('/api/items', { summary: 'broken', sender: A, sections: [] });

      expect(refused.status).toBe(400);
      expect(await stateOf(raised)).toBe('not_started');
      expect(await lines(A)).toEqual([]);
    });

    it('tells the screens about the item and about every section it took', async () => {
      const one = await raise('one');
      const two = await raise('two');
      published.length = 0;

      const item = await write(A);

      expect(published).toContainEqual({ type: 'item.written', itemId: item.id });
      expect(published).toContainEqual({ type: 'section.advanced', itemId: one.itemId, sectionId: one.id });
      expect(published).toContainEqual({ type: 'section.advanced', itemId: two.itemId, sectionId: two.id });
    });

    it('gives a request to exactly one of two writers racing for it', async () => {
      for (let round = 0; round < 10; round += 1) {
        await emptyDatabase(database);

        const raised = await raise(`contested ${round}`);

        const [first, second] = await Promise.all([write(A), write(B)]);

        const taken = [...first.pickedUp, ...second.pickedUp];

        expect(ids(taken)).toEqual([raised.id]);

        const stored = await read(raised.id, raised.itemId);

        expect(stored.state).toBe('in_progress');
        expect(stored.claimedBy).toBe(first.pickedUp.length === 1 ? A : B);

        const claimLines = [...(await lines(A)), ...(await lines(B))].filter(
          (line) => line.sectionId === raised.id,
        );

        expect(claimLines).toHaveLength(1);
      }
    });

    it('splits two requests between two writers racing, none taken twice', async () => {
      const one = await raise('one');
      const two = await raise('two');

      const [first, second, third] = await Promise.all([write(A), write(B), write(C)]);

      const taken = [...first.pickedUp, ...second.pickedUp, ...third.pickedUp];

      expect(ids(taken)).toEqual(ids([one, two]));
    });
  });

  describe('POST /api/pickup', () => {
    it('claims nothing when the person writes, even what the person may take', async () => {
      const waiting = await raise('for nobody', {}, A);
      const item = await write(PERSON, [request('the person writes')]);

      expect(await stateOf(waiting)).toBe('not_started');
      expect(item.pickedUp).toEqual([]);
    });

    it('claims what a write would, without writing an item', async () => {
      // Raised first: A's own write would claim anything already waiting.
      const own = await raise('mine', {}, A);
      const first = await raise('for nobody');
      const other = await raise('for b', { recipient: B });
      const mine = await raise('for a', { recipient: A });

      const { status, body } = await pickUp({ sender: A });

      expect(status).toBe(200);
      expect(ids(body.pickedUp)).toEqual(ids([first, mine]));
      expect(
        body.pickedUp.every((section) => section.state === 'in_progress' && section.claimedBy === A),
      ).toBe(true);
      expect(await stateOf(other)).toBe('not_started');
      expect(await stateOf(own)).toBe('not_started');

      const listed = (await (await app.request('/api/items')).json()) as { items: unknown[] };

      expect(listed.items).toHaveLength(4);
    });

    it('writes an activity line per claimed section and tells the screens', async () => {
      const one = await raise('one');
      published.length = 0;

      await pickUp({ sender: A });

      const mine = (await lines(A)).filter((line) => line.sectionId === one.id);

      expect(mine).toHaveLength(1);
      expect(mine[0]?.sender).toBe(A);
      expect(published).toContainEqual({ type: 'section.advanced', itemId: one.itemId, sectionId: one.id });
    });

    it('claims nothing for the person, and answers an empty list', async () => {
      const waiting = await raise('for nobody', {}, A);

      const { status, body } = await pickUp({ sender: PERSON });

      expect(status).toBe(200);
      expect(body).toEqual({ pickedUp: [], messages: [] });
      expect(await stateOf(waiting)).toBe('not_started');
    });

    it('tells the screens about each line it writes, as POST /api/activity does', async () => {
      const one = await raise('one');
      const two = await raise('two');
      published.length = 0;

      await pickUp({ sender: A });

      const written = (await lines(A)).filter(
        (line) => line.sectionId === one.id || line.sectionId === two.id,
      );

      expect(written).toHaveLength(2);

      for (const line of written) {
        expect(published).toContainEqual({ type: 'activity.written', activityId: line.id });
      }
    });

    it('tells the screens about the lines a write that picks up writes', async () => {
      const one = await raise('one');
      published.length = 0;

      await write(A);

      const line = (await lines(A)).find((l) => l.sectionId === one.id);

      expect(line).toBeDefined();
      expect(published).toContainEqual({ type: 'activity.written', activityId: line?.id });
    });

    describe('the line it writes obeys the rule of POST /api/activity', () => {
      const BREAKS = ['\n', '\r', ' ', ' ', '\u0085', '\u000b', '\u000c'];
      const longBody = 'word\u0085 and  more  text\r\n '.repeat(250).slice(0, 5000);

      it('is at most 1000 characters and has no break, whatever the request body holds', async () => {
        const raised = await raise(longBody);

        expect(longBody).toHaveLength(5000);

        const { status, body } = await pickUp({ sender: A });

        expect(status).toBe(200);
        expect(ids(body.pickedUp)).toEqual([raised.id]);

        const line = (await lines(A)).find((l) => l.sectionId === raised.id);

        expect(line).toBeDefined();
        expect(line?.text.length).toBeLessThanOrEqual(1000);

        for (const char of BREAKS) expect(line?.text.includes(char)).toBe(false);
      });

      it.each(BREAKS.map((char) => [`U+${char.charCodeAt(0).toString(16).padStart(4, '0')}`, char] as const))(
        'has no %s inside a short body',
        async (_, char) => {
          const raised = await raise(`before${char}after`);

          await pickUp({ sender: A });

          const line = (await lines(A)).find((l) => l.sectionId === raised.id);

          expect(line?.text.includes(char)).toBe(false);
          expect(line?.text).toContain('before');
          expect(line?.text).toContain('after');
        },
      );
    });

    it('returns an empty list when nothing is waiting', async () => {
      const { status, body } = await pickUp({ sender: A });

      expect(status).toBe(200);
      expect(body).toEqual({ pickedUp: [], messages: [] });
    });

    it('does not take what is already taken or done', async () => {
      const taken = await raise('taken');
      const finished = await raise('finished');

      expect((await pickUp({ sender: B })).body.pickedUp).toHaveLength(2);
      expect((await finishAs(finished, B)).status).toBe(200);

      const { body } = await pickUp({ sender: A });

      expect(body.pickedUp).toEqual([]);
      expect((await read(taken.id, taken.itemId)).claimedBy).toBe(B);
    });

    it('gives a request to exactly one of two pickups racing for it', async () => {
      for (let round = 0; round < 10; round += 1) {
        await emptyDatabase(database);

        const raised = await raise(`contested ${round}`);

        const [first, second] = await Promise.all([pickUp({ sender: A }), pickUp({ sender: B })]);

        expect(ids([...first.body.pickedUp, ...second.body.pickedUp])).toEqual([raised.id]);
      }
    });

    it.each([
      ['no sender', {}],
      ['a blank sender', { sender: '   ' }],
      ['a sender that is not a string', { sender: 7 }],
      ['ifStale that is not a boolean', { sender: A, ifStale: 'yes' }],
    ])('refuses %s with 400 and claims nothing', async (_name, body) => {
      const raised = await raise('waiting');

      const { status, body: answer } = await pickUp(body);

      expect(status).toBe(400);
      expect(typeof answer.error).toBe('string');
      expect(await stateOf(raised)).toBe('not_started');
    });

    it('refuses an unreadable body with 400', async () => {
      const response = await app.request('/api/pickup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{not json',
      });

      expect(response.status).toBe(400);
    });

    describe('with ifStale', () => {
      it('claims for a sender who has never written or claimed', async () => {
        const raised = await raise('waiting');

        const { body } = await pickUp({ sender: A, ifStale: true });

        expect(ids(body.pickedUp)).toEqual([raised.id]);
      });

      it('claims nothing right after the sender wrote an item', async () => {
        await write(A);
        const raised = await raise('arrived after');

        const { status, body } = await pickUp({ sender: A, ifStale: true });

        expect(status).toBe(200);
        expect(body).toEqual({ pickedUp: [], messages: [] });
        expect(await stateOf(raised)).toBe('not_started');
      });

      it('claims again once the last write is older than the minimum interval, and not before', async () => {
        await write(A);
        const raised = await raise('arrived after');

        await backdateWrites(A, Date.now() - (MIN_INTERVAL - 2 * MIN));

        expect((await pickUp({ sender: A, ifStale: true })).body.pickedUp).toEqual([]);

        await backdateWrites(A, Date.now() - (MIN_INTERVAL + 2 * MIN));

        expect(ids((await pickUp({ sender: A, ifStale: true })).body.pickedUp)).toEqual([raised.id]);
      });

      it('counts the last claim as well as the last write', async () => {
        // Written long ago, claimed recently: not stale.
        await write(A);
        await backdateWrites(A, Date.now() - 3 * MIN_INTERVAL);

        const first = await raise('first');

        expect(ids((await pickUp({ sender: A })).body.pickedUp)).toEqual([first.id]);
        await backdateClaimsBy(A, Date.now() - 10 * MIN);

        const second = await raise('second');

        expect((await pickUp({ sender: A, ifStale: true })).body.pickedUp).toEqual([]);
        expect(await stateOf(second)).toBe('not_started');

        // Both long ago: stale again.
        await backdateClaimsBy(A, Date.now() - 3 * MIN_INTERVAL);

        expect(ids((await pickUp({ sender: A, ifStale: true })).body.pickedUp)).toEqual([second.id]);
      });

      it('counts the last write when the last claim is old', async () => {
        const first = await raise('first');

        expect(ids((await pickUp({ sender: A })).body.pickedUp)).toEqual([first.id]);
        await backdateClaimsBy(A, Date.now() - 3 * MIN_INTERVAL);

        await write(A);
        await backdateWrites(A, Date.now() - 10 * MIN);

        const second = await raise('second');

        expect((await pickUp({ sender: A, ifStale: true })).body.pickedUp).toEqual([]);
        expect(await stateOf(second)).toBe('not_started');
      });

      it('is not made fresh by somebody else writing', async () => {
        await write(B);
        const raised = await raise('waiting');

        const { body } = await pickUp({ sender: A, ifStale: true });

        expect(ids(body.pickedUp)).toEqual([raised.id]);
      });

      it('always claims without ifStale, or with it false, however recently the sender wrote', async () => {
        await write(A);
        const one = await raise('one');
        const two = await raise('two');

        expect(ids((await pickUp({ sender: A })).body.pickedUp)).toEqual([one.id, two.id].toSorted());

        const three = await raise('three');

        expect(ids((await pickUp({ sender: A, ifStale: false })).body.pickedUp)).toEqual([three.id]);
      });
    });
  });

  const finishAs = async (section: Section, sender: unknown) => {
    const response = await post(`/api/sections/${section.id}/finish`, sender === undefined ? {} : { sender });

    return {
      status: response.status,
      body: (await response.json()) as Section & { error?: string; reason?: string },
    };
  };

  describe('POST /api/sections/:id/finish', () => {
    it('settles a request its claimer finishes, and returns the section', async () => {
      const raised = await raise('tidy');
      await pickUp({ sender: A });
      published.length = 0;

      const { status, body } = await finishAs(raised, A);

      expect(status).toBe(200);
      expect(body.id).toBe(raised.id);
      expect(body.state).toBe('done');
      expect(body.claimedBy).toBe(A);
      expect(await stateOf(raised)).toBe('done');
      expect(published).toContainEqual({
        type: 'section.advanced',
        itemId: raised.itemId,
        sectionId: raised.id,
      });
    });

    it('refuses somebody who did not claim it with 403, and leaves it in progress', async () => {
      const raised = await raise('tidy');
      await pickUp({ sender: A });

      const { status, body } = await finishAs(raised, B);

      expect(status).toBe(403);
      expect(body.reason).toBe('not_yours');
      expect(typeof body.error).toBe('string');
      expect(await stateOf(raised)).toBe('in_progress');
    });

    it('treats a missing sender as the person, who did not claim it, so 403', async () => {
      const raised = await raise('tidy');
      await pickUp({ sender: A });

      expect((await finishAs(raised, undefined)).status).toBe(403);
      expect(await stateOf(raised)).toBe('in_progress');
    });

    it('refuses a request nobody has claimed with 409', async () => {
      const raised = await raise('tidy');

      const { status, body } = await finishAs(raised, A);

      expect(status).toBe(409);
      expect(body.reason).toBe('not_now');
      expect(await stateOf(raised)).toBe('not_started');
    });

    it('refuses one that is already done with 409, and leaves it done', async () => {
      const raised = await raise('tidy');
      await pickUp({ sender: A });
      await finishAs(raised, A);

      const { status } = await finishAs(raised, A);

      expect(status).toBe(409);
      expect(await stateOf(raised)).toBe('done');
    });

    it('refuses a section that is not a pickup request with 400', async () => {
      const item = await write(PERSON, [
        { kind: 'question', replyForm: 'free_text', body: { text: 'which?' } },
      ]);
      const question = item.sections[0] as Section;

      const { status, body } = await finishAs(question, A);

      expect(status).toBe(400);
      expect(body.reason).toBe('not_answerable');
      expect(await stateOf(question)).toBe('unanswered');
    });

    it('answers 404 for a section that does not exist', async () => {
      const response = await post('/api/sections/019ff5f5-a041-7cae-b500-fd404389868b/finish', { sender: A });

      expect(response.status).toBe(404);
      expect(((await response.json()) as { reason: string }).reason).toBe('not_found');
    });

    it('answers 400 for an id that is not one', async () => {
      expect((await post('/api/sections/not-an-id/finish', { sender: A })).status).toBe(400);
    });
  });

  describe('returning stale requests', () => {
    /** Claims a fresh request for `sender` and places the claim at `claimedMs`. */
    const claimedAt = async (text: string, claimedMs: number, sender = A) => {
      const raised = await raise(text);

      expect((await pickUp({ sender })).body.pickedUp.map((section) => section.id)).toContain(raised.id);
      await backdateClaim(raised.id, claimedMs);

      return raised;
    };

    it('leaves a request exactly at the threshold, and returns it a millisecond past', async () => {
      const raised = await claimedAt('slow', T0);

      expect(await pickup.returnStale(new Date(T0 + STALE_AFTER - 1))).toEqual([]);
      expect(await pickup.returnStale(new Date(T0 + STALE_AFTER))).toEqual([]);
      expect(await stateOf(raised)).toBe('in_progress');

      const moved = await pickup.returnStale(new Date(T0 + STALE_AFTER + 1));

      expect(moved.map((section) => section.id)).toEqual([raised.id]);
      expect(moved[0]?.state).toBe('not_started');
      expect(moved[0]?.claimedBy).toBeNull();
      expect(moved[0]?.claimedAt).toBeNull();

      const stored = await read(raised.id, raised.itemId);

      expect(stored.state).toBe('not_started');
      expect(stored.claimedBy).toBeNull();
      expect(stored.claimedAt).toBeNull();
    });

    it('can be taken again by anybody after it is returned', async () => {
      const raised = await claimedAt('slow', T0);

      await pickup.returnStale(new Date(T0 + STALE_AFTER + 1));

      const item = await write(B);

      expect(ids(item.pickedUp)).toEqual([raised.id]);
      expect((await read(raised.id, raised.itemId)).claimedBy).toBe(B);
    });

    it('is kept from going stale by a line naming the section', async () => {
      const kept = await claimedAt('kept alive', T0);
      const left = await claimedAt('left alone', T0);

      await database.sql`insert into activity (sender, section_id, text, written_at) values (${A}, ${kept.id}, 'still on it', ${at(T0 + 20 * MIN)}::timestamptz)`;

      // 40 minutes after the claim: the line is 20 minutes old, the claim 40.
      const first = await pickup.returnStale(new Date(T0 + 40 * MIN));

      expect(first.map((section) => section.id)).toEqual([left.id]);
      expect(await stateOf(kept)).toBe('in_progress');

      // 20 + 30 minutes exactly is still not stale; one millisecond more is.
      expect(await pickup.returnStale(new Date(T0 + 50 * MIN))).toEqual([]);
      expect((await pickup.returnStale(new Date(T0 + 50 * MIN + 1))).map((section) => section.id)).toEqual([
        kept.id,
      ]);
    });

    it('is not kept alive by a line naming another section, or naming none', async () => {
      const slow = await claimedAt('slow', T0);
      const other = await claimedAt('other', T0);

      await database.sql`insert into activity (sender, section_id, text, written_at) values (${A}, ${other.id}, 'on the other', ${at(T0 + 25 * MIN)}::timestamptz)`;
      await database.sql`insert into activity (sender, text, written_at) values (${A}, 'in general', ${at(T0 + 25 * MIN)}::timestamptz)`;

      const moved = await pickup.returnStale(new Date(T0 + 35 * MIN));

      expect(moved.map((section) => section.id)).toEqual([slow.id]);
      expect(await stateOf(other)).toBe('in_progress');
    });

    it('is not kept alive by a line from somebody else naming it, but is by one from the claimer', async () => {
      const other = await claimedAt('theirs', T0);
      const own = await claimedAt('mine', T0);

      await database.sql`insert into activity (sender, section_id, text, written_at) values (${B}, ${other.id}, 'looking at it', ${at(T0 + 25 * MIN)}::timestamptz)`;
      await database.sql`insert into activity (sender, section_id, text, written_at) values (${A}, ${own.id}, 'still on it', ${at(T0 + 25 * MIN)}::timestamptz)`;

      const moved = await pickup.returnStale(new Date(T0 + 35 * MIN));

      expect(moved.map((section) => section.id)).toEqual([other.id]);
      expect(await stateOf(own)).toBe('in_progress');
    });

    it('leaves a request in a closed item in progress, with its claim', async () => {
      const raised = await claimedAt('closed under the worker', T0);

      expect((await post(`/api/items/${raised.itemId}/close`, { sender: PERSON })).status).toBe(200);

      expect(await pickup.returnStale(new Date(T0 + STALE_AFTER + MIN))).toEqual([]);

      const stored = await read(raised.id, raised.itemId);

      expect(stored.state).toBe('in_progress');
      expect(stored.claimedBy).toBe(A);
    });

    it('is kept alive by a line written through the API', async () => {
      const raised = await claimedAt('working', T0);

      const written = await post('/api/activity', { sender: A, text: 'still going', sectionId: raised.id });

      expect(written.status).toBe(201);

      // The claim is long past, the line is not.
      expect(await pickup.returnStale(new Date(Date.now() + STALE_AFTER - MIN))).toEqual([]);
      expect(await stateOf(raised)).toBe('in_progress');
      expect(
        (await pickup.returnStale(new Date(Date.now() + STALE_AFTER + MIN))).map((section) => section.id),
      ).toEqual([raised.id]);
    });

    it('moves only the stale ones among several, and nothing else', async () => {
      const old = await claimedAt('old', T0);
      const fresh = await claimedAt('fresh', T0 + 20 * MIN);
      const older = await claimedAt('older', T0 - 5 * MIN);
      const notStarted = await raise('not started', { recipient: C });
      const done = await claimedAt('done', T0 - 90 * MIN);

      expect((await finishAs(done, A)).status).toBe(200);

      const moved = await pickup.returnStale(new Date(T0 + 40 * MIN));

      expect(moved.map((section) => section.id).toSorted()).toEqual([old.id, older.id].toSorted());
      expect(await stateOf(fresh)).toBe('in_progress');
      expect(await stateOf(notStarted)).toBe('not_started');
      expect(await stateOf(done)).toBe('done');
    });

    it('returns nothing when nothing is in progress', async () => {
      await raise('waiting');

      expect(await pickup.returnStale(new Date(T0 + 365 * 24 * 60 * MIN))).toEqual([]);
    });

    it('is done for in a sweep that tells the screens about each section it moved', async () => {
      const one = await claimedAt('one', T0);
      const two = await claimedAt('two', T0 - MIN);
      const fresh = await claimedAt('fresh', T0 + 25 * MIN);
      published.length = 0;

      const changes = createChanges();
      const told: Change[] = [];
      changes.listen((change) => told.push(change));

      const moved = await sweepStale({ pickup, changes }, new Date(T0 + 40 * MIN));

      expect(moved.map((section) => section.id).toSorted()).toEqual([one.id, two.id].toSorted());
      expect(told).toHaveLength(2);
      expect(told).toContainEqual({ type: 'section.advanced', itemId: one.itemId, sectionId: one.id });
      expect(told).toContainEqual({ type: 'section.advanced', itemId: two.itemId, sectionId: two.id });
      expect(await stateOf(fresh)).toBe('in_progress');

      const quiet: Change[] = [];
      const silent = createChanges();
      silent.listen((change) => quiet.push(change));

      expect(await sweepStale({ pickup, changes: silent }, new Date(T0 + 40 * MIN))).toEqual([]);
      expect(quiet).toEqual([]);
    });
  });
});

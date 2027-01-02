import { CLIENT_HEADER } from '@fuda/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { createChanges } from '../events.ts';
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

type Heard = { id: string; word: { type: string; section?: { reply: { text: string } } } };
const texts = ({ words }: { words: Heard[] }) => words.map(({ word }) => word.section?.reply.text);

/**
 * A screen is open on one thing while somebody answers another. Without this,
 * the open screen keeps showing what was true when it loaded — which is the
 * failure the requirements describe as things being lost.
 */
describe.skipIf(!url)('the change stream', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;

  beforeAll(async () => {
    database = createDatabase(url as string);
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
      changes: createChanges(),
      personIdentity: 'person',
    });
  });

  afterAll(async () => {
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  /** Reads the stream until `wanted` events have arrived, or it gives up. */
  const listen = async (wanted: number, act: () => Promise<void>) => {
    const controller = new AbortController();
    const response = await app.request('/api/events', { signal: controller.signal });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toContain('text/event-stream');

    const reader = (response.body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();
    const seen: unknown[] = [];
    let buffer = '';

    // Read the opening frame first, so the act below cannot happen before this
    // stream is actually attached — otherwise the test races the server and
    // passes or fails depending on timing.
    const opened = await reader.read();
    expect(decoder.decode(opened.value)).toContain('event: open');

    const acted = act();

    while (seen.length < wanted) {
      const { value, done } = await reader.read();
      if (done) break;

      buffer += decoder.decode(value, { stream: true });

      for (const frame of buffer.split('\n\n')) {
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        const event = frame.split('\n').find((l) => l.startsWith('event: '));

        if (line !== undefined && event?.includes('change') === true) {
          seen.push(JSON.parse(line.slice('data: '.length)));
        }
      }

      buffer = '';
    }

    await acted;
    controller.abort();

    return seen;
  };

  const write = () =>
    app.request('/api/items', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        summary: 'an exchange',
        sender: 'session:01K6Ss',
        sections: [
          { kind: 'question', replyForm: 'free_text', recipient: 'person', body: { text: 'which?' } },
        ],
      }),
    });

  it('says an item was written', async () => {
    const seen = await listen(1, async () => {
      await write();
    });

    expect(seen).toEqual([expect.objectContaining({ type: 'item.written' })]);
  });

  describe('listening as a sender', () => {
    const asked = 'session:01K6Ss';
    const answer = async (text: string) => {
      const written = (await (await write()).json()) as { id: string; sections: { id: string }[] };
      await app.request(`/api/sections/${written.sections[0]?.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reply: { text } }),
      });
    };

    /** What is told to a sender between connecting and `act` being over, and how far that got. */
    const hears = async (sender: string, act: () => Promise<void>, after?: string) => {
      const controller = new AbortController();
      const response = await app.request(`/api/events?listen=${sender}`, {
        signal: controller.signal,
        headers: { [CLIENT_HEADER]: 'test', ...(after === undefined ? {} : { 'last-event-id': after }) },
      });
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      const decoder = new TextDecoder();
      let read = '';
      const until = async (seen: string) => {
        while (!read.includes(seen)) read += decoder.decode((await reader.read()).value);
      };
      await until('event: open');
      await act();
      // A line of its own, to know that all before it has arrived.
      await app.request('/api/activity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sender: 'somebody', text: 'the end' }),
      });
      await until('activity.written');
      controller.abort();

      const frames = read.split('\n\n').map((frame) => {
        const field = (name: string) => new RegExp(`^${name}: (.*)$`, 'm').exec(frame)?.[1] ?? '';
        return { event: field('event'), id: field('id'), data: field('data') };
      });
      return {
        at: frames.find(({ event }) => event === 'open')?.id ?? '',
        words: frames
          .filter(({ event }) => event === 'word')
          .map(({ id, data }): Heard => ({ id, word: JSON.parse(data) as Heard['word'] })),
      };
    };

    it('hears the answers to what it asked, and nobody else does', async () => {
      const [mine, other] = [
        await hears(asked, () => answer('one')),
        await hears('session:b', () => answer('two')),
      ];

      expect(mine.words).toEqual([
        {
          id: expect.any(String),
          word: expect.objectContaining({
            type: 'answer',
            item: expect.objectContaining({ summary: 'an exchange' }),
          }),
        },
      ]);
      expect(texts(mine)).toEqual(['one']);
      expect(other.words).toEqual([]);
    });

    it('takes the header that a page elsewhere cannot send', async () => {
      const response = await app.request(`/api/events?listen=${asked}`);
      expect([response.status, ((await response.json()) as { reason: string }).reason]).toEqual([
        403,
        'client',
      ]);
    });

    it('goes on from where a broken connection got to, without what it had', async () => {
      const first = await hears(asked, () => answer('one'));
      await answer('two');
      await answer('three');

      const again = await hears(asked, () => answer('four'), first.words[0]?.id);
      expect(texts(again)).toEqual(['two', 'three', 'four']);

      // Heard nothing yet when it broke: it goes on from where it was opened.
      const quiet = await hears(asked, async () => undefined);
      await answer('five');
      expect(texts(await hears(asked, async () => undefined, quiet.at))).toEqual(['five']);
      // Last heard from a fuda that has been started again since: all that this one told came after.
      expect(texts(await hears(asked, async () => undefined, 'another-99')).slice(-5)).toEqual([
        'one',
        'two',
        'three',
        'four',
        'five',
      ]);
    });

    it('hears what became of its suggestions, one dropped by a deletion too', async () => {
      const post = async (path: string, body: unknown = {}) =>
        (await (
          await app.request(`/api${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).json()) as { id: string };
      const { id } = await post('/nodes', { text: 'a node' });
      const suggest = (change: object) => post('/suggestions', { sender: asked, ...change });
      const add = await suggest({ kind: 'add', text: 'an idea' });
      const move = await suggest({ kind: 'move', nodeId: id, otherNodeId: null });
      const remove = await suggest({ kind: 'delete', nodeId: id });

      const { words } = await hears(asked, async () => {
        await post(`/suggestions/${add.id}/reject`);
        await post(`/suggestions/${remove.id}/adopt`);
      });

      expect(words.map(({ word }) => word)).toEqual(
        [
          [add.id, 'rejected'],
          [remove.id, 'adopted'],
          [move.id, 'dropped'],
        ].map(([suggestion, state]) => ({
          type: 'suggestion',
          suggestion: expect.objectContaining({ id: suggestion, state }),
        })),
      );
    });
  });

  it('says a section advanced, and which item it belongs to', async () => {
    // The item id is on the event because that is what the screen refetches.
    // A section id alone would make the client work out where it lives.
    const written = (await (await write()).json()) as { id: string; sections: { id: string }[] };

    const seen = await listen(1, async () => {
      await app.request(`/api/sections/${written.sections[0]?.id}/reply`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reply: { text: 'this one' } }),
      });
    });

    expect(seen).toEqual([expect.objectContaining({ type: 'section.advanced', itemId: written.id })]);
  });

  it('says something for every endpoint that changes anything', async () => {
    // Written after three of the five endpoints were found publishing nothing:
    // the announcement was added route by route, and the routes that missed
    // out failed in the quietest possible way — a screen that stays stale.
    // Enumerating them here means the next endpoint has to join the list.
    const written = (await (await write()).json()) as { id: string; sections: { id: string }[] };
    const section = written.sections[0]?.id ?? '';

    const post = (path: string, body?: unknown) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });

    const changing: [string, () => Promise<Response> | Response][] = [
      ['defer', () => post(`/api/sections/${section}/defer`)],
      ['resume', () => post(`/api/sections/${section}/resume`)],
      ['reply', () => post(`/api/sections/${section}/reply`, { reply: { text: 'this one' } })],
      ['read', () => post(`/api/items/${written.id}/read`)],
      ['close', () => post(`/api/items/${written.id}/close`)],
    ];

    for (const [name, act] of changing) {
      const seen = await listen(1, async () => {
        const response = await act();
        expect(response.status, `${name} did not succeed`).toBeLessThan(300);
      });

      expect(seen, `${name} changed something and told nobody`).toHaveLength(1);
    }
  });

  it('says nothing when a change was refused', async () => {
    // Nothing changed, so there is nothing to tell anyone. Announcing refusals
    // would have every screen refetch for something that did not happen.
    const written = (await (await write()).json()) as { sections: { id: string }[] };
    const path = `/api/sections/${written.sections[0]?.id}/reply`;

    const reply = (text: string) =>
      app.request(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ reply: { text } }),
      });

    await reply('first');

    const seen = await listen(1, async () => {
      // Refused: already answered. Then a real change, to prove the stream was
      // working and simply had nothing to say about the refusal.
      const refused = await reply('second');
      expect(refused.status).toBe(409);
      await write();
    });

    expect(seen).toEqual([expect.objectContaining({ type: 'item.written' })]);
  });
});

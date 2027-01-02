import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { createDatabase, type Database } from '../db/client.ts';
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

const SENDER = 'session:searcher';

/** A question to the person, so the list shows it without asking for state=all. */
const raised = (summary: string, text: string, attribution: Record<string, string> = {}) => ({
  summary,
  sender: SENDER,
  attribution,
  sections: [{ kind: 'question', replyForm: 'free_text', recipient: 'person', body: { text } }],
});

describe.skipIf(!url)('searching the list over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;

  const post = (path: string, body: unknown) =>
    app.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const write = async (body: unknown) => {
    const response = await post('/api/items', body);

    expect(response.status).toBe(201);

    return (await response.json()) as { id: string };
  };

  const found = async (query: string): Promise<string[]> => {
    const response = await app.request(`/api/items?${query}`);

    expect(response.status).toBe(200);

    const { items } = (await response.json()) as { items: { summary: string }[] };

    return items.map((item) => item.summary).toSorted();
  };

  const search = (text: string, extra = '') => found(`search=${encodeURIComponent(text)}${extra}`);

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

  it('finds an item by a word in its summary and not by a word in nobody', async () => {
    await write(raised('alpha rollout', 'nothing to see'));
    await write(raised('migration plan', 'nothing to see'));
    await write(raised('zeta cleanup', 'nothing to see'));

    expect(await search('migration')).toEqual(['migration plan']);
    expect(await search('absent-word')).toEqual([]);
  });

  it('finds an item by text that is only in a section body, in any position', async () => {
    await write(raised('first thing', 'about the cache'));
    await write({
      summary: 'second thing',
      sender: SENDER,
      attribution: {},
      sections: [
        { kind: 'report', body: { text: 'nothing special' } },
        {
          kind: 'question',
          replyForm: 'free_text',
          recipient: 'person',
          body: { text: 'is the tombstone safe?' },
        },
      ],
    });
    await write(raised('third thing', 'about the queue'));

    expect(await search('tombstone')).toEqual(['second thing']);
    expect(await search('cache')).toEqual(['first thing']);
  });

  it('finds text in every section, not only the first or the last', async () => {
    await write({
      summary: 'three sections',
      sender: SENDER,
      attribution: {},
      sections: [
        { kind: 'report', body: { text: 'opening walrus' } },
        { kind: 'notice', body: { text: 'middle heron' } },
        { kind: 'report', body: { text: 'closing marmot' } },
      ],
    });

    // Reports only, so the item is settled: state=all to list it at all.
    expect(await search('walrus', '&state=all')).toEqual(['three sections']);
    expect(await search('heron', '&state=all')).toEqual(['three sections']);
    expect(await search('marmot', '&state=all')).toEqual(['three sections']);
  });

  it('does not match across the seam between the summary and a body, or between two bodies', async () => {
    await write({
      summary: 'ends with pine',
      sender: SENDER,
      attribution: {},
      sections: [
        { kind: 'report', body: { text: 'apple starts this' } },
        { kind: 'report', body: { text: 'cone starts that' } },
      ],
    });

    expect(await search('pineapple', '&state=all')).toEqual([]);
    expect(await search('thiscone', '&state=all')).toEqual([]);
    expect(await search('this cone', '&state=all')).toEqual([]);
    expect(await search('pine', '&state=all')).toEqual(['ends with pine']);
  });

  it('narrows together with a state filter', async () => {
    await write(raised('waiting lynx', 'x'));
    await write({
      summary: 'settled lynx',
      sender: SENDER,
      attribution: {},
      sections: [{ kind: 'report', body: { text: 'nothing to answer' } }],
    });

    expect(await search('lynx', '&state=unanswered')).toEqual(['waiting lynx']);
    expect(await search('lynx', '&state=all')).toEqual(['settled lynx', 'waiting lynx']);
  });

  it('finds an item by text that is only in its summary', async () => {
    await write(raised('the quokka decision', 'plain body'));
    await write(raised('another thing', 'plain body'));
    await write(raised('third thing', 'plain body'));

    expect(await search('quokka')).toEqual(['the quokka decision']);
  });

  it('finds an item written after another, without a restart', async () => {
    await write(raised('first wombat', 'x'));

    expect(await search('wombat')).toEqual(['first wombat']);

    await write(raised('second wombat', 'x'));
    await write(raised('unrelated', 'a wombat in the body'));

    expect(await search('wombat')).toEqual(['first wombat', 'second wombat', 'unrelated']);
  });

  it('ignores case in English', async () => {
    await write(raised('Deploy the Gateway', 'x'));
    await write(raised('other', 'x'));
    await write(raised('thing', 'x'));

    expect(await search('deploy the gateway')).toEqual(['Deploy the Gateway']);
    expect(await search('GATEWAY')).toEqual(['Deploy the Gateway']);
  });

  it('finds Japanese by a substring of two characters and by one of three or more', async () => {
    await write(raised('データベースの移行', '本番環境への反映手順を確認してください'));
    await write(raised('ログの整理', '古いファイルを削除する'));
    await write(raised('English only', 'nothing'));

    expect(await search('移行')).toEqual(['データベースの移行']);
    expect(await search('反映')).toEqual(['データベースの移行']);
    expect(await search('ファイル')).toEqual(['ログの整理']);
    expect(await search('本番環境へ')).toEqual(['データベースの移行']);
    expect(await search('整理と削除')).toEqual([]);
  });

  it('searches closed items with closed=true and open ones without it', async () => {
    await write(raised('open lemur', 'x'));
    const retired = await write(raised('closed lemur', 'x'));
    await write(raised('closed other', 'x'));

    const closing = await post(`/api/items/${retired.id}/close`, { sender: SENDER });

    expect(closing.status).toBe(200);

    expect(await search('lemur')).toEqual(['open lemur']);
    expect(await search('lemur', '&closed=true')).toEqual(['closed lemur']);
    expect(await search('other', '&closed=true')).toEqual([]);
  });

  it('narrows together with the other filters', async () => {
    await write(raised('shared otter', 'x', { repository: 'fuda' }));
    await write(raised('shared otter two', 'x', { repository: 'other' }));
    await write(raised('fuda only', 'x', { repository: 'fuda' }));

    expect(await search('otter', '&attribution=repository:fuda')).toEqual(['shared otter']);
    expect(await search('otter', '&recipient=session:nobody')).toEqual([]);
    expect(await search('otter', '&recipient=person')).toEqual(['shared otter', 'shared otter two']);
  });

  describe('characters that mean something to a pattern', () => {
    it('finds a percent sign as a percent sign', async () => {
      await write(raised('raised 50% of the budget', 'x'));
      await write(raised('50 files moved', 'x'));
      await write(raised('plain', 'x'));

      expect(await search('50%')).toEqual(['raised 50% of the budget']);
      expect(await search('%')).toEqual(['raised 50% of the budget']);
    });

    it('finds an underscore as an underscore', async () => {
      await write(raised('tmp 5_ left', 'x'));
      await write(raised('tmp 50 left', 'x'));
      await write(raised('plain', 'x'));

      expect(await search('5_')).toEqual(['tmp 5_ left']);
      expect(await search('_')).toEqual(['tmp 5_ left']);
    });

    it('takes every special character in a term literally, not only the first', async () => {
      await write(raised('ratio 5%_x kept', 'x'));
      await write(raised('ratio 5%ax kept', 'x'));
      await write(raised('plain', 'x'));

      expect(await search('5%_x')).toEqual(['ratio 5%_x kept']);
    });

    it('finds a backslash as a backslash', async () => {
      await write(raised('see C:\\temp', 'x'));
      await write(raised('see C:temp', 'x'));
      await write(raised('see C:/temp', 'x'));

      expect(await search('C:\\temp')).toEqual(['see C:\\temp']);
      expect(await search('\\')).toEqual(['see C:\\temp']);
    });
  });

  describe('a search that is refused', () => {
    it.each([
      ['empty', ''],
      ['one space', '%20'],
      ['spaces and a tab', '%20%09%20'],
      ['201 characters', 'a'.repeat(201)],
    ])('is a 400 naming the query when it is %s', async (_name, value) => {
      await write(raised('anything', 'x'));

      const response = await app.request(`/api/items?search=${value}`);

      expect(response.status).toBe(400);

      const body = (await response.json()) as { error: string; problems: { path: unknown[] }[] };

      expect(body.error).toBe('the query is not usable');
      expect(body.problems.map((problem) => problem.path)).toEqual([['search']]);
    });

    it('takes exactly 200 characters', async () => {
      await write(raised('a'.repeat(200), 'x'));
      await write(raised('b', 'x'));
      await write(raised('c', 'x'));

      expect(await search('a'.repeat(200))).toEqual(['a'.repeat(200)]);
    });
  });
});

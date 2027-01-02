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

describe.skipIf(!url)('the closed list and what a response carries', () => {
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

    return (await response.json()) as { id: string; sections: { id: string }[] };
  };

  const close = async (id: string) => {
    expect((await post(`/api/items/${id}/close`, { sender: SENDER })).status).toBe(200);
  };

  const listed = async (query: string): Promise<string[]> => {
    const response = await app.request(`/api/items?${query}`);

    expect(response.status).toBe(200);

    const { items } = (await response.json()) as { items: { summary: string }[] };

    return items.map((item) => item.summary).toSorted();
  };

  const reportsOnly = (summary: string) => ({
    summary,
    sender: SENDER,
    attribution: {},
    sections: [{ kind: 'report', body: { text: 'nothing to answer' } }],
  });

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

  const seedClosed = async () => {
    const waiting = await write(raised('closed still waiting', 'x'));
    const answered = await write(raised('closed fully answered', 'x'));
    const reports = await write(reportsOnly('closed reports only'));

    const replied = await post(`/api/sections/${answered.sections[0]?.id}/reply`, {
      reply: { text: 'done' },
    });

    expect(replied.status).toBe(200);

    for (const item of [waiting, answered, reports]) await close(item.id);
  };

  it('lists every closed item with closed=true and no state, answered and report-only included', async () => {
    await seedClosed();

    expect(await listed('closed=true')).toEqual([
      'closed fully answered',
      'closed reports only',
      'closed still waiting',
    ]);
  });

  it('still applies an explicit state to the closed list', async () => {
    await seedClosed();

    expect(await listed('closed=true&state=unanswered')).toEqual(['closed still waiting']);
  });

  it('keeps the default state on the open list when closed is absent', async () => {
    await write(raised('open waiting', 'x'));
    await write(reportsOnly('open reports only'));

    expect(await listed('')).toEqual(['open waiting']);
  });

  it('never carries the search column in a response', async () => {
    const response = await post('/api/items', raised('a summary', 'a body'));
    const created = (await response.json()) as { id: string };

    expect(response.status).toBe(201);
    expect(created).not.toHaveProperty('searchText');

    const list = (await (await app.request('/api/items')).json()) as { items: object[] };

    expect(list.items).toHaveLength(1);
    expect(list.items[0]).not.toHaveProperty('searchText');

    const one = await app.request(`/api/items/${created.id}`);

    expect(one.status).toBe(200);
    expect(await one.json()).not.toHaveProperty('searchText');

    // Closing answers with the item too, from another repository.
    const closed = await post(`/api/items/${created.id}/close`, { sender: 'person' });
    const body = (await closed.json()) as { closedAt: string | null };

    expect(closed.status).toBe(200);
    expect(body.closedAt).not.toBeNull();
    expect(body).not.toHaveProperty('searchText');
  });
});

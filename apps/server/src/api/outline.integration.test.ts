import type { Outline } from '@fuda/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { type Change, createChanges } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository } from '../repository/imports.ts';
import { createItemRepository } from '../repository/items.ts';
import { createMessageRepository } from '../repository/messages.ts';
import { createNodeRepository, type Node } from '../repository/nodes.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const at = (text: string, under: number | null, priority: number | null = null) => ({
  text,
  under,
  priority,
});
const MAP: Outline = [at('centre', null), at('a', 0, 1), at('a1', 1), at('a2', 1, 4), at('b', 0)];

describe.skipIf(!url)('a tree coming in from XMind and going out as markdown', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const published: Change[] = [];

  const post = async <T>(path: string, body: unknown) => {
    const response = await app.request(`/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: (await response.json()) as T };
  };
  const bring = (parentId: string | null, nodes: unknown, over = {}) =>
    post<{ nodeId: string; reason?: string }>('/import/xmind', { parentId, nodes, ...over });
  const add = async (text: string, over = {}) => (await post<Node>('/nodes', { text, ...over })).body;
  const exported = (query = '') => app.request(`/api/export.md${query}`);
  const tree = async () => ((await (await app.request('/api/nodes')).json()) as { nodes: Node[] }).nodes;

  beforeAll(async () => {
    database = createDatabase(url as string);
    const changes = createChanges();
    changes.listen((change) => published.push(change));
    await runMigrations(database);
    const settings = { personIdentity: 'person', timeZone: 'Asia/Tokyo' };
    const nodes = createNodeRepository(database, {
      ...settings,
      taskStallAfterMs: 259_200_000,
      handTimeoutMs: 120_000,
    });
    const items = createItemRepository(database);
    app = createApp({
      access: accessFor(),
      probeDatabase: database.probe,
      repository: items,
      answering: createAnsweringRepository(database),
      activity: createActivityRepository(database),
      pickup: createPickupRepository(database, { staleAfterMs: 1_800_000 }),
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
      imports: createImportRepository(database, settings),
      messages: createMessageRepository(database, { items, personIdentity: 'person' }),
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

  it('is plain nodes, last under the node it was to go under', async () => {
    const home = await add('home');
    await add('already there', { parentId: home.id });
    published.length = 0;

    const { status, body } = await bring(home.id, MAP);

    expect(status).toBe(201);
    expect(published).toEqual([{ type: 'node.changed', nodeId: body.nodeId }]);
    expect(await (await exported(`?root=${home.id}`)).text()).toBe(
      '- home\n  - already there\n  - centre\n    - a\n      - a1\n      - a2\n    - b\n',
    );
    const brought = new Map((await tree()).map((node) => [node.text, node]));
    expect(brought.get('centre')).toMatchObject({ id: body.nodeId, parentId: home.id });
    expect(brought.get('a')).toMatchObject({
      markers: ['priority-1'],
      role: null,
      taskState: null,
      addedBy: 'person',
    });
    expect(brought.get('a2')?.markers).toEqual(['priority-4']);
  });

  it('goes to the top when asked to, as often as asked', async () => {
    await add('first');
    await bring(null, MAP);
    await bring(null, [at('again', null)]);

    const top = (await tree()).filter((node) => node.parentId === null).map((node) => node.text);
    expect(top).toEqual(['first', 'centre', 'again']);
  });

  it('may be larger than one insert can be', async () => {
    const many = [at('centre', null), ...Array.from({ length: 9_000 }, (_, n) => at(`n${n}`, n % 900))];
    expect((await bring(null, many)).status).toBe(201);
    expect(await database.sql`select count(*)::int as count from nodes`).toMatchObject([{ count: 9_001 }]);
  }, 60_000);

  it('writes nothing under a node that is not there, for an agent, or when it is no tree', async () => {
    const [missing, agent, loose, empty] = [
      await bring('00000000-0000-4000-8000-000000000000', MAP),
      await bring(null, MAP, { sender: 'session:worker' }),
      await bring(null, [at('a', null), at('b', null)]),
      await bring(null, []),
    ];

    expect([missing.status, missing.body.reason]).toEqual([404, 'no_such_parent']);
    expect([agent.status, agent.body.reason]).toEqual([403, 'person_only']);
    expect([loose.status, empty.status]).toEqual([400, 400]);
    expect(await tree()).toEqual([]);
    expect(published).toEqual([]);
  });

  it('comes out as a file, with the tasks as boxes', async () => {
    const project = await add('project', { role: 'project' });
    await add('do it', { role: 'task', parentId: project.id, note: 'because' });

    const response = await exported();

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(response.headers.get('content-disposition')).toContain('attachment');
    expect(await response.text()).toBe('- project\n  - [ ] do it\n    > because\n');
  });

  it('comes out from a node that is there', async () => {
    expect((await exported('?root=00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await exported('?root=x')).status).toBe(400);
  });
});

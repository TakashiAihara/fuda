import type { KaneoTask, KaneoWorkspace } from '@fuda/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { type Change, createChanges } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository, type Imported } from '../repository/imports.ts';
import { createItemRepository } from '../repository/items.ts';
import { createMessageRepository } from '../repository/messages.ts';
import { createNodeRepository, type Node, type NodeDetail } from '../repository/nodes.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const task = (id: string, over: Partial<KaneoTask> = {}): KaneoTask => ({
  id,
  number: 1,
  title: `task ${id}`,
  description: null,
  status: 'to-do',
  columnName: 'To Do',
  final: false,
  priority: 'no-priority',
  dueAt: null,
  dueTimeZone: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  changedAt: '2026-11-01T00:00:00.000Z',
  comments: [],
  ...over,
});
const comment = (content: string, createdAt: string, authorId = 'claude') => ({
  authorId,
  authorName: authorId === 'me' ? 'Me' : 'Claude',
  content,
  createdAt,
});
const workspace = (tasks: KaneoTask[], over: Partial<KaneoWorkspace> = {}): KaneoWorkspace => ({
  id: 'w1',
  name: 'Acme',
  description: null,
  projects: [{ id: 'p1', key: 'fuda', name: 'fuda', description: 'the queue', archived: false, tasks }],
  ...over,
});

describe.skipIf(!url)('importing from Kaneo over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const published: Change[] = [];

  const get = async <T>(path: string) => (await (await app.request(`/api${path}`)).json()) as T;
  const send = async (data: unknown, over: Record<string, unknown> = {}) => {
    const response = await app.request('/api/import/kaneo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data, personUser: 'me', backupName: 'kaneo-w1.json', ...over }),
    });
    return {
      status: response.status,
      body: (await response.json()) as Imported & { error?: string; reason?: string },
    };
  };
  const tree = async () => (await get<{ nodes: Node[] }>('/nodes')).nodes;
  const byText = async (text: string) => {
    const found = (await tree()).find((node) => node.text === text);
    if (found === undefined) throw new Error(`no node called ${text}`);
    return get<NodeDetail & { note: string | null }>(`/nodes/${found.id}`);
  };
  const rows = async () => {
    const [counted] = await database.sql`select
      (select count(*)::int from nodes) as nodes, (select count(*)::int from items) as items,
      (select count(*)::int from imports) as imports, (select count(*)::int from senders) as senders`;
    return counted;
  };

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
    app = createApp({
      access: accessFor(),
      probeDatabase: database.probe,
      repository: createItemRepository(database),
      answering: createAnsweringRepository(database),
      activity: createActivityRepository(database),
      pickup: createPickupRepository(database, { staleAfterMs: 1_800_000 }),
      nodes,
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: settings.personIdentity }),
      imports: createImportRepository(database, settings),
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

  it('brings a workspace over as projects under one project, with their tasks', async () => {
    const { status, body } = await send(
      workspace([
        task('t1', { title: 'first', description: 'why\nand how', priority: 'high', number: 20 }),
        task('t2', { title: 'second', dueAt: '2027-01-07T15:00:00.000Z' }),
      ]),
    );

    expect(status).toBe(201);
    expect(body.counts).toMatchObject({ projects: 1, tasks: 2, comments: 0 });
    const first = await byText('first');
    expect(first).toMatchObject({
      note: 'why\nand how',
      markers: ['priority-2'],
      taskState: 'not_started',
      workedSince: null,
      addedBy: 'person',
      addedAt: '2026-10-01T00:00:00.000Z',
      importedFrom: { source: 'kaneo', workspace: 'w1', project: 'p1', key: 'fuda', task: 't1', number: 20 },
    });
    expect(first.path.map((node) => [node.text, node.role])).toEqual([
      ['Acme', 'project'],
      ['fuda', 'project'],
    ]);
    expect((await byText('second')).dueOn).toBe('2027-01-08');
    // In the order they came.
    expect((await tree()).filter((node) => node.role === 'task').map((node) => node.text)).toEqual([
      'first',
      'second',
    ]);
    expect(published).toEqual([{ type: 'node.changed', nodeId: body.nodeId }]);
  });

  it('keeps what is done done, and has the person hold what is in progress', async () => {
    const { body } = await send(
      workspace([
        task('t1', { title: 'finished', status: 'done', columnName: 'Done', final: true }),
        task('t2', { title: 'going', status: 'in-progress', columnName: 'In Progress' }),
        task('t3', { title: 'reviewed', status: 'in-review', columnName: 'In Review' }),
        task('t4', { title: 'put away', status: 'archived', columnName: null }),
      ]),
      { doneColumns: ['archived'] },
    );

    expect(body.counts.states).toEqual({ done: 2, in_progress: 1, not_started: 1 });
    expect(await byText('finished')).toMatchObject({
      taskState: 'done',
      finishedBy: 'person',
      finishedAt: '2026-11-01T00:00:00.000Z',
      workedSince: '2026-11-01T00:00:00.000Z',
    });
    expect(await byText('going')).toMatchObject({
      taskState: 'in_progress',
      heldBy: 'person',
      heldAt: '2026-11-01T00:00:00.000Z',
      // The person's own is never marked, however old.
      stalled: false,
    });
    expect((await byText('reviewed')).taskState).toBe('not_started');
    expect((await byText('put away')).taskState).toBe('done');
    expect(body.inProgress).toEqual([{ id: (await byText('going')).id, text: 'going', project: 'fuda' }]);
  });

  it('brings comments over as the history of their task, asking nobody for anything', async () => {
    await send(
      workspace([
        task('t1', {
          title: 'talked about',
          comments: [
            comment('second', '2026-10-03T00:00:00.000Z', 'me'),
            comment('<!-- mark -->\nfirst\nand more', '2026-10-02T00:00:00.000Z'),
          ],
        }),
      ]),
    );

    const detail = await byText('talked about');
    expect(detail.items.map((item) => [item.summary, item.sender, item.createdAt])).toEqual([
      ['first', 'kaneo:Claude', '2026-10-02T00:00:00.000Z'],
      ['second', 'person', '2026-10-03T00:00:00.000Z'],
    ]);
    // Not work on it, but history all the same.
    expect([detail.workedSince, detail.movedAt]).toEqual([null, null]);
    expect((await app.request(`/api/nodes/${detail.id}`, { method: 'DELETE' })).status).toBe(409);

    expect((await get<{ items: unknown[] }>('/items')).items).toEqual([]);
    expect((await get<{ items: unknown[] }>('/items?state=all&search=and%20more')).items).toHaveLength(1);
    const listed = await database.sql`select sender, via from senders`;
    expect(listed.map((row) => [row['sender'], row['via']])).toEqual([['kaneo:Claude', 'import']]);
  });

  it('is done once for a workspace, even when it is deleted since', async () => {
    const { body } = await send(workspace([task('t1')]));
    expect(await get('/import/kaneo?workspace=w1')).toEqual({ importedAt: expect.any(String) });
    expect(await get('/import/kaneo?workspace=w2')).toEqual({ importedAt: null });

    await app.request(`/api/nodes/${body.nodeId}`, { method: 'DELETE' });
    expect(await tree()).toEqual([]);

    const again = await send(workspace([task('t1')]));
    expect([again.status, again.body.reason]).toEqual([409, 'already_imported']);
    expect((await send(workspace([task('t1')], { id: 'w2' }))).status).toBe(201);
  });

  it('goes through once when it is sent twice at the same time', async () => {
    const outcomes = await Promise.all([send(workspace([task('t1')])), send(workspace([task('t1')]))]);

    expect(outcomes.map((outcome) => outcome.status).toSorted()).toEqual([201, 409]);
    expect(await rows()).toMatchObject({ nodes: 3, imports: 1 });
  });

  it('leaves nothing behind when what it stored is not what it read', async () => {
    // One task twice, as reading a board that moves could give it.
    const { status, body } = await send(
      workspace([task('t1', { comments: [comment('x', '2026-10-02T00:00:00.000Z')] }), task('t1')]),
    );

    expect([status, body.reason]).toEqual([409, 'mismatch']);
    expect(await rows()).toEqual({ nodes: 0, items: 0, imports: 0, senders: 0 });
    expect(published).toEqual([]);
  });

  it('leaves nothing behind when the same thing was read twice, word for word', async () => {
    const twice = workspace([task('t1')]);
    const [project] = twice.projects;
    const outcomes = [
      await send(workspace([task('t1'), task('t1')])),
      await send({
        ...twice,
        projects: [
          { ...project, tasks: [] },
          { ...project, tasks: [] },
        ],
      }),
    ];

    expect(outcomes.map(({ status, body }) => [status, body.reason])).toEqual([
      [409, 'mismatch'],
      [409, 'mismatch'],
    ]);
    expect(await rows()).toMatchObject({ nodes: 0, imports: 0 });
  });

  it('takes more than one statement holds', async () => {
    const many = Array.from({ length: 1500 }, (_, index) =>
      task(`t${index}`, { comments: [comment(`c${index}`, '2026-10-02T00:00:00.000Z')] }),
    );

    expect((await send(workspace(many))).body.counts).toMatchObject({ tasks: 1500, comments: 1500 });
    // Each task under its own number, each comment under its own task.
    const [stored] = await database.sql`select count(*)::int as count,
        count(*) filter (where nodes.imported_from ->> 'task' <> replace(items.summary, 'c', 't')
          or nodes.text <> 'task ' || (nodes.imported_from ->> 'task')
          or sections.body ->> 'text' <> items.summary)::int as astray
      from nodes join items on items.task_node_id = nodes.id join sections on sections.item_id = items.id`;
    expect(stored).toEqual({ count: 1500, astray: 0 });
  });

  it('refuses what is not one, and anybody but the person', async () => {
    expect((await send({ id: 'w1' })).status).toBe(400);
    expect((await send(workspace([]), { sender: 'session:a' })).status).toBe(403);
    expect((await app.request('/api/import/kaneo')).status).toBe(400);
  });
});

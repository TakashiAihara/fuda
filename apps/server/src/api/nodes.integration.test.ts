import { CLIENT_HEADER } from '@fuda/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { type Change, type Changes, createChanges, type Hand } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository } from '../repository/imports.ts';
import { createItemRepository } from '../repository/items.ts';
import { createMessageRepository } from '../repository/messages.ts';
import { createNodeRepository, type ListedTask, type Node, type NodeDetail } from '../repository/nodes.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const AGENT = 'session:a';
const OTHER = 'session:b';
const UNKNOWN = '019ff5f5-a041-7cae-b500-fd404389868b';
const DAY = 86_400_000;

type Answer<T = Record<string, unknown>> = { status: number; body: T };
type Refusal = { error: string; reason?: string; node?: Node; protected?: { id: string }[] };
type TaskAnswer = Node & { nextRound: Node | null };

const texts = (nodes: { text: string }[]) => nodes.map((node) => node.text);

/** The mind map and its tasks through the HTTP entry point, as the screen and an agent hold it. */
describe.skipIf(!url)('nodes and tasks over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const published: Change[] = [];
  let changes: Changes;

  const send = async <T>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await app.request(`/api${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T };
  };

  /** Adds a node as the person, and fails the test when that is refused. */
  const add = async (node: Record<string, unknown> = {}): Promise<Node> => {
    const { status, body } = await send<Node>('POST', '/nodes', { text: 'a node', ...node });
    expect(status).toBe(201);
    return body;
  };
  const project = (node: Record<string, unknown> = {}) =>
    add({ role: 'project', text: 'a project', ...node });
  const task = (node: Record<string, unknown> = {}) => add({ role: 'task', text: 'a task', ...node });
  const operate = (id: string, operation: string, sender?: string) =>
    send<TaskAnswer & Refusal>(
      'POST',
      `/tasks/${id}/${operation}`,
      sender === undefined ? undefined : { sender },
    );
  const read = async (id: string) => (await send<NodeDetail>('GET', `/nodes/${id}`)).body;
  const tree = async (query = '') => (await send<{ nodes: Node[] }>('GET', `/nodes${query}`)).body.nodes;
  const tasks = async (query = '') =>
    (await send<{ tasks: ListedTask[] }>('GET', `/tasks${query}`)).body.tasks;
  const item = (its: Record<string, unknown>) =>
    send<Refusal & { id: string; taskNodeId: string | null; unlinkedTaskNodeId?: string }>('POST', '/items', {
      summary: 'an item',
      sections: [{ kind: 'report', body: { text: 'did it' } }],
      ...its,
    });
  const line = (its: Record<string, unknown>) =>
    send<Refusal & { taskNodeId: string | null; unlinkedTaskNodeId?: string }>('POST', '/activity', {
      text: 'a line',
      ...its,
    });

  beforeAll(async () => {
    database = createDatabase(url as string);
    changes = createChanges();
    changes.listen((change) => published.push(change));
    await runMigrations(database);
    const nodes = createNodeRepository(database, {
      personIdentity: 'person',
      taskStallAfterMs: 3 * DAY,
      handTimeoutMs: 120_000,
      timeZone: 'Asia/Tokyo',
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

  describe('adding', () => {
    it('stores what the person gave, says who added it, and tells the screens', async () => {
      const node = await add({
        role: 'task',
        text: 'move the reader',
        note: 'behind the interface',
        links: [{ url: 'https://example.com/design', title: 'the design' }],
        markers: ['priority-2', 'star'],
        recipient: AGENT,
        dueOn: '2027-01-08',
        plannedOn: '2027-01-31',
        plannedTime: '09:30',
        repeat: { every: 1, unit: 'month' },
      });

      expect(node).toMatchObject({
        text: 'move the reader',
        note: 'behind the interface',
        markers: ['priority-2', 'star'],
        taskState: 'not_started',
        plannedTime: '09:30',
        // Written down now: after February the date alone would say the 28th.
        repeat: { every: 1, unit: 'month', anchorDay: 31 },
        addedBy: 'person',
        changedBy: 'person',
        stalled: false,
      });
      expect(await read(node.id)).toMatchObject(node);
      expect(published).toEqual([{ type: 'node.changed', nodeId: node.id }]);
    });

    it('puts siblings where it is told to, last when it is not', async () => {
      const b = await add({ text: 'b' });
      await add({ text: 'd' });
      await add({ text: 'a', place: 'first' });
      await add({ text: 'c', place: { after: b.id } });

      expect(texts(await tree())).toEqual(['a', 'b', 'c', 'd']);
    });

    it('keeps every one of many added at once, each in its own place', async () => {
      const parent = await add();
      await Promise.all(
        Array.from({ length: 20 }, (_, index) => add({ parentId: parent.id, text: `${index}` })),
      );

      expect(await tree(`?root=${parent.id}`)).toHaveLength(21);
    });

    it.each([
      [{ text: '' }, 400],
      [{ text: 'x', dueOn: '2027-01-01' }, 400],
      [{ text: 'x', colour: 'red' }, 400],
      [{ text: 'x', parentId: UNKNOWN }, 404],
      [{ text: 'x', place: { after: UNKNOWN } }, 409],
      [{ text: 'x', place: 'middle' }, 400],
    ])('refuses %j with %i', async (node, status) => {
      expect((await send('POST', '/nodes', node)).status).toBe(status);
      expect(published).toEqual([]);
    });
  });

  describe('filing, as an agent', () => {
    const file = (node: Record<string, unknown>) =>
      send<Node & Refusal>('POST', '/nodes', { sender: AGENT, ...node });

    it('puts a project at the top and a task under it, at any depth', async () => {
      const filed = await file({ role: 'project', text: 'fuda' });
      expect(filed.status).toBe(201);
      const plain = await add({ parentId: filed.body.id, text: 'the screen' });

      const { status, body } = await file({ role: 'task', parentId: plain.id, text: 'draw it', priority: 1 });

      expect(status).toBe(201);
      expect(body).toMatchObject({ markers: ['priority-1'], addedBy: AGENT, taskState: 'not_started' });
    });

    it('refuses a task that is under no project, and a project among plain ideas', async () => {
      const plain = await add();

      for (const role of ['task', 'project']) {
        const { status, body } = await file({ role, parentId: plain.id, text: 'x' });
        expect([status, body.reason]).toEqual([403, 'not_fileable']);
      }
    });

    it('refuses a plain node, and what only the person sets', async () => {
      const { id } = await project();

      expect((await file({ text: 'an idea' })).status).toBe(400);
      expect((await file({ role: 'task', parentId: id, text: 'x', markers: ['flag'] })).status).toBe(400);
      expect((await file({ role: 'task', parentId: id, text: 'x', place: 'first' })).status).toBe(400);
    });
  });

  describe('reading', () => {
    it('answers the subtree, as deep as asked', async () => {
      const top = await add({ text: 'top' });
      const middle = await add({ parentId: top.id, text: 'middle' });
      await add({ parentId: middle.id, text: 'bottom' });
      await add({ text: 'beside' });

      expect(texts(await tree()).toSorted()).toEqual(['beside', 'bottom', 'middle', 'top']);
      expect(texts(await tree('?depth=0'))).toEqual(['top', 'beside']);
      expect(texts(await tree(`?root=${top.id}`)).toSorted()).toEqual(['bottom', 'middle', 'top']);
      expect(texts(await tree(`?root=${top.id}&depth=1`)).toSorted()).toEqual(['middle', 'top']);
    });

    it('answers a node with where it is', async () => {
      const top = await project({ text: 'top' });
      const middle = await add({ parentId: top.id, text: 'middle' });
      const { id } = await task({ parentId: middle.id });

      expect((await read(id)).path).toEqual([
        { id: top.id, text: 'top', role: 'project' },
        { id: middle.id, text: 'middle', role: null },
      ]);
    });

    it('tells an unknown node from something that is no id', async () => {
      expect((await send('GET', `/nodes/${UNKNOWN}`)).status).toBe(404);
      expect((await send('GET', `/nodes?root=${UNKNOWN}`)).status).toBe(404);
      expect((await send('GET', '/nodes/7')).status).toBe(400);
      expect((await send('POST', '/tasks/7/take')).status).toBe(400);
      expect((await send('POST', `/tasks/${UNKNOWN}/take`)).status).toBe(404);
    });
  });

  describe('editing', () => {
    const edit = (id: string, patch: Record<string, unknown>) =>
      send<Node & Refusal>('PATCH', `/nodes/${id}`, patch);
    const filed = async () => {
      const { id } = await project();
      return (
        await send<Node>('POST', '/nodes', { sender: AGENT, role: 'task', parentId: id, text: 'filed' })
      ).body;
    };

    it('changes what it names and leaves the rest', async () => {
      const node = await task({ note: 'why', plannedOn: '2027-01-04', plannedTime: '09:00' });

      const { body } = await edit(node.id, { text: 'better', plannedTime: '10:00' });

      expect(body).toMatchObject({
        text: 'better',
        note: 'why',
        plannedOn: '2027-01-04',
        plannedTime: '10:00',
      });
      expect((await edit(node.id, { note: null, plannedOn: null })).body).toMatchObject({
        note: null,
        plannedOn: null,
        plannedTime: null,
      });
    });

    it('is open to the agent that filed a task until the person edits it', async () => {
      const node = await filed();

      expect((await edit(node.id, { sender: AGENT, text: 'clearer' })).body).toMatchObject({
        text: 'clearer',
        changedBy: AGENT,
        personEditedAt: null,
      });
      expect((await edit(node.id, { sender: OTHER, text: 'mine now' })).status).toBe(403);
      expect((await edit(node.id, { sender: AGENT, dueOn: '2027-01-04' })).status).toBe(400);

      expect((await edit(node.id, { text: "the person's words" })).body.personEditedAt).not.toBeNull();
      const after = await edit(node.id, { sender: AGENT, text: 'back again' });
      expect([after.status, after.body.reason]).toEqual([403, 'not_yours']);
    });

    it("keeps an agent's text its own when the person changes something else", async () => {
      const node = await filed();

      await edit(node.id, { dueOn: '2027-01-08', text: 'filed' });
      await operate(node.id, 'take');

      expect((await read(node.id)).personEditedAt).toBeNull();
    });

    it('does not count folding a branch away as a change', async () => {
      const node = await filed();

      expect((await edit(node.id, { collapsed: true })).body).toMatchObject({
        collapsed: true,
        changedBy: AGENT,
      });
    });

    it.each([
      ['a due date on a plain node', {}, { dueOn: '2027-01-04' }],
      ['doing on a task', { role: 'task' }, { markers: ['doing'] }],
      ['a planned time without a date', { role: 'task' }, { plannedTime: '09:00' }],
      ['a field that does not exist', {}, { colour: 'red' }],
    ])('refuses %s', async (_name, node, patch) => {
      const { id } = await add(node);

      expect((await edit(id, patch)).status).toBe(400);
    });
  });

  describe('moving', () => {
    const move = (id: string, body: Record<string, unknown>) =>
      send<Node & Refusal>('POST', `/nodes/${id}/move`, body);

    it('takes a node and what is under it anywhere else', async () => {
      const a = await add({ text: 'a' });
      const child = await add({ text: 'child', parentId: a.id });
      const b = await add({ text: 'b' });

      expect((await move(a.id, { parentId: b.id })).status).toBe(200);

      expect((await read(child.id)).path.map((node) => node.text)).toEqual(['b', 'a']);
    });

    it('reorders siblings', async () => {
      const [a, b, c] = [await add({ text: 'a' }), await add({ text: 'b' }), await add({ text: 'c' })];

      await move(a.id, { parentId: null, place: { after: b.id } });
      expect(texts(await tree())).toEqual(['b', 'a', 'c']);
      await move(c.id, { parentId: null, place: 'first' });
      expect(texts(await tree())).toEqual(['c', 'b', 'a']);
    });

    it('refuses to put a node under itself, and an agent moving anything', async () => {
      const a = await add();
      const child = await add({ parentId: a.id });

      for (const parentId of [a.id, child.id]) {
        const { status, body } = await move(a.id, { parentId });
        expect([status, body.reason]).toEqual([409, 'under_itself']);
      }
      expect((await move(child.id, { sender: AGENT, parentId: null })).status).toBe(403);
    });

    it('knows a node by its id in capitals too', async () => {
      const a = await add();
      const child = await add({ parentId: a.id });

      for (const [id, parentId] of [
        [a.id.toUpperCase(), child.id],
        [a.id, child.id.toUpperCase()],
        [a.id, a.id.toUpperCase()],
      ] as const) {
        const { status, body } = await move(id, { parentId });
        expect([status, body.reason]).toEqual([409, 'under_itself']);
      }
    });

    it('lets only one of two moves through that would make a circle together', async () => {
      // Each is fine by itself, so both passing the check at once is the way to
      // a branch nothing reaches any more.
      for (let round = 0; round < 10; round += 1) {
        const a = await add();
        const b = await add();
        const outcomes = await Promise.all([move(a.id, { parentId: b.id }), move(b.id, { parentId: a.id })]);

        expect(outcomes.map((outcome) => outcome.status).toSorted()).toEqual([200, 409]);
      }
    });
  });

  describe('deleting', () => {
    const remove = (id: string, body?: Record<string, unknown>) =>
      send<Refusal & { deleted: string[] }>('DELETE', `/nodes/${id}`, body);

    it('takes the whole branch, and drops the suggestions waiting on it', async () => {
      const top = await add();
      const child = await add({ parentId: top.id });
      await database.sql`insert into suggestions (sender, kind, node_id) values
        (${AGENT}, 'edit', ${child.id}), (${AGENT}, 'add', null)`;

      expect((await remove(top.id)).body.deleted.toSorted()).toEqual([top.id, child.id].toSorted());

      expect(await tree()).toEqual([]);
      const rows = await database.sql`select node_id is null as top, state from suggestions order by top`;
      expect(rows.map((row) => [row['top'], row['state']])).toEqual([
        [false, 'dropped'],
        [true, 'waiting'],
      ]);
    });

    it('is refused when a task under it was worked on, and says which', async () => {
      const top = await add();
      const worked = await task({ parentId: top.id });
      await task({ parentId: top.id });
      await operate(worked.id, 'take', AGENT);
      await operate(worked.id, 'release', AGENT);

      const { status, body } = await remove(top.id);

      expect([status, body.reason]).toEqual([409, 'protected']);
      expect(body.protected).toEqual([{ id: worked.id, text: 'a task' }]);
    });

    it('is not an agent’s to do', async () => {
      const { id } = await add();

      expect((await remove(id, { sender: AGENT })).status).toBe(403);
    });

    it('never takes a task somebody takes at the same moment', async () => {
      for (let round = 0; round < 10; round += 1) {
        const top = await add();
        const { id } = await task({ parentId: top.id });
        const [taken, removed] = await Promise.all([operate(id, 'take', AGENT), remove(top.id)]);

        // One of the two, never both: a session working on a task that is gone.
        expect([
          [200, 409],
          [404, 200],
        ]).toContainEqual([taken.status, removed.status]);
      }
    });

    it('never leaves a filed task without the project it was filed under', async () => {
      for (let round = 0; round < 10; round += 1) {
        const { id } = await project();
        const [filed, removed] = await Promise.all([
          send('POST', '/nodes', { sender: AGENT, role: 'task', parentId: id, text: 'x' }),
          remove(id),
        ]);

        expect(removed.status).toBe(200);
        expect([201, 404]).toContain(filed.status);
        expect(await tree()).toEqual([]);
      }
    });
  });

  describe('what a node is', () => {
    const become = (id: string, body: Record<string, unknown>) =>
      send<Node & Refusal & { made: Node[]; skipped: Node[] }>('POST', `/nodes/${id}/role`, body);

    it('becomes a task that is not started, without its doing marker', async () => {
      const { id } = await add({ markers: ['doing', 'flag'] });

      expect((await become(id, { role: 'task' })).body).toMatchObject({
        role: 'task',
        taskState: 'not_started',
        markers: ['flag'],
      });
    });

    it('goes back, losing what only a task has, as long as nobody worked on it', async () => {
      const { id } = await task({ dueOn: '2027-01-04', recipient: AGENT });

      expect((await become(id, { role: null })).body).toMatchObject({
        role: null,
        taskState: null,
        dueOn: null,
      });
    });

    it('stays a task once there is work in it', async () => {
      const taken = await task();
      await operate(taken.id, 'take', AGENT);
      const advanced = await task();
      await item({ taskNodeId: advanced.id });

      for (const { id } of [taken, advanced]) {
        const { status, body } = await become(id, { role: 'project' });
        expect([status, body.reason]).toEqual([409, 'protected']);
      }
    });

    it('makes the leaves of a branch tasks, and says what it passed over', async () => {
      const top = await add({ text: 'top' });
      const branch = await add({ parentId: top.id, text: 'branch' });
      const leaf = await add({ parentId: branch.id, text: 'leaf' });
      await project({ parentId: top.id });
      published.length = 0;

      const { body } = await become(top.id, { role: 'task', leaves: true });

      expect([texts(body.made), texts(body.skipped)]).toEqual([['leaf'], ['a project']]);
      expect(published).toEqual([{ type: 'node.changed', nodeId: leaf.id }]);
      expect((await tasks()).map((each) => each.text)).toEqual(['leaf']);
      expect((await become(top.id, { role: 'project', leaves: true })).status).toBe(400);
    });

    it('is the person’s to decide', async () => {
      const { id } = await add();

      expect((await become(id, { sender: AGENT, role: 'task' })).status).toBe(403);
    });

    it('stops being the next round when it stops being a task', async () => {
      const first = await task({ repeat: { monthDay: 1 } });
      const { nextRound } = (await operate(first.id, 'finish')).body;

      await become(nextRound?.id ?? '', { role: null });

      expect((await read(first.id)).nextRoundId).toBeNull();
    });
  });

  describe('working on a task', () => {
    it('goes from taken to done, and tells the screens each time', async () => {
      const { id } = await task();
      published.length = 0;

      const taken = await operate(id, 'take', AGENT);
      expect(taken.body).toMatchObject({ taskState: 'in_progress', heldBy: AGENT, changedBy: AGENT });
      const finished = await operate(id, 'finish', AGENT);
      expect(finished.body).toMatchObject({
        taskState: 'done',
        heldBy: null,
        finishedBy: AGENT,
        nextRound: null,
      });

      expect(published.map((change) => change.type)).toEqual([
        'node.changed',
        // Taking is said as a line, in the agent's name.
        'activity.written',
        'node.changed',
      ]);
    });

    it('answers a refusal with why, and with the task as it is', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);

      const { status, body } = await operate(id, 'take', OTHER);

      expect(status).toBe(409);
      expect(body.reason).toBe('wrong_state');
      expect(body.node).toMatchObject({ id, heldBy: AGENT });
    });

    it('does not take a node that is no task', async () => {
      const { id } = await add();

      const { status, body } = await operate(id, 'take', AGENT);

      expect([status, body.reason]).toEqual([409, 'not_a_task']);
    });

    it('goes to one of many sessions that take it at once', async () => {
      const { id } = await task();
      const senders = Array.from({ length: 10 }, (_, index) => `session:${index}`);

      const outcomes = await Promise.all(senders.map((sender) => operate(id, 'take', sender)));
      const winners = outcomes.filter((outcome) => outcome.status === 200);

      expect(winners).toHaveLength(1);
      expect((await read(id)).heldBy).toBe(winners[0]?.body.heldBy);
    });

    it('can be taken over by the person, who is told apart from taking it', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);

      expect((await operate(id, 'take')).status).toBe(409);
      expect((await operate(id, 'take-over', OTHER)).body.reason).toBe('person_only');
      expect((await operate(id, 'take-over')).body.heldBy).toBe('person');
      expect((await operate(id, 'finish', AGENT)).body.reason).toBe('not_the_holder');
    });

    it('can be released and reopened', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);
      expect((await operate(id, 'release')).body).toMatchObject({ taskState: 'not_started', heldBy: null });
      await operate(id, 'finish');
      expect((await operate(id, 'reopen')).body).toMatchObject({
        taskState: 'not_started',
        finishedBy: null,
      });
    });
  });

  describe('a task that repeats', () => {
    it('has its next round right after it once it is done, and only once', async () => {
      const parent = await project();
      const first = await task({
        parentId: parent.id,
        text: 'water the plants',
        // Far enough ahead that the day the test runs on does not matter.
        plannedOn: '2099-01-31',
        dueOn: '2099-02-02',
        repeat: { every: 1, unit: 'month' },
      });
      await task({ parentId: parent.id, text: 'something else' });

      const { nextRound } = (await operate(first.id, 'finish')).body;

      expect(nextRound).toMatchObject({
        text: 'water the plants',
        taskState: 'not_started',
        plannedOn: '2099-02-28',
        dueOn: '2099-03-02',
        repeat: { every: 1, unit: 'month', anchorDay: 31 },
      });
      expect(texts((await tree(`?root=${parent.id}`)).filter((node) => node.parentId !== null))).toEqual([
        'water the plants',
        'water the plants',
        'something else',
      ]);

      await operate(first.id, 'reopen');
      expect((await operate(first.id, 'finish')).body.nextRound).toBeNull();

      await send('DELETE', `/nodes/${nextRound?.id}`);
      await operate(first.id, 'reopen');
      expect((await operate(first.id, 'finish')).body.nextRound).not.toBeNull();
    });

    it('has one next round, right after it, however much happens at once', async () => {
      for (let round = 0; round < 10; round += 1) {
        const parent = await project();
        const first = await task({ parentId: parent.id, text: 'first', repeat: { every: 1, unit: 'day' } });
        const last = await task({ parentId: parent.id, text: 'last' });

        const [one, two, moved] = await Promise.all([
          operate(first.id, 'finish'),
          operate(first.id, 'finish'),
          send('POST', `/nodes/${last.id}/move`, { parentId: parent.id, place: { after: first.id } }),
          task({ parentId: parent.id, text: 'added' }),
        ]);
        expect([one.status, two.status].toSorted()).toEqual([200, 409]);
        expect(moved.status).toBe(200);

        const under = (await tree(`?root=${parent.id}`)).filter((node) => node.parentId !== null);
        expect(texts(under).toSorted()).toEqual(['added', 'first', 'first', 'last']);
        expect(new Set(under.map((node) => node.position)).size).toBe(4);
      }
    });
  });

  describe('advancing a task', () => {
    it('is an item or a line naming it, by whoever holds it', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);
      const { movedAt, changedAt } = await read(id);
      expect(movedAt).toBeNull();
      published.length = 0;

      const written = await item({ sender: AGENT, taskNodeId: id });
      expect([written.status, written.body.taskNodeId]).toEqual([201, id]);
      expect(published).toContainEqual({ type: 'node.changed', nodeId: id });
      const moved = (await read(id)).movedAt;
      expect(moved).not.toBeNull();

      published.length = 0;
      const said = await line({ sender: AGENT, taskNodeId: id });
      expect(published).toContainEqual({ type: 'node.changed', nodeId: id });
      expect([said.status, said.body.taskNodeId]).toEqual([201, id]);
      const detail = await read(id);
      expect(String(detail.movedAt) > String(moved)).toBe(true);
      expect(detail.items.map((each) => each.id)).toEqual([written.body.id]);
      // The task itself was not changed, only worked on.
      expect(detail.changedAt).toBe(changedAt);
    });

    it('keeps what an agent wrote after the person took the task over, and says so', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);
      await operate(id, 'take-over');

      for (const write of [item, line]) {
        const { status, body } = await write({ sender: AGENT, taskNodeId: id });
        expect([status, body.taskNodeId, body.unlinkedTaskNodeId]).toEqual([201, null, id]);
      }
      expect((await read(id)).movedAt).toBeNull();
    });

    it('is refused for an agent that never held it, and nothing is stored', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);

      for (const write of [item, line]) {
        const { status, body } = await write({ sender: OTHER, taskNodeId: id });
        expect([status, body.reason]).toEqual([409, 'never_held']);
      }
      const [counted] = await database.sql`select count(*)::int as items from items`;
      expect(counted?.['items']).toBe(0);
    });

    it('is refused for what is not a task', async () => {
      const plain = await add();

      expect((await item({ taskNodeId: plain.id })).status).toBe(409);
      expect((await item({ taskNodeId: UNKNOWN })).status).toBe(404);
      expect((await line({ taskNodeId: UNKNOWN })).status).toBe(404);
    });

    it('is open to the person on any task, and is then work on it', async () => {
      const { id } = await task();

      expect((await item({ taskNodeId: id })).body.taskNodeId).toBe(id);
      expect(await read(id)).toMatchObject({ taskState: 'not_started', movedAt: null });
      expect((await read(id)).workedSince).not.toBeNull();
    });

    it('can be read back as the lines of one task', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);
      await line({ sender: AGENT, taskNodeId: id, text: 'reading' });
      await line({ sender: AGENT, text: 'something else' });

      const { body } = await send<{ activity: { text: string }[] }>('GET', `/activity?taskNodeId=${id}`);

      expect(texts(body.activity)).toEqual(['reading', 'took: a task']);
    });
  });

  describe('the next step', () => {
    const leave = (id: string, text: string, next = true) =>
      item({ sender: AGENT, taskNodeId: id, sections: [{ kind: 'notice', body: { text, next } }] });

    it('is the newest notice left as one, past any other notice', async () => {
      const { id } = await task();
      await operate(id, 'take', AGENT);
      expect((await read(id)).nextStep).toBeNull();

      await leave(id, 'write the test');
      await leave(id, 'make it pass');
      await leave(id, 'for the record', false);

      expect((await read(id)).nextStep).toMatchObject({ text: 'make it pass', sender: AGENT });
      expect((await tasks())[0]?.nextStep?.text).toBe('make it pass');
    });

    it('is only ever a notice', async () => {
      const { status } = await item({ sections: [{ kind: 'report', body: { text: 'x', next: true } }] });

      expect(status).toBe(400);
    });
  });

  describe('the task view', () => {
    it('puts what is in progress first and what is done last, by priority inside', async () => {
      await add({ text: 'not a task' });
      await task({ text: 'no priority' });
      await task({ text: 'low', markers: ['flag', 'priority-4'] });
      await task({ text: 'urgent', markers: ['priority-1'] });
      const held = await task({ text: 'held', markers: ['priority-4'] });
      await operate(held.id, 'take', AGENT);
      const done = await task({ text: 'done', markers: ['priority-1'] });
      await operate(done.id, 'finish');

      expect(texts(await tasks())).toEqual(['held', 'urgent', 'low', 'no priority', 'done']);
      expect(texts(await tasks('?limit=2'))).toEqual(['held', 'urgent']);
    });

    it('names the nearest project', async () => {
      const outer = await project({ text: 'outer' });
      const inner = await project({ text: 'inner', parentId: outer.id });
      const idea = await add({ parentId: inner.id });
      await task({ parentId: idea.id, text: 'inside' });
      await task({ text: 'loose' });

      expect((await tasks()).map((each) => [each.text, each.project?.text])).toEqual([
        ['loose', undefined],
        ['inside', 'inner'],
      ]);
    });

    it('narrows by state, holder, recipient, planned date and place', async () => {
      const place = await project();
      const held = await task({ text: 'held' });
      await operate(held.id, 'take', AGENT);
      await task({ text: 'mine', recipient: AGENT });
      await task({ text: 'planned', plannedOn: '2027-01-10', parentId: place.id });

      expect(texts(await tasks('?state=in_progress'))).toEqual(['held']);
      expect(await tasks('?state=in_progress&state=not_started')).toHaveLength(3);
      expect(texts(await tasks(`?holder=${AGENT}`))).toEqual(['held']);
      expect(texts(await tasks(`?recipient=${AGENT}`))).toEqual(['mine']);
      expect(texts(await tasks('?recipient=')).toSorted()).toEqual(['held', 'planned']);
      expect(texts(await tasks('?planned_from=2027-01-10&planned_to=2027-01-10'))).toEqual(['planned']);
      expect(await tasks('?planned_from=2027-01-11')).toEqual([]);
      expect(texts(await tasks(`?under=${place.id}`))).toEqual(['planned']);
      expect((await send('GET', '/tasks?state=paused')).status).toBe(400);
      expect((await send('GET', '/tasks?planned_from=soon')).status).toBe(400);
    });

    it('marks what an agent holds and went quiet on, until it moves again', async () => {
      const quiet = await task({ text: 'quiet' });
      await operate(quiet.id, 'take', AGENT);
      const own = await task({ text: "the person's" });
      await operate(own.id, 'take');
      await database.sql`update nodes set held_at = now() - interval '4 days' where held_by is not null`;

      expect(texts(await tasks('?stalled=true'))).toEqual(['quiet']);

      await line({ sender: AGENT, taskNodeId: quiet.id });
      expect(await tasks('?stalled=true')).toEqual([]);
    });
  });

  describe('handing a task to a new session', () => {
    const offered: Hand[] = [];
    const connect = () => changes.run((hand) => offered.push(hand));
    const answer = (id: string, what: string, body: unknown) =>
      send<Node & Refusal>('POST', `/tasks/${id}/hand${what}`, body);

    beforeEach(() => {
      offered.length = 0;
    });

    it('offers it to whoever runs hands, with the nearest project, and tells nobody the id', async () => {
      const inner = await project({ text: 'inner', parentId: (await project()).id });
      const { id } = await task({ text: 'do it', parentId: inner.id, recipient: AGENT });
      const stop = connect();
      published.length = 0;

      const { status, body } = await answer(id, '', {});

      expect(status).toBe(200);
      expect(body).toMatchObject({ handState: 'asked', recipient: null, handFrom: AGENT });
      expect(offered).toEqual([
        {
          handId: expect.any(String) as string,
          taskId: id,
          title: 'do it',
          project: { id: inner.id, text: 'inner' },
        },
      ]);
      expect(published).toEqual([{ type: 'node.changed', nodeId: id }]);
      expect(JSON.stringify([body, await read(id), await tree()])).not.toContain(offered[0]?.handId);

      const handId = offered[0]?.handId;
      const names = [1, 2, 3].map(() => crypto.randomUUID());
      const claims = await Promise.all(names.map((as) => answer(id, '/claim', { handId, as })));
      expect(claims.map((claim) => claim.status).toSorted()).toEqual([200, 409, 409]);
      const mine = names[claims.findIndex((claim) => claim.status === 200)];
      expect((await answer(id, '/claim', { handId, as: mine })).status).toBe(200);
      expect((await answer(id, '/result', { handId, error: null })).status).toBe(409);
      expect((await answer(id, '/result', { handId: mine, error: null })).body.handState).toBe('started');
      expect((await answer(id, '/result', { handId: mine, error: 'x'.repeat(5000) })).body).toMatchObject({
        handState: 'failed',
        handError: 'x'.repeat(2000),
        recipient: AGENT,
      });
      stop();
    });

    it('is the person’s to ask for, on a task, with a runner there', async () => {
      const { id } = await task();
      const plain = await add();
      expect((await answer(id, '', {})).body.reason).toBe('no_runner');

      const stop = connect();
      expect((await answer(id, '', { sender: AGENT })).status).toBe(403);
      expect((await answer(plain.id, '', {})).body.reason).toBe('not_a_task');
      expect((await answer(id, '/claim', { handId: id, as: id })).body.reason).toBe('not_this_hand');
      expect((await answer(id, '/claim', {})).status).toBe(400);
      expect((await answer(id, '/result', { handId: id })).status).toBe(400);
      stop();
      expect(offered).toEqual([]);
      expect((await read(id)).handState).toBeNull();
    });

    it('comes to a runner that was away for a moment, and not long after', async () => {
      const [{ id }, old] = [await task({ text: 'just now' }), await task({ text: 'long ago' })];
      const stop = connect();
      await answer(id, '', {});
      await answer(old.id, '', {});
      stop();
      await database.sql`update nodes set handed_at = now() - interval '3 minutes' where id = ${old.id}`;

      const leaving = new AbortController();
      const response = await app.request('/api/events?hands=true', {
        headers: { [CLIENT_HEADER]: 'test' },
        signal: leaving.signal,
      });
      expect((await app.request('/api/events?hands=true')).status).toBe(403);
      const reader = (response.body as ReadableStream<Uint8Array>).getReader();
      await add({ text: 'of no interest to a runner' });
      let heard = '';
      while (!heard.includes('just now')) {
        // oxlint-disable-next-line no-await-in-loop -- a stream is read in order
        heard += new TextDecoder().decode((await reader.read()).value);
      }
      expect(changes.runners()).toBe(1);
      leaving.abort();
      await reader.cancel().catch(() => {});

      expect(heard).not.toContain('long ago');
      expect(heard).not.toContain('event: change');
      expect(changes.runners()).toBe(0);
    });

    it('is over when the person addresses the task to somebody, whom a new session would not be', async () => {
      const { id } = await task({ recipient: 'session:before' });
      const stop = connect();
      await answer(id, '', {});
      stop();
      await send('PATCH', `/nodes/${id}`, { recipient: AGENT });
      expect(await read(id)).toMatchObject({ recipient: AGENT, handState: null, handFrom: null });
      expect((await answer(id, '/claim', { handId: offered[0]?.handId, as: id })).status).toBe(409);
    });

    it('is over when the task stops being one', async () => {
      const { id } = await task();
      const stop = connect();
      await answer(id, '', {});
      stop();
      expect((await send<Node>('POST', `/nodes/${id}/role`, { role: null })).status).toBe(200);
      expect(await read(id)).toMatchObject({ handState: null, handedAt: null });
    });
  });

  it('refuses a body that is not an object, rather than reading it as empty', async () => {
    const { id } = await task();

    expect((await send('POST', `/tasks/${id}/finish`, [])).status).toBe(400);
    expect((await send('POST', `/tasks/${id}/finish`, { sender: '' })).status).toBe(400);
    expect((await read(id)).taskState).toBe('not_started');
  });
});

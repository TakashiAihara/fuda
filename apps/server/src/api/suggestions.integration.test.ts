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
import { createSuggestionRepository, type Suggestion } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const AGENT = 'session:a';
const OTHER = 'session:b';
const UNKNOWN = '019ff5f5-a041-7cae-b500-fd404389868b';

type Refusal = { error: string; reason?: string; suggestion?: Suggestion; protected?: { text: string }[] };
type Answer<T> = { status: number; body: T & Refusal };

/** What an agent puts before the person, and what comes of it, through the HTTP entry point. */
describe.skipIf(!url)('suggestions over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  const published: Change[] = [];

  const send = async <T>(method: string, path: string, body?: unknown): Promise<Answer<T>> => {
    const response = await app.request(`/api${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as T & Refusal };
  };
  const add = async (text: string, node: Record<string, unknown> = {}): Promise<Node> => {
    const { status, body } = await send<Node>('POST', '/nodes', { text, ...node });
    expect(status).toBe(201);
    return body;
  };
  const suggest = (suggestion: Record<string, unknown>, sender = AGENT) =>
    send<Suggestion>('POST', '/suggestions', { sender, ...suggestion });
  /** One that has to be taken. */
  const suggested = async (suggestion: Record<string, unknown>, sender = AGENT): Promise<Suggestion> => {
    const { status, body } = await suggest(suggestion, sender);
    expect(status, JSON.stringify(body)).toBe(201);
    return body;
  };
  const adopt = (id: string, rewritten?: Record<string, unknown>) =>
    send<Suggestion>('POST', `/suggestions/${id}/adopt`, rewritten);
  const reject = (id: string) => send<Suggestion>('POST', `/suggestions/${id}/reject`);
  const list = async (query = '') =>
    (await send<{ suggestions: Suggestion[] }>('GET', `/suggestions${query}`)).body.suggestions;
  const read = async (id: string) => (await send<Node>('GET', `/nodes/${id}`)).body;
  const take = (id: string) => send<Node>('POST', `/tasks/${id}/take`, { sender: OTHER });
  /** The tree as nested text, in order. */
  const outline = async (): Promise<string[]> => {
    const { nodes } = (await send<{ nodes: Node[] }>('GET', '/nodes')).body;
    const under = (parentId: string | null, depth: number): string[] =>
      nodes
        .filter((node) => node.parentId === parentId)
        .flatMap((node) => [`${'  '.repeat(depth)}${node.text}`, ...under(node.id, depth + 1)]);
    return under(null, 0);
  };

  beforeAll(async () => {
    database = createDatabase(url as string);
    const changes = createChanges();
    changes.listen((change) => published.push(change));
    await runMigrations(database);
    const settings = { personIdentity: 'person', timeZone: 'UTC' };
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
      suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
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

  describe('suggesting', () => {
    it('waits for the person, changes nothing, and tells the screens', async () => {
      const parent = await add('a parent');
      published.length = 0;

      const made = await suggested({ kind: 'add', nodeId: parent.id, text: 'an idea', note: 'why' });

      expect(made).toMatchObject({
        sender: AGENT,
        kind: 'add',
        nodeId: parent.id,
        state: 'waiting',
        payload: { text: 'an idea', note: 'why', links: [], nodeText: 'a parent' },
        settledAt: null,
        adoptedNodeId: null,
      });
      expect(await outline()).toEqual(['a parent']);
      expect(published).toEqual([{ type: 'suggestion.changed', suggestionId: made.id }]);
    });

    it('refuses a fourth while three wait, for that sender alone', async () => {
      const first = await suggested({ kind: 'add', text: 'one' });
      await suggested({ kind: 'add', text: 'two' });
      await suggested({ kind: 'add', text: 'three' });

      const fourth = await suggest({ kind: 'add', text: 'four' });
      expect([fourth.status, fourth.body.reason]).toEqual([409, 'too_many_waiting']);
      await suggested({ kind: 'add', text: 'from elsewhere' }, OTHER);

      await reject(first.id);
      await suggested({ kind: 'add', text: 'four' });
    });

    it('keeps to three when many are sent at once', async () => {
      const sent = await Promise.all(
        Array.from({ length: 8 }, (_, index) => suggest({ kind: 'add', text: `idea ${index}` })),
      );

      expect(sent.filter(({ status }) => status === 201)).toHaveLength(3);
      expect(await list('?state=waiting')).toHaveLength(3);
    });

    it('never leaves one waiting on a node that is deleted at the same time', async () => {
      for (let round = 0; round < 10; round += 1) {
        const node = await add('here and gone');
        const [suggestion, deletion] = await Promise.all([
          suggest({ kind: 'edit', nodeId: node.id, text: 'x' }, `session:${round}`),
          send('DELETE', `/nodes/${node.id}`),
        ]);
        expect(deletion.status).toBe(200);
        expect([201, 404]).toContain(suggestion.status);
      }

      expect(await list('?state=waiting')).toEqual([]);
    });

    it('is refused for what could not be adopted, without taking one of the three', async () => {
      const top = await add('top');
      const under = await add('under', { parentId: top.id });
      const task = await add('a task', { role: 'task', parentId: top.id });
      await take(task.id);

      const refusals = await Promise.all([
        suggest({ kind: 'add', nodeId: UNKNOWN, text: 'x' }),
        suggest({ kind: 'edit', nodeId: UNKNOWN, text: 'x' }),
        suggest({ kind: 'move', nodeId: top.id, otherNodeId: under.id }),
        suggest({ kind: 'move', nodeId: under.id, otherNodeId: null, place: { after: task.id } }),
        suggest({ kind: 'merge', nodeId: top.id, otherNodeId: under.id }),
        suggest({ kind: 'merge', nodeId: under.id, otherNodeId: UNKNOWN }),
        suggest({ kind: 'merge', nodeId: task.id, otherNodeId: under.id }),
        suggest({ kind: 'delete', nodeId: top.id }),
      ]);

      expect(refusals.map(({ status, body }) => [status, body.reason])).toEqual([
        [404, 'no_such_parent'],
        [404, 'not_found'],
        [409, 'under_itself'],
        [409, 'not_a_sibling'],
        [409, 'under_itself'],
        [404, 'no_such_parent'],
        [409, 'protected'],
        [409, 'protected'],
      ]);
      expect(await list()).toEqual([]);
      expect(await outline()).toEqual(['top', '  under', '  a task']);
    });

    it('is not for the person, who changes the tree', async () => {
      const { status, body } = await send('POST', '/suggestions', { kind: 'add', text: 'x' });
      expect([status, body.reason]).toEqual([403, 'agent_only']);
      expect((await suggest({ kind: 'rename' })).status).toBe(400);
    });
  });

  describe('adopting', () => {
    it('adds the node as the agent wrote it, under its name', async () => {
      const parent = await add('a parent');
      await add('there before', { parentId: parent.id });
      const { id } = await suggested({
        kind: 'add',
        nodeId: parent.id,
        text: 'an idea',
        links: [{ url: 'https://example.com/a' }],
      });
      published.length = 0;

      const { status, body } = await adopt(id);

      expect([status, body.state]).toEqual([200, 'adopted']);
      expect(await outline()).toEqual(['a parent', '  there before', '  an idea']);
      expect(await read(body.adoptedNodeId ?? '')).toMatchObject({
        role: null,
        addedBy: AGENT,
        changedBy: 'person',
        personEditedAt: null,
        links: [{ url: 'https://example.com/a' }],
      });
      expect(published).toEqual([
        { type: 'node.changed', nodeId: body.adoptedNodeId },
        { type: 'suggestion.changed', suggestionId: id },
      ]);
    });

    it("says so when the person put it in other words, which are then the person's", async () => {
      const { id } = await suggested({ kind: 'add', text: 'an idea', note: 'long' });

      const { body } = await adopt(id, { text: 'a better idea' });

      expect(body).toMatchObject({ state: 'adopted_rewritten', payload: { text: 'an idea' } });
      const node = await read(body.adoptedNodeId ?? '');
      expect(node).toMatchObject({ text: 'a better idea', note: 'long', addedBy: AGENT });
      expect(node.personEditedAt).not.toBeNull();
    });

    it('edits only what the suggestion names', async () => {
      const node = await add('before', { note: 'kept', links: [{ url: 'https://example.com' }] });
      const { id } = await suggested({ kind: 'edit', nodeId: node.id, text: 'after' });

      expect((await adopt(id)).body).toMatchObject({ state: 'adopted', adoptedNodeId: node.id });
      expect(await read(node.id)).toMatchObject({
        text: 'after',
        note: 'kept',
        links: [{ url: 'https://example.com' }],
        changedBy: 'person',
      });
    });

    it('moves a branch, to the end when the one it was to follow is gone', async () => {
      const [a, b] = [await add('a'), await add('b')];
      const child = await add('child', { parentId: b.id });
      await add('last', { parentId: b.id });
      const move = (nodeId: string, place: unknown) =>
        suggested({ kind: 'move', nodeId, otherNodeId: b.id, place });

      const after = await move(a.id, { after: child.id });
      expect(after.payload).toMatchObject({ nodeText: 'a', otherNodeText: 'b', afterText: 'child' });
      await send('DELETE', `/nodes/${child.id}`);
      expect((await adopt(after.id)).status).toBe(200);
      expect(await outline()).toEqual(['b', '  last', '  a']);

      const first = await move(a.id, 'first');
      await adopt(first.id);
      expect(await outline()).toEqual(['b', '  a', '  last']);
    });

    it('merges a node with what is under it, tasks under way included', async () => {
      const kept = await add('kept', { note: 'mine' });
      await add('was here', { parentId: kept.id });
      const twin = await add('twin', { note: 'yours', links: [{ url: 'https://example.com/t' }] });
      const task = await add('a task', { role: 'task', parentId: twin.id });
      await add('second', { parentId: twin.id });
      await take(task.id);
      const { id } = await suggested({ kind: 'merge', nodeId: twin.id, otherNodeId: kept.id });

      expect((await adopt(id)).body).toMatchObject({ state: 'adopted', adoptedNodeId: kept.id });
      expect(await outline()).toEqual(['kept', '  was here', '  a task', '  second']);
      expect(await read(kept.id)).toMatchObject({
        note: 'mine\n\nyours',
        links: [{ url: 'https://example.com/t' }],
      });
      expect((await read(task.id)).taskState).toBe('in_progress');
    });

    it('deletes a branch, dropping the others that waited on it but not itself', async () => {
      const node = await add('old');
      const child = await add('child', { parentId: node.id });
      const other = await suggested({ kind: 'edit', nodeId: child.id, text: 'x' }, OTHER);
      const { id } = await suggested({ kind: 'delete', nodeId: node.id });

      const { body } = await adopt(id);

      expect(body).toMatchObject({ state: 'adopted', adoptedNodeId: null, payload: { nodeText: 'old' } });
      expect(await outline()).toEqual([]);
      const [dropped] = await list(`?sender=${OTHER}`);
      expect(dropped).toMatchObject({ id: other.id, state: 'dropped', payload: { nodeText: 'child' } });
    });

    it('leaves it waiting, with why on it, when the tree has changed so it cannot be done', async () => {
      const task = await add('a task', { role: 'task' });
      const { id } = await suggested({ kind: 'delete', nodeId: task.id });
      await take(task.id);

      const refused = await adopt(id);

      expect([refused.status, refused.body.reason]).toEqual([409, 'protected']);
      expect((await list())[0]).toMatchObject({ state: 'waiting', outcomeNote: refused.body.error });
      expect((await reject(id)).body).toMatchObject({
        state: 'rejected',
        outcomeNote: refused.body.error,
      });
    });

    it('happens once, and never after a rejection', async () => {
      const once = await suggested({ kind: 'add', text: 'once' });
      const twice = await Promise.all([adopt(once.id), adopt(once.id)]);
      expect(twice.map(({ status }) => status).toSorted()).toEqual([200, 409]);

      const no = await suggested({ kind: 'add', text: 'no' });
      await reject(no.id);
      const late = await adopt(no.id);
      expect([late.status, late.body.reason, late.body.suggestion?.state]).toEqual([
        409,
        'settled',
        'rejected',
      ]);
      expect((await reject(once.id)).body.reason).toBe('settled');
      expect(await outline()).toEqual(['once']);
    });

    it("is the person's, and has words only where there are some", async () => {
      const node = await add('a node');
      const { id } = await suggested({ kind: 'delete', nodeId: node.id });

      for (const verb of ['adopt', 'reject']) {
        const { status, body } = await send('POST', `/suggestions/${id}/${verb}`, { sender: AGENT });
        expect([verb, status, body.reason]).toEqual([verb, 403, 'person_only']);
      }
      expect((await adopt(id, { text: 'x' })).status).toBe(400);
      expect((await adopt(id, { role: 'task' })).status).toBe(400);
      expect((await adopt(UNKNOWN)).status).toBe(404);
      expect((await adopt('x')).status).toBe(400);
      expect(await outline()).toEqual(['a node']);
    });
  });

  it('are read back by state and by sender, newest first', async () => {
    const one = await suggested({ kind: 'add', text: 'one' });
    const two = await suggested({ kind: 'add', text: 'two' });
    await suggested({ kind: 'add', text: 'three' }, OTHER);
    await reject(one.id);

    expect((await list(`?sender=${AGENT}`)).map(({ id }) => id)).toEqual([two.id, one.id]);
    expect((await list('?state=rejected&state=adopted')).map(({ id }) => id)).toEqual([one.id]);
    expect(await list('?limit=1')).toHaveLength(1);
    expect((await send('GET', '/suggestions?state=ignored')).status).toBe(400);
  });
});

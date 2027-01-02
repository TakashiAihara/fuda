import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  NOT_A_TASK,
  operateTask,
  positionBetween,
  TASK_OPERATIONS,
  type TaskOperation,
  type TaskProgress,
} from '@fuda/core';
import { eq } from 'drizzle-orm';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createDatabase, type Database } from './client.ts';
import { assertDisposable } from './disposable.ts';
import { emptyDatabase } from './empty.ts';
import { migrationsFolder, runMigrations } from './migrate.ts';
import { activity, imports, items, nodes, senders, suggestions } from './schema.ts';

// What the database itself refuses. The rules in packages/core decide what
// happens; these are what is left standing when two of them race, or when one
// is wrong.
const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const AGENT = 'session:a';
const PERSON = 'person';
const NOW = new Date('2027-01-05T09:00:00Z');

type NewNode = typeof nodes.$inferInsert;

/** The name of the constraint that refused a write, or null when nothing did. */
async function refusedBy(write: Promise<unknown>): Promise<string | null> {
  try {
    await write;
    return null;
  } catch (error) {
    const cause = error instanceof Error && error.cause !== undefined ? error.cause : error;
    return (cause as { constraint_name?: string }).constraint_name ?? String(cause);
  }
}

describe.skipIf(!url)('the mind map tables', () => {
  let database: Database;
  let last: string | null = null;

  const values = (node: Partial<NewNode> = {}): NewNode => {
    last = positionBetween(last, null);
    return { position: last, text: 'a node', addedBy: PERSON, changedBy: PERSON, ...node };
  };
  const add = async (node: Partial<NewNode> = {}): Promise<string> => {
    const [row] = await database.db.insert(nodes).values(values(node)).returning({ id: nodes.id });
    if (row === undefined) throw new Error('the node was not written');
    return row.id;
  };
  const task = (node: Partial<NewNode> = {}) => add({ role: 'task', taskState: 'not_started', ...node });
  const item = (its: Partial<typeof items.$inferInsert>) =>
    database.db.insert(items).values({ summary: 's', searchText: 's', sender: AGENT, ...its });
  const remove = (id: string) => database.db.delete(nodes).where(eq(nodes.id, id));

  beforeAll(async () => {
    database = createDatabase(url as string);
    await runMigrations(database);
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  afterAll(async () => {
    await database.close();
  });

  describe('places among siblings', () => {
    it('come back in the order the keys were made in', async () => {
      const parentId = await add();
      // Around both ends of a key's first digit, where the image's default
      // collation puts upper and lower case side by side.
      const keys = ['0V', '9', 'A1', 'Z', 'Zz', 'a0V', 'a1', 'z', 'z1'];
      await database.db
        .insert(nodes)
        .values(keys.toReversed().map((position) => values({ parentId, position })));

      const rows = await database.db
        .select({ position: nodes.position })
        .from(nodes)
        .where(eq(nodes.parentId, parentId))
        .orderBy(nodes.position);

      expect(rows.map((row) => row.position)).toEqual(keys);
    });

    it('are held by one node each, at the top as well', async () => {
      const parentId = await add({ position: 'V' });
      await add({ parentId, position: 'V' });

      expect(await refusedBy(add({ position: 'V' }))).toBe('nodes_parent_id_position_key');
      expect(await refusedBy(add({ parentId, position: 'V' }))).toBe('nodes_parent_id_position_key');
    });

    it('go to one of two writers who pick the same key at once', async () => {
      const outcomes = await Promise.all(Array.from({ length: 5 }, () => refusedBy(add({ position: 'V' }))));

      expect(outcomes.filter((outcome) => outcome === null)).toHaveLength(1);
      expect(outcomes.filter((outcome) => outcome === 'nodes_parent_id_position_key')).toHaveLength(4);
    });

    it.each(['', 'V0', 'é'])('are refused when %j is not a key', async (position) => {
      expect(await refusedBy(add({ position }))).toBe('nodes_position_check');
    });
  });

  describe('a row that contradicts itself', () => {
    const held = { heldBy: AGENT, heldAt: NOW, workedSince: NOW };
    const finished = { finishedBy: AGENT, finishedAt: NOW, workedSince: NOW };
    const hand = {
      handId: '0197dda9-9487-72d5-a2b4-a81d6e2f50f6',
      handedAt: NOW,
      handState: 'asked' as const,
    };
    const started = { role: 'task', taskState: 'in_progress', ...held } as const;
    const waiting = { role: 'task', taskState: 'not_started' } as const;
    const done = { role: 'task', taskState: 'done', ...finished } as const;

    it.each<[string, Partial<NewNode>]>([
      ['a plain node', { markers: ['priority-1', 'doing', 'flag'] }],
      ['a project', { role: 'project' }],
      [
        'a task with everything it may have',
        { ...waiting, ...hand, handFrom: AGENT, plannedOn: '2027-01-04', plannedTime: '09:00' },
      ],
      ['a held task that moved', { ...started, movedAt: NOW }],
      ['a done task', done],
    ])('is not %s', async (_name, node) => {
      expect(await refusedBy(add(node))).toBeNull();
    });

    it.each<[string, string, Partial<NewNode>]>([
      ['an unknown role', 'nodes_role_check', { role: 'idea' as 'task' }],
      ['an unknown marker', 'nodes_markers_check', { markers: ['priority-5' as 'flag'] }],
      ['a null marker', 'nodes_markers_check', { markers: [null as unknown as 'flag'] }],
      ['two priorities', 'nodes_markers_check', { markers: ['priority-1', 'priority-4'] }],
      ['both doing and done', 'nodes_markers_check', { markers: ['doing', 'done'] }],
      ['a task marked doing', 'nodes_task_markers_check', { ...waiting, markers: ['doing'] }],
      ['a task without a state', 'nodes_task_state_check', { role: 'task' }],
      ['a project with a state', 'nodes_task_state_check', { role: 'project', taskState: 'not_started' }],
      ['a plain node with a state', 'nodes_task_state_check', { taskState: 'not_started' }],
      ['an unknown state', 'nodes_task_state_check', { role: 'task', taskState: 'paused' as 'done' }],
      ['a plain node with a recipient', 'nodes_task_columns_check', { recipient: AGENT }],
      ['a project with a due date', 'nodes_task_columns_check', { role: 'project', dueOn: '2027-01-04' }],
      ['a plain node with a repeat', 'nodes_task_columns_check', { repeat: { monthDay: 1 } }],
      ['a plain node that was worked on', 'nodes_task_columns_check', { workedSince: NOW }],
      [
        'a task in progress nobody holds',
        'nodes_held_check',
        { ...waiting, taskState: 'in_progress', workedSince: NOW },
      ],
      ['a held task without its time', 'nodes_held_check', { ...started, heldAt: null }],
      ['a held task that is not started', 'nodes_held_check', { ...waiting, ...held }],
      ['movement nobody made', 'nodes_held_check', { ...waiting, movedAt: NOW }],
      [
        'a done task nobody finished',
        'nodes_finished_check',
        { ...waiting, taskState: 'done', workedSince: NOW },
      ],
      ['a finished task that is not done', 'nodes_finished_check', { ...waiting, ...finished }],
      ['a held task never worked on', 'nodes_worked_since_check', { ...started, workedSince: null }],
      ['a done task never worked on', 'nodes_worked_since_check', { ...done, workedSince: null }],
      ['half a hand', 'nodes_hand_check', { ...waiting, handId: hand.handId }],
      [
        'a hand that says nothing of how far it came',
        'nodes_hand_check',
        { ...waiting, ...hand, handState: null },
      ],
      ['a hand that is going and failed', 'nodes_hand_check', { ...waiting, ...hand, handError: 'no' }],
      ['a recipient cleared by no hand', 'nodes_hand_check', { ...waiting, handFrom: AGENT }],
      ['a hand open on a held task', 'nodes_hand_check', { ...started, ...hand }],
      ['a hand open on a done task', 'nodes_hand_check', { ...done, ...hand }],
      ['a planned time without a date', 'nodes_planned_time_check', { ...waiting, plannedTime: '09:00' }],
    ])('is refused: %s', async (_name, constraint, node) => {
      expect(await refusedBy(add(node))).toBe(constraint);
    });

    it('is refused as its own parent', async () => {
      const id = await add();

      expect(await refusedBy(database.db.update(nodes).set({ parentId: id }).where(eq(nodes.id, id)))).toBe(
        'nodes_parent_id_check',
      );
    });
  });

  it('takes back every row the task rules answer with', async () => {
    // The rules and the checks say the same thing twice, once in TypeScript and
    // once in SQL. Walked through every operation that is allowed, from a task
    // with an open hand, so neither can drift from the other unnoticed.
    const seen = new Set<TaskOperation>();
    const start: TaskProgress = {
      ...NOT_A_TASK,
      taskState: 'not_started',
      handId: '0197dda9-9487-72d5-a2b4-a81d6e2f50f6',
      handedAt: NOW,
      handFrom: AGENT,
      handState: 'asked',
      handError: null,
    };
    const id = await task(start);

    const walk = async (from: TaskProgress, depth: number): Promise<void> => {
      if (depth === 0) return;
      for (const operation of TASK_OPERATIONS) {
        for (const sender of [PERSON, AGENT]) {
          const outcome = operateTask(from, operation, { sender, person: PERSON, at: NOW });
          if (!outcome.ok) continue;
          seen.add(operation);
          expect(
            await refusedBy(database.db.update(nodes).set(outcome.task).where(eq(nodes.id, id))),
          ).toBeNull();
          await walk(outcome.task, depth - 1);
        }
      }
    };
    await walk(start, 4);

    expect([...seen].toSorted()).toEqual([...TASK_OPERATIONS].toSorted());
  });

  describe('deleting nodes', () => {
    it('takes a whole subtree in one statement, and refuses half of one', async () => {
      const root = await add();
      const child = await add({ parentId: root });
      await add({ parentId: child });

      expect(await refusedBy(remove(root))).toBe('nodes_parent_id_nodes_id_fk');
      expect(await refusedBy(database.db.delete(nodes))).toBeNull();
    });

    it('is refused for a task an item advances', async () => {
      const id = await task();
      await item({ taskNodeId: id });

      expect(await refusedBy(remove(id))).toBe('items_task_node_id_nodes_id_fk');
    });

    it('is refused for a task whose item is still being written', async () => {
      // The delete looked for items and found none; the item lands before the
      // delete does. It has to lose, or the item advances nothing.
      const id = await task();
      const held = Promise.withResolvers<void>();
      const written = Promise.withResolvers<void>();

      const writing = database.db.transaction(async (tx) => {
        await tx.insert(items).values({ summary: 's', searchText: 's', sender: AGENT, taskNodeId: id });
        written.resolve();
        await held.promise;
      });
      await written.promise;
      const removing = refusedBy(remove(id));
      held.resolve();
      await writing;

      expect(await removing).toBe('items_task_node_id_nodes_id_fk');
    });

    it('leaves a message, a line and the round before it behind without the link', async () => {
      const id = await task();
      const previous = await task({ nextRoundId: id });
      await item({ originNodeId: id });
      await database.db.insert(activity).values({ sender: AGENT, text: 'a line', taskNodeId: id });

      await remove(id);

      const [message] = await database.db.select().from(items);
      const [line] = await database.db.select().from(activity);
      const [round] = await database.db.select().from(nodes).where(eq(nodes.id, previous));
      expect([message?.originNodeId, line?.taskNodeId, round?.nextRoundId]).toEqual([null, null, null]);
    });

    it('leaves a settled suggestion saying which node it was about', async () => {
      const nodeId = await add();
      await database.db
        .insert(suggestions)
        .values({ sender: AGENT, kind: 'edit', nodeId, state: 'rejected', settledAt: NOW });

      await remove(nodeId);

      const [kept] = await database.db.select().from(suggestions);
      expect(kept?.nodeId).toBe(nodeId);
    });
  });

  describe('suggestions', () => {
    const NODE = '0197dda9-9487-72d5-a2b4-a81d6e2f50f6';
    const suggest = (suggestion: Partial<typeof suggestions.$inferInsert>) =>
      refusedBy(database.db.insert(suggestions).values({ sender: AGENT, kind: 'add', ...suggestion }));

    it('wait from the start, and may name no node only when adding at the top', async () => {
      expect(await suggest({})).toBeNull();
      expect(await suggest({ kind: 'move', nodeId: NODE })).toBeNull();

      const rows = await database.db.select().from(suggestions);
      expect(rows.map((row) => row.state)).toEqual(['waiting', 'waiting']);
    });

    it.each<[string, Partial<typeof suggestions.$inferInsert>]>([
      ['suggestions_kind_check', { kind: 'rename' as 'edit', nodeId: NODE }],
      ['suggestions_state_check', { state: 'ignored' as 'dropped', settledAt: NOW }],
      ['suggestions_nodes_check', { kind: 'edit' }],
      ['suggestions_nodes_check', { kind: 'merge', nodeId: NODE }],
      ['suggestions_nodes_check', { kind: 'delete', nodeId: NODE, otherNodeId: NODE }],
      ['suggestions_settled_check', { state: 'rejected' }],
      ['suggestions_settled_check', { settledAt: NOW }],
      ['suggestions_adopted_check', { state: 'rejected', settledAt: NOW, adoptedNodeId: NODE }],
    ])('are refused by %s: %j', async (constraint, suggestion) => {
      expect(await suggest(suggestion)).toBe(constraint);
    });
  });

  it('records one import per workspace', async () => {
    const record = { source: 'kaneo', sourceKey: 'w1', counts: {}, backupName: 'kaneo-w1.json' } as const;
    await database.db.insert(imports).values(record);

    expect(await refusedBy(database.db.insert(imports).values(record))).toBe('imports_source_source_key_key');
    expect(await refusedBy(database.db.insert(imports).values({ ...record, sourceKey: 'w2' }))).toBeNull();
  });
});

describe.skipIf(!url)('migrating a fuda that is already in use', () => {
  let database: Database;
  let folder: string;

  beforeAll(async () => {
    database = createDatabase(url as string);
    await database.sql`drop schema if exists public cascade`;
    await database.sql`create schema public`;
    await database.sql`drop table if exists drizzle.__drizzle_migrations`;

    // The migrations as they were before the mind map.
    folder = await mkdtemp(join(tmpdir(), 'fuda-migrations-'));
    await cp(migrationsFolder, folder, { recursive: true });
    const journalPath = join(folder, 'meta', '_journal.json');
    const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: { idx: number }[] };
    journal.entries = journal.entries.filter((entry) => entry.idx < 7);
    await writeFile(journalPath, JSON.stringify(journal));
    await migrate(database.db, { migrationsFolder: folder });
  });

  afterAll(async () => {
    await rm(folder, { recursive: true });
    await database.close();
  });

  it('lists everyone who wrote, at the last time they did', async () => {
    await database.sql`insert into items (summary, search_text, sender, created_at) values
      ('s', 's', 'person', '2026-12-01T00:00:00Z'),
      ('s', 's', 'session:a', '2026-12-02T00:00:00Z')`;
    await database.sql`insert into activity (sender, text, written_at) values
      ('session:a', 'later than its item', '2026-12-03T00:00:00Z'),
      ('session:b', 'only ever a line', '2026-12-04T00:00:00Z')`;

    await runMigrations(database);

    const rows = await database.db.select().from(senders).orderBy(senders.sender);
    expect(rows).toEqual([
      { sender: 'person', via: 'api', lastWrittenAt: new Date('2026-12-01T00:00:00Z') },
      { sender: 'session:a', via: 'api', lastWrittenAt: new Date('2026-12-03T00:00:00Z') },
      { sender: 'session:b', via: 'api', lastWrittenAt: new Date('2026-12-04T00:00:00Z') },
    ]);
  });
});

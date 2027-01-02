import {
  advanceTask,
  applyPatch,
  asNewTask,
  canChangeRole,
  canEditText,
  canMoveUnder,
  type FiledNode,
  handTask,
  claimHand,
  isStalled,
  leavesToMakeTasks,
  mayFileUnder,
  mergedInto,
  type NewNode,
  nextRoundOf,
  type NodePatch,
  type NodeRole,
  nodeNoteSchema,
  NOT_A_TASK,
  NOT_HANDED,
  operateTask,
  type Place,
  positionBetween,
  PRIORITY_MARKERS,
  protectedIn,
  repeatFor,
  settleHand,
  type TaskOperation,
  type TaskOutcome,
  type TaskProgress,
  type TaskRefusal,
  type TaskState,
  todayIn,
} from '@fuda/core';
import {
  and,
  asc,
  desc,
  eq,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  max,
  min,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import type { Hand } from '../events.ts';
import type { Database, Transaction } from '../db/client.ts';
import { activity, items, nodes, sections, suggestions } from '../db/schema.ts';
import type { StoredSection } from './items.ts';
import type { Suggestion } from './suggestions.ts';
import { foldLine, type StoredActivity } from './activity.ts';

type NodeRow = typeof nodes.$inferSelect;
type Executor = Database['db'] | Transaction;

/** A node as it is told to a caller: the row, and whether its task is stalled. */
/** Without the id of an open hand, which is what a runner claims it with. */
export type Node = Omit<NodeRow, 'handId'> & { stalled: boolean };

/** What is left to do on a task, as the newest item to say so said it. */
export type NextStep = { itemId: string; text: string; sender: string; writtenAt: string };
export type NodeName = { id: string; text: string };

export type ListedTask = Node & { project: NodeName | null; nextStep: NextStep | null };

export type NodeDetail = Node & {
  /** From the top down to the parent. */
  path: (NodeName & { role: NodeRole | null })[];
  nextStep: NextStep | null;
  /** What advances the task, oldest first: its history. */
  items: { id: string; summary: string; sender: string; createdAt: Date; closedAt: Date | null }[];
  /** What the person wrote to agents from here, oldest first, with what came back. */
  messages: {
    itemId: string;
    sectionId: string;
    text: string;
    recipient: string | null;
    state: StoredSection['state'];
    reply: StoredSection['reply'];
    createdAt: Date;
    closedAt: Date | null;
  }[];
};

export type NodeRefusal =
  | TaskRefusal
  | 'not_found'
  | 'no_such_parent'
  | 'not_a_sibling'
  | 'not_a_task'
  | 'not_fileable'
  | 'not_yours'
  | 'not_possible'
  | 'under_itself'
  | 'protected';

export type NodeResult<T> =
  | { ok: true; value: T }
  | {
      ok: false;
      reason: NodeRefusal;
      message: string;
      /** The node as it is, when what it is now is why it was refused. */
      node?: Node;
      /** The tasks in the way, when some are. */
      protected?: NodeName[];
    };

export type TaskQuery = {
  states?: readonly TaskState[] | undefined;
  holder?: string | undefined;
  /** `null` is addressed to nobody. */
  recipient?: string | null | undefined;
  plannedFrom?: string | undefined;
  plannedTo?: string | undefined;
  /** Only the ones marked as stalled. */
  stalled?: boolean | undefined;
  /** Only the tasks under this node, at any depth. */
  under?: string | undefined;
  limit?: number | undefined;
};

/** An item or a line named a task its sender may not advance. */
export class TaskNotAdvanced extends Error {
  constructor(
    readonly reason: 'not_found' | 'not_a_task' | 'never_held',
    message: string,
  ) {
    super(message);
    this.name = 'TaskNotAdvanced';
  }
}

const refuse = (reason: NodeRefusal, message: string, more: { node?: Node; protected?: NodeName[] } = {}) =>
  ({ ok: false, reason, message, ...more }) as const;

const OPERATION_REFUSED: Record<TaskRefusal, string> = {
  wrong_state: 'the task is not in a state this can be done from',
  person_only: 'only the person does this to a task',
  not_the_holder: 'somebody else holds this task, or nobody does',
  addressed_to_another: 'this task is addressed to somebody else',
  just_handed: 'this task was handed over a moment ago, and a session may still be starting on it',
  not_this_hand: 'this hand is not open: claimed by another runner, given up on, or the task was taken',
};

/** The columns of a task's hand, as the rules answer them. */
const handOf = ({ handId, handedAt, handFrom, handState, handError }: TaskProgress) => ({
  handId,
  handedAt,
  handFrom,
  handState,
  handError,
});

/** The ids of a node and everything under it. `union` ends even on a cycle, which is not supposed to exist. */
const idsUnder = (id: string) => sql`(
  with recursive below as (
    select ${id}::uuid as id
    union
    select child.id from ${nodes} child join below on child.parent_id = below.id
  )
  select id from below
)`;

/**
 * Held for the whole transaction by everything that changes the tree's shape:
 * adding, moving, deleting, changing a role, and finishing a task that repeats.
 *
 * It is what keeps two moves from making a cycle between them, and an agent
 * from filing under a project that is being deleted. With every writer behind
 * it, the key for a place cannot be taken by another one either. Taken before
 * any row is locked, so two writers never wait for each other.
 */
export const lockTree = (tx: Transaction) => tx.execute(sql`select pg_advisory_xact_lock(hashtext('tree'))`);

async function lockNode(tx: Transaction, id: string): Promise<NodeRow | undefined> {
  const [row] = await tx.select().from(nodes).where(eq(nodes.id, id)).for('update');
  return row;
}

/**
 * Whether an item advances each node. Asked in a statement of its own after the
 * rows are locked: one that waited for a lock still reads the other tables as
 * they were before the wait.
 */
async function withAdvancing<T extends { id: string }>(
  tx: Transaction,
  rows: readonly T[],
): Promise<(T & { advancedByItem: boolean })[]> {
  const advanced = await tx
    .selectDistinct({ id: items.taskNodeId })
    .from(items)
    .where(
      inArray(
        items.taskNodeId,
        rows.map((row) => row.id),
      ),
    );
  const ids = new Set(advanced.map((row) => row.id));

  return rows.map((row) => Object.assign({}, row, { advancedByItem: ids.has(row.id) }));
}

/** The chain from a node up to the top, itself first. */
async function chainOf(on: Executor, id: string): Promise<(NodeName & { role: NodeRole | null })[]> {
  return on.execute<NodeName & { role: NodeRole | null }>(sql`
    with recursive up as (
      select id, parent_id, text, role, 0 as depth from ${nodes} where id = ${id}
      union all
      select parent.id, parent.parent_id, parent.text, parent.role, up.depth + 1
      from ${nodes} parent join up on parent.id = up.parent_id
    )
    select id::text as id, text, role from up order by depth
  `);
}

/**
 * The key for a place among a parent's children, or null when it names a node
 * that is not one of them. `moving` is left out: a node is not its own sibling.
 */
async function positionFor(
  tx: Transaction,
  parentId: string | null,
  place: Place,
  moving?: string,
): Promise<string | null> {
  const siblings = and(
    parentId === null ? isNull(nodes.parentId) : eq(nodes.parentId, parentId),
    moving === undefined ? undefined : ne(nodes.id, moving),
  );

  if (place === 'last') {
    const [end] = await tx
      .select({ at: max(nodes.position) })
      .from(nodes)
      .where(siblings);
    return positionBetween(end?.at ?? null, null);
  }

  if (place === 'first') {
    const [end] = await tx
      .select({ at: min(nodes.position) })
      .from(nodes)
      .where(siblings);
    return positionBetween(null, end?.at ?? null);
  }

  const [before] = await tx
    .select({ at: nodes.position })
    .from(nodes)
    .where(and(siblings, eq(nodes.id, place.after)));
  if (before === undefined) return null;

  const [after] = await tx
    .select({ at: min(nodes.position) })
    .from(nodes)
    .where(and(siblings, gt(nodes.position, before.at)));
  return positionBetween(before.at, after?.at ?? null);
}

// These two name their columns as text: in a select from one table Drizzle writes
// a column without its table, which inside a subquery is a different column.
const nextStepOf = sql<NextStep | null>`(
  select jsonb_build_object(
    'itemId', step_item.id, 'text', step.body ->> 'text', 'sender', step_item.sender,
    'writtenAt', step_item.created_at
  )
  from items step_item join sections step on step.item_id = step_item.id
  where step_item.task_node_id = nodes.id and step.kind = 'notice' and step.body -> 'next' = 'true'
  order by step_item.created_at desc, step_item.id desc, step.position desc
  limit 1
)`;

const projectOf = sql<NodeName | null>`(
  with recursive up as (
    select above.id, above.parent_id, above.text, above.role, 0 as depth
    from nodes above where above.id = nodes.parent_id
    union all
    select above.id, above.parent_id, above.text, above.role, up.depth + 1
    from nodes above join up on above.id = up.parent_id
    where up.role is distinct from 'project'
  )
  select jsonb_build_object('id', id, 'text', text) from up where role = 'project' order by depth limit 1
)`;

/** What a deletion took with it: the nodes, and the suggestions that waited on them. */
export type Removed = { deleted: string[]; dropped: Suggestion[] };

export function createNodeRepository(
  database: Database,
  options: {
    personIdentity: string;
    /** How long an agent-held task goes without movement before it is marked. */
    taskStallAfterMs: number;
    handTimeoutMs: number;
    /** Where the days that dates and repeats are counted in begin and end. */
    timeZone: string;
  },
) {
  const { db } = database;
  const { personIdentity: person } = options;

  const told = ({ handId: _handId, ...row }: NodeRow, now = new Date()): Node => ({
    ...row,
    // Stored with seconds; said the way it is given.
    plannedTime: row.plannedTime?.slice(0, 5) ?? null,
    stalled: isStalled(row, { person, now, after: options.taskStallAfterMs }),
  });

  const insert = async (tx: Transaction, values: typeof nodes.$inferInsert): Promise<Node> => {
    const [row] = await tx.insert(nodes).values(values).returning();
    if (row === undefined) throw new Error('the node was not written');
    return told(row);
  };

  const update = async (
    tx: Transaction,
    id: string,
    set: Partial<typeof nodes.$inferInsert>,
  ): Promise<Node> => {
    const [row] = await tx.update(nodes).set(set).where(eq(nodes.id, id)).returning();
    if (row === undefined) throw new Error('the node was not changed');
    return told(row);
  };

  const change = (tx: Transaction, id: string, by: string, set: Partial<typeof nodes.$inferInsert>) =>
    update(tx, id, { ...set, changedBy: by, changedAt: new Date() });

  const timeout = options.handTimeoutMs;

  const offered = async (on: Executor, handId: string, { id, text }: NodeRow): Promise<Hand> => {
    const project = (await chainOf(on, id)).find((above) => above.role === 'project');
    return {
      handId,
      taskId: id,
      title: text,
      project: project === undefined ? null : { id: project.id, text: project.text },
    };
  };

  /** Not a change of the person's or of an agent's, so nobody is named for it. */
  const answerHand = (id: string, answer: (task: TaskProgress) => TaskOutcome): Promise<NodeResult<Node>> =>
    db.transaction(async (tx) => {
      const row = await lockNode(tx, id);
      if (row === undefined) return refuse('not_found', 'no such task');
      if (row.role !== 'task') return refuse('not_a_task', 'this node is not a task');

      const outcome = answer(row as NodeRow & TaskProgress);
      if (!outcome.ok) return refuse(outcome.reason, OPERATION_REFUSED[outcome.reason]);
      const { recipient } = outcome.task;
      return { ok: true, value: await update(tx, id, { recipient, ...handOf(outcome.task) }) };
    });

  /** The new parent's chain, or null when there is no such node. Empty at the top. */
  const chainAbove = async (tx: Transaction, parentId: string | null) => {
    if (parentId === null) return [];
    const chain = await chainOf(tx, parentId);
    return chain.length === 0 ? null : chain;
  };

  /**
   * The changes the person makes to the tree, inside a transaction that may do
   * more: adopting a suggestion is the same change, by the same rules. All but
   * `edit` expect the tree's lock to be held.
   */
  const within = {
    async add(
      tx: Transaction,
      input: NewNode,
      place: Place,
      by: { addedBy: string; personEditedAt: Date | null } = { addedBy: person, personEditedAt: null },
    ): Promise<NodeResult<Node>> {
      if ((await chainAbove(tx, input.parentId)) === null) {
        return refuse('no_such_parent', 'there is no node to put it under');
      }

      const position = await positionFor(tx, input.parentId, place);
      if (position === null)
        return refuse('not_a_sibling', 'the node to put it after is not under that parent');

      const { role, ...rest } = input;
      const value = await insert(tx, {
        ...rest,
        ...by,
        role,
        position,
        taskState: role === 'task' ? 'not_started' : null,
        repeat: repeatFor(input),
        changedBy: person,
      });
      return { ok: true, value };
    },

    async edit(tx: Transaction, id: string, patch: NodePatch, sender: string): Promise<NodeResult<Node>> {
      const row = await lockNode(tx, id);
      if (row === undefined) return refuse('not_found', 'no such node');

      if (!canEditText(row, sender, person)) {
        return refuse(
          'not_yours',
          row.addedBy === sender && row.personEditedAt !== null
            ? 'the person has edited this since, so it is theirs to change'
            : 'an agent edits only a project or a task it filed',
        );
      }

      const applied = applyPatch(row, patch);
      if (!applied.ok) return refuse('not_possible', applied.message);

      const { collapsed, ...rest } = applied.set;
      // Folding a branch away is looking at it, not changing it.
      if (Object.keys(rest).length === 0) {
        return {
          ok: true,
          value: collapsed === undefined ? told(row) : await update(tx, id, { collapsed }),
        };
      }

      const rewritten =
        (rest.text !== undefined && rest.text !== row.text) ||
        (rest.note !== undefined && rest.note !== row.note);

      const value = await change(tx, id, sender, {
        ...applied.set,
        ...(rest.recipient === undefined || rest.recipient === null ? {} : NOT_HANDED),
        ...(sender === person && rewritten ? { personEditedAt: new Date() } : {}),
      });
      return { ok: true, value };
    },

    async move(
      tx: Transaction,
      id: string,
      parentId: string | null,
      place: Place,
    ): Promise<NodeResult<Node>> {
      const row = await lockNode(tx, id);
      if (row === undefined) return refuse('not_found', 'no such node');

      const above = await chainAbove(tx, parentId);
      if (above === null) return refuse('no_such_parent', 'there is no node to put it under');
      if (
        !canMoveUnder(
          id,
          above.map((node) => node.id),
        )
      ) {
        return refuse('under_itself', 'a node cannot go under itself or what is under it');
      }

      const position = await positionFor(tx, parentId, place, id);
      if (position === null)
        return refuse('not_a_sibling', 'the node to put it after is not under that parent');

      return { ok: true, value: await change(tx, id, person, { parentId, position }) };
    },

    /** `adopting` is the suggestion this deletion is the outcome of, which is not dropped by it. */
    async remove(tx: Transaction, id: string, adopting?: string): Promise<NodeResult<Removed>> {
      // Locked and only then looked at, so a take that committed in between is
      // seen, and one that has not waits and finds the node gone.
      const subtree = await tx
        .select()
        .from(nodes)
        .where(sql`${nodes.id} in ${idsUnder(id)}`)
        .orderBy(asc(nodes.id))
        .for('update');
      if (subtree.length === 0) return refuse('not_found', 'no such node');

      const kept = protectedIn(await withAdvancing(tx, subtree));
      if (kept.length > 0) {
        return refuse('protected', 'there is work here that was started or finished', {
          protected: kept.map(({ id: taskId, text }) => ({ id: taskId, text })),
        });
      }

      const ids = subtree.map((node) => node.id);
      const dropped = await tx
        .update(suggestions)
        .set({ state: 'dropped', settledAt: new Date() })
        .where(
          and(
            eq(suggestions.state, 'waiting'),
            adopting === undefined ? undefined : ne(suggestions.id, adopting),
            or(inArray(suggestions.nodeId, ids), inArray(suggestions.otherNodeId, ids)),
          ),
        )
        .returning();
      await tx.delete(nodes).where(inArray(nodes.id, ids));

      return { ok: true, value: { deleted: ids, dropped: dropped as Suggestion[] } };
    },

    /**
     * Puts what is under one node, and its note and links, into another, and
     * deletes it. Its text goes: the two were found to say the same thing.
     */
    async merge(
      tx: Transaction,
      id: string,
      into: string,
      adopting?: string,
    ): Promise<NodeResult<{ node: Node; dropped: Suggestion[] }>> {
      const source = await lockNode(tx, id);
      if (source === undefined) return refuse('not_found', 'no such node');
      const target = await lockNode(tx, into);
      if (target === undefined) return refuse('no_such_parent', 'there is no node to merge it into');

      const above = await chainOf(tx, into);
      if (
        !canMoveUnder(
          id,
          above.map((node) => node.id),
        )
      ) {
        return refuse('under_itself', 'a node cannot be merged into itself or what is under it');
      }
      // Only the node itself is deleted. The tasks under it are moved, so they may be under way.
      if (protectedIn(await withAdvancing(tx, [source])).length > 0) {
        return refuse('protected', 'there is work here that was started or finished', {
          protected: [{ id, text: source.text }],
        });
      }

      const { note, links } = mergedInto(target, source);
      if (note !== null && !nodeNoteSchema.safeParse(note).success) {
        return refuse('not_possible', 'the two notes are too long to be one');
      }

      const children = await tx
        .select({ id: nodes.id })
        .from(nodes)
        .where(eq(nodes.parentId, id))
        .orderBy(asc(nodes.position), asc(nodes.id));
      for (const child of children) {
        const moved = await within.move(tx, child.id, into, 'last');
        if (!moved.ok) throw new Error(`a child could not be moved in a merge: ${moved.message}`);
      }

      const removed = await within.remove(tx, id, adopting);
      if (!removed.ok) throw new Error(`a merged node could not be deleted: ${removed.message}`);

      const node = await change(tx, into, person, {
        note,
        links,
        ...(note === target.note ? {} : { personEditedAt: new Date() }),
      });
      return { ok: true, value: { node, dropped: removed.value.dropped } };
    },
  };

  return {
    within,

    /**
     * A node and everything under it, or the whole tree without a root. Flat,
     * each with its parent, siblings in order: whoever draws it has to walk it
     * anyway. `depth` is how many levels below the first one to go.
     */
    async subtree(root: string | null, depth?: number): Promise<Node[] | null> {
      const rows = await db
        .select()
        .from(nodes)
        .where(
          sql`${nodes.id} in (
            with recursive below as (
              select id, 0 as depth from nodes where ${root === null ? sql`parent_id is null` : sql`id = ${root}`}
              union all
              select child.id, below.depth + 1 from nodes child join below on child.parent_id = below.id
              ${depth === undefined ? sql`` : sql`where below.depth < ${depth}`}
            )
            select id from below
          )`,
        )
        .orderBy(asc(nodes.position), asc(nodes.id));

      if (root !== null && rows.length === 0) return null;
      return rows.map((row) => told(row));
    },

    async read(id: string): Promise<NodeDetail | null> {
      const [row] = await db
        .select({ node: nodes, nextStep: nextStepOf })
        .from(nodes)
        .where(eq(nodes.id, id));
      if (row === undefined) return null;

      const [chain, advancing, written] = await Promise.all([
        chainOf(db, id),
        db
          .select({
            id: items.id,
            summary: items.summary,
            sender: items.sender,
            createdAt: items.createdAt,
            closedAt: items.closedAt,
          })
          .from(items)
          .where(eq(items.taskNodeId, id))
          .orderBy(asc(items.createdAt), asc(items.id)),
        db
          .select({
            itemId: items.id,
            sectionId: sections.id,
            body: sections.body,
            recipient: sections.recipient,
            state: sections.state,
            reply: sections.reply,
            createdAt: items.createdAt,
            closedAt: items.closedAt,
          })
          .from(items)
          .innerJoin(sections, eq(sections.itemId, items.id))
          .where(eq(items.originNodeId, id))
          .orderBy(asc(items.createdAt), asc(items.id)),
      ]);

      return {
        ...told(row.node),
        path: chain.slice(1).toReversed(),
        nextStep: row.nextStep,
        items: advancing,
        messages: written.map(({ body, ...message }) => ({ ...message, text: body.text })),
      };
    },

    /** Anything the person adds, wherever they put it. */
    async add(input: NewNode, place: Place = 'last'): Promise<NodeResult<Node>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        return within.add(tx, input, place);
      });
    },

    /** What an agent files by itself: a project, or a task under one. */
    async file(input: FiledNode, sender: string): Promise<NodeResult<Node>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        const above = await chainAbove(tx, input.parentId);
        if (above === null) return refuse('no_such_parent', 'there is no node to put it under');

        if (
          !mayFileUnder(
            input.role,
            above.map((node) => node.role),
          )
        ) {
          return refuse(
            'not_fileable',
            input.role === 'task'
              ? 'an agent files a task under a project'
              : 'an agent files a project at the top or under a project',
          );
        }

        const { priority, ...rest } = input.role === 'task' ? input : { ...input, priority: null };
        const marker = priority === null ? undefined : PRIORITY_MARKERS[priority - 1];
        const value = await insert(tx, {
          ...rest,
          position: (await positionFor(tx, input.parentId, 'last')) ?? '',
          taskState: input.role === 'task' ? 'not_started' : null,
          markers: marker === undefined ? [] : [marker],
          addedBy: sender,
          changedBy: sender,
        });
        return { ok: true, value };
      });
    },

    async edit(id: string, patch: NodePatch, sender: string): Promise<NodeResult<Node>> {
      return db.transaction((tx) => within.edit(tx, id, patch, sender));
    },

    async move(id: string, parentId: string | null, place: Place = 'last'): Promise<NodeResult<Node>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        return within.move(tx, id, parentId, place);
      });
    },

    /** Deletes a node and everything under it, unless work would go with it. */
    async remove(id: string): Promise<NodeResult<Removed>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        return within.remove(tx, id);
      });
    },

    /** Makes a node a project, a task, or neither. */
    async changeRole(id: string, role: NodeRole | null): Promise<NodeResult<Node>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        const row = await lockNode(tx, id);
        if (row === undefined) return refuse('not_found', 'no such node');
        if (row.role === role) return { ok: true, value: told(row) };

        const [node] = await withAdvancing(tx, [row]);
        if (node === undefined || !canChangeRole(node, role)) {
          return refuse('protected', 'this task was started or finished, so it stays a task', {
            node: told(row),
            protected: [{ id: row.id, text: row.text }],
          });
        }

        // Its round before it no longer has a next one, so finishing that again
        // makes a new one.
        if (row.role === 'task') {
          await tx.update(nodes).set({ nextRoundId: null }).where(eq(nodes.nextRoundId, id));
        }

        const value = await change(tx, id, person, {
          role,
          ...(role === 'task' ? asNewTask(row) : NOT_A_TASK),
        });
        return { ok: true, value };
      });
    },

    /** Makes the leaves under a node tasks, passing over the ones that already are something. */
    async makeLeavesTasks(id: string): Promise<NodeResult<{ made: Node[]; skipped: Node[] }>> {
      return db.transaction(async (tx) => {
        await lockTree(tx);
        const subtree = await tx
          .select()
          .from(nodes)
          .where(sql`${nodes.id} in ${idsUnder(id)}`)
          .orderBy(asc(nodes.id))
          .for('update');
        if (subtree.length === 0) return refuse('not_found', 'no such node');

        const { made, skipped } = leavesToMakeTasks(subtree);
        const changed = await Promise.all(
          made.map((leaf) => change(tx, leaf.id, person, { role: 'task', ...asNewTask(leaf) })),
        );
        return { ok: true, value: { made: changed, skipped: skipped.map((leaf) => told(leaf)) } };
      });
    },

    /**
     * Takes, takes over, finishes, releases or reopens a task. The row is
     * locked while the rule is asked, so of two sessions taking one task the
     * second is asked about a task that is already held.
     */
    async operate(
      id: string,
      operation: TaskOperation,
      sender: string,
    ): Promise<NodeResult<{ task: Node; nextRound: Node | null; line: StoredActivity | null }>> {
      return db.transaction(async (tx) => {
        if (operation === 'finish') await lockTree(tx);
        const row = await lockNode(tx, id);
        if (row === undefined) return refuse('not_found', 'no such task');
        if (row.role !== 'task') return refuse('not_a_task', 'this node is not a task', { node: told(row) });

        const now = new Date();
        const outcome = operateTask(row as NodeRow & TaskProgress, operation, { sender, person, at: now });
        if (!outcome.ok) {
          return refuse(outcome.reason, OPERATION_REFUSED[outcome.reason], { node: told(row) });
        }
        const { taskState, recipient, heldBy, heldAt, workedSince, movedAt } = outcome.task;
        const { finishedBy, finishedAt } = outcome.task;

        // Said by fuda in the agent's name, as picking a request up is. It is
        // also what is left to show the agent ever held the task, once the
        // person has taken it over.
        const [line] =
          operation === 'take' && sender !== person
            ? await tx
                .insert(activity)
                .values({ sender, taskNodeId: id, text: foldLine(`took: ${row.text}`) })
                .returning()
            : [];

        const round =
          operation === 'finish'
            ? nextRoundOf(row, { by: sender, on: todayIn(options.timeZone, now) })
            : null;
        const nextRound =
          round === null
            ? null
            : await insert(tx, {
                ...round,
                parentId: row.parentId,
                position: (await positionFor(tx, row.parentId, { after: id })) ?? '',
              });

        const task = await change(tx, id, sender, {
          taskState,
          recipient,
          heldBy,
          heldAt,
          workedSince,
          movedAt,
          finishedBy,
          finishedAt,
          ...handOf(outcome.task),
          ...(nextRound === null ? {} : { nextRoundId: nextRound.id }),
        });
        return { ok: true, value: { task, nextRound, line: line ?? null } };
      });
    },

    /** Asks for a new session to be started on a task, and answers what the runners are offered. */
    async hand(id: string): Promise<NodeResult<{ task: Node; hand: Hand }>> {
      return db.transaction(async (tx) => {
        const row = await lockNode(tx, id);
        if (row === undefined) return refuse('not_found', 'no such task');
        if (row.role !== 'task') return refuse('not_a_task', 'this node is not a task', { node: told(row) });

        const handId = crypto.randomUUID();
        const outcome = handTask(row as NodeRow & TaskProgress, { id: handId, at: new Date(), timeout });
        if (!outcome.ok) {
          return refuse(outcome.reason, OPERATION_REFUSED[outcome.reason], { node: told(row) });
        }
        const task = await change(tx, id, person, {
          recipient: outcome.task.recipient,
          ...handOf(outcome.task),
        });
        return { ok: true, value: { task, hand: await offered(tx, handId, row) } };
      });
    },

    /** The runner's side of a hand: claiming it, and saying what came of it. */
    async claimHand(id: string, handId: string, as: string): Promise<NodeResult<Node>> {
      return answerHand(id, (task) => claimHand(task, { id: handId, as, at: new Date(), timeout }));
    },
    async settleHand(id: string, handId: string, error: string | null): Promise<NodeResult<Node>> {
      return answerHand(id, (task) => settleHand(task, handId, error));
    },

    /** What a runner that connects now may still claim: asked for while it was away. */
    async waitingHands(): Promise<Hand[]> {
      const rows = await db
        .select()
        .from(nodes)
        .where(and(eq(nodes.handState, 'asked'), gt(nodes.handedAt, new Date(Date.now() - timeout))))
        .orderBy(asc(nodes.handedAt));
      return Promise.all(rows.map((row) => offered(db, row.handId ?? '', row)));
    },

    /**
     * Marks a task advanced by what `sender` is writing in this transaction,
     * and answers the id to store with it. Null when the sender held the task
     * and no longer does: the person took it over while the agent was still
     * writing, and what it wrote is worth keeping without the link. One that
     * never held it named the wrong task, and is refused.
     */
    async advance(tx: Transaction, id: string, sender: string): Promise<string | null> {
      const row = await lockNode(tx, id);
      if (row === undefined) throw new TaskNotAdvanced('not_found', 'there is no such task to advance');
      if (row.role !== 'task') throw new TaskNotAdvanced('not_a_task', 'the node to advance is not a task');

      if (sender !== person && row.heldBy !== sender) {
        const [wrote] = await tx
          .select({ id: activity.id })
          .from(activity)
          .where(and(eq(activity.taskNodeId, id), eq(activity.sender, sender)))
          .limit(1);
        const [raised] = await tx
          .select({ id: items.id })
          .from(items)
          .where(and(eq(items.taskNodeId, id), eq(items.sender, sender)))
          .limit(1);
        if (wrote === undefined && raised === undefined && row.finishedBy !== sender) {
          throw new TaskNotAdvanced(
            'never_held',
            'take the task first: an agent advances only a task it holds',
          );
        }
        return null;
      }

      // Not a change to the node itself, so who changed it last stays.
      const { workedSince, movedAt } = advanceTask(row as NodeRow & TaskProgress, { sender, at: new Date() });
      await tx.update(nodes).set({ workedSince, movedAt }).where(eq(nodes.id, id));
      return id;
    },

    /**
     * The tasks, without the rest of the tree. What is in progress first, then
     * what is not started, then what is done, newest first; inside a state by
     * priority and then by date. An order to find things in, not advice.
     */
    async tasks(query: TaskQuery = {}): Promise<ListedTask[]> {
      const { states, holder, recipient, plannedFrom, plannedTo, stalled, under } = query;
      const limit = query.limit ?? 500;
      const priority = sql`array_position(array[${sql.join(
        PRIORITY_MARKERS.map((marker) => sql`${marker}::text`),
        sql`, `,
      )}], (select marker from unnest(${nodes.markers}) marker where marker like 'priority-%'))`;

      const rows = await db
        .select({ node: nodes, project: projectOf, nextStep: nextStepOf })
        .from(nodes)
        .where(
          and(
            eq(nodes.role, 'task'),
            states === undefined ? undefined : inArray(nodes.taskState, [...states]),
            holder === undefined ? undefined : eq(nodes.heldBy, holder),
            recipient === undefined
              ? undefined
              : recipient === null
                ? isNull(nodes.recipient)
                : eq(nodes.recipient, recipient),
            plannedFrom === undefined ? undefined : gte(nodes.plannedOn, plannedFrom),
            plannedTo === undefined ? undefined : lte(nodes.plannedOn, plannedTo),
            stalled ? isNotNull(nodes.heldBy) : undefined,
            under === undefined ? undefined : sql`${nodes.id} in ${idsUnder(under)}`,
          ),
        )
        .orderBy(
          sql`array_position(array['in_progress', 'not_started', 'done'], ${nodes.taskState})`,
          sql`${nodes.finishedAt} desc nulls last`,
          sql`${priority} nulls last`,
          sql`${nodes.dueOn} nulls last`,
          sql`${nodes.plannedOn} nulls last`,
          desc(nodes.addedAt),
          desc(nodes.id),
        )
        // Whether one is stalled is the domain's to say, so it is asked after
        // reading, and the limit then cannot be the database's.
        .limit(stalled ? 10_000 : limit);

      const now = new Date();
      return rows
        .map(({ node, project, nextStep }) => Object.assign(told(node, now), { project, nextStep }))
        .filter((task) => !stalled || task.stalled)
        .slice(0, limit);
    },
  };
}

export type NodeRepository = ReturnType<typeof createNodeRepository>;

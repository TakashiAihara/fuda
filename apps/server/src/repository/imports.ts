import {
  type KaneoImport,
  kaneoDueOn,
  kaneoMarkers,
  kaneoSender,
  kaneoSummary,
  type KaneoTask,
  kaneoTaskState,
  type Outline,
  positionBetween,
  PRIORITY_MARKERS,
  type TaskState,
} from '@fuda/core';
import { and, count, eq, max, sql } from 'drizzle-orm';
import type { Database, Transaction } from '../db/client.ts';
import { imports, items, nodes, sections, senders } from '../db/schema.ts';

export type KaneoCounts = {
  projects: number;
  tasks: number;
  comments: number;
  states: Record<TaskState, number>;
};
export type Imported = {
  /** The project node the workspace became. */
  nodeId: string;
  counts: KaneoCounts;
  /** The tasks that came over held by the person, for them to release. */
  inProgress: { id: string; text: string; project: string }[];
};

export class AlreadyImported extends Error {
  constructor(readonly importedAt: Date) {
    super(
      `this workspace was imported on ${importedAt.toISOString().slice(0, 10)}, and is imported only once`,
    );
    this.name = 'AlreadyImported';
  }
}

/** What was written is not what was read. Nothing of it is kept. */
export class ImportMismatch extends Error {
  constructor(readonly differences: string[]) {
    super('what was written is not what was read from Kaneo, so nothing was imported');
    this.name = 'ImportMismatch';
  }
}

/** Below the 65535 parameters PostgreSQL takes in one statement, for the widest row here. */
const ROWS_AT_ONCE = 1000;

async function inChunks<T>(rows: readonly T[], write: (chunk: T[]) => PromiseLike<unknown>): Promise<void> {
  for (let at = 0; at < rows.length; at += ROWS_AT_ONCE) await write(rows.slice(at, at + ROWS_AT_ONCE));
}

/**
 * Each row with the id it is to have. Given before writing, because PostgreSQL
 * does not promise to answer an insert's rows in the order they were sent, and
 * a comment under another task's item would not show in any count.
 */
async function withIds<T>(tx: Transaction, rows: readonly T[]): Promise<{ id: string; row: T }[]> {
  const ids = await tx.execute<{ id: string }>(
    sql`select uuidv7() as id from generate_series(1, ${rows.length}::int)`,
  );
  return ids.flatMap(({ id }, index) => {
    const row = rows[index];
    return row === undefined ? [] : [{ id, row }];
  });
}

/** One position after another, for rows written in the order they are to be read. */
function places(after: string | null = null): () => string {
  let last = after;
  return () => (last = positionBetween(last, null));
}

/** The ids that are there more than once. */
function repeated(ids: readonly string[]): Set<string> {
  const seen = new Set<string>();
  return new Set(ids.filter((id) => seen.size === seen.add(id).size));
}

const at = (instant: string) => new Date(instant);

const recordOf = async (on: Database['db'] | Transaction, workspace: string) => {
  const [found] = await on
    .select({ importedAt: imports.importedAt })
    .from(imports)
    .where(and(eq(imports.source, 'kaneo'), eq(imports.sourceKey, workspace)));
  return found ?? null;
};

/**
 * Compares what is in the database now with what was read, task by task. Read
 * back rather than counted while writing: what was meant to be written is
 * not the question.
 */
const differences = async (tx: Transaction, input: KaneoImport): Promise<string[]> => {
  const workspace = input.data.id;
  const found: string[] = [];
  const ofWorkspace = sql`nodes.imported_from ->> 'workspace' = ${workspace}`;

  const stored = await tx.execute<{
    task: string;
    project: string | null;
    state: string;
    markers: string[];
    comments: number;
  }>(sql`
    select nodes.imported_from ->> 'task' as task, parent.imported_from ->> 'project' as project,
      nodes.task_state as state, nodes.markers,
      (select count(*)::int from items where items.task_node_id = nodes.id) as comments
    from nodes join nodes parent on parent.id = nodes.parent_id
    where ${ofWorkspace} and nodes.role = 'task'
  `);
  const byTask = new Map(stored.map((row) => [row.task, row]));

  const read = input.data.projects.flatMap((project) =>
    project.tasks.map((task) => ({ project: project.id, task })),
  );
  // One sent twice is stored twice and matches itself, so the counts alone
  // would let it through.
  for (const id of repeated(read.map(({ task }) => task.id))) found.push(`task ${id}: read more than once`);
  for (const id of repeated(input.data.projects.map((project) => project.id))) {
    found.push(`project ${id}: read more than once`);
  }
  if (stored.length !== read.length) found.push(`tasks: read ${read.length}, stored ${stored.length}`);

  for (const { project, task } of read) {
    const row = byTask.get(task.id);
    const wanted = {
      project,
      state: kaneoTaskState(task, input.doneColumns),
      markers: kaneoMarkers(task.priority).join(),
      comments: task.comments.length,
    };
    const got = row && { ...row, markers: row.markers.join() };
    for (const [name, value] of Object.entries(wanted)) {
      const other = got?.[name as keyof typeof wanted];
      if (other !== value) found.push(`task ${task.id}, ${name}: read ${value}, stored ${other}`);
    }
  }

  const [projects] = await tx
    .select({ count: count() })
    .from(nodes)
    .where(and(ofWorkspace, sql`${nodes.importedFrom} ? 'project'`, eq(nodes.role, 'project')));
  if (projects?.count !== input.data.projects.length) {
    found.push(`projects: read ${input.data.projects.length}, stored ${projects?.count}`);
  }

  return found;
};

export function createImportRepository(
  database: Database,
  { personIdentity: person, timeZone }: { personIdentity: string; timeZone: string },
) {
  const { db } = database;

  return {
    /** When a workspace was imported, or null. */
    async find(workspace: string): Promise<{ importedAt: Date } | null> {
      return recordOf(db, workspace);
    },

    /**
     * A tree from somewhere else, last under a node or at the top, as plain
     * nodes. Null when the node it was to go under is not there.
     */
    async importOutline(parentId: string | null, outline: Outline): Promise<{ nodeId: string } | null> {
      return db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tree'))`);
        if (parentId !== null) {
          const [parent] = await tx.select({ id: nodes.id }).from(nodes).where(eq(nodes.id, parentId));
          if (parent === undefined) return null;
        }
        const [end] = await tx
          .select({ at: max(nodes.position) })
          .from(nodes)
          .where(parentId === null ? sql`${nodes.parentId} is null` : eq(nodes.parentId, parentId));

        const placed = await withIds(tx, outline);
        const next = new Map<number, () => string>();
        const positionUnder = (under: number) => {
          const place = next.get(under) ?? places();
          next.set(under, place);
          return place();
        };
        await inChunks(placed, (chunk) =>
          tx.insert(nodes).values(
            chunk.map(({ id, row: { text, priority, under } }) => {
              const marker = priority === null ? undefined : PRIORITY_MARKERS[priority - 1];
              return {
                id,
                parentId: under === null ? parentId : (placed[under]?.id ?? null),
                position: under === null ? positionBetween(end?.at ?? null, null) : positionUnder(under),
                text,
                markers: marker === undefined ? [] : [marker],
                addedBy: person,
                changedBy: person,
              };
            }),
          ),
        );

        const [top] = placed;
        if (top === undefined) throw new Error('an outline has at least its first node');
        return { nodeId: top.id };
      });
    },

    /** The whole workspace, or none of it. */
    async importKaneo(input: KaneoImport): Promise<Imported> {
      return db.transaction(async (tx) => {
        // The tree's lock, as for any new node. It also makes the second of two
        // imports at once see the record the first one leaves.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext('tree'))`);
        const before = await recordOf(tx, input.data.id);
        if (before !== null) throw new AlreadyImported(before.importedAt);

        const { data } = input;
        const from = { source: 'kaneo', workspace: data.id } as const;
        const by = { addedBy: person, changedBy: person };

        const [end] = await tx
          .select({ at: max(nodes.position) })
          .from(nodes)
          .where(sql`${nodes.parentId} is null`);
        const [top] = await tx
          .insert(nodes)
          .values({
            ...by,
            role: 'project',
            position: positionBetween(end?.at ?? null, null),
            text: data.name.trim() || data.id,
            note: data.description?.trim() || null,
            importedFrom: from,
          })
          .returning({ id: nodes.id });
        if (top === undefined) throw new Error('the workspace was not written');

        const nextProject = places();
        const projects = await withIds(tx, data.projects);
        await inChunks(projects, (chunk) =>
          tx.insert(nodes).values(
            chunk.map(({ id, row: project }) => ({
              id,
              ...by,
              role: 'project' as const,
              parentId: top.id,
              position: nextProject(),
              text: project.name.trim() || project.key || project.id,
              note: project.description?.trim() || null,
              // Put away in Kaneo, so folded away here.
              collapsed: project.archived,
              importedFrom: { ...from, project: project.id, key: project.key },
            })),
          ),
        );

        const inProgress: Imported['inProgress'] = [];
        const states: Record<TaskState, number> = { not_started: 0, in_progress: 0, done: 0 };
        const written: { id: string; task: KaneoTask }[] = [];

        for (const { id: parentId, row: project } of projects) {
          const nextTask = places();
          const tasks = (await withIds(tx, project.tasks)).map(({ id, row: task }) => ({
            task,
            node: {
              id,
              ...taskRow(task, input),
              ...by,
              parentId,
              position: nextTask(),
              importedFrom: {
                ...from,
                project: project.id,
                key: project.key,
                task: task.id,
                ...(task.number === null ? {} : { number: task.number }),
              },
            },
          }));
          await inChunks(tasks, (chunk) => tx.insert(nodes).values(chunk.map(({ node }) => node)));

          for (const { task, node } of tasks) {
            states[node.taskState] += 1;
            written.push({ id: node.id, task });
            if (node.taskState === 'in_progress')
              inProgress.push({ id: node.id, text: node.text, project: project.name });
          }
        }

        const comments = written.flatMap(({ id, task }) =>
          task.comments
            .map((comment) => ({
              taskNodeId: id,
              comment,
              sender: kaneoSender(comment, input.personUser, person),
            }))
            .toSorted((a, b) => at(a.comment.createdAt).getTime() - at(b.comment.createdAt).getTime()),
        );
        const asItems = await withIds(tx, comments);
        await inChunks(asItems, (chunk) =>
          tx.insert(items).values(
            chunk.map(({ id, row: { taskNodeId, comment, sender } }) => {
              const summary = kaneoSummary(comment.content);
              return {
                id,
                summary,
                // The same join a written item's search text is.
                searchText: [summary, comment.content].join('\n'),
                sender,
                taskNodeId,
                createdAt: at(comment.createdAt),
              };
            }),
          ),
        );
        await inChunks(asItems, (chunk) =>
          tx.insert(sections).values(
            chunk.map(({ id, row: { comment } }) => ({
              itemId: id,
              position: 0,
              // Reply-free, so nothing joins the list as waiting and nobody is notified.
              kind: 'report',
              body: { text: comment.content },
            })),
          ),
        );

        const wrote = new Map<string, Date>();
        for (const { sender, comment } of comments) {
          const when = at(comment.createdAt);
          if (sender !== person && when > (wrote.get(sender) ?? new Date(0))) wrote.set(sender, when);
        }
        await inChunks([...wrote], (chunk) =>
          tx
            .insert(senders)
            .values(
              chunk.map(([sender, lastWrittenAt]) => ({ sender, via: 'import' as const, lastWrittenAt })),
            )
            // One that has written here itself stays one the person can write to.
            .onConflictDoNothing(),
        );

        const wrong = await differences(tx, input);
        if (wrong.length > 0) throw new ImportMismatch(wrong);

        const counts: KaneoCounts = {
          projects: data.projects.length,
          tasks: written.length,
          comments: comments.length,
          states,
        };
        await tx
          .insert(imports)
          .values({ source: 'kaneo', sourceKey: data.id, counts, backupName: input.backupName });

        return { nodeId: top.id, counts, inProgress };
      });
    },
  };

  function taskRow(task: KaneoTask, input: KaneoImport) {
    const taskState = kaneoTaskState(task, input.doneColumns);
    const changedAt = at(task.changedAt);

    return {
      role: 'task' as const,
      text: task.title.trim() || '(no title)',
      note: task.description?.trim() || null,
      markers: kaneoMarkers(task.priority),
      dueOn: kaneoDueOn(task, timeZone),
      taskState,
      // Kaneo does not say which session held a task, so the person does.
      ...(taskState === 'in_progress' ? { heldBy: person, heldAt: changedAt } : {}),
      ...(taskState === 'done' ? { finishedBy: person, finishedAt: changedAt } : {}),
      ...(taskState === 'not_started' ? {} : { workedSince: changedAt }),
      addedAt: at(task.createdAt),
      changedAt,
    };
  }
}

export type ImportRepository = ReturnType<typeof createImportRepository>;

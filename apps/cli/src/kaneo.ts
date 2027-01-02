import { setTimeout as after } from 'node:timers/promises';
import type { KaneoTask, KaneoWorkspace } from '@fuda/core';
import { z } from 'zod';

/**
 * Reads a workspace out of Kaneo's API (looked up in Kaneo 2.53, December
 * 2026). What fuda does not keep is counted, and all of it is in the backup.
 *
 * Only what is used is described here, loosely: a field Kaneo adds is not a
 * reason to refuse, and one it drops is.
 */

const named = z.looseObject({ id: z.string(), name: z.string() });
const workspaceSchema = named.extend({ description: z.string().nullish() });
const projectSchema = named.extend({
  slug: z.string(),
  description: z.string().nullish(),
  archivedAt: z.string().nullish(),
});
/** Checked here, so that one it cannot read is refused by the name of its field. */
const moment = z.string().refine((value) => !Number.isNaN(Date.parse(value)), { error: 'is not a time' });
const taskSchema = z.looseObject({
  id: z.string(),
  number: z.number().nullish(),
  title: z.string(),
  description: z.string().nullish(),
  descriptionDeferred: z.boolean().optional(),
  status: z.string(),
  priority: z.string().nullish(),
  startDate: z.string().nullish(),
  dueDate: moment.nullish(),
  dueDateTimeZone: z.string().nullish(),
  recurrence: z.unknown().optional(),
  userId: z.string().nullish(),
  isSubtask: z.boolean().optional(),
  createdAt: moment,
});
const columnSchema = z.looseObject({
  slug: z.string(),
  name: z.string(),
  isFinal: z.boolean().optional(),
  tasks: z.array(taskSchema),
});
const boardSchema = z.looseObject({
  data: z.looseObject({
    columns: z.array(columnSchema),
    archivedTasks: z.array(taskSchema).default([]),
    plannedTasks: z.array(taskSchema).default([]),
  }),
  // Without it nobody could tell a first page from a whole project.
  pagination: z.looseObject({
    total: z.number(),
    totalPages: z.number(),
    relatedTotalPages: z.number().default(1),
  }),
});
const activitySchema = z.looseObject({
  type: z.string(),
  createdAt: moment,
  userId: z.string().nullish(),
  content: z.string().nullish(),
  externalUserName: z.string().nullish(),
});

type RawTask = z.infer<typeof taskSchema>;
type RawActivity = z.infer<typeof activitySchema>;
type Placed = { task: RawTask; columnName: string | null; final: boolean };

export type NotCarried = Record<
  'labels' | 'assignees' | 'attachments' | 'external links' | 'start dates' | 'repeats' | 'subtask links',
  number
>;

export type KaneoRead = {
  workspace: KaneoWorkspace;
  notCarried: NotCarried;
  /** Everything Kaneo answered, as it answered it. */
  raw: unknown;
};

export type KaneoOptions = {
  url: string;
  key: string;
  /** Told how far it is. A key may ask Kaneo 100 times a minute, and every task takes one. */
  progress: (text: string) => void;
  wait?: (ms: number, signal: AbortSignal) => Promise<unknown>;
};

const TASKS_AT_ONCE = 4;

/**
 * How often one question is asked again, and how long is waited at most each
 * time. Kaneo counts over a minute, so one still refused after this many is
 * refused for another reason.
 */
const ASKED_AT_MOST = 10;
const WAIT_AT_MOST_S = 120;

export function createKaneo({
  url,
  key,
  progress,
  wait = (ms, signal) => after(ms, undefined, { signal }),
}: KaneoOptions) {
  const base = `${url.replace(/\/+$/, '').replace(/\/api$/, '')}/api`;

  // One task that cannot be read ends the reading: what the others still ask,
  // or wait to ask, would only keep the command from ending.
  const stopped = new AbortController();
  const { signal } = stopped;

  const get = async (path: string): Promise<unknown> => {
    for (let asked = 1; ; asked += 1) {
      const response = await fetch(`${base}${path}`, {
        headers: { authorization: `Bearer ${key}` },
        signal,
      }).catch((cause: unknown) => {
        throw new Error(`cannot reach Kaneo at ${base}: ${String(cause)}`);
      });
      if (response.ok) return response.json();

      if (response.status !== 429) {
        const said = (await response.text().catch(() => '')).slice(0, 200);
        throw new Error(`Kaneo answered ${response.status} to ${path}${said === '' ? '' : `: ${said}`}`);
      }

      if (asked === ASKED_AT_MOST) {
        throw new Error(`Kaneo still asks to wait after ${asked} tries at ${path}; nothing was imported`);
      }
      const seconds = Math.min(Number(response.headers.get('retry-after')) || 10, WAIT_AT_MOST_S);
      progress(`Kaneo asks to wait ${seconds} s before going on`);
      await wait(seconds * 1000, signal);
    }
  };

  const read = async <T>(path: string, schema: z.ZodType<T>, raw: Record<string, unknown>): Promise<T> => {
    const answer = await get(path);
    raw[path] = answer;
    const parsed = schema.safeParse(answer);
    if (parsed.success) return parsed.data;

    const [issue] = parsed.error.issues;
    throw new Error(
      `Kaneo's answer to ${path} is not what was expected: ${issue?.path.join('.')} ${issue?.message}`,
    );
  };

  /** Every task of a project, across the pages, with the labels and links that have pages of their own. */
  const board = async (projectId: string, raw: Record<string, unknown>) => {
    const placed = new Map<string, Placed>();
    const labels = new Set<string>();
    const links = new Set<string>();
    let total: number | undefined;

    for (let page = 1, pages = 1; page <= pages; page += 1) {
      for (let related = 1, relatedPages = 1; related <= relatedPages; related += 1) {
        const query = new URLSearchParams({ limit: '100', page: String(page), sortBy: 'position' });
        if (related > 1) query.set('relatedPage', String(related));
        const { data, pagination } = await read(
          `/task/tasks/${encodeURIComponent(projectId)}?${query}`,
          boardSchema,
          raw,
        );

        pages = pagination.totalPages;
        relatedPages = pagination.relatedTotalPages;
        total = pagination.total;

        const groups = [
          ...data.columns.map((column) => ({
            tasks: column.tasks,
            columnName: column.name,
            // Before Kaneo had final columns, the one called done was it.
            final: column.isFinal ?? column.slug === 'done',
          })),
          { tasks: data.plannedTasks, columnName: null, final: false },
          { tasks: data.archivedTasks, columnName: null, final: false },
        ];
        for (const { tasks, columnName, final } of groups) {
          for (const task of tasks) {
            if (!placed.has(task.id)) placed.set(task.id, { task, columnName, final });
            for (const label of idsOf(task['labels'])) labels.add(label);
            for (const link of idsOf(task['externalLinks'])) links.add(link);
          }
        }
      }
    }

    // Kaneo leaves out a task whose status no column has, and says so only here.
    if (total !== undefined && total !== placed.size) {
      throw new Error(
        `Kaneo counts ${total} tasks in project ${projectId} and gives ${placed.size}. ` +
          'Either one changed while it was read, or one is in a column that no longer exists; nothing was imported',
      );
    }

    return { placed: [...placed.values()], labels: labels.size, links: links.size };
  };

  return {
    workspaces: () => read('/workspace', z.array(workspaceSchema), {}),
    members: (workspace: string) =>
      read(`/workspace/${encodeURIComponent(workspace)}/members`, z.array(named), {}),

    async readWorkspace(id: string): Promise<KaneoRead> {
      const raw: Record<string, unknown> = {};
      const workspace = (await read('/workspace', z.array(workspaceSchema), raw)).find(
        (each) => each.id === id,
      );
      if (workspace === undefined) throw new Error(`Kaneo has no workspace ${id} that this key can read`);

      const members = await read(`/workspace/${encodeURIComponent(id)}/members`, z.array(named), raw);
      const names = new Map(members.map((member) => [member.id, member.name]));
      const query = new URLSearchParams({ workspaceId: id, includeArchived: 'true' });
      const found = await read(`/project?${query}`, z.array(projectSchema), raw);

      const notCarried: NotCarried = {
        labels: 0,
        assignees: 0,
        attachments: 0,
        'external links': 0,
        'start dates': 0,
        repeats: 0,
        'subtask links': 0,
      };
      const projects: KaneoWorkspace['projects'] = [];

      for (const [index, project] of found.entries()) {
        const { placed, labels, links } = await board(project.id, raw);
        progress(`${index + 1}/${found.length} ${project.name}: ${placed.length} tasks`);

        const tasks = await atOnce(TASKS_AT_ONCE, placed, async ({ task, columnName, final }) => {
          const description = task.descriptionDeferred
            ? (await read(`/task/${encodeURIComponent(task.id)}`, taskSchema, raw)).description
            : task.description;
          const history = await read(
            `/activity/${encodeURIComponent(task.id)}`,
            z.array(activitySchema),
            raw,
          );
          return toTask({ ...task, description }, { columnName, final, history, names });
        }).catch((error: unknown) => {
          stopped.abort();
          throw error;
        });

        notCarried.labels += labels;
        notCarried['external links'] += links;
        for (const [order, { task }] of placed.entries()) {
          const kept = tasks[order];
          if (task.userId) notCarried.assignees += 1;
          if (task.startDate) notCarried['start dates'] += 1;
          if (task.recurrence) notCarried.repeats += 1;
          if (task.isSubtask) notCarried['subtask links'] += 1;
          for (const text of [
            kept?.description,
            ...(kept?.comments.map((comment) => comment.content) ?? []),
          ]) {
            notCarried.attachments += text?.match(/\/asset\/[\w-]+/g)?.length ?? 0;
          }
        }

        projects.push({
          id: project.id,
          key: project.slug,
          name: project.name,
          description: project.description ?? null,
          archived: project.archivedAt != null,
          tasks,
        });
      }

      return {
        workspace: { id, name: workspace.name, description: workspace.description ?? null, projects },
        notCarried,
        raw,
      };
    },
  };
}

const idsOf = (list: unknown): string[] =>
  Array.isArray(list)
    ? list.flatMap((each: { id?: unknown }) => (typeof each?.id === 'string' ? [each.id] : []))
    : [];

/** One spelling for the instants Kaneo gives, which has written them in more than one. */
const instant = (value: string): string => new Date(value).toISOString();

function toTask(
  task: RawTask,
  {
    columnName,
    final,
    history,
    names,
  }: {
    columnName: string | null;
    final: boolean;
    history: RawActivity[];
    names: ReadonlyMap<string, string>;
  },
): KaneoTask {
  const newest = (entries: RawActivity[]) =>
    entries
      .map((entry) => instant(entry.createdAt))
      .toSorted()
      .at(-1);

  return {
    id: task.id,
    number: task.number ?? null,
    title: task.title,
    description: task.description ?? null,
    status: task.status,
    columnName,
    final,
    priority: task.priority ?? 'no-priority',
    dueAt: task.dueDate == null ? null : instant(task.dueDate),
    dueTimeZone: task.dueDateTimeZone ?? null,
    createdAt: instant(task.createdAt),
    // Kaneo's answers carry no time of the last update. The last change of
    // state is the closest there is to when it was finished or started, and one
    // that never changed has been in its state since it was made.
    changedAt: newest(history.filter((entry) => entry.type === 'status_changed')) ?? instant(task.createdAt),
    comments: history
      .filter((entry) => entry.type === 'comment' && (entry.content ?? '').trim() !== '')
      .map((entry) => ({
        authorId: entry.userId ?? null,
        authorName: entry.externalUserName?.trim() || names.get(entry.userId ?? '') || null,
        content: entry.content ?? '',
        createdAt: instant(entry.createdAt),
      })),
  };
}

/** Runs `work` over a list, a few at a time, keeping its order. Starts no more once one has failed. */
async function atOnce<T, R>(limit: number, list: readonly T[], work: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = Array.from({ length: list.length });
  let next = 0;
  let failed = false;
  const worker = async () => {
    for (let index = next++; index < list.length && !failed; index = next++) {
      try {
        results[index] = await work(list[index] as T);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, list.length) }, worker));
  return results;
}

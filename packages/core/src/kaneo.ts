import { z } from 'zod';
import { asSummary } from './item.ts';
import { PRIORITY_MARKERS, type Marker } from './node.ts';
import { todayIn } from './repeat.ts';
import type { TaskState } from './task.ts';

/**
 * What an import from Kaneo hands over: what fuda keeps of a workspace, already
 * out of the shapes Kaneo's API answers in. The command reads and backs up the
 * rest; the server never talks to Kaneo.
 */

const text = z.string();
const instant = z.iso.datetime({ offset: true });

const commentSchema = z.object({
  /** Kaneo's user id, null for one that was itself imported into Kaneo. */
  authorId: text.nullable(),
  authorName: text.nullable(),
  // One of spaces alone would be a section that shows nothing.
  content: text.regex(/\S/),
  createdAt: instant,
});
export type KaneoComment = z.infer<typeof commentSchema>;

const taskSchema = z.object({
  id: text.min(1),
  number: z.int().nullable(),
  title: text,
  description: text.nullable(),
  /** The slug of its column, or `planned` or `archived`, which have none. */
  status: text,
  columnName: text.nullable(),
  /** Whether that column is one Kaneo counts as finished. */
  final: z.boolean(),
  priority: text,
  /** An instant and the zone its day was picked in, which is how Kaneo keeps a due day. */
  dueAt: instant.nullable(),
  dueTimeZone: text.nullable(),
  createdAt: instant,
  /** When it came to be in this state, as well as Kaneo's history tells. */
  changedAt: instant,
  comments: z.array(commentSchema),
});
export type KaneoTask = z.infer<typeof taskSchema>;

const projectSchema = z.object({
  id: text.min(1),
  /** The short name in front of a task's number: `fuda` in `fuda-20`. */
  key: text,
  name: text,
  description: text.nullable(),
  archived: z.boolean(),
  tasks: z.array(taskSchema),
});
export type KaneoProject = z.infer<typeof projectSchema>;

export const kaneoWorkspaceSchema = z.object({
  id: text.min(1),
  name: text,
  description: text.nullable(),
  projects: z.array(projectSchema),
});
export type KaneoWorkspace = z.infer<typeof kaneoWorkspaceSchema>;

export const kaneoImportSchema = z.object({
  data: kaneoWorkspaceSchema,
  /** The Kaneo user who is the person: their comments become the person's. */
  personUser: text.min(1),
  /** Columns the person counts as done, besides the ones Kaneo does. By slug or by name. */
  doneColumns: z.array(text).default([]),
  backupName: text.min(1),
});
export type KaneoImport = z.output<typeof kaneoImportSchema>;

/**
 * Only what is done or in progress is anything but not started. A column in
 * between, such as a review, says nothing about who works on the task now.
 */
export function kaneoTaskState(
  task: Pick<KaneoTask, 'status' | 'columnName' | 'final'>,
  doneColumns: readonly string[],
): TaskState {
  const named = doneColumns.map((column) => column.trim().toLowerCase());
  const isNamed = [task.status, task.columnName].some(
    (name) => name !== null && named.includes(name.toLowerCase()),
  );

  if (task.final || isNamed) return 'done';
  return task.status === 'in-progress' ? 'in_progress' : 'not_started';
}

const PRIORITIES = ['urgent', 'high', 'medium', 'low'];

/** Four levels to four markers; `no-priority`, and anything newer than this, to none. */
export function kaneoMarkers(priority: string): Marker[] {
  const marker = PRIORITY_MARKERS[PRIORITIES.indexOf(priority)];
  return marker === undefined ? [] : [marker];
}

/** The day a task is due, read in the zone it was picked in, or else in fuda's. */
export function kaneoDueOn(task: Pick<KaneoTask, 'dueAt' | 'dueTimeZone'>, timeZone: string): string | null {
  if (task.dueAt === null) return null;

  try {
    return todayIn(task.dueTimeZone ?? timeZone, new Date(task.dueAt));
  } catch {
    // A zone this runtime does not know.
    return todayIn(timeZone, new Date(task.dueAt));
  }
}

/** Who wrote a comment, as a fuda sender: the person, or somebody known only from Kaneo. */
export function kaneoSender(
  comment: Pick<KaneoComment, 'authorId' | 'authorName'>,
  personUser: string,
  person: string,
): string {
  if (comment.authorId === personUser) return person;
  return `kaneo:${comment.authorName?.trim() || comment.authorId || 'unknown'}`;
}

/**
 * Without the HTML comments. Searched for rather than matched: on a text full of
 * openings that never close, a pattern starts over at each of them. One that
 * never closes stays, as the plain text it is shown as.
 */
function withoutMarks(content: string): string {
  let kept = '';
  let from = 0;
  for (;;) {
    const start = content.indexOf('<!--', from);
    const end = start === -1 ? -1 : content.indexOf('-->', start + 4);
    if (end === -1) return kept + content.slice(from);
    kept += content.slice(from, start);
    from = end + 3;
  }
}

/** The first line worth reading of a comment, for the list. Marks left by tools are HTML comments. */
export function kaneoSummary(content: string): string {
  const line =
    withoutMarks(content)
      .split('\n')
      .map((candidate) => candidate.trim())
      .find((candidate) => candidate !== '') ?? '(a comment with nothing to read)';

  return asSummary(line);
}

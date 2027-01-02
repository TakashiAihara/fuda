import { z } from 'zod';
import { idSchema } from './id.ts';
import { anchored, dateSchema, nextRoundDates, type Repeat, repeatSchema, timeSchema } from './repeat.ts';
import { linkSchema } from './section.ts';
import { NOT_A_TASK, type TaskColumns } from './task.ts';

/** What a node is besides a line on the mind map. Null for neither; never both. */
export const NODE_ROLES = ['project', 'task'] as const;
export type NodeRole = (typeof NODE_ROLES)[number];

export const PRIORITY_MARKERS = ['priority-1', 'priority-2', 'priority-3', 'priority-4'] as const;
/** On a task the task's state says this instead, so a task never carries them. */
export const PROGRESS_MARKERS = ['doing', 'done'] as const;
export const MARKERS = [...PRIORITY_MARKERS, ...PROGRESS_MARKERS, 'flag', 'star', 'question'] as const;
export type Marker = (typeof MARKERS)[number];

const isPriority = (marker: Marker) => (PRIORITY_MARKERS as readonly Marker[]).includes(marker);
const isProgress = (marker: Marker) => (PROGRESS_MARKERS as readonly Marker[]).includes(marker);

export const markersSchema = z
  .array(z.enum(MARKERS))
  .refine((markers) => new Set(markers).size === markers.length, { error: 'a marker is named twice' })
  .refine((markers) => markers.filter(isPriority).length <= 1, { error: 'a node has one priority' })
  .refine((markers) => markers.filter(isProgress).length <= 1, {
    error: 'a node is doing or done, not both',
  });

/**
 * The markers after putting one on or taking it off. The new one replaces what
 * it cannot stand beside: another priority, or doing for done.
 */
export function withMarker(markers: readonly Marker[], marker: Marker, on: boolean): Marker[] {
  const others = markers.filter((other) => other !== marker);
  if (!on) return others;
  const alone = [isPriority, isProgress].find((is) => is(marker));
  return [...others.filter((other) => alone === undefined || !alone(other)), marker];
}

export const nodeLinkSchema = z.object({ url: linkSchema, title: z.string().trim().min(1).optional() });
export type NodeLink = z.infer<typeof nodeLinkSchema>;

const nonEmpty = z.string().trim().min(1);
export const nodeTextSchema = nonEmpty.max(2000);
export const nodeNoteSchema = nonEmpty.max(100_000);

const timeNeedsDate = (node: { plannedOn: string | null; plannedTime: string | null }) =>
  node.plannedTime === null || node.plannedOn !== null;
const TIME_NEEDS_DATE = { path: ['plannedTime'], error: 'a planned time needs a planned date' };

/** Everything a node can be given when the person adds it. */
export const nodeInputSchema = z
  .strictObject({
    parentId: idSchema.nullable().default(null),
    role: z.enum(NODE_ROLES).nullable().default(null),
    text: nodeTextSchema,
    note: nodeNoteSchema.nullable().default(null),
    links: z.array(nodeLinkSchema).default([]),
    markers: markersSchema.default([]),
    recipient: nonEmpty.nullable().default(null),
    dueOn: dateSchema.nullable().default(null),
    plannedOn: dateSchema.nullable().default(null),
    plannedTime: timeSchema.nullable().default(null),
    repeat: repeatSchema.nullable().default(null),
  })
  .refine(timeNeedsDate, TIME_NEEDS_DATE)
  .superRefine((node, ctx) => {
    if (node.role === 'task') {
      if (node.markers.some(isProgress)) {
        ctx.addIssue({
          code: 'custom',
          path: ['markers'],
          message: "a task's state takes the place of doing and done",
        });
      }
      return;
    }

    for (const field of ['recipient', 'dueOn', 'plannedOn', 'repeat'] as const) {
      if (node[field] !== null) {
        ctx.addIssue({ code: 'custom', path: [field], message: 'only a task carries this' });
      }
    }
  });
export type NodeInput = z.input<typeof nodeInputSchema>;
export type NewNode = z.output<typeof nodeInputSchema>;

/**
 * What an agent may file directly, and nothing beyond it: a project, or a task
 * with what a task board lets one give. Strict, so an agent that sends more is
 * told, instead of finding later that part of what it wrote is missing.
 */
export const filedNodeSchema = z.discriminatedUnion('role', [
  z.strictObject({
    role: z.literal('project'),
    parentId: idSchema.nullable().default(null),
    text: nodeTextSchema,
    note: nodeNoteSchema.nullable().default(null),
  }),
  z
    .strictObject({
      role: z.literal('task'),
      parentId: idSchema,
      text: nodeTextSchema,
      note: nodeNoteSchema.nullable().default(null),
      priority: z.int().min(1).max(PRIORITY_MARKERS.length).nullable().default(null),
      dueOn: dateSchema.nullable().default(null),
      plannedOn: dateSchema.nullable().default(null),
      plannedTime: timeSchema.nullable().default(null),
    })
    .refine(timeNeedsDate, TIME_NEEDS_DATE),
]);
export type FiledNodeInput = z.input<typeof filedNodeSchema>;
export type FiledNode = z.output<typeof filedNodeSchema>;

/** What changing a node may set. Absent leaves a field alone, and null empties it. */
export const nodePatchSchema = z
  .strictObject({
    text: nodeTextSchema,
    note: nodeNoteSchema.nullable(),
    links: z.array(nodeLinkSchema),
    markers: markersSchema,
    collapsed: z.boolean(),
    recipient: nonEmpty.nullable(),
    dueOn: dateSchema.nullable(),
    plannedOn: dateSchema.nullable(),
    plannedTime: timeSchema.nullable(),
    repeat: repeatSchema.nullable(),
  })
  .partial();
export type NodePatch = z.infer<typeof nodePatchSchema>;

/** The part of it that is ever an agent's to change, on what it filed itself. */
export const agentNodePatchSchema = z
  .strictObject({ text: nodeTextSchema, note: nodeNoteSchema.nullable() })
  .partial();

/** Where among its siblings a node goes: at an end, or right after one of them. */
export const placeSchema = z.union([z.enum(['first', 'last']), z.strictObject({ after: idSchema })]);
export type Place = z.infer<typeof placeSchema>;

/**
 * Whether an agent may file here: a project at the top or under a project, a
 * task under a project. `above` is the roles from the parent up to the top, so
 * it is empty at the top. Under means at any depth: a task may go below the
 * notes that break a project down.
 */
export function mayFileUnder(role: NodeRole, above: readonly (NodeRole | null)[]): boolean {
  return above.includes('project') || (role === 'project' && above.length === 0);
}

type EditableNode = Pick<TaskColumns, 'recipient' | 'plannedOn' | 'plannedTime' | 'dueOn' | 'repeat'> & {
  role: NodeRole | null;
  markers: Marker[];
};

const ONLY_ON_TASKS = ['recipient', 'dueOn', 'plannedOn', 'plannedTime', 'repeat'] as const;

/** A patch with the fields it leaves alone left out, rather than there and undefined. */
export type NodeChange = { [Field in keyof NodePatch]?: Exclude<NodePatch[Field], undefined> };

/**
 * A change made to a node, or why the node it would leave cannot exist. The
 * same rules as adding one, asked of the change and the node together: a
 * planned time is fine beside a date that is already there.
 */
export function applyPatch(
  node: EditableNode,
  patch: NodePatch,
): { ok: true; set: NodeChange } | { ok: false; message: string } {
  const set = Object.fromEntries(
    Object.entries(patch).filter(([, value]) => value !== undefined),
  ) as NodeChange;
  // Taking the planned date away takes its time with it, or clearing the date
  // would mean having to know there was a time.
  if (set.plannedOn === null && set.plannedTime === undefined) set.plannedTime = null;

  const after = { ...node, ...set };

  if (node.role !== 'task') {
    const field = ONLY_ON_TASKS.find((candidate) => after[candidate] !== null);
    return field === undefined ? { ok: true, set } : { ok: false, message: `only a task carries ${field}` };
  }

  if (after.markers.some(isProgress)) {
    return { ok: false, message: "a task's state takes the place of doing and done" };
  }
  if (!timeNeedsDate(after)) return { ok: false, message: TIME_NEEDS_DATE.error };

  if (set.repeat !== undefined) set.repeat = repeatFor(after);
  return { ok: true, set };
}

/**
 * Who may edit a node's text and note: the person, and the agent that filed it
 * until the person does. A plain node is never an agent's to edit, not even one
 * it suggested: what an agent changes there, it suggests.
 */
export function canEditText(
  node: { role: NodeRole | null; addedBy: string; personEditedAt: Date | null },
  sender: string,
  person: string,
): boolean {
  if (sender === person) return true;
  return node.role !== null && node.addedBy === sender && node.personEditedAt === null;
}

/**
 * What a node made a task starts with. Its doing and done markers go, because
 * the task's state takes their place.
 */
export function asNewTask(node: { markers: readonly Marker[] }): TaskColumns & { markers: Marker[] } {
  return {
    ...NOT_A_TASK,
    taskState: 'not_started',
    markers: node.markers.filter((marker) => !isProgress(marker)),
  };
}

export type RoundInput = Pick<
  TaskColumns,
  'recipient' | 'plannedOn' | 'plannedTime' | 'dueOn' | 'repeat' | 'nextRoundId'
> & {
  text: string;
  note: string | null;
  links: NodeLink[];
  markers: Marker[];
  addedBy: string;
  personEditedAt: Date | null;
};

export type NextRound = RoundInput & TaskColumns & { role: 'task'; changedBy: string };

/**
 * The round that finishing this one creates, or null when it creates none: the
 * task does not repeat, or it already has its next round.
 *
 * The author and the person's edits are copied, so an agent whose right to edit
 * ended does not get it back with the new round.
 */
export function nextRoundOf(done: RoundInput, finished: { by: string; on: string }): NextRound | null {
  if (done.repeat === null || done.nextRoundId !== null) return null;

  return {
    ...NOT_A_TASK,
    role: 'task',
    taskState: 'not_started',
    text: done.text,
    note: done.note,
    links: done.links,
    markers: done.markers,
    recipient: done.recipient,
    plannedTime: done.plannedTime,
    addedBy: done.addedBy,
    personEditedAt: done.personEditedAt,
    changedBy: finished.by,
    ...nextRoundDates({ plannedOn: done.plannedOn, dueOn: done.dueOn, repeat: done.repeat }, finished.on),
  };
}

/** A repeat as it is stored on a task with these dates. */
export function repeatFor(node: {
  repeat: Repeat | null;
  plannedOn: string | null;
  dueOn: string | null;
}): Repeat | null {
  return node.repeat === null ? null : anchored(node.repeat, node);
}

import type { Repeat } from './repeat.ts';

/** The same three a pickup request runs through; on a task they live on the node. */
export const TASK_STATES = ['not_started', 'in_progress', 'done'] as const;
export type TaskState = (typeof TASK_STATES)[number];

/**
 * How far handing a task to a new session has come. `asked` until a hand runner
 * claims it, `claimed` until that one says what came of it. `started` is the
 * command having run: the session itself is heard of when it takes the task.
 */
export const HAND_STATES = ['asked', 'claimed', 'started', 'failed'] as const;
export type HandState = (typeof HAND_STATES)[number];

/**
 * What a node carries only while it is a task. Named as the columns are, so a
 * row can be handed to these rules and what they return written straight back.
 */
export type TaskColumns = {
  taskState: TaskState | null;
  recipient: string | null;
  heldBy: string | null;
  heldAt: Date | null;
  /** When it was first worked on. Set once and never cleared while it is a task. */
  workedSince: Date | null;
  /** The current holder's newest advancing write. */
  movedAt: Date | null;
  finishedBy: string | null;
  finishedAt: Date | null;
  handId: string | null;
  handedAt: Date | null;
  handFrom: string | null;
  handState: HandState | null;
  /** Why it failed, when it did. */
  handError: string | null;
  dueOn: string | null;
  plannedOn: string | null;
  plannedTime: string | null;
  repeat: Repeat | null;
  nextRoundId: string | null;
};

/** A node that is not a task: every task column empty. */
export const NOT_A_TASK: Readonly<TaskColumns> = {
  taskState: null,
  recipient: null,
  heldBy: null,
  heldAt: null,
  workedSince: null,
  movedAt: null,
  finishedBy: null,
  finishedAt: null,
  handId: null,
  handedAt: null,
  handFrom: null,
  handState: null,
  handError: null,
  dueOn: null,
  plannedOn: null,
  plannedTime: null,
  repeat: null,
  nextRoundId: null,
};

/** The columns the operations below read and write. */
export type TaskProgress = Pick<
  TaskColumns,
  | 'recipient'
  | 'heldBy'
  | 'heldAt'
  | 'workedSince'
  | 'movedAt'
  | 'finishedBy'
  | 'finishedAt'
  | 'handId'
  | 'handedAt'
  | 'handFrom'
  | 'handState'
  | 'handError'
> & { taskState: TaskState };

export const TASK_OPERATIONS = ['take', 'take_over', 'finish', 'release', 'reopen'] as const;
export type TaskOperation = (typeof TASK_OPERATIONS)[number];

export type TaskRefusal =
  /** The task is not in a state this can be done from. */
  | 'wrong_state'
  | 'person_only'
  | 'not_the_holder'
  | 'addressed_to_another'
  /** Handed to a session a moment ago, which may still be starting. */
  | 'just_handed'
  /** The hand a runner names is not the open one, or somebody else has it. */
  | 'not_this_hand';

export type TaskOutcome = { ok: true; task: TaskProgress } | { ok: false; reason: TaskRefusal };

const UNHELD = { heldBy: null, heldAt: null, movedAt: null } as const;
const UNFINISHED = { finishedBy: null, finishedAt: null } as const;
/** No hand. Also what addressing a task to somebody makes of one: a new session could not take it. */
export const NOT_HANDED = {
  handId: null,
  handedAt: null,
  handFrom: null,
  handState: null,
  handError: null,
} as const;

const refused = (reason: TaskRefusal): TaskOutcome => ({ ok: false, reason });

/**
 * What an operation does to a task, or why it does not.
 *
 * Meant to be asked about a row that is locked, so the answer still holds when
 * it is written back. Without the lock two sessions could both be told they
 * took the same task.
 *
 * The person may do anything to a task: a task view is their own board. The
 * recipient and the holder only keep agents out of each other's work.
 */
export function operateTask(
  task: TaskProgress,
  operation: TaskOperation,
  by: { sender: string; person: string; at: Date },
): TaskOutcome {
  const isPerson = by.sender === by.person;
  const held = { heldBy: by.sender, heldAt: by.at, movedAt: null };
  const workedSince = task.workedSince ?? by.at;

  switch (operation) {
    case 'take':
      if (task.taskState !== 'not_started') return refused('wrong_state');
      if (!isPerson && task.recipient !== null && task.recipient !== by.sender) {
        return refused('addressed_to_another');
      }
      return {
        ok: true,
        task: { ...task, ...held, ...NOT_HANDED, taskState: 'in_progress', workedSince },
      };

    // Apart from take, so that the person taking a task somebody took a moment
    // earlier is refused instead of silently replacing them.
    case 'take_over':
      if (!isPerson) return refused('person_only');
      if (task.taskState !== 'in_progress') return refused('wrong_state');
      return { ok: true, task: { ...task, ...held, workedSince } };

    case 'finish':
      if (task.taskState === 'done') return refused('wrong_state');
      if (!isPerson && task.heldBy !== by.sender) return refused('not_the_holder');
      return {
        ok: true,
        task: {
          ...task,
          ...UNHELD,
          // A hand still open here would start a session on a finished task.
          ...NOT_HANDED,
          taskState: 'done',
          workedSince,
          finishedBy: by.sender,
          finishedAt: by.at,
        },
      };

    case 'release':
      if (task.taskState !== 'in_progress') return refused('wrong_state');
      if (!isPerson && task.heldBy !== by.sender) return refused('not_the_holder');
      return { ok: true, task: { ...task, ...UNHELD, taskState: 'not_started' } };

    case 'reopen':
      if (!isPerson) return refused('person_only');
      if (task.taskState !== 'done') return refused('wrong_state');
      return { ok: true, task: { ...task, ...UNFINISHED, taskState: 'not_started' } };
  }
}

/**
 * What an item or an activity line advancing a task does to it. Imported
 * comments do not come through here: they are history, not work.
 *
 * Any of them is work on the task. Only the holder's is movement, because
 * movement answers whether whoever holds it is still going.
 */
export function advanceTask(task: TaskProgress, by: { sender: string; at: Date }): TaskProgress {
  return {
    ...task,
    workedSince: task.workedSince ?? by.at,
    movedAt: task.heldBy === by.sender ? by.at : task.movedAt,
  };
}

/** Whether a hand may still come to something. A failed one has, and one nobody answered in time is given up. */
const isOpen = (task: TaskProgress, { at, timeout }: { at: Date; timeout: number }): boolean =>
  task.handedAt !== null && task.handState !== 'failed' && at.getTime() - task.handedAt.getTime() < timeout;

/**
 * Asks for a new session to be started on a task. That session's sender is not
 * known until it writes, so the recipient is cleared for it to be allowed to
 * take the task, and remembered for when nothing starts.
 */
export function handTask(task: TaskProgress, by: { id: string; at: Date; timeout: number }): TaskOutcome {
  if (task.taskState !== 'not_started') return refused('wrong_state');
  // A double click, or a second try before the first had time to work.
  if (isOpen(task, by)) return refused('just_handed');

  return {
    ok: true,
    task: {
      ...task,
      recipient: null,
      handId: by.id,
      handedAt: by.at,
      // One given up on never gave its recipient back.
      handFrom: task.recipient ?? task.handFrom,
      handState: 'asked',
      handError: null,
    },
  };
}

/**
 * One runner gets a hand, under an id of its own that the hand has from then on.
 * Claiming again with that id is allowed: the runner did not hear the answer.
 *
 * Not one given up on: the person may have gone on to something else. Counted
 * again from here, because starting the session begins only now.
 */
export function claimHand(
  task: TaskProgress,
  by: { id: string; as: string; at: Date; timeout: number },
): TaskOutcome {
  if (task.handState === 'claimed' && task.handId === by.as) return { ok: true, task };

  return task.handState === 'asked' && task.handId === by.id && isOpen(task, by)
    ? { ok: true, task: { ...task, handId: by.as, handedAt: by.at, handState: 'claimed' } }
    : refused('not_this_hand');
}

/**
 * What came of a hand, from the runner that claimed it. `error` is null when
 * the command started. It may fail after that too, as a launcher does that
 * finds no terminal to open: as long as nobody took the task, that is a failure.
 */
export function settleHand(task: TaskProgress, id: string, error: string | null): TaskOutcome {
  const { handState } = task;
  const expected = handState === 'claimed' || (error !== null && handState === 'started');
  if (task.handId !== id || !expected) return refused('not_this_hand');
  if (error === null) return { ok: true, task: { ...task, handState: 'started' } };

  return {
    ok: true,
    task: {
      ...task,
      recipient: task.handFrom,
      handFrom: null,
      handState: 'failed',
      handError: error,
    },
  };
}

/**
 * A task that was worked on, is done, or has an item advancing it. It cannot be
 * deleted, made plain or made a project, because that would erase the work.
 */
export function isProtected(
  task: Pick<TaskColumns, 'taskState' | 'workedSince'>,
  advancedByItem: boolean,
): boolean {
  return task.workedSince !== null || task.taskState === 'done' || advancedByItem;
}

/**
 * Held by an agent with nothing heard for longer than `after` milliseconds. A
 * mark for the person to act on, never acted on here.
 *
 * Counted from the later of the take and the last movement, so a task taken
 * again is not marked for its previous holder's silence. The person's own tasks
 * are never marked: the person does not write activity.
 */
export function isStalled(
  task: Pick<TaskColumns, 'heldBy' | 'heldAt' | 'movedAt'>,
  against: { person: string; now: Date; after: number },
): boolean {
  if (task.heldBy === null || task.heldAt === null || task.heldBy === against.person) return false;

  const last = Math.max(task.heldAt.getTime(), task.movedAt?.getTime() ?? 0);
  return against.now.getTime() - last > against.after;
}

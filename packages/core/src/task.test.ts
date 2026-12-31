import { describe, expect, it } from 'vitest';
import {
  advanceTask,
  isProtected,
  isStalled,
  operateTask,
  TASK_OPERATIONS,
  type TaskOperation,
  type TaskProgress,
  type TaskState,
} from './task.ts';

const PERSON = 'person';
const AGENT = 'session:a';
const OTHER = 'session:b';
const EARLIER = new Date('2027-01-04T09:00:00Z');
const NOW = new Date('2027-01-05T09:00:00Z');

const notStarted: TaskProgress = {
  taskState: 'not_started',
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
};
const heldBy = (sender: string): TaskProgress => ({
  ...notStarted,
  taskState: 'in_progress',
  heldBy: sender,
  heldAt: EARLIER,
  workedSince: EARLIER,
  movedAt: EARLIER,
});
const done: TaskProgress = {
  ...notStarted,
  taskState: 'done',
  workedSince: EARLIER,
  finishedBy: AGENT,
  finishedAt: EARLIER,
};
const handed = { handId: 'h', handedAt: EARLIER, handFrom: OTHER };

const operate = (task: TaskProgress, operation: TaskOperation, sender: string) =>
  operateTask(task, operation, { sender, person: PERSON, at: NOW });

/** The task afterwards; fails the test when the operation was refused. */
const after = (task: TaskProgress, operation: TaskOperation, sender: string): TaskProgress => {
  const outcome = operate(task, operation, sender);
  if (!outcome.ok) throw new Error(`refused: ${outcome.reason}`);
  return outcome.task;
};

describe('who may do what, from where', () => {
  const states: Record<TaskState, TaskProgress> = {
    not_started: notStarted,
    in_progress: heldBy(AGENT),
    done,
  };

  // Every operation from every state, for each of the three it can come from.
  const table: [TaskOperation, TaskState, person: string, holder: string, other: string][] = [
    ['take', 'not_started', 'in_progress', 'in_progress', 'in_progress'],
    ['take', 'in_progress', 'wrong_state', 'wrong_state', 'wrong_state'],
    ['take', 'done', 'wrong_state', 'wrong_state', 'wrong_state'],
    ['take_over', 'not_started', 'wrong_state', 'person_only', 'person_only'],
    ['take_over', 'in_progress', 'in_progress', 'person_only', 'person_only'],
    ['take_over', 'done', 'wrong_state', 'person_only', 'person_only'],
    ['finish', 'not_started', 'done', 'not_the_holder', 'not_the_holder'],
    ['finish', 'in_progress', 'done', 'done', 'not_the_holder'],
    ['finish', 'done', 'wrong_state', 'wrong_state', 'wrong_state'],
    ['release', 'not_started', 'wrong_state', 'wrong_state', 'wrong_state'],
    ['release', 'in_progress', 'not_started', 'not_started', 'not_the_holder'],
    ['release', 'done', 'wrong_state', 'wrong_state', 'wrong_state'],
    ['reopen', 'not_started', 'wrong_state', 'person_only', 'person_only'],
    ['reopen', 'in_progress', 'wrong_state', 'person_only', 'person_only'],
    ['reopen', 'done', 'not_started', 'person_only', 'person_only'],
  ];

  it('covers every operation from every state', () => {
    expect(table).toHaveLength(TASK_OPERATIONS.length * Object.keys(states).length);
  });

  it.each(table)('%s from %s', (operation, state, person, holder, other) => {
    const answer = (sender: string) => {
      const outcome = operate(states[state], operation, sender);
      return outcome.ok ? outcome.task.taskState : outcome.reason;
    };

    expect([answer(PERSON), answer(AGENT), answer(OTHER)]).toEqual([person, holder, other]);
  });

  it('keeps an agent from a task addressed to another, and not the person', () => {
    const addressed = { ...notStarted, recipient: AGENT };

    expect(operate(addressed, 'take', OTHER)).toEqual({ ok: false, reason: 'addressed_to_another' });
    expect(after(addressed, 'take', AGENT).heldBy).toBe(AGENT);
    expect(after(addressed, 'take', PERSON).heldBy).toBe(PERSON);
  });

  it('keeps an agent from a task addressed to the person', () => {
    expect(operate({ ...notStarted, recipient: PERSON }, 'take', AGENT).ok).toBe(false);
  });
});

describe('what an operation leaves behind', () => {
  it('records who took it and when', () => {
    expect(after(notStarted, 'take', AGENT)).toEqual({
      ...notStarted,
      taskState: 'in_progress',
      heldBy: AGENT,
      heldAt: NOW,
      workedSince: NOW,
    });
  });

  it('replaces the holder on a take over, without its movement', () => {
    expect(after(heldBy(AGENT), 'take_over', PERSON)).toEqual({
      ...heldBy(PERSON),
      heldAt: NOW,
      movedAt: null,
    });
  });

  it('records who finished it, and that nobody holds it', () => {
    expect(after(heldBy(AGENT), 'finish', PERSON)).toEqual({
      ...notStarted,
      taskState: 'done',
      workedSince: EARLIER,
      finishedBy: PERSON,
      finishedAt: NOW,
    });
  });

  it('counts finishing a task nobody took as working on it', () => {
    // Otherwise reopening it would leave a finished piece of work deletable.
    const reopened = after(after(notStarted, 'finish', PERSON), 'reopen', PERSON);

    expect(reopened).toEqual({ ...notStarted, workedSince: NOW });
    expect(isProtected(reopened, false)).toBe(true);
  });

  it('remembers through a release that it was worked on', () => {
    expect(after(heldBy(AGENT), 'release', AGENT)).toEqual({ ...notStarted, workedSince: EARLIER });
  });

  it('never moves the time it was first worked on', () => {
    const again = after(after(heldBy(AGENT), 'release', AGENT), 'take', OTHER);

    expect(again.workedSince).toEqual(EARLIER);
  });

  it.each(['take', 'finish'] as const)(
    'closes an open hand on %s, so nothing starts on it later',
    (operation) => {
      expect(after({ ...notStarted, ...handed }, operation, PERSON)).toMatchObject({
        handId: null,
        handedAt: null,
        handFrom: null,
      });
    },
  );

  it.each(TASK_OPERATIONS)('keeps the recipient on %s', (operation) => {
    const from = {
      take: notStarted,
      take_over: heldBy(AGENT),
      finish: heldBy(AGENT),
      release: heldBy(AGENT),
      reopen: done,
    };

    expect(after({ ...from[operation], recipient: AGENT }, operation, PERSON).recipient).toBe(AGENT);
  });
});

describe('advancing a task', () => {
  it("is movement when it is the holder's", () => {
    expect(advanceTask(heldBy(AGENT), { sender: AGENT, at: NOW }).movedAt).toEqual(NOW);
  });

  it("is not movement when it is somebody else's", () => {
    expect(advanceTask(heldBy(AGENT), { sender: PERSON, at: NOW }).movedAt).toEqual(EARLIER);
    expect(advanceTask(notStarted, { sender: PERSON, at: NOW }).movedAt).toBeNull();
  });

  it('is work on it, whoever wrote it, from the first time on', () => {
    expect(advanceTask(notStarted, { sender: PERSON, at: NOW }).workedSince).toEqual(NOW);
    expect(advanceTask(heldBy(AGENT), { sender: AGENT, at: NOW }).workedSince).toEqual(EARLIER);
  });
});

describe('protected', () => {
  it.each([
    ['untouched', notStarted, false, false],
    ['worked on and released', { ...notStarted, workedSince: EARLIER }, false, true],
    ['done', { ...done, workedSince: null }, false, true],
    ['advanced by an item only', notStarted, true, true],
  ])('a task %s', (_name, task, advancedByItem, expected) => {
    expect(isProtected(task, advancedByItem)).toBe(expected);
  });
});

describe('stalled', () => {
  const HOUR = 3_600_000;
  const at = (hours: number) => new Date(NOW.getTime() + hours * HOUR);
  const stalled = (task: Partial<TaskProgress>, hours: number) =>
    isStalled(
      { ...heldBy(AGENT), heldAt: NOW, movedAt: null, ...task },
      { person: PERSON, now: at(hours), after: 72 * HOUR },
    );

  it('is marked only once the whole time has passed', () => {
    expect(stalled({}, 72)).toBe(false);
    expect(stalled({}, 73)).toBe(true);
  });

  it('counts from the last movement', () => {
    expect(stalled({ movedAt: at(10) }, 73)).toBe(false);
    expect(stalled({ movedAt: at(10) }, 83)).toBe(true);
  });

  it('counts from the take when that is later', () => {
    expect(stalled({ movedAt: at(-500) }, 1)).toBe(false);
  });

  it("never marks the person's own, nor one nobody holds", () => {
    expect(stalled({ heldBy: PERSON }, 1000)).toBe(false);
    expect(stalled({ heldBy: null, heldAt: null }, 1000)).toBe(false);
  });
});

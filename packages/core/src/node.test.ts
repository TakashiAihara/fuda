import { describe, expect, it } from 'vitest';
import {
  asNewTask,
  canEditText,
  filedNodeSchema,
  markersSchema,
  mayFileUnder,
  nextRoundOf,
  nodeInputSchema,
  nodeLinkSchema,
  repeatFor,
  type RoundInput,
  withMarker,
} from './node.ts';
import { NOT_A_TASK } from './task.ts';

const PERSON = 'person';
const AGENT = 'session:a';
const PARENT = '0197dda9-9487-72d5-a2b4-a81d6e2f50f6';

const issues = (result: { success: boolean; error?: { issues: { message: string }[] } | undefined }) =>
  result.error?.issues.map((issue) => issue.message) ?? [];

describe('markers', () => {
  it('put on take the place of what they cannot stand beside, and come off alone', () => {
    expect(withMarker(['priority-1', 'doing', 'flag'], 'priority-3', true)).toEqual([
      'doing',
      'flag',
      'priority-3',
    ]);
    expect(withMarker(['doing', 'flag'], 'done', true)).toEqual(['flag', 'done']);
    expect(withMarker(['flag', 'star'], 'question', true)).toEqual(['flag', 'star', 'question']);
    expect(withMarker(['flag', 'star'], 'flag', true)).toEqual(['star', 'flag']);
    expect(withMarker(['doing', 'flag'], 'doing', false)).toEqual(['flag']);
  });

  it('take one priority and one of doing and done, beside the rest', () => {
    const markers = ['priority-1', 'doing', 'flag', 'star', 'question'];

    expect(markersSchema.parse(markers)).toEqual(markers);
  });

  it.each([
    [['priority-1', 'priority-2'], 'a node has one priority'],
    [['doing', 'done'], 'a node is doing or done, not both'],
    [['flag', 'flag'], 'a marker is named twice'],
  ])('refuse %j', (markers, message) => {
    expect(issues(markersSchema.safeParse(markers))).toEqual([message]);
  });

  it('refuse a priority a task board has no name for', () => {
    expect(markersSchema.safeParse(['priority-5']).success).toBe(false);
  });
});

describe('links', () => {
  it('take http and https only', () => {
    expect(nodeLinkSchema.safeParse({ url: 'https://example.com', title: 'the design' }).success).toBe(true);
    expect(nodeLinkSchema.safeParse({ url: 'javascript:alert(1)' }).success).toBe(false);
  });
});

describe('a node the person adds', () => {
  it('needs only its text', () => {
    expect(nodeInputSchema.parse({ text: ' an idea ' })).toEqual({
      parentId: null,
      role: null,
      text: 'an idea',
      note: null,
      links: [],
      markers: [],
      recipient: null,
      dueOn: null,
      plannedOn: null,
      plannedTime: null,
      repeat: null,
    });
  });

  it.each([null, 'project'])('carries nothing of a task when its role is %s', (role) => {
    const node = {
      role,
      text: 'x',
      recipient: AGENT,
      dueOn: '2027-01-04',
      plannedOn: '2027-01-04',
      repeat: { monthDay: 1 },
    };

    expect(issues(nodeInputSchema.safeParse(node))).toEqual(Array(4).fill('only a task carries this'));
    expect(nodeInputSchema.safeParse({ ...node, role: 'task' }).success).toBe(true);
  });

  it('does not take doing or done on a task', () => {
    const node = { text: 'x', markers: ['doing'] };

    expect(nodeInputSchema.safeParse(node).success).toBe(true);
    expect(nodeInputSchema.safeParse({ ...node, role: 'task' }).success).toBe(false);
  });

  it('takes a planned time only with a planned date', () => {
    const node = { role: 'task', text: 'x', plannedTime: '09:30' };

    expect(issues(nodeInputSchema.safeParse(node))).toEqual(['a planned time needs a planned date']);
    expect(nodeInputSchema.safeParse({ ...node, plannedOn: '2027-01-04' }).success).toBe(true);
  });

  it.each(['2027-02-30', '2027-1-4', 'tomorrow', '0027-01-04', '9999-11-30'])(
    'refuses %s as a date',
    (dueOn) => {
      expect(nodeInputSchema.safeParse({ role: 'task', text: 'x', dueOn }).success).toBe(false);
    },
  );
});

describe('a node an agent files', () => {
  const task = { role: 'task', parentId: PARENT, text: 'x' };

  it('is a task with what a task board gives one', () => {
    const filed = {
      ...task,
      note: 'why',
      priority: 1,
      dueOn: '2027-01-08',
      plannedOn: '2027-01-04',
      plannedTime: '09:00',
    };

    expect(filedNodeSchema.parse(filed)).toEqual(filed);
  });

  it('may be a project at the top, but not a task', () => {
    expect(filedNodeSchema.safeParse({ role: 'project', text: 'x' }).success).toBe(true);
    expect(filedNodeSchema.safeParse({ role: 'task', text: 'x' }).success).toBe(false);
  });

  it.each([
    { ...task, markers: ['flag'] },
    { ...task, links: [] },
    { ...task, repeat: { monthDay: 1 } },
    { ...task, recipient: 'session:b' },
    { ...task, priority: 5 },
    { ...task, plannedTime: '09:00' },
    { role: 'project', text: 'x', priority: 1 },
    { text: 'a plain node' },
  ])('refuses %j', (node) => {
    expect(filedNodeSchema.safeParse(node).success).toBe(false);
  });

  it.each([
    ['project', [], true],
    ['project', ['project'], true],
    ['project', [null], false],
    ['task', [], false],
    ['task', ['project'], true],
    ['task', [null, 'project'], true],
    ['task', ['task', null, 'project'], true],
    ['task', [null, null], false],
  ] as const)('as a %s under %j: %s', (role, above, expected) => {
    expect(mayFileUnder(role, above)).toBe(expected);
  });
});

describe('editing the text of a node', () => {
  const filed = { role: 'task', addedBy: AGENT, personEditedAt: null } as const;

  it('is always open to the person', () => {
    expect(canEditText({ ...filed, role: null, personEditedAt: new Date() }, PERSON, PERSON)).toBe(true);
  });

  it('is open to the agent that filed it until the person edits it', () => {
    expect(canEditText(filed, AGENT, PERSON)).toBe(true);
    expect(canEditText({ ...filed, role: 'project' }, AGENT, PERSON)).toBe(true);
    expect(canEditText({ ...filed, personEditedAt: new Date() }, AGENT, PERSON)).toBe(false);
  });

  it('is closed to any other agent, and to every agent on a plain node', () => {
    expect(canEditText(filed, 'session:b', PERSON)).toBe(false);
    expect(canEditText({ ...filed, role: null }, AGENT, PERSON)).toBe(false);
  });
});

describe('making a node a task', () => {
  it('starts it not started, without doing or done', () => {
    expect(asNewTask({ markers: ['priority-2', 'done', 'flag'] })).toEqual({
      ...NOT_A_TASK,
      taskState: 'not_started',
      markers: ['priority-2', 'flag'],
    });
  });
});

describe('the next round of a repeating task', () => {
  const round: RoundInput = {
    text: 'water the plants',
    note: 'the fern too',
    links: [{ url: 'https://example.com/fern' }],
    markers: ['priority-3', 'star'],
    recipient: AGENT,
    addedBy: AGENT,
    personEditedAt: new Date('2027-01-01T00:00:00Z'),
    plannedOn: '2027-01-04',
    plannedTime: '09:00:00',
    dueOn: null,
    repeat: { every: 1, unit: 'week' },
    nextRoundId: null,
  };

  it('copies what the task is, and none of what was done to it', () => {
    expect(nextRoundOf(round, { by: PERSON, on: '2027-01-04' })).toEqual({
      ...NOT_A_TASK,
      ...round,
      role: 'task',
      taskState: 'not_started',
      plannedOn: '2027-01-11',
      changedBy: PERSON,
    });
  });

  it('does not give an agent back the right to edit', () => {
    const next = nextRoundOf(round, { by: AGENT, on: '2027-01-04' });

    expect(next && canEditText(next, AGENT, PERSON)).toBe(false);
  });

  it('is created once, and only for a task that repeats', () => {
    expect(nextRoundOf({ ...round, nextRoundId: PARENT }, { by: PERSON, on: '2027-01-04' })).toBeNull();
    expect(nextRoundOf({ ...round, repeat: null }, { by: PERSON, on: '2027-01-04' })).toBeNull();
  });
});

describe('a repeat as it is stored', () => {
  it('has the day it returns to written down when it is monthly', () => {
    const monthly = { every: 1, unit: 'month' } as const;

    expect(repeatFor({ repeat: monthly, plannedOn: '2027-01-31', dueOn: null })).toEqual({
      ...monthly,
      anchorDay: 31,
    });
    expect(repeatFor({ repeat: null, plannedOn: '2027-01-31', dueOn: null })).toBeNull();
  });
});

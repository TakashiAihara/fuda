import { describe, expect, it } from 'vitest';
import type { NodeRole } from './node.ts';
import { canChangeRole, canMoveUnder, leavesToMakeTasks, protectedIn } from './tree.ts';

const node = (id: string, parentId: string | null, role: NodeRole | null = null) => ({ id, parentId, role });

describe('moving a node', () => {
  it('goes anywhere but under itself or its own descendants', () => {
    // top > a > b, and c beside a.
    expect(canMoveUnder('a', ['c'])).toBe(true);
    expect(canMoveUnder('b', [])).toBe(true);
    expect(canMoveUnder('a', ['a'])).toBe(false);
    expect(canMoveUnder('a', ['b', 'a'])).toBe(false);
  });
});

describe('making a subtree into tasks', () => {
  it('takes the leaves, and reports the ones that already are something', () => {
    const subtree = [
      node('root', 'above'),
      node('branch', 'root'),
      node('leaf', 'branch'),
      node('task', 'branch', 'task'),
      node('project', 'root', 'project'),
    ];
    const { made, skipped } = leavesToMakeTasks(subtree);

    expect(made.map((each) => each.id)).toEqual(['leaf']);
    expect(skipped.map((each) => each.id)).toEqual(['task', 'project']);
  });

  it('takes the node itself when nothing is under it', () => {
    expect(leavesToMakeTasks([node('alone', null)]).made).toHaveLength(1);
  });
});

const untouched = {
  role: 'task',
  taskState: 'not_started',
  workedSince: null,
  advancedByItem: false,
} as const;
const worked = { ...untouched, workedSince: new Date() };
const plain = { role: null, taskState: null, workedSince: null, advancedByItem: false } as const;

describe('deleting a subtree', () => {
  it('is kept back by every protected task in it, and by nothing else', () => {
    const advanced = { ...untouched, advancedByItem: true };

    expect(protectedIn([plain, untouched, { ...plain, role: 'project' }])).toEqual([]);
    expect(protectedIn([plain, worked, untouched, advanced])).toEqual([worked, advanced]);
  });
});

describe('changing a role', () => {
  it.each([null, 'project'] as const)('to %s is refused only on a protected task', (to) => {
    expect(canChangeRole(plain, to)).toBe(true);
    expect(canChangeRole(untouched, to)).toBe(true);
    expect(canChangeRole(worked, to)).toBe(false);
    expect(canChangeRole({ ...untouched, advancedByItem: true }, to)).toBe(false);
  });

  it('to a task is always allowed', () => {
    expect(canChangeRole(plain, 'task')).toBe(true);
    expect(canChangeRole({ ...plain, role: 'project' }, 'task')).toBe(true);
    expect(canChangeRole(worked, 'task')).toBe(true);
  });
});

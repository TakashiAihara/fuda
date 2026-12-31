import { expect, it } from 'vitest';
import { Refused } from './api.ts';
import { operationsOn } from './node-detail.tsx';
import { nodeComplaint } from './nodes.ts';

const on = (taskState: 'not_started' | 'in_progress' | 'done', heldBy: string | null = null) =>
  operationsOn({ taskState, heldBy }, 'person');

it('says why fuda refused, naming the tasks in the way', () => {
  const inTheWay = ['a', 'b', 'c', 'd'].map((text) => ({ text }));

  expect(nodeComplaint(new Refused(409, 'no'))).toBe('no');
  expect(nodeComplaint(new Refused(409, 'there is work here', inTheWay))).toBe(
    'there is work here: “a”, “b”, “c” and 1 more',
  );
});

it('does not say a change failed when it only did not hear back', () => {
  const unknown = 'the change may not have reached fuda — what is shown is what fuda last said it holds';

  expect(nodeComplaint(new TypeError('fetch failed'))).toBe(unknown);
  expect(nodeComplaint(new Refused(502, 'bad gateway'))).toBe(unknown);
});

it('offers taking over only what somebody else holds', () => {
  expect(on('not_started')).toEqual(['take', 'finish']);
  expect(on('in_progress', 'person')).toEqual(['finish', 'release']);
  expect(on('in_progress', 'session:a')).toEqual(['take_over', 'finish', 'release']);
  expect(on('done')).toEqual(['reopen']);
  expect(operationsOn({ taskState: null, heldBy: null }, 'person')).toEqual([]);
});

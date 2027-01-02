import { expect, it } from 'vitest';
import { leftBehind } from './xmind-dialog.tsx';

const none = {
  notes: 0,
  links: 0,
  labels: 0,
  markers: 0,
  images: 0,
  'floating topics': 0,
  summaries: 0,
  relationships: 0,
};

it('names only what there is of what stays behind', () => {
  expect(leftBehind({ notCarried: none })).toBeNull();
  expect(leftBehind({ notCarried: { ...none, notes: 2, 'floating topics': 1 } })).toBe(
    '2 notes, 1 floating topics',
  );
});

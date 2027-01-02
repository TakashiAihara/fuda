import { describe, expect, it } from 'vitest';
import { createChanges } from './events.ts';

describe('going on from what a sender last heard', () => {
  it('hands over everything when where it stopped cannot be read', () => {
    const changes = createChanges();
    const word = { type: 'answer', item: { id: 'i', summary: 's' } } as never;
    const [run] = changes.hear('a', () => {}).at.split('-');
    changes.tell('a', word);

    for (const after of ['never', run, `${run}-x`, 'other-5']) {
      const { at, missed } = changes.hear('a', () => {}, after);
      expect([after, at, missed.length]).toEqual([after, `${run}-0`, 1]);
    }
    expect(changes.hear('a', () => {}, `${run}-1`).missed).toEqual([]);
  });
});

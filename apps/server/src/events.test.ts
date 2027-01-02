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

  it('leaves out a message that was taken back meanwhile, and nothing else', () => {
    const changes = createChanges();
    const { at } = changes.hear('a', () => {});
    changes.tell('a', { type: 'message', message: { itemId: 'i' } } as never);
    changes.tell('a', { type: 'answer', item: { id: 'i' } } as never);
    changes.tell('a', { type: 'message', message: { itemId: 'j' } } as never);
    changes.publish({ type: 'item.closed', itemId: 'i' });

    expect(changes.hear('a', () => {}, at).missed.map(({ word }) => word)).toEqual([
      { type: 'answer', item: { id: 'i' } },
      { type: 'message', message: { itemId: 'j' } },
    ]);
  });
});

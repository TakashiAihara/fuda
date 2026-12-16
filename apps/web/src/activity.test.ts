import { describe, expect, it } from 'vitest';
import { arrived } from './activity.ts';
import type { ActivityLine } from './api.ts';

const line = (id: string, text: string): ActivityLine => ({
  id,
  itemId: null,
  itemSummary: null,
  sectionId: null,
  sender: 'session:01K6Ss',
  text,
  writtenAt: '2026-08-13T10:00:00.000Z',
});

describe('which lines are new to an open screen', () => {
  it('gives none on the first load, so history does not toast', () => {
    expect(arrived(undefined, [line('c', 'third'), line('b', 'second'), line('a', 'first')])).toEqual([]);
  });

  it('gives the lines the screen did not hold, oldest first so they stack in the order written', () => {
    const held = [line('b', 'second'), line('a', 'first')];
    const next = [
      line('e', 'fifth'),
      line('d', 'fourth'),
      line('c', 'third'),
      line('b', 'second'),
      line('a', 'first'),
    ];

    expect(arrived(held, next).map((one) => one.text)).toEqual(['third', 'fourth', 'fifth']);
  });

  it('gives none when nothing was added', () => {
    const held = [line('b', 'second'), line('a', 'first')];

    expect(arrived(held, [line('b', 'second'), line('a', 'first')])).toEqual([]);
  });

  it('knows a line by its id, so the oldest one dropping off the end is not an arrival', () => {
    const held = [line('c', 'third'), line('b', 'second')];
    const next = [line('d', 'fourth'), line('c', 'third')];

    expect(arrived(held, next).map((one) => one.text)).toEqual(['fourth']);
  });

  it('gives all of them when the screen held an empty list, which is not a first load', () => {
    expect(arrived([], [line('b', 'second'), line('a', 'first')]).map((one) => one.text)).toEqual([
      'first',
      'second',
    ]);
  });

  it('gives the same lines where Array.prototype.toReversed does not exist', () => {
    const held = [line('b', 'second'), line('a', 'first')];
    const next = [line('d', 'fourth'), line('c', 'third'), line('b', 'second'), line('a', 'first')];
    const original = Object.getOwnPropertyDescriptor(Array.prototype, 'toReversed');

    // Simulates a browser older than toReversed.
    Reflect.deleteProperty(Array.prototype, 'toReversed');

    try {
      expect(arrived(held, next).map((one) => one.text)).toEqual(['third', 'fourth']);
    } finally {
      if (original !== undefined) Reflect.defineProperty(Array.prototype, 'toReversed', original);
    }
  });
});

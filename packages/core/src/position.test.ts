import { describe, expect, it } from 'vitest';
import { POSITION_PATTERN, positionBetween } from './position.ts';

const valid = new RegExp(POSITION_PATTERN);

describe('a place among siblings', () => {
  it.each([
    [null, null],
    ['V', null],
    [null, 'V'],
    ['z', null],
    [null, '1'],
    [null, '01'],
    ['V', 'W'],
    ['V', 'V1'],
    ['V', 'V01'],
    ['Vz', 'W'],
    ['Vzz', 'W'],
    ['0z', '1'],
    ['A1', 'a1'],
  ])('fits strictly between %s and %s', (before, after) => {
    const key = positionBetween(before, after);

    expect(key).toMatch(valid);
    if (before !== null) expect(key > before).toBe(true);
    if (after !== null) expect(key < after).toBe(true);
  });

  it('always leaves room beside the last insertion, on either side of it', () => {
    // The worst case for a key's length is inserting at the same seam forever.
    let low = positionBetween(null, null);
    let high = positionBetween(low, null);

    for (let turn = 0; turn < 300; turn += 1) {
      const middle = positionBetween(low, high);
      expect(middle).toMatch(valid);
      expect(low < middle && middle < high).toBe(true);
      if (turn % 3 === 0) low = middle;
      else high = middle;
    }
  });

  it.each(['append', 'prepend'] as const)('keeps keys short when every node is an %s', (end) => {
    const keys = [positionBetween(null, null)];

    for (let count = 1; count < 1000; count += 1) {
      const last = keys.at(-1) ?? null;
      keys.push(end === 'append' ? positionBetween(last, null) : positionBetween(null, last));
    }

    const sorted = keys.toSorted((a, b) => (a < b ? -1 : 1));
    expect(sorted).toEqual(end === 'append' ? keys : keys.toReversed());
    expect(new Set(keys).size).toBe(1000);
    // Halving what is left would reach about 170.
    expect(Math.max(...keys.map((key) => key.length))).toBeLessThan(20);
  });

  it.each([
    ['V', 'V'],
    ['W', 'V'],
  ])('refuses %s and %s, which have nothing between them', (before, after) => {
    expect(() => positionBetween(before, after)).toThrow('no position between');
  });

  it.each(['', 'V0', '0', 'é', 'a b'])('refuses %j, which is not a key', (key) => {
    expect(() => positionBetween(key, null)).toThrow('not a position');
    expect(() => positionBetween(null, key)).toThrow('not a position');
  });
});

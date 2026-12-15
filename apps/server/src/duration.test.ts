import { describe, expect, it } from 'vitest';
import { parseDuration } from './duration.ts';

describe('parseDuration', () => {
  it.each([
    ['45s', 45_000],
    ['1s', 1_000],
    ['30m', 1_800_000],
    ['2h', 7_200_000],
    ['1d', 86_400_000],
    ['90m', 5_400_000],
  ])('reads %s as %i milliseconds', (text, ms) => {
    expect(parseDuration(text)).toBe(ms);
  });

  it.each([
    '',
    '30',
    'm',
    'h30',
    '1.5h',
    '-5m',
    '+5m',
    '30 m',
    ' 30m',
    '30m ',
    '30M',
    '30ms',
    '1w',
    '5m5s',
    'abc',
  ])('gives null for %j, which is not <int><s|m|h|d>', (text) => {
    expect(parseDuration(text)).toBeNull();
  });
});

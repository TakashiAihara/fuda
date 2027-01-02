import { describe, expect, it } from 'vitest';
import {
  anchored,
  newRepeat,
  nextDate,
  nextRoundDates,
  REPEAT_KINDS,
  type Repeat,
  repeatKind,
  repeatSays,
  repeatSchema,
  todayIn,
} from './repeat.ts';

const monthly = (anchorDay?: number, every = 1): Repeat => ({
  every,
  unit: 'month',
  ...(anchorDay === undefined ? {} : { anchorDay }),
});

/** The date that many days into 2027. */
const day = (offset: number) => new Date(Date.UTC(2027, 0, 1 + offset)).toISOString().slice(0, 10);

describe('what counts as an interval', () => {
  it.each([
    { every: 3, unit: 'day' },
    { every: 1, unit: 'week' },
    { every: 1, unit: 'month' },
    { every: 3, unit: 'month', anchorDay: 31 },
    { weekdays: [1, 4] },
    { monthDay: 31 },
  ])('takes %j', (repeat) => {
    expect(repeatSchema.parse(repeat)).toEqual(repeat);
  });

  it.each([
    { every: 0, unit: 'day' },
    { every: 1.5, unit: 'day' },
    { every: 1, unit: 'year' },
    { every: 1, unit: 'day', anchorDay: 3 },
    { every: 1, unit: 'month', anchorDay: 32 },
    { weekdays: [] },
    { weekdays: [0] },
    { weekdays: [8] },
    { weekdays: [1, 1] },
    { monthDay: 0 },
    // Two intervals at once: neither can be the one that was meant.
    { every: 1, unit: 'day', weekdays: [1] },
  ])('refuses %j', (repeat) => {
    expect(repeatSchema.safeParse(repeat).success).toBe(false);
  });
});

describe('the next date', () => {
  // 2027-01-04 is a Monday.
  it.each<[string, Repeat, after: string, from: string, expected: string]>([
    [
      'steps once when that is still ahead',
      { every: 3, unit: 'day' },
      '2027-01-04',
      '2027-01-04',
      '2027-01-07',
    ],
    [
      'steps past today when finished late',
      { every: 3, unit: 'day' },
      '2027-01-04',
      '2027-01-11',
      '2027-01-13',
    ],
    [
      'takes today when a step lands on it',
      { every: 3, unit: 'day' },
      '2027-01-04',
      '2027-01-10',
      '2027-01-10',
    ],
    ['steps even when finished early', { every: 1, unit: 'week' }, '2027-01-04', '2026-12-20', '2027-01-11'],
    [
      'keeps the weekday of a weekly one',
      { every: 2, unit: 'week' },
      '2027-01-04',
      '2027-01-20',
      '2027-02-01',
    ],
    ['takes the next listed weekday', { weekdays: [1, 4] }, '2027-01-04', '2027-01-04', '2027-01-07'],
    ['goes over the week end', { weekdays: [1, 4] }, '2027-01-07', '2027-01-07', '2027-01-11'],
    ['returns to the same weekday a week on', { weekdays: [1] }, '2027-01-04', '2027-01-04', '2027-01-11'],
    ['counts Sunday as 7', { weekdays: [7] }, '2027-01-04', '2027-01-04', '2027-01-10'],
    ['takes today for a listed weekday', { weekdays: [1, 4] }, '2027-01-04', '2027-01-14', '2027-01-14'],
    ['takes the day later this month', { monthDay: 20 }, '2027-01-04', '2027-01-04', '2027-01-20'],
    ['goes to next month from the day itself', { monthDay: 20 }, '2027-01-20', '2027-01-20', '2027-02-20'],
    ['ends a short month on its last day', { monthDay: 31 }, '2027-01-31', '2027-01-31', '2027-02-28'],
    ['comes back to the 31st', { monthDay: 31 }, '2027-02-28', '2027-02-28', '2027-03-31'],
    ['knows a leap year', { monthDay: 30 }, '2028-01-30', '2028-01-30', '2028-02-29'],
    ['steps a month', monthly(15), '2027-01-15', '2027-01-15', '2027-02-15'],
    ['steps a month over a year end', monthly(15), '2027-12-15', '2027-12-15', '2028-01-15'],
    ['ends a monthly short month on its last day', monthly(31), '2027-01-31', '2027-01-31', '2027-02-28'],
    ['comes back to the anchor', monthly(31), '2027-02-28', '2027-02-28', '2027-03-31'],
    ['skips whole months when finished late', monthly(15), '2027-01-15', '2027-04-16', '2027-05-15'],
    ['keeps every third month in step', monthly(15, 3), '2027-01-15', '2027-05-01', '2027-07-15'],
    ['reaches today after years', monthly(31), '2020-01-31', '2027-02-28', '2027-02-28'],
  ])('%s', (_name, repeat, after, from, expected) => {
    expect(nextDate(repeat, after, from)).toBe(expected);
  });

  it('is always after the previous date and never before today', () => {
    const repeats: Repeat[] = [
      { every: 5, unit: 'day' },
      { every: 2, unit: 'week' },
      monthly(31),
      monthly(30, 2),
      { weekdays: [2, 6] },
      { monthDay: 29 },
    ];

    for (const repeat of repeats) {
      for (let planned = 0; planned < 400; planned += 7) {
        for (const lateBy of [-40, -1, 0, 1, 29, 31, 200]) {
          const next = nextDate(repeat, day(planned), day(planned + lateBy));
          expect(next > day(planned)).toBe(true);
          expect(next >= day(planned + lateBy)).toBe(true);
        }
      }
    }
  });
});

describe('the day a monthly repeat returns to', () => {
  it('comes from the planned date, then the due date', () => {
    expect(anchored(monthly(), { plannedOn: '2027-01-31', dueOn: '2027-02-05' })).toEqual(monthly(31));
    expect(anchored(monthly(), { plannedOn: null, dueOn: '2027-02-05' })).toEqual(monthly(5));
  });

  it('waits for a date when there is none', () => {
    expect(anchored(monthly(), { plannedOn: null, dueOn: null })).toEqual(monthly());
  });

  it('stays once it is written, and is only for monthly ones', () => {
    const dates = { plannedOn: '2027-02-28', dueOn: null };

    expect(anchored(monthly(31), dates)).toEqual(monthly(31));
    expect(anchored({ every: 1, unit: 'week' }, dates)).toEqual({ every: 1, unit: 'week' });
    expect(anchored({ monthDay: 31 }, dates)).toEqual({ monthDay: 31 });
  });
});

describe("the next round's dates", () => {
  const weekly: Repeat = { every: 1, unit: 'week' };

  it('keep the distance between the planned and the due date', () => {
    const round = { repeat: weekly, plannedOn: '2027-01-04', dueOn: '2027-01-06' };

    // Finished three weeks late: both skip the same rounds.
    expect(nextRoundDates(round, '2027-01-26')).toEqual({
      repeat: weekly,
      plannedOn: '2027-02-01',
      dueOn: '2027-02-03',
    });
  });

  it('keep a due date that was before the planned one before it', () => {
    const round = { repeat: weekly, plannedOn: '2027-01-04', dueOn: '2027-01-02' };

    expect(nextRoundDates(round, '2027-01-04').dueOn).toBe('2027-01-09');
  });

  it('step the due date by itself when there is no planned one', () => {
    expect(nextRoundDates({ repeat: weekly, plannedOn: null, dueOn: '2027-01-06' }, '2027-01-04')).toEqual({
      repeat: weekly,
      plannedOn: null,
      dueOn: '2027-01-13',
    });
  });

  it('plan a round that had neither from the day it was finished', () => {
    expect(nextRoundDates({ repeat: weekly, plannedOn: null, dueOn: null }, '2027-01-06')).toEqual({
      repeat: weekly,
      plannedOn: '2027-01-13',
      dueOn: null,
    });
  });

  it('make the finish day the one a monthly round without dates returns to', () => {
    const next = nextRoundDates({ repeat: monthly(), plannedOn: null, dueOn: null }, '2027-01-31');

    expect(next).toEqual({ repeat: monthly(31), plannedOn: '2027-02-28', dueOn: null });
    expect(nextRoundDates(next, '2027-02-28').plannedOn).toBe('2027-03-31');
  });
});

describe('today', () => {
  it('is the date where fuda is set to be, not where the host is', () => {
    const now = new Date('2026-12-31T15:30:00Z');

    expect(todayIn('UTC', now)).toBe('2026-12-31');
    expect(todayIn('Asia/Tokyo', now)).toBe('2027-01-01');
    expect(todayIn('America/New_York', now)).toBe('2026-12-31');
  });
});

describe('an interval in words', () => {
  it.each<[Repeat, string]>([
    [{ every: 1, unit: 'day' }, 'every day'],
    [{ every: 2, unit: 'week' }, 'every 2 weeks'],
    [monthly(), 'every month'],
    [monthly(31, 3), 'every 3 months on day 31'],
    [{ weekdays: [4, 1] }, 'every Mon, Thu'],
    [{ monthDay: 15 }, 'every month on day 15'],
  ])('%j is %s', (repeat, said) => {
    expect(repeatSays(repeat)).toBe(said);
  });
});

describe('choosing an interval', () => {
  it('starts from the day it is chosen for, and is one that is accepted', () => {
    // A Sunday.
    const chosen = REPEAT_KINDS.map((kind) => newRepeat(kind, '2027-01-31'));

    expect(chosen.map(repeatKind)).toEqual([...REPEAT_KINDS]);
    expect(chosen.map((repeat) => repeatSchema.safeParse(repeat).success)).toEqual(chosen.map(() => true));
    expect(chosen.slice(3)).toEqual([{ weekdays: [7] }, { monthDay: 31 }]);
  });
});

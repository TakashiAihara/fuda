import { z } from 'zod';
import type { TaskColumns } from './task.ts';

/**
 * A calendar date, `YYYY-MM-DD`. A day somebody plans for, not an instant, so
 * one centuries away is a typing mistake. Refusing it also keeps every step of
 * a repeat inside four-digit years.
 */
export const dateSchema = z.iso.date().refine((date) => date >= '1900-01-01' && date < '3000-01-01', {
  error: 'a date has to be between 1900 and 2999',
});
/** A time of day, `HH:MM`. */
export const timeSchema = z.iso.time({ precision: -1 });

const every = z.int().min(1).max(1000);
const dayOfMonth = z.int().min(1).max(31);

/**
 * The interval a repeating task follows. Strict, so a repeat that names two
 * intervals at once is refused rather than read as whichever is tried first.
 */
export const repeatSchema = z.union([
  z.strictObject({ every, unit: z.enum(['day', 'week']) }),
  /**
   * `anchorDay` is the day it returns to: a task on the 31st is on the 28th in
   * February and on the 31st again in March. Absent until the task has a date
   * to take it from.
   */
  z.strictObject({ every, unit: z.literal('month'), anchorDay: dayOfMonth.optional() }),
  /** ISO weekdays: 1 is Monday, 7 is Sunday. */
  z.strictObject({
    weekdays: z
      .array(z.int().min(1).max(7))
      .min(1)
      .refine((days) => new Set(days).size === days.length, { error: 'a weekday is named twice' }),
  }),
  z.strictObject({ monthDay: dayOfMonth }),
]);
export type Repeat = z.infer<typeof repeatSchema>;

const DAY_MS = 86_400_000;

// Days are counted in UTC, where every one of them is 24 hours long. The time
// zone only decides which day it is now, in `todayIn`.
const toDays = (date: string): number => Date.parse(`${date}T00:00:00Z`) / DAY_MS;
const fromDays = (days: number): string => new Date(days * DAY_MS).toISOString().slice(0, 10);

const addDays = (date: string, days: number): string => fromDays(toDays(date) + days);
const later = (a: string, b: string): string => (a > b ? a : b);

/** Months since year 0, so stepping over a year end is plain addition. */
const monthOf = (date: string): number => Number(date.slice(0, 4)) * 12 + Number(date.slice(5, 7)) - 1;
const dayOf = (date: string): number => Number(date.slice(8, 10));

const firstOf = (month: number): string =>
  `${String(Math.floor(month / 12)).padStart(4, '0')}-${String((month % 12) + 1).padStart(2, '0')}-01`;

/** That day of that month, or the month's last day when it has no such day. */
function dayInMonth(month: number, day: number): string {
  const length = toDays(firstOf(month + 1)) - toDays(firstOf(month));

  return addDays(firstOf(month), Math.min(day, length) - 1);
}

const isoWeekday = (date: string): number => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

/** The first date of the interval strictly after `after` that is also `from` or later. */
export function nextDate(repeat: Repeat, after: string, from: string): string {
  // The earliest day that satisfies both, for the intervals that are a pattern
  // on the calendar rather than a distance from the previous date.
  const earliest = later(addDays(after, 1), from);

  if ('weekdays' in repeat) {
    let date = earliest;
    while (!repeat.weekdays.includes(isoWeekday(date))) date = addDays(date, 1);
    return date;
  }

  if ('monthDay' in repeat) {
    const thisMonth = dayInMonth(monthOf(earliest), repeat.monthDay);
    return thisMonth >= earliest ? thisMonth : dayInMonth(monthOf(earliest) + 1, repeat.monthDay);
  }

  if (repeat.unit === 'month') {
    const day = repeat.anchorDay ?? dayOf(after);
    // Start at the last step that cannot be past `from`, so a task left alone
    // for years does not walk through every month of them.
    const behind = Math.floor((monthOf(from) - monthOf(after)) / repeat.every);
    let steps = Math.max(1, behind);
    let date = dayInMonth(monthOf(after) + steps * repeat.every, day);
    while (date < from) {
      steps += 1;
      date = dayInMonth(monthOf(after) + steps * repeat.every, day);
    }
    return date;
  }

  const step = repeat.every * (repeat.unit === 'week' ? 7 : 1);
  const steps = Math.max(1, Math.ceil((toDays(from) - toDays(after)) / step));
  return addDays(after, steps * step);
}

/** The weekdays by their ISO number, Monday first. */
export const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

/** The interval in words. */
export function repeatSays(repeat: Repeat): string {
  if ('weekdays' in repeat) {
    return `every ${repeat.weekdays
      .toSorted((a, b) => a - b)
      .map((day) => WEEKDAYS[day - 1])
      .join(', ')}`;
  }
  if ('monthDay' in repeat) return `every month on day ${repeat.monthDay}`;

  const { every: count, unit } = repeat;
  const day = 'anchorDay' in repeat && repeat.anchorDay !== undefined ? ` on day ${repeat.anchorDay}` : '';
  return `every ${count === 1 ? unit : `${count} ${unit}s`}${day}`;
}

/** The kinds of interval a person chooses between. */
export const REPEAT_KINDS = ['day', 'week', 'month', 'weekdays', 'monthDay'] as const;
export type RepeatKind = (typeof REPEAT_KINDS)[number];

export function repeatKind(repeat: Repeat): RepeatKind {
  if ('weekdays' in repeat) return 'weekdays';
  return 'monthDay' in repeat ? 'monthDay' : repeat.unit;
}

/** What an interval of a kind starts as, from the date the task has or else today. */
export function newRepeat(kind: RepeatKind, date: string): Repeat {
  switch (kind) {
    case 'weekdays':
      return { weekdays: [isoWeekday(date)] };
    case 'monthDay':
      return { monthDay: dayOf(date) };
    case 'month':
      return { every: 1, unit: 'month' };
    case 'day':
    case 'week':
      return { every: 1, unit: kind };
  }
}

/**
 * A monthly repeat with the day it returns to written down, from the planned
 * date or else the due date. Written when the repeat is set: after one short
 * month the date itself no longer says 31.
 */
export function anchored(repeat: Repeat, dates: { plannedOn: string | null; dueOn: string | null }): Repeat {
  if (!('unit' in repeat) || repeat.unit !== 'month' || repeat.anchorDay !== undefined) return repeat;

  const date = dates.plannedOn ?? dates.dueOn;
  return date === null ? repeat : { ...repeat, anchorDay: dayOf(date) };
}

/** The current date in a time zone, which is what "today" means for a repeat. */
export function todayIn(timeZone: string, now: Date): string {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    calendar: 'gregory',
    numberingSystem: 'latn',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(now);
  const part = (type: string) => parts.find((candidate) => candidate.type === type)?.value ?? '';

  return `${part('year').padStart(4, '0')}-${part('month')}-${part('day')}`;
}

type RoundDates = Pick<TaskColumns, 'plannedOn' | 'dueOn'> & { repeat: Repeat };

/**
 * The next round's dates, for a round finished on `today`.
 *
 * The due date keeps its distance from the planned one instead of being
 * stepped by itself, so a round that skips several dates skips them for both.
 */
export function nextRoundDates(round: RoundDates, today: string): RoundDates {
  if (round.plannedOn !== null) {
    const repeat = anchored(round.repeat, round);
    const plannedOn = nextDate(repeat, round.plannedOn, today);
    const distance = round.dueOn === null ? null : toDays(round.dueOn) - toDays(round.plannedOn);

    return { repeat, plannedOn, dueOn: distance === null ? null : addDays(plannedOn, distance) };
  }

  if (round.dueOn !== null) {
    const repeat = anchored(round.repeat, round);
    return { repeat, plannedOn: null, dueOn: nextDate(repeat, round.dueOn, today) };
  }

  // Neither date: counted from the day it was finished, which is then also the
  // day a monthly one returns to.
  const repeat = anchored(round.repeat, { plannedOn: today, dueOn: null });
  return { repeat, plannedOn: nextDate(repeat, today, today), dueOn: null };
}

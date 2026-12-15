import type { ActivityLine } from './api.ts';

/**
 * Which of the lines just fetched are new to an open screen, oldest first so
 * they stack in the order they were written.
 *
 * `undefined` is the first load: everything in it is history, and history is
 * looked back at rather than announced. An empty list is not a first load —
 * a screen that held nothing and is handed something was away for it.
 *
 * Lines are known by id, so one dropping off the end of a bounded list is not
 * an arrival.
 */
export function arrived(
  held: readonly ActivityLine[] | undefined,
  next: readonly ActivityLine[],
): ActivityLine[] {
  if (held === undefined) return [];

  const seen = new Set(held.map((line) => line.id));

  return next.filter((line) => !seen.has(line.id)).toReversed();
}

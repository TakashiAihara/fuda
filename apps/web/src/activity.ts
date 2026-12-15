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

  // The list arrives newest first and the answer is oldest first. No
  // build.target is set, so Vite's default browser target applies, and that
  // target predates toReversed — the list is walked from the end instead.
  return next.reduceRight<ActivityLine[]>((kept, line) => {
    if (!seen.has(line.id)) kept.push(line);

    return kept;
  }, []);
}

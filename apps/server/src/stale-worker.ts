import type { Changes } from './events.ts';
import type { StoredSection } from './repository/items.ts';
import type { PickupRepository } from './repository/pickup.ts';

/**
 * Returns every request that went stale to not started, and tells the screens
 * about each one. The sweep itself is one conditional UPDATE, so it is safe
 * to run on a timer next to live traffic.
 */
export async function sweepStale(
  deps: { pickup: PickupRepository; changes: Changes },
  now: Date,
): Promise<StoredSection[]> {
  const moved = await deps.pickup.returnStale(now);

  for (const section of moved) {
    deps.changes.publish({ type: 'section.advanced', itemId: section.itemId, sectionId: section.id });
  }

  return moved;
}

/**
 * Calls `sweepStale` every `everyMs`. Returns the stop function; the caller
 * owns the lifecycle, like the server and the database connection.
 */
export function startStaleWorker(
  deps: { pickup: PickupRepository; changes: Changes },
  everyMs: number,
): () => void {
  const timer = setInterval(() => {
    // A sweep that fails — the database being away, say — must not take the
    // process down with it; the next tick tries again.
    void sweepStale(deps, new Date()).catch((error: unknown) => {
      console.error('the stale sweep failed', error);
    });
  }, everyMs);

  return () => clearInterval(timer);
}

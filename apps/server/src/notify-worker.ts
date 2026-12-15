import { notifyOnce, type NotifyDeps } from './notify.ts';

/**
 * One pass and one sweep every `everyMs`, skipped while the last one's work
 * is still running — a slow webhook must not pile passes up on top of each
 * other. The two halves fail independently: a broken webhook must not stop
 * old lines being deleted, and a broken sweep must not stop the telling —
 * each reports its own failure and the next tick tries again.
 *
 * The returned function ends the ticking and settles once the work already
 * running has ended, so the caller can close the database after it.
 */
export function startNotifyWorker(deps: NotifyDeps, everyMs: number): () => Promise<void> {
  let running: Promise<void> | null = null;

  const timer = setInterval(() => {
    if (running !== null) return;

    const now = new Date();

    running = Promise.all([
      notifyOnce(deps, now).catch((error: unknown) => {
        console.error('the notify pass failed', error);
      }),
      deps.notifications.sweepActivity(now).catch((error: unknown) => {
        console.error('the activity sweep failed', error);
      }),
    ]).then(() => {
      running = null;
    });
  }, everyMs);

  return () => {
    clearInterval(timer);

    return running ?? Promise.resolve();
  };
}

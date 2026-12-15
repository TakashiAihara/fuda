import { notifyOnce, type NotifyDeps } from './notify.ts';

/**
 * One pass and one sweep every `everyMs`. The two halves fail independently:
 * a broken webhook must not stop old lines being deleted, and a broken sweep
 * must not stop the telling — each reports its own failure and the next tick
 * tries again.
 */
export function startNotifyWorker(deps: NotifyDeps, everyMs: number): () => void {
  const timer = setInterval(() => {
    const now = new Date();

    void notifyOnce(deps, now).catch((error: unknown) => {
      console.error('the notify pass failed', error);
    });
    void deps.notifications.sweepActivity(now).catch((error: unknown) => {
      console.error('the activity sweep failed', error);
    });
  }, everyMs);

  return () => clearInterval(timer);
}

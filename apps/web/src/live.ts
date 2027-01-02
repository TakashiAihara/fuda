import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { askWhoAgain } from './sign-in.ts';

/** How long changes are gathered before the screen refetches once for all of them. */
export const gatherMs = 150;

/** The longest a burst may hold the refetch back, so changes that never stop still show. */
export const gatherAtMostMs = 1000;

/**
 * Runs `run` once, `ms` after the last of a burst of triggers, or `maxMs` after
 * the first of them, whichever comes first.
 */
export function gathered(
  run: () => void,
  ms: number,
  maxMs: number,
): { trigger: () => void; cancel: () => void } {
  let pending: ReturnType<typeof setTimeout> | undefined;
  let first: number | undefined;

  const fire = () => {
    first = undefined;
    run();
  };

  return {
    trigger: () => {
      const now = Date.now();
      first ??= now;
      clearTimeout(pending);
      pending = setTimeout(fire, Math.min(ms, first + maxMs - now));
    },
    cancel: () => {
      clearTimeout(pending);
      first = undefined;
    },
  };
}

/**
 * Who the person is does not change, so a loaded person is left alone; a
 * failed one is asked again on any stream activity, since with retries off
 * React Query will not ask again by itself.
 */
const retryFailedPerson = (client: QueryClient) =>
  client.invalidateQueries({ queryKey: ['person'], predicate: (query) => query.state.status === 'error' });

/**
 * The queries that show nodes: the mind map, the open one, the tasks, and the
 * suggestions, which name nodes and go when theirs is deleted.
 */
const NODE_QUERIES = [['nodes'], ['node'], ['tasks'], ['suggestions']];

/**
 * Refetches what a change can touch: the list, the items, the nodes and the
 * activity.
 */
export function changed(client: QueryClient): Promise<void> {
  return Promise.all([
    client.invalidateQueries({ queryKey: ['items'] }),
    client.invalidateQueries({ queryKey: ['item'] }),
    client.invalidateQueries({ queryKey: ['activity'] }),
    ...NODE_QUERIES.map((queryKey) => client.invalidateQueries({ queryKey })),
    retryFailedPerson(client),
  ]).then(() => undefined);
}

/** The changes that touch only some of what is shown. */
const ONLY: Record<string, string[][]> = {
  'activity.written': [['activity']],
  'node.changed': NODE_QUERIES,
  'suggestion.changed': [['suggestions']],
};

/** The type a change event carries, or nothing when it cannot be read. */
function changeType(data: string | undefined): string | undefined {
  if (data === undefined) return undefined;

  try {
    const change = JSON.parse(data) as { type?: unknown };

    return typeof change.type === 'string' ? change.type : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Told that something changed, rather than told what changed.
 *
 * The stream carries which item and which section, and turning that into a patch
 * here would put half of a reconciliation in the browser — the half nobody
 * tests. Refetching is the other half of that trade and it is the half the
 * server already has tests for.
 */
export function useLiveChanges(): void {
  const client = useQueryClient();

  useEffect(() => {
    const events = new EventSource('/api/events');

    // Whether the burst waiting to be refetched is only lines. A line touches
    // nothing but the activity, so a burst of only lines refetches only it —
    // otherwise each line costs a refetch of every loaded item. A node touches
    // nothing but what shows nodes. A failed person is still asked again, as
    // `changed` does. Anything else, including the stream reopening and
    // possibly having missed changes, refetches all that `changed` knows about.

    let touched: { everything: boolean; keys: string[][] } = { everything: false, keys: [] };

    const flush = () => {
      const { everything, keys } = touched;
      touched = { everything: false, keys: [] };

      if (everything) {
        void changed(client);
        return;
      }
      for (const queryKey of keys) void client.invalidateQueries({ queryKey });
      void retryFailedPerson(client);
    };

    // `open` counts too: the browser reconnects on its own, and a stream that
    // was down has missed whatever happened while it was.
    //
    // Gathered over a short window: each invalidation cancels the refetch in
    // flight, and a list refetches one request per loaded page, so a burst of
    // changes would otherwise keep it from finishing. Changes further apart
    // than the window still cancel each other, and a burst that never stops
    // is cut at the longest wait.
    const { trigger, cancel } = gathered(flush, gatherMs, gatherAtMostMs);

    const onOpen = () => {
      touched.everything = true;
      trigger();
    };

    const onChange = (event?: { data?: string }) => {
      const narrow = ONLY[changeType(event?.data) ?? ''];
      if (narrow === undefined) touched.everything = true;
      else touched.keys = [...new Set([...touched.keys, ...narrow])];

      trigger();
    };

    // Closed for good rather than broken off: fuda refused it, which is how a
    // screen with nothing else to ask hears that the token is another.
    const onError = () => {
      if (events.readyState === EventSource.CLOSED) askWhoAgain(client);
    };

    events.addEventListener('error', onError);
    events.addEventListener('open', onOpen);
    events.addEventListener('change', onChange);

    return () => {
      cancel();
      events.removeEventListener('error', onError);
      events.removeEventListener('open', onOpen);
      events.removeEventListener('change', onChange);
      events.close();
    };
  }, [client]);
}

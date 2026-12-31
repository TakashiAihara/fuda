import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { changed, gathered } from './live.ts';

describe('gathering a burst of changes', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('runs once, 150ms after the last change of a burst', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const { trigger } = gathered(run, 150, 1000);

    trigger();
    vi.advanceTimersByTime(100);
    trigger();
    vi.advanceTimersByTime(100);
    trigger();
    vi.advanceTimersByTime(149);

    expect(run).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs by 1000ms after the first change when changes never stop', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const { trigger } = gathered(run, 150, 1000);

    for (let at = 0; at < 900; at += 100) {
      trigger();
      vi.advanceTimersByTime(100);
    }
    trigger();
    vi.advanceTimersByTime(99);

    expect(run).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);

    expect(run).toHaveBeenCalledTimes(1);
  });

  it('runs nothing once cancelled', () => {
    vi.useFakeTimers();
    const run = vi.fn();
    const { trigger, cancel } = gathered(run, 150, 1000);

    trigger();
    cancel();
    vi.advanceTimersByTime(5000);

    expect(run).toHaveBeenCalledTimes(0);
  });
});

describe('what a change refetches', () => {
  it('invalidates the list and the items and leaves the person alone', async () => {
    const client = new QueryClient();

    client.setQueryData(['items', 'someone'], []);
    client.setQueryData(['item', 'one'], {});
    client.setQueryData(['person'], 'someone');

    await changed(client);

    expect(client.getQueryState(['items', 'someone'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['item', 'one'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['person'])?.isInvalidated).toBe(false);
  });

  it('invalidates the activity too', async () => {
    const client = new QueryClient();

    client.setQueryData(['activity'], []);
    client.setQueryData(['person'], 'someone');

    await changed(client);

    expect(client.getQueryState(['activity'])?.isInvalidated).toBe(true);
    expect(client.getQueryState(['person'])?.isInvalidated).toBe(false);
  });

  it('asks again for a person that failed to load, and gets them', async () => {
    const client = new QueryClient();
    const asked = vi.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValue('someone');
    const observer = new QueryObserver(client, { queryKey: ['person'], queryFn: asked, retry: false });
    const unsubscribe = observer.subscribe(() => undefined);

    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe('error'));
    await changed(client);

    expect(asked).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toBe('someone');
    unsubscribe();
  });
});

const linesOnly = [[{ queryKey: ['activity'] }], [{ queryKey: ['person'], predicate: expect.any(Function) }]];

const nodesOnly = [
  [{ queryKey: ['nodes'] }],
  [{ queryKey: ['node'] }],
  [{ queryKey: ['tasks'] }],
  [{ queryKey: ['suggestions'] }],
  [{ queryKey: ['person'], predicate: expect.any(Function) }],
];

const everything = [
  [{ queryKey: ['items'] }],
  [{ queryKey: ['item'] }],
  [{ queryKey: ['activity'] }],
  ...nodesOnly,
];

const mounted = async () => {
  const listeners: Record<string, (event?: { data: string }) => void> = {};
  const closed = vi.fn();
  const invalidateQueries = vi.fn(() => Promise.resolve());
  let cleanup: (() => void) | void;

  vi.resetModules();
  vi.stubGlobal(
    'EventSource',
    class {
      addEventListener(name: string, listener: (event?: { data: string }) => void) {
        listeners[name] = listener;
      }
      removeEventListener(name: string, listener: unknown) {
        if (listeners[name] === listener) delete listeners[name];
      }
      close = closed;
    },
  );
  vi.doMock('react', () => ({
    useEffect: (effect: () => (() => void) | void) => {
      cleanup = effect();
    },
  }));
  vi.doMock('@tanstack/react-query', () => ({ useQueryClient: () => ({ invalidateQueries }) }));

  const { useLiveChanges } = await import('./live.ts');

  useLiveChanges();

  return { listeners, invalidateQueries, closed, unmount: () => cleanup?.() };
};

describe('the live connection', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
    vi.doUnmock('react');
    vi.doUnmock('@tanstack/react-query');
  });

  it('refetches the list and the items once, 150ms after a change', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.();
    vi.advanceTimersByTime(149);

    expect(invalidateQueries).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches only the activity for a line that was written', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(linesOnly);
  });

  it('refetches only the suggestions for one that was made or settled', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'suggestion.changed', suggestionId: 'one' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual([
      [{ queryKey: ['suggestions'] }],
      [{ queryKey: ['person'], predicate: expect.any(Function) }],
    ]);
  });

  it('asks again for a failed person after a lines-only burst, and leaves a loaded one', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    vi.advanceTimersByTime(150);

    const calls = invalidateQueries.mock.calls as unknown as unknown[][];
    const person = calls[1]?.[0] as {
      queryKey: unknown[];
      predicate: (query: { state: { status: string } }) => boolean;
    };

    expect(person.queryKey).toEqual(['person']);
    expect(person.predicate({ state: { status: 'error' } })).toBe(true);
    expect(person.predicate({ state: { status: 'success' } })).toBe(false);
  });

  it('refetches the list and the items for a change to an item', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'item.written', itemId: 'an-item' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches everything when a line and an item change arrive in one burst', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    listeners['change']?.({ data: JSON.stringify({ type: 'item.written', itemId: 'an-item' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches everything for a change whose data is not JSON', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: 'not json' });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches everything for the item burst after a lines-only burst', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(linesOnly);
    invalidateQueries.mockClear();

    listeners['change']?.({ data: JSON.stringify({ type: 'item.written', itemId: 'an-item' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches only the activity for the lines-only burst after an item burst', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'item.written', itemId: 'an-item' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
    invalidateQueries.mockClear();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(linesOnly);
  });

  it('refetches only what shows nodes for changes to nodes, and the activity with a line', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();
    const change = (data: object) => listeners['change']?.({ data: JSON.stringify(data) });

    change({ type: 'node.changed', nodeId: 'one' });
    change({ type: 'node.changed', nodeId: 'two' });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(nodesOnly);
    invalidateQueries.mockClear();

    change({ type: 'activity.written', activityId: 'a-line' });
    change({ type: 'node.changed', nodeId: 'one' });
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual([[{ queryKey: ['activity'] }], ...nodesOnly]);
  });

  it('refetches everything when the stream opens', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['open']?.();
    vi.advanceTimersByTime(149);

    expect(invalidateQueries).toHaveBeenCalledTimes(0);

    vi.advanceTimersByTime(1);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('refetches everything when the stream opens in a burst of lines', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries } = await mounted();

    listeners['change']?.({ data: JSON.stringify({ type: 'activity.written', activityId: 'a-line' }) });
    listeners['open']?.();
    vi.advanceTimersByTime(150);

    expect(invalidateQueries.mock.calls).toEqual(everything);
  });

  it('stops listening once unmounted', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries, unmount } = await mounted();

    expect(listeners['change']).toBeDefined();
    expect(listeners['open']).toBeDefined();
    unmount();
    listeners['change']?.({ data: JSON.stringify({ type: 'item.written', itemId: 'an-item' }) });
    listeners['open']?.();
    vi.advanceTimersByTime(5000);

    expect(invalidateQueries).toHaveBeenCalledTimes(0);
  });

  it('refetches nothing for a change that was pending when it closed', async () => {
    vi.useFakeTimers();
    const { listeners, invalidateQueries, closed, unmount } = await mounted();

    listeners['change']?.();
    unmount();
    vi.advanceTimersByTime(5000);

    expect(invalidateQueries).toHaveBeenCalledTimes(0);
    expect(closed).toHaveBeenCalledTimes(1);
  });
});

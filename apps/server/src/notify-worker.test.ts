import { afterEach, describe, expect, it, vi } from 'vitest';
import type { NotifyDeps } from './notify.ts';
import { startNotifyWorker } from './notify-worker.ts';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const deps = (over: Partial<Record<string, unknown>> = {}) => {
  const notifications = {
    findNew: vi.fn(async (_now: Date) => []),
    findReminders: vi.fn(async (_now: Date) => []),
    stampNotified: vi.fn(async () => {}),
    stampReminded: vi.fn(async () => {}),
    sweepActivity: vi.fn(async (_now: Date) => 0),
    ...over,
  };

  return {
    notifications,
    deps: {
      notifications,
      target: { deliver: vi.fn(async () => {}) },
      baseUrl: 'http://localhost:8787',
      content: 'count',
    } as unknown as NotifyDeps,
  };
};

const gate = <T>(value: T) => {
  let release!: () => void;
  const held = new Promise<T>((resolve) => {
    release = () => resolve(value);
  });

  return { held, release };
};

describe('startNotifyWorker', () => {
  it('runs the pass and the retention sweep every window, not before, and stops when told', async () => {
    vi.useFakeTimers();

    const { notifications, deps: d } = deps();
    const stop = startNotifyWorker(d, 7000);

    await vi.advanceTimersByTimeAsync(6999);
    expect(notifications.findNew).toHaveBeenCalledTimes(0);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(notifications.findNew).toHaveBeenCalledTimes(1);
    expect(notifications.findReminders).toHaveBeenCalledTimes(1);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(7000);
    expect(notifications.findNew).toHaveBeenCalledTimes(2);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(notifications.findNew).toHaveBeenCalledTimes(2);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(2);
  });

  it('uses the time of the tick for both', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-15T00:00:00Z') });

    const { notifications, deps: d } = deps();
    const stop = startNotifyWorker(d, 5000);

    await vi.advanceTimersByTimeAsync(5000);
    stop();

    expect(notifications.findNew.mock.calls[0]?.[0].toISOString()).toBe('2026-12-15T00:00:05.000Z');
    expect(notifications.sweepActivity.mock.calls[0]?.[0].toISOString()).toBe('2026-12-15T00:00:05.000Z');
  });

  it('survives a failed pass, reports it, still sweeps, and tries again on the next tick', async () => {
    vi.useFakeTimers();

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { notifications, deps: d } = deps({
      findNew: vi
        .fn<() => Promise<never[]>>()
        .mockRejectedValueOnce(new Error('the database went away'))
        .mockResolvedValue([]),
    });
    const stop = startNotifyWorker(d, 1000);

    await vi.advanceTimersByTimeAsync(2000);
    stop();

    expect(notifications.findNew).toHaveBeenCalledTimes(2);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('the database went away');
  });

  it('survives a failed sweep, reports it, and still runs the pass', async () => {
    vi.useFakeTimers();

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { notifications, deps: d } = deps({
      sweepActivity: vi
        .fn<() => Promise<number>>()
        .mockRejectedValueOnce(new Error('the sweep broke'))
        .mockResolvedValue(0),
    });
    const stop = startNotifyWorker(d, 1000);

    await vi.advanceTimersByTimeAsync(2000);
    stop();

    expect(notifications.findNew).toHaveBeenCalledTimes(2);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('the sweep broke');
  });

  it('does nothing on a tick while the previous pass is still running, and runs again once it ends', async () => {
    vi.useFakeTimers();

    const slow = gate<never[]>([]);
    const { notifications, deps: d } = deps({
      findNew: vi
        .fn<() => Promise<never[]>>()
        .mockImplementationOnce(() => slow.held)
        .mockResolvedValue([]),
    });
    const stop = startNotifyWorker(d, 1000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.findNew).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(notifications.findNew).toHaveBeenCalledTimes(1);

    slow.release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.findNew).toHaveBeenCalledTimes(2);

    void stop();
  });

  it('does nothing on a tick while the previous sweep is still running, and runs again once it ends', async () => {
    vi.useFakeTimers();

    const slow = gate(0);
    const { notifications, deps: d } = deps({
      sweepActivity: vi
        .fn<() => Promise<number>>()
        .mockImplementationOnce(() => slow.held)
        .mockResolvedValue(0),
    });
    const stop = startNotifyWorker(d, 1000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4000);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(1);

    slow.release();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.sweepActivity).toHaveBeenCalledTimes(2);

    void stop();
  });

  it('answers stop() with a promise that settles only after the running pass ends, and starts nothing after', async () => {
    vi.useFakeTimers();

    const slow = gate<never[]>([]);
    const { notifications, deps: d } = deps({
      findNew: vi
        .fn<() => Promise<never[]>>()
        .mockImplementationOnce(() => slow.held)
        .mockResolvedValue([]),
    });
    const stop = startNotifyWorker(d, 1000);

    await vi.advanceTimersByTimeAsync(1000);
    expect(notifications.findNew).toHaveBeenCalledTimes(1);

    let stopped = false;
    const pending = Promise.resolve((stop as unknown as () => Promise<void>)()).then(() => {
      stopped = true;
    });

    await vi.advanceTimersByTimeAsync(5000);
    expect(stopped).toBe(false);

    slow.release();
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    expect(stopped).toBe(true);

    await vi.advanceTimersByTimeAsync(5000);
    expect(notifications.findNew).toHaveBeenCalledTimes(1);
  });

  it('answers stop() at once when nothing is running', async () => {
    vi.useFakeTimers();

    const { deps: d } = deps();
    const stop = startNotifyWorker(d, 1000);

    await expect(Promise.resolve((stop as unknown as () => Promise<void>)())).resolves.toBeUndefined();
  });
});

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Changes } from './events.ts';
import type { PickupRepository } from './repository/pickup.ts';
import { startStaleWorker } from './stale-worker.ts';

const changes = { publish: vi.fn(), subscribe: vi.fn() } as unknown as Changes;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('startStaleWorker', () => {
  it('sweeps every interval, not before, and stops when told', async () => {
    vi.useFakeTimers();

    const returnStale = vi.fn(async () => []);
    const stop = startStaleWorker({ pickup: { returnStale } as unknown as PickupRepository, changes }, 7000);

    await vi.advanceTimersByTimeAsync(6999);
    expect(returnStale).toHaveBeenCalledTimes(0);

    await vi.advanceTimersByTimeAsync(1);
    expect(returnStale).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(7000);
    expect(returnStale).toHaveBeenCalledTimes(2);

    stop();
    await vi.advanceTimersByTimeAsync(21_000);
    expect(returnStale).toHaveBeenCalledTimes(2);
  });

  it('sweeps with the time of the tick', async () => {
    vi.useFakeTimers({ now: new Date('2026-12-15T00:00:00Z') });

    const returnStale = vi.fn(async (_now: Date) => []);
    const stop = startStaleWorker({ pickup: { returnStale } as unknown as PickupRepository, changes }, 5000);

    await vi.advanceTimersByTimeAsync(5000);
    stop();

    expect(returnStale.mock.calls[0]?.[0].toISOString()).toBe('2026-12-15T00:00:05.000Z');
  });

  it('survives a failed sweep, reports it, and tries again on the next tick', async () => {
    vi.useFakeTimers();

    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const returnStale = vi
      .fn<() => Promise<never[]>>()
      .mockRejectedValueOnce(new Error('the database went away'))
      .mockResolvedValue([]);
    const stop = startStaleWorker({ pickup: { returnStale } as unknown as PickupRepository, changes }, 1000);

    await vi.advanceTimersByTimeAsync(2000);
    stop();

    expect(returnStale).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('the database went away');
  });
});

import { afterEach, expect, it, vi } from 'vitest';
import { createKaneo } from './kaneo.ts';

afterEach(() => vi.unstubAllGlobals());

const reading = (retryAfter: string) => {
  const waited: number[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 429, headers: { 'retry-after': retryAfter } })),
  );
  const kaneo = createKaneo({
    url: 'http://kaneo.invalid',
    key: 'k',
    progress: () => {},
    wait: async (ms) => waited.push(ms),
  });
  return { waited, answer: kaneo.workspaces() };
};

it('gives up on a Kaneo that never stops asking to wait', async () => {
  const { waited, answer } = reading('7');

  await expect(answer).rejects.toThrow('still asks to wait after 10 tries');
  expect(waited).toEqual(Array.from({ length: 9 }, () => 7000));
});

it('waits two minutes at most, whatever it is told', async () => {
  const { waited, answer } = reading('86400');

  await expect(answer).rejects.toThrow();
  expect(new Set(waited)).toEqual(new Set([120_000]));
});

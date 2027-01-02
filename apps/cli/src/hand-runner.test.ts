import { describe, expect, it, vi } from 'vitest';
import { runHands, spawnCommand, taskEnvironment } from './hand-runner.ts';

const hand = {
  handId: '11111111-1111-4111-8111-111111111111',
  taskId: '22222222-2222-4222-8222-222222222222',
  title: '--help; rm -rf "$HOME"\nsecond line',
  project: { id: '33333333-3333-4333-8333-333333333333', text: 'fuda' },
};

describe('the command that starts a session', () => {
  it('is a program and its arguments, as they are', () => {
    expect(spawnCommand('["/bin/start", "a b", ""]')).toEqual(['/bin/start', 'a b', '']);
  });

  it.each([undefined, '', '/bin/start', '[]', '[""]', '[1]', '"/bin/start"', '{"0":"x"}'])(
    'is refused when it is %s',
    (value) => {
      expect(() => spawnCommand(value)).toThrow('JSON array');
    },
  );
});

describe('what the command is run with', () => {
  it('is the runner’s own environment with the task in it, and not the runner’s sender', () => {
    const given = { PATH: '/bin', FUDA_SENDER: 'nobody', FUDA_TOKEN: 't', FUDA_TASK_TITLE: 'another' };
    expect(taskEnvironment(given, hand)).toEqual({
      PATH: '/bin',
      FUDA_TOKEN: 't',
      FUDA_TASK_ID: hand.taskId,
      FUDA_TASK_TITLE: hand.title,
      FUDA_TASK_PROJECT_ID: hand.project.id,
      FUDA_TASK_PROJECT: 'fuda',
    });
  });

  it('has no project where there is none, and a long title cut between characters', () => {
    const long = taskEnvironment({}, { ...hand, project: null, title: '𠮷'.repeat(1500) });
    expect(long).toMatchObject({
      FUDA_TASK_PROJECT_ID: '',
      FUDA_TASK_PROJECT: '',
      FUDA_TASK_TITLE: '𠮷'.repeat(1000),
    });
  });
});

describe('a runner', () => {
  it('claims and reports again when fuda is away for a moment, as the same one', async () => {
    const frame = `event: open\ndata: {}\n\nevent: hand\ndata: ${JSON.stringify(hand)}\n\n`;
    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new TextEncoder().encode(frame)),
    });
    vi.stubGlobal('fetch', async () => new Response(stream));
    const away = new Error('bad gateway');
    const claimHand = vi
      .fn<(taskId: string, handId: string, as: string) => Promise<boolean>>()
      .mockRejectedValueOnce(away)
      .mockResolvedValue(true);
    const settleHand = vi
      .fn<(taskId: string, as: string, error: string | null) => Promise<boolean>>()
      .mockRejectedValueOnce(away)
      .mockResolvedValue(true);
    const stop = new AbortController();

    void runHands({
      config: { url: 'http://fuda', token: null },
      client: { claimHand, settleHand },
      command: ['true'],
      env: { PATH: process.env['PATH'] },
      report: { say: () => {}, note: () => {} },
      signal: stop.signal,
      retryMs: 5,
    });
    await vi.waitFor(() => expect(settleHand).toHaveBeenCalledTimes(2));
    stop.abort();
    vi.unstubAllGlobals();

    const as = claimHand.mock.calls[0]?.[2];
    expect(claimHand.mock.calls).toEqual([
      [hand.taskId, hand.handId, as],
      [hand.taskId, hand.handId, as],
    ]);
    expect(settleHand.mock.calls).toEqual([
      [hand.taskId, as, null],
      [hand.taskId, as, null],
    ]);
  });
});

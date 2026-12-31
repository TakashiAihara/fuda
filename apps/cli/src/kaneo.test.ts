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

it.each([
  ['no page count', { data: { columns: [] } }, 'pagination'],
  [
    'a due date that is not one',
    {
      data: {
        columns: [
          {
            slug: 'to-do',
            name: 'To Do',
            tasks: [
              { id: 't1', title: 'one', status: 'to-do', createdAt: '2026-10-01T00:00:00Z', dueDate: 'soon' },
            ],
          },
        ],
      },
      pagination: { total: 1, totalPages: 1 },
    },
    'dueDate is not a time',
  ],
])('refuses a board with %s, and says what is wrong', async (_, board, said) => {
  const answers: Record<string, unknown> = {
    '/api/workspace': [{ id: 'w1', name: 'Acme' }],
    '/api/workspace/w1/members': [],
    '/api/project': [{ id: 'p1', name: 'fuda', slug: 'fuda' }],
    '/api/task/tasks/p1': board,
  };
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const answer = answers[new URL(url).pathname];
      return Response.json(answer ?? {}, { status: answer === undefined ? 404 : 200 });
    }),
  );
  const kaneo = createKaneo({ url: 'http://kaneo.invalid', key: 'k', progress: () => {} });

  await expect(kaneo.readWorkspace('w1')).rejects.toThrow(said);
});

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

it('asks nothing more once a task cannot be read, and does not wait to', async () => {
  const tasks = ['gone', 'told-to-wait', 't3', 't4', 't5', 't6', 't7'].map((id) => ({
    id,
    title: id,
    status: 'to-do',
    createdAt: '2026-10-01T00:00:00Z',
  }));
  const answers: Record<string, unknown> = {
    '/api/workspace': [{ id: 'w1', name: 'Acme' }],
    '/api/workspace/w1/members': [],
    '/api/project': [{ id: 'p1', name: 'fuda', slug: 'fuda' }],
    '/api/task/tasks/p1': {
      data: { columns: [{ slug: 'to-do', name: 'To Do', tasks }] },
      pagination: { total: tasks.length, totalPages: 1 },
    },
  };
  const asked: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string) => {
      const { pathname } = new URL(url);
      if (pathname in answers) return Response.json(answers[pathname]);
      asked.push(pathname.replace('/api/activity/', ''));
      return new Response('{}', { status: pathname.endsWith('/gone') ? 404 : 429 });
    }),
  );
  let given: AbortSignal | undefined;
  const wait = async (_: number, signal: AbortSignal) => {
    given = signal;
    await new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  };
  const kaneo = createKaneo({ url: 'http://kaneo.invalid', key: 'k', progress: () => {}, wait });

  await expect(kaneo.readWorkspace('w1')).rejects.toThrow('Kaneo answered 404 to /activity/gone');
  expect(given?.aborted).toBe(true);
  expect(asked).toEqual(['gone', 'told-to-wait', 't3', 't4']);
});

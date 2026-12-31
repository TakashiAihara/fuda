import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { type FakeServer, listen } from '@fuda/server/src/test-support/http-server.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const serverEntry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));

const freePort = async () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const kaneoTask = (id: string, status: string, over: Record<string, unknown> = {}) => ({
  id,
  number: Number(id.slice(1)),
  title: `task ${id}`,
  description: null,
  descriptionDeferred: false,
  status,
  priority: 'medium',
  startDate: null,
  dueDate: null,
  dueDateTimeZone: null,
  recurrence: null,
  position: 1,
  createdAt: '2026-10-01T00:00:00.000Z',
  userId: null,
  labels: [],
  externalLinks: [],
  ...over,
});

const board = (
  page: { todo?: unknown[]; done?: unknown[]; archived?: unknown[] },
  pagination: Record<string, number>,
) => ({
  data: {
    id: 'p1',
    columns: [
      { id: 'to-do', slug: 'to-do', name: 'To Do', isFinal: false, tasks: page.todo ?? [] },
      { id: 'done', slug: 'done', name: 'Done', isFinal: true, tasks: page.done ?? [] },
    ],
    archivedTasks: page.archived ?? [],
    plannedTasks: [],
  },
  pagination: { page: 1, pageSize: 100, relatedPage: 1, relatedTotalPages: 1, ...pagination },
});

/**
 * Answers as Kaneo 2.53 does, over two pages of a board, with a description too
 * long for the board and a second page of labels.
 */
const answers = (total = 4): Record<string, unknown> => ({
  '/api/workspace': [{ id: 'w1', name: 'Acme', slug: 'acme', description: null }],
  '/api/workspace/w1/members': [
    { id: 'me', name: 'Me', email: 'me@example.com', role: 'owner' },
    { id: 'bot', name: 'Claude', email: 'bot@example.com', role: 'member' },
  ],
  '/api/project?workspaceId=w1&includeArchived=true': [
    { id: 'p1', name: 'fuda', slug: 'fuda', description: '', archivedAt: null },
    { id: 'p2', name: 'old', slug: 'old', description: null, archivedAt: '2026-09-01T00:00:00.000Z' },
  ],
  '/api/task/tasks/p1?limit=100&page=1&sortBy=position': board(
    {
      todo: [
        kaneoTask('t1', 'to-do', {
          descriptionDeferred: true,
          userId: 'bot',
          labels: [{ id: 'l1', name: 'a', color: 'red' }],
        }),
      ],
      done: [kaneoTask('t2', 'done', { startDate: '2026-10-02T00:00:00.000Z' })],
    },
    { total, totalPages: 2, relatedTotalPages: 2 },
  ),
  '/api/task/tasks/p1?limit=100&page=1&sortBy=position&relatedPage=2': board(
    { todo: [kaneoTask('t1', 'to-do', { labels: [{ id: 'l2', name: 'b', color: 'red' }] })] },
    { total, totalPages: 2, relatedTotalPages: 2 },
  ),
  '/api/task/tasks/p1?limit=100&page=2&sortBy=position': board(
    { todo: [kaneoTask('t3', 'in-progress')], archived: [kaneoTask('t4', 'archived')] },
    { total, totalPages: 2 },
  ),
  '/api/task/tasks/p2?limit=100&page=1&sortBy=position': board({}, { total: 0, totalPages: 1 }),
  '/api/task/t1': kaneoTask('t1', 'to-do', { description: 'long, with /api/asset/abc123 in it' }),
  '/api/activity/t1': [
    {
      type: 'comment',
      userId: null,
      externalUserName: 'octocat',
      content: 'from outside',
      createdAt: '2026-10-05T00:00:00.000Z',
    },
    { type: 'comment', userId: 'me', content: 'mine', createdAt: '2026-10-04T00:00:00.000Z' },
    { type: 'comment', userId: 'bot', content: "the bot's", createdAt: '2026-10-03T00:00:00.000Z' },
    { type: 'created', userId: 'me', content: null, createdAt: '2026-10-01T00:00:00.000Z' },
  ],
  '/api/activity/t2': [
    { type: 'comment', userId: 'me', content: 'thanks', createdAt: '2026-10-09T00:00:00.000Z' },
    { type: 'status_changed', userId: 'bot', content: null, createdAt: '2026-10-08T00:00:00.000Z' },
  ],
  '/api/activity/t3': [],
  // Made in its state and only talked about since; a comment of spaces is none.
  '/api/activity/t4': [
    { type: 'comment', userId: 'bot', content: ' \n', createdAt: '2026-12-01T00:00:00.000Z' },
    { type: 'assignee_changed', userId: 'me', content: null, createdAt: '2026-12-02T00:00:00.000Z' },
  ],
});

describe.skipIf(!url)('fuda import kaneo', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  let folder: string;

  /** Runs the command in a folder of its own, against a Kaneo that gives these answers. */
  const importing = async (
    args: string[],
    { given = answers(), limitOnce = false }: { given?: Record<string, unknown>; limitOnce?: boolean } = {},
  ) => {
    let limited = !limitOnce;
    const kaneo: FakeServer = await listen((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.headers.authorization !== 'Bearer the-key') {
        response.writeHead(401).end('{}');
      } else if (!limited && request.url === '/api/activity/t2') {
        limited = true;
        response.writeHead(429, { 'retry-after': '1' }).end('{}');
      } else if (request.url !== undefined && request.url in given) {
        response.end(JSON.stringify(given[request.url]));
      } else {
        response.writeHead(404).end(`{"message":"no ${request.url}"}`);
      }
    });

    try {
      return await new Promise<{ out: string; err: string; code: number }>((resolve) => {
        const child = spawn('bun', [cliEntry, 'import', 'kaneo', ...args], {
          cwd: folder,
          env: {
            PATH: process.env['PATH'] ?? '',
            HOME: folder,
            FUDA_URL: fudaUrl,
            KANEO_URL: new URL(kaneo.url).origin,
            KANEO_API_KEY: 'the-key',
          },
        });
        let out = '';
        let err = '';
        child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
        child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
        child.stdin.end();
        child.on('close', (code) => resolve({ out, err, code: code ?? 0 }));
      });
    } finally {
      await kaneo.close();
    }
  };
  const nodes = async () =>
    ((await (await fetch(`${fudaUrl}/api/nodes`)).json()) as { nodes: Record<string, unknown>[] }).nodes;
  const backups = () => readdirSync(folder).filter((file) => file.startsWith('kaneo-'));
  const all = ['--workspace', 'w1', '--person-user', 'me'];

  beforeAll(async () => {
    database = createDatabase(url as string);
    const port = await freePort();
    fudaUrl = `http://127.0.0.1:${port}`;
    server = spawn('bun', ['run', serverEntry], {
      env: { ...process.env, FUDA_DATABASE_URL: url as string, FUDA_PORT: String(port) },
      stdio: 'ignore',
    });

    const deadline = Date.now() + 30_000;
    for (;;) {
      const healthy = await fetch(`${fudaUrl}/health`)
        .then((r) => r.ok)
        .catch(() => false);
      if (healthy) break;
      if (Date.now() > deadline) throw new Error('the server never became healthy');
      await new Promise((r) => setTimeout(r, 100));
    }
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGTERM');
    await database.close();
  });

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'fuda-import-'));
    await emptyDatabase(database);
    return () => rmSync(folder, { recursive: true, force: true });
  });

  it('reads every page, waits when Kaneo asks to, and brings it all over', async () => {
    const { out, err, code } = await importing([...all, '--done-column', 'archived'], { limitOnce: true });

    expect(err).toContain('Kaneo asks to wait 1 s');
    expect([code, out.split('\n')[0]]).toEqual([0, 'imported Acme: 2 projects, 4 tasks, 4 comments']);
    expect(out).toContain('1  To Do -> in progress, held by you');
    expect(out).toContain('1  archived -> done');
    expect(out).toContain('fuda: task t3');
    expect(out).toContain('2  labels');
    expect(out).toContain('1  assignees');
    expect(out).toContain('1  attachments');
    expect(out).toContain('1  start dates');

    const byText = new Map((await nodes()).map((node) => [node['text'], node]));
    expect(byText.get('task t1')).toMatchObject({
      note: 'long, with /api/asset/abc123 in it',
      markers: ['priority-3'],
    });
    // When it was moved to done, not when it was last talked about.
    expect(byText.get('task t2')).toMatchObject({
      taskState: 'done',
      finishedAt: '2026-10-08T00:00:00.000Z',
    });
    // One that never changed state was in it from the start.
    expect(byText.get('task t4')).toMatchObject({
      taskState: 'done',
      finishedAt: '2026-10-01T00:00:00.000Z',
    });
    expect(byText.get('old')).toMatchObject({ collapsed: true });
    const senders = await database.sql`select sender from items order by created_at`;
    expect(senders.map((row) => row['sender'])).toEqual([
      'kaneo:Claude',
      'person',
      'kaneo:octocat',
      'person',
    ]);
  }, 60_000);

  it('writes the backup for this user only, with everything Kaneo said', async () => {
    const { out } = await importing(all);

    const name = backups()[0];
    expect(out).toContain(`the backup is ${name}`);
    expect(statSync(join(folder, name ?? '')).mode & 0o777).toBe(0o600);
    const backup = readFileSync(join(folder, name ?? ''), 'utf8');
    expect(Object.keys((JSON.parse(backup) as { answers: object }).answers)).toHaveLength(12);
    expect(backup).not.toContain('the-key');
  }, 60_000);

  it('only counts on a dry run', async () => {
    const { out, code } = await importing([...all, '--dry-run']);

    expect(code).toBe(0);
    expect(out).toContain('Nothing was imported');
    // There is no backup to have them.
    expect(out).toContain('would not be carried over');
    expect(out).toContain('1  archived -> not started');
    expect(backups()).toEqual([]);
    expect(await nodes()).toEqual([]);
  }, 60_000);

  it('shows which workspaces and which people there are to choose from', async () => {
    const [workspace, person, mistyped] = await Promise.all([
      importing([]),
      importing(['--workspace', 'w1']),
      importing(['--workspace', 'w1', '--person-user', 'mee']),
    ]);

    expect([workspace.code, workspace.err]).toEqual([1, expect.stringContaining('w1  Acme')]);
    expect([person.code, person.err]).toEqual([1, expect.stringContaining('bot  Claude')]);
    expect([mistyped.code, mistyped.err]).toEqual([1, expect.stringContaining('has the id mee')]);
  }, 60_000);

  it('imports nothing when Kaneo gives fewer tasks than it counts, or something unknown', async () => {
    const [fewer, unknown] = await Promise.all([
      importing(all, { given: answers(5) }),
      importing(all, { given: { ...answers(), '/api/activity/t1': { message: 'changed' } } }),
    ]);

    expect([fewer.code, fewer.err]).toEqual([
      1,
      expect.stringContaining('counts 5 tasks in project p1 and gives 4'),
    ]);
    expect([unknown.code, unknown.err]).toEqual([1, expect.stringContaining('not what was expected')]);
    expect(await nodes()).toEqual([]);
  }, 60_000);

  it('says so before asking Kaneo anything when the workspace came over already', async () => {
    await importing(all);

    // Kaneo may be gone by then, which is no reason to say anything else.
    const again = await importing(all, { given: {} });
    expect([again.code, again.err]).toEqual([1, expect.stringContaining('imported only once')]);
  }, 60_000);
});

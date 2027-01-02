import { type ChildProcess, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const serverEntry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));
const TOKEN = 'a-token-of-the-tests-and-of-nothing-else';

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

type Task = { id: string; recipient: string | null; handState: string | null; handError: string | null };

describe.skipIf(!url)('fuda hand-runner, against a real server', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  let folder: string;
  let running: ChildProcess[];

  const asked = async (path: string, body?: unknown) => {
    const response = await fetch(`${fudaUrl}/api${path}`, {
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
    });
    return { status: response.status, body: (await response.json()) as Task & { reason?: string } };
  };
  const read = async (id: string) => (await asked(`/nodes/${id}`)).body;

  /** A runner that is connected, and what it has said. */
  const runner = async (...command: string[]) => {
    let said = '';
    const child = spawn('bun', [cliEntry, 'hand-runner'], {
      cwd: folder,
      env: {
        PATH: process.env['PATH'] ?? '',
        HOME: folder,
        OUT: join(folder, 'out'),
        FUDA_URL: fudaUrl,
        FUDA_TOKEN: TOKEN,
        FUDA_SENDER: 'the-runner',
        FUDA_SPAWN_COMMAND: JSON.stringify(command),
      },
    });
    child.stderr.on('data', (chunk: Buffer) => (said += chunk.toString()));
    running.push(child);
    await vi.waitFor(() => expect(said).toContain('waiting at'), { timeout: 20_000, interval: 50 });
    return { child, said: () => said };
  };
  const script = (name: string, body: string) => {
    const path = join(folder, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const until = (id: string, state: string) =>
    vi.waitFor(async () => expect((await read(id)).handState).toBe(state), { timeout: 20_000, interval: 50 });

  beforeAll(async () => {
    database = createDatabase(url as string);
    const port = await freePort();
    fudaUrl = `http://127.0.0.1:${port}`;
    server = spawn('bun', ['run', serverEntry], {
      env: {
        ...process.env,
        FUDA_DATABASE_URL: url as string,
        FUDA_PORT: String(port),
        FUDA_TOKEN: TOKEN,
      },
      stdio: 'ignore',
    });
    await vi.waitFor(async () => expect((await fetch(`${fudaUrl}/health`)).ok).toBe(true), {
      timeout: 30_000,
      interval: 100,
    });
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGKILL');
    await database.close();
  });

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'fuda-hand-'));
    running = [];
    await emptyDatabase(database);
    return async () => {
      await Promise.all(
        running.map(
          (child) =>
            new Promise((resolve) => {
              if (child.exitCode !== null) resolve(null);
              child.once('exit', resolve);
              child.kill('SIGTERM');
            }),
        ),
      );
      rmSync(folder, { recursive: true, force: true });
    };
  });

  it('runs the command once, with the task in its environment, whoever else is running', async () => {
    const project = (await asked('/nodes', { text: 'fuda', role: 'project' })).body;
    const title = '--help; touch "$HOME/hacked" $(touch hacked)';
    const task = (
      await asked('/nodes', { text: title, role: 'task', parentId: project.id, recipient: 'session:old' })
    ).body;
    const start = script(
      'start.sh',
      `printf '%s|' "$#" "$1" "$FUDA_TASK_ID" "$FUDA_TASK_TITLE" "$FUDA_TASK_PROJECT" "\${FUDA_SENDER-none}" >> "$OUT"`,
    );
    const both = await Promise.all([runner(start, 'a b'), runner(start, 'a b')]);

    expect((await asked(`/tasks/${task.id}/hand`, {})).status).toBe(200);
    await until(task.id, 'started');

    const ran = ['1', 'a b', task.id, title, 'fuda', 'none', ''].join('|');
    await vi.waitFor(() => expect(readFileSync(join(folder, 'out'), 'utf8')).toBe(ran));
    expect(existsSync(join(folder, 'hacked'))).toBe(false);
    expect(both.filter(({ said }) => said().includes(`started a session on ${task.id}`))).toHaveLength(1);
    expect((await read(task.id)).recipient).toBeNull();
    // A double click.
    expect((await asked(`/tasks/${task.id}/hand`, {})).body.reason).toBe('just_handed');

    const taken = await asked(`/tasks/${task.id}/take`, { sender: 'session:new' });
    expect([taken.status, taken.body.handState]).toEqual([200, null]);
  }, 60_000);

  it('says why no session was started, and gives the recipient back', async () => {
    const give = async (...command: string[]) => {
      const task = (await asked('/nodes', { text: 'a task', role: 'task', recipient: 'session:old' })).body;
      const { child } = await runner(...command);
      await asked(`/tasks/${task.id}/hand`, {});
      await until(task.id, 'failed');
      child.kill('SIGTERM');
      await new Promise((resolve) => child.once('exit', resolve));
      return read(task.id);
    };

    const missing = await give(join(folder, 'not-there'));
    expect(missing.recipient).toBe('session:old');
    expect(missing.handError).toContain('ENOENT');
    const failing = await give(script('fail.sh', 'sleep 0.2; exit 3'));
    expect(failing).toMatchObject({
      recipient: 'session:old',
      handError: expect.stringContaining('exited with 3') as unknown,
    });
  }, 60_000);

  it('hands nothing over while no runner is connected', async () => {
    const task = (await asked('/nodes', { text: 'a task', role: 'task' })).body;
    const refused = await asked(`/tasks/${task.id}/hand`, {});
    expect([refused.status, refused.body.reason]).toEqual([409, 'no_runner']);
    expect((await read(task.id)).handState).toBeNull();
  }, 60_000);

  it('leaves what it started running when it is stopped', async () => {
    const task = (await asked('/nodes', { text: 'a task', role: 'task' })).body;
    const { child } = await runner(script('slow.sh', 'sleep 1.5; echo over >> "$OUT"'));
    await asked(`/tasks/${task.id}/hand`, {});
    await until(task.id, 'started');

    child.kill('SIGTERM');
    const code = await new Promise((resolve) => child.once('exit', resolve));

    expect(code).toBe(0);
    await vi.waitFor(() => expect(readFileSync(join(folder, 'out'), 'utf8')).toBe('over\n'), {
      timeout: 10_000,
    });
  }, 60_000);
});

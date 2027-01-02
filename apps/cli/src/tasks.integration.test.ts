import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { Client, type ClientOptions } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const serverEntry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));
const hook = fileURLToPath(new URL('../../../examples/claude-code/pickup-hook.sh', import.meta.url));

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

type Ran = { out: string; err: string; code: number };

const run = (command: string, args: string[], env: Record<string, string>, input = '') =>
  new Promise<Ran>((resolve) => {
    const child = spawn(command, args, { env });
    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
    child.stdin.end(input);
    child.on('close', (code) => resolve({ out, err, code: code ?? 0 }));
  });

const idIn = (out: string) => /[0-9a-f]{8}-[0-9a-f-]{27}/.exec(out)?.[0] ?? '';

/**
 * A board's worth of work done through the command and through `fuda mcp`,
 * against a real server. This test process stands in for the agent: it starts
 * `fuda mcp` and it runs the commands, as Claude Code does.
 */
describe.skipIf(!url)('working on tasks as an agent', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  let home: string;
  const sessions: Client[] = [];

  /** What an agent's shell has, and nothing of what this test runs under. */
  const env = (extra: Record<string, string> = {}) => ({
    PATH: process.env['PATH'] ?? '',
    HOME: home,
    FUDA_URL: fudaUrl,
    ...extra,
  });
  const fuda = (args: string[], extra: Record<string, string> = {}, input = '') =>
    run('bun', [cliEntry, ...args], env(extra), input);
  const as =
    (sender: string) =>
    (args: string[], input = '') =>
      fuda(args, { FUDA_SENDER: sender }, input);
  const senders = () => join(home, '.local', 'state', 'fuda', 'senders');

  const startMcp = async (extra: Record<string, string>, options: ClientOptions = {}) => {
    const client = new Client({ name: 'agent', version: '0.0.0' }, options);
    await client.connect(
      new StdioClientTransport({
        command: 'bun',
        args: [cliEntry, 'mcp'],
        env: env(extra),
        stderr: 'ignore',
      }),
    );
    sessions.push(client);

    return async <T = Record<string, unknown>>(name: string, args: Record<string, unknown>) => {
      const result = (await client.callTool({ name, arguments: args })) as {
        isError?: boolean;
        content: { text: string }[];
      };
      const text = result.content[0]?.text ?? '';
      return {
        isError: result.isError === true,
        text,
        value: (result.isError ? null : JSON.parse(text)) as T,
      };
    };
  };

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
    home = mkdtempSync(join(tmpdir(), 'fuda-home-'));
    await emptyDatabase(database);
  });

  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((client) => client.close()));
    rmSync(home, { recursive: true, force: true });
  });

  it('files, takes, advances and finishes a task from the command line', async () => {
    const me = as('session:a');

    const project = idIn((await me(['project', 'add', 'fuda'])).out);
    const added = await me(
      ['task', 'add', 'draw the tree', '--under', project, '--priority', '2', '--due', '2027-01-08'].concat([
        '--planned',
        '2027-01-04 09:30',
        '--note',
        '-',
      ]),
      'as the mock has it\nkeys included',
    );
    expect(added.err).toBe('');
    expect(added.out).toContain('P2 draw the tree');
    const task = idIn(added.out);
    const odd = await me(['task', 'add', 'x', '--under', project, '--planned', '2027-01-04 09:30 junk']);
    expect([odd.code, odd.err]).toEqual([1, expect.stringContaining('plannedTime')]);

    expect((await me(['task', 'take', task])).out).toContain('held by session:a');
    expect((await me(['activity', 'reading eda', '--task', task])).out).toContain(`on ${task}`);
    expect((await me(['next', 'draw one node'])).out).toContain(`next step left on ${task}`);

    const list = (await me(['task', 'list', '--under', project])).out;
    expect(list).toContain(`[>] ${task}`);
    expect(list).toContain('due 2027-01-08 · planned 2027-01-04 09:30 · in fuda');
    expect(list).toContain('next: draw one node');

    const shown = (await me(['task', 'show', task])).out;
    expect(shown).toContain('under fuda');
    expect(shown).toContain('  as the mock has it\n  keys included');
    expect(shown).toContain('next: draw one node · session:a');

    expect((await me(['task', 'finish', task])).out).toContain('done by session:a');
    expect((await me(['task', 'list'])).out).toBe('no tasks here\n');
    expect((await me(['task', 'list', '--state', 'done', '--json'])).out).toContain(task);
    expect((await me(['node', 'show'])).out).toMatch(/\[#\] fuda\n.*  \[x\] P2 draw the tree/);
  }, 60_000);

  it('says why it was refused, and leaves with a failure', async () => {
    const me = as('session:a');
    const project = idIn((await me(['project', 'add', 'fuda'])).out);
    const task = idIn((await me(['task', 'add', 'x', '--under', project])).out);
    await as('session:b')(['task', 'take', task]);

    const refusals = await Promise.all([
      me(['task', 'take', task]),
      me(['task', 'finish', task]),
      me(['activity', 'x', '--task', task]),
      me(['next', 'x']),
      me(['node', 'add', 'an idea']),
      me(['task', 'add', 'x', '--under', project, '--due', 'soon']),
      me(['task', 'add', 'x', 'y', '--under', project]),
      me(['task', 'burn', task]),
      me(['task']),
    ]);

    expect(refusals.map((refusal) => [refusal.code, refusal.out])).toEqual(refusals.map(() => [1, '']));
    expect(refusals.map((refusal) => refusal.err).join('\n')).toMatch(
      /not in a state.*\n+.*somebody else holds.*\n+.*take the task first.*\n+.*you hold no task/,
    );
  }, 60_000);

  it('asks which task the next step is for when it holds several', async () => {
    const me = as('session:a');
    const project = idIn((await me(['project', 'add', 'fuda'])).out);
    const [one, two] = [
      idIn((await me(['task', 'add', 'one', '--under', project])).out),
      idIn((await me(['task', 'add', 'two', '--under', project])).out),
    ];
    await Promise.all([me(['task', 'take', one]), me(['task', 'take', two])]);

    const asked = await me(['next', 'go on']);
    expect(asked.code).toBe(1);
    expect(asked.err).toContain('You hold 2');
    expect(asked.err).toContain(two);
    expect((await me(['next', `${'🍣'.repeat(150)}`, '--task', two])).code).toBe(0);
  }, 60_000);

  it('writes an item on a task by naming it beside the file', async () => {
    const me = as('session:a');
    const project = idIn((await me(['project', 'add', 'fuda'])).out);
    const task = idIn((await me(['task', 'add', 'one', '--under', project])).out);
    await me(['task', 'take', task]);
    const file = join(mkdtempSync(join(tmpdir(), 'fuda-write-')), 'item.json');
    writeFileSync(
      file,
      JSON.stringify({ summary: 'drew it', sections: [{ kind: 'report', body: { text: 'done' } }] }),
    );

    expect((await me(['write', file, '--task', task])).code).toBe(0);
    expect((await me(['task', 'show', task])).out).toContain('drew it');
  }, 60_000);

  it('does the same through fuda mcp', async () => {
    const call = await startMcp({ FUDA_SENDER: 'session:m' });

    const { value: project } = await call<{ id: string }>('fuda_node_add', { role: 'project', text: 'fuda' });
    const { value: task } = await call<{ id: string }>('fuda_node_add', {
      role: 'task',
      parentId: project.id,
      text: 'draw the tree',
      priority: 1,
    });
    await call('fuda_node_edit', { id: task.id, note: 'as the mock has it' });
    // Neither may look as if it had done what was asked.
    expect((await call('fuda_node_edit', { id: task.id })).isError).toBe(true);
    expect((await call('fuda_task_list', { states: [] })).isError).toBe(true);
    expect((await call('fuda_task_take', { id: task.id })).value).toMatchObject({ heldBy: 'session:m' });
    expect((await call('fuda_activity', { text: 'reading', taskNodeId: task.id })).value).toMatchObject({
      taskNodeId: task.id,
    });
    await call('fuda_next', { text: 'draw one node' });
    await call('fuda_write', {
      summary: 'drawn',
      taskNodeId: task.id,
      sections: [{ kind: 'report', body: { text: 'it is there' } }],
    });

    const { value: listed } = await call<{ tasks: unknown[] }>('fuda_task_list', { mine: true });
    expect(listed.tasks).toMatchObject([
      { id: task.id, project: { text: 'fuda' }, nextStep: { text: 'draw one node' } },
    ]);
    const { value: shown } = await call<{ items: { summary: string }[] }>('fuda_node_show', { id: task.id });
    expect(shown).toMatchObject({ note: 'as the mock has it' });
    expect(shown.items.map((item) => item.summary)).toEqual(['next: draw one node', 'drawn']);
    expect((await call<{ below: unknown[] }>('fuda_node_show', { id: project.id })).value.below).toHaveLength(
      1,
    );

    expect((await call('fuda_task_finish', { id: task.id })).value).toMatchObject({ taskState: 'done' });
    const again = await call('fuda_task_release', { id: task.id });
    expect([again.isError, again.text]).toEqual([true, expect.stringContaining('not in a state')]);
  }, 60_000);

  it("suggests what is the person's to decide, and reads back what came of it", async () => {
    const me = as('session:a');
    const decide = (id: string, verb: string, body: unknown = {}) =>
      fetch(`${fudaUrl}/api/suggestions/${id}/${verb}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const project = idIn((await me(['project', 'add', 'fuda'])).out);
    const other = idIn((await me(['project', 'add', 'seien'])).out);

    const added = await me(['suggest', 'add', 'an idea', '--under', project, '--note', '-'], 'why\n');
    const moved = await me(['suggest', 'move', other, '--under', project, '--first']);
    const call = await startMcp({ FUDA_SENDER: 'session:a' });
    const merged = await call<{ id: string }>('fuda_suggest', {
      kind: 'merge',
      nodeId: other,
      otherNodeId: project,
    });
    expect([added.out, moved.out]).toEqual([
      expect.stringContaining('add “an idea” under “fuda”'),
      expect.stringContaining('move “seien” under “fuda”'),
    ]);
    expect((await me(['suggest', 'delete', other])).err).toContain('3 of your suggestions wait');

    await decide(idIn(added.out), 'adopt', { text: 'a better idea' });
    await decide(idIn(moved.out), 'reject');

    const said = (await me(['suggestions'])).out;
    expect(said).toMatch(
      /merge “seien” into “fuda”\n +waiting.*\n.*move.*\n +rejected\n.*add.*\n +adopted, in other words, as/,
    );
    expect((await me(['node', 'show'])).out).toContain('a better idea');
    expect((await me(['suggestions', '--state', 'waiting', '--json'])).out).toContain(merged.value.id);
    const read = await call<{ suggestions: { state: string }[] }>('fuda_suggestions', {
      states: ['rejected', 'adopted_rewritten'],
    });
    expect(read.value.suggestions.map(({ state }) => state)).toEqual(['rejected', 'adopted_rewritten']);
    expect((await as('session:b')(['suggestions'])).out).toContain('no suggestions');
  }, 60_000);

  it.each(['legacy', 'auto'] as const)(
    'hands an answer to the session that asked, through the channel (%s protocol)',
    async (mode) => {
      const pushed: { params?: { content: string; meta: Record<string, string> } }[] = [];
      await startMcp({ FUDA_SENDER: 'session:a' }, { versionNegotiation: { mode } });
      const client = sessions.at(-1);
      if (client === undefined) throw new Error('there is no session');
      client.fallbackNotificationHandler = async (notification) => {
        if (notification.method === 'notifications/claude/channel') pushed.push(notification as never);
      };
      // An agent's first request, which is when a server of the 2026 protocol begins.
      await client.listTools();
      expect(client.getServerCapabilities()?.experimental).toHaveProperty('claude/channel');
      expect(client.getInstructions()).toContain('fuda channel');

      const post = async (path: string, body: unknown) =>
        (await (
          await fetch(`${fudaUrl}/api${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
          })
        ).json()) as { id: string; sections: { id: string }[] };
      // Asked and answered until one arrives: when the session began to listen is not said anywhere.
      await expect
        .poll(
          async () => {
            const item = await post('/items', {
              sender: 'session:a',
              summary: 'the port',
              sections: [
                { kind: 'question', replyForm: 'free_text', recipient: null, body: { text: 'which?' } },
              ],
            });
            await post(`/sections/${item.sections[0]?.id}/reply`, { reply: { text: 'port 8787' } });
            return pushed.length;
          },
          { timeout: 20_000, interval: 300 },
        )
        .toBeGreaterThan(0);
      expect(pushed[0]?.params?.content).toContain('port 8787');
      expect(pushed[0]?.params?.meta).toMatchObject({ kind: 'answer' });
    },
    60_000,
  );

  it('does not guess what a suggestion leaves out', async () => {
    const me = as('session:a');
    const id = '019ff5f5-a041-7cae-b500-fd404389868b';

    const refusals = await Promise.all([
      me(['suggest', 'move', id]),
      me(['suggest', 'move', id, '--under', id, '--top']),
      me(['suggest', 'merge', id]),
      me(['suggest', 'edit', id]),
      me(['suggest', 'add', 'two', 'words']),
      me(['suggest', 'rename', id]),
      me(['suggest']),
    ]);

    expect(refusals.map(({ code, out }) => [code, out])).toEqual(refusals.map(() => [1, '']));
    expect(refusals[0]?.err).toContain('where to?');
  }, 60_000);

  describe('without FUDA_SENDER', () => {
    const hooked = (session: string, extra: Record<string, string> = {}) => {
      // The hook runs `fuda` from PATH.
      const bin = join(home, 'fuda');
      writeFileSync(bin, `#!/bin/sh\nexec bun "${cliEntry}" "$@"\n`, { mode: 0o755 });

      return run(
        '/bin/sh',
        [hook],
        { ...env(extra), PATH: `${home}:${process.env['PATH'] ?? ''}` },
        JSON.stringify({ hook_event_name: 'UserPromptSubmit', session_id: session }),
      );
    };
    const request = () =>
      as('person')(
        ['write'],
        JSON.stringify({
          summary: 'please',
          sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy the fixtures' } }],
        }),
      );

    it('has the tools, the commands and the hook of one agent write as one sender, after a clear too', async () => {
      const call = await startMcp({ CLAUDE_CODE_SESSION_ID: 'first' });
      const { value: project } = await call<{ id: string; addedBy: string }>('fuda_node_add', {
        role: 'project',
        text: 'fuda',
      });
      expect(project.addedBy).toBe('session:first');

      const task = idIn((await fuda(['task', 'add', 'x', '--under', project.id])).out);
      // Through a shell, as an agent's commands are.
      const taken = await run('/bin/sh', ['-c', `bun "${cliEntry}" task take ${task}; true`], env());
      expect(taken.out).toContain('held by session:first');
      expect((await call('fuda_task_finish', { id: task })).isError).toBe(false);

      // What a clear does: the hook is told a new id, and fuda mcp is not.
      await request();
      const { out } = await hooked('second');
      expect(out).toContain('fuda, for session:first:');
      expect(out).toContain('The requests held by you');
      expect(out).not.toContain('The person wrote to you');
      expect(out).toContain('tidy the fixtures');
      const section = /\[([0-9a-f-]{36})\]/.exec(out)?.[1] ?? '';
      expect((await call('fuda_finish', { sectionId: section })).isError).toBe(false);
    }, 60_000);

    it('has the hook hand over what the person wrote, every turn until it is answered', async () => {
      const call = await startMcp({ CLAUDE_CODE_SESSION_ID: 'first' });
      const { value: node } = await call<{ id: string }>('fuda_node_add', { role: 'project', text: 'fuda' });
      const sent = await fetch(`${fudaUrl}/api/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nodeId: node.id, recipient: 'session:first', text: 'is it\nstill true?' }),
      });
      expect(sent.status).toBe(201);

      const { out } = await hooked('first');
      expect(out).toContain('fuda, for session:first:');
      expect(out).toContain('The person wrote to you');
      expect(out).not.toContain('The requests held by you');
      expect(out).toContain('    still true?');
      expect((await hooked('first')).out).toBe(out);

      const section = /\[([0-9a-f-]{36})\]/.exec(out)?.[1] ?? '';
      // As the hook says to, from the agent's shell.
      const replied = await fuda(['reply', section], {}, '{"text": "yes"}');
      expect(replied.err).toBe('');
      expect((await hooked('first')).out).toBe('');
    }, 60_000);

    it('has the hook take as the session it is told when there is no fuda mcp', async () => {
      await request();

      expect((await hooked('only')).out).toContain('FUDA_SENDER=session:only.');
      expect((await hooked('only')).out).toBe('');
    }, 60_000);

    it('refuses to guess, naming what is missing', async () => {
      for (const command of [['list'], ['mcp'], ['pickup', '--session', '']]) {
        const { code, err, out } = await fuda(command);
        expect([code, out]).toEqual([1, '']);
        expect(err).toContain('FUDA_SENDER');
      }
    }, 60_000);

    it('announces nothing when FUDA_SENDER is set, and takes back what it announced', async () => {
      await startMcp({ FUDA_SENDER: 'session:set', CLAUDE_CODE_SESSION_ID: 'first' });
      expect(existsSync(senders())).toBe(false);

      await startMcp({ CLAUDE_CODE_SESSION_ID: 'first' });
      expect(readdirSync(senders())).toHaveLength(1);
      await sessions.pop()?.close();

      const deadline = Date.now() + 5000;
      while (readdirSync(senders()).length > 0 && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(readdirSync(senders())).toEqual([]);
    }, 60_000);
  });
});

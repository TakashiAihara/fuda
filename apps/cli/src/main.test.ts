import { spawn, spawnSync } from 'node:child_process';
import { closeSync, openSync } from 'node:fs';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseCommand, run } from './main.ts';
import { createReporter } from './report.ts';

const mcp = (...args: string[]) => {
  const result = spawnSync('bun', [fileURLToPath(new URL('./main.ts', import.meta.url)), 'mcp', ...args], {
    env: {
      FUDA_SENDER: 'session:01K6Ss',
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? '',
    },
    input: '',
    encoding: 'utf8',
    timeout: 15_000,
  });

  return { code: result.status, out: result.stdout, err: result.stderr };
};

const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));

const cleanEnv = (extra: Record<string, string>) => ({
  PATH: process.env['PATH'] ?? '',
  HOME: process.env['HOME'] ?? '',
  ...extra,
});

describe('fuda as a process', () => {
  it.each([
    ['a missing sender', ['list'], { FUDA_URL: 'http://127.0.0.1:1' }, 'FUDA_SENDER'],
    ['an unknown command', ['bogus'], { FUDA_SENDER: 'session:me' }, 'no such command: bogus'],
    ['an unknown flag', ['list', '--bogus'], { FUDA_SENDER: 'session:me' }, '--bogus'],
  ])(
    'exits 1 saying so on stderr, with nothing on stdout, for %s',
    (_name, args, env, said) => {
      const result = spawnSync('bun', [cliEntry, ...args], {
        env: cleanEnv(env),
        input: '',
        encoding: 'utf8',
        timeout: 15_000,
      });

      expect(result.status).toBe(1);
      expect(result.stderr).toContain(said);
      expect(result.stdout).toBe('');
    },
    30_000,
  );

  describe.each([
    [
      'list',
      ['list', '--json'],
      JSON.stringify({
        items: Array.from({ length: 4000 }, (_, at) => ({ id: `item-${at}`, summary: 'x'.repeat(1000) })),
      }),
    ],
    ['show', ['show', 'abc', '--json'], JSON.stringify({ id: 'abc', summary: 'x'.repeat(4_000_000) })],
  ])('fuda %s answering far more than a pipe holds', (_name, args, big) => {
    it('delivers the whole answer to a reader that starts late, and exits 0', async () => {
      const stub = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(big);
      });

      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

      const address = stub.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const child = spawn('bun', [cliEntry, ...args], {
        env: cleanEnv({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: 'session:me' }),
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);

      child.stdout.pause();

      try {
        await new Promise((resolve) => setTimeout(resolve, 500));
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.stdout.resume();

        const code = await exited;
        const out = Buffer.concat(chunks).toString();

        expect(big.length).toBeGreaterThan(3_900_000);
        // --json pretty-prints, so the answer is longer than what the server sent.
        expect(out.length).toBeGreaterThan(big.length);
        expect(() => JSON.parse(out)).not.toThrow();
        expect(code).toBe(0);
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
        stub.close();
      }
    }, 60_000);

    // /dev/full is how Linux offers a write that always fails.
    it.skipIf(process.platform !== 'linux')(
      'reports a stdout that cannot be written and exits 1',
      async () => {
        const stub = createServer((_request, response) => {
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end(big);
        });

        await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

        const address = stub.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        const full = openSync('/dev/full', 'w');
        const child = spawn('bun', [cliEntry, ...args], {
          env: cleanEnv({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: 'session:me' }),
          stdio: ['ignore', full, 'pipe'],
        });
        const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
        const errors: Buffer[] = [];
        const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);

        child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));

        try {
          const code = await exited;

          expect(Buffer.concat(errors).toString()).toContain('ENOSPC');
          expect(code).toBe(1);
        } finally {
          clearTimeout(timer);
          child.kill('SIGKILL');
          closeSync(full);
          stub.close();
        }
      },
      60_000,
    );

    it('ends quietly with 0 when the reader leaves early', async () => {
      const stub = createServer((_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(big);
      });

      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

      const address = stub.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const child = spawn('bun', [cliEntry, ...args], {
        env: cleanEnv({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: 'session:me' }),
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
      const errors: Buffer[] = [];
      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);

      child.stderr.on('data', (chunk: Buffer) => errors.push(chunk));
      // Read one chunk and hang up, as `| head` does.
      child.stdout.once('data', () => child.stdout.destroy());

      try {
        const code = await exited;

        expect(Buffer.concat(errors).toString()).toBe('');
        expect(code).toBe(0);
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
        stub.close();
      }
    }, 60_000);
  });
});

describe('flags per subcommand', () => {
  it('lets list take every flag its usage lists', () => {
    const { values } = parseCommand('list', [
      '--state',
      'all',
      '--closed',
      '--attribution',
      'a=b',
      '--recipient',
      'person',
      '--limit',
      '3',
      '--json',
    ]);

    expect(values).toEqual({
      state: 'all',
      closed: true,
      attribution: ['a=b'],
      recipient: ['person'],
      limit: '3',
      json: true,
    });
  });

  it('lets show take its id and --json', () => {
    const { values, positionals } = parseCommand('show', ['01ABC', '--json']);

    expect(positionals).toEqual(['01ABC']);
    expect(values.json).toBe(true);
  });

  it('lets write take a file and --json', () => {
    const { values, positionals } = parseCommand('write', ['item.json', '--json']);

    expect(positionals).toEqual(['item.json']);
    expect(values.json).toBe(true);
  });

  it('lets activity take its text and --section', () => {
    const { values, positionals } = parseCommand('activity', ['half way through', '--section', '01ABC']);

    expect(positionals).toEqual(['half way through']);
    expect(values).toEqual({ section: '01ABC' });
  });

  it('refuses a list flag on activity', () => {
    expect(() => parseCommand('activity', ['half way through', '--state', 'all'])).toThrow(/--state/);
  });

  it('refuses --section on write, show and list', () => {
    expect(() => parseCommand('write', ['--section', '01ABC'])).toThrow(/--section/);
    expect(() => parseCommand('show', ['01ABC', '--section', '01ABC'])).toThrow(/--section/);
    expect(() => parseCommand('list', ['--section', '01ABC'])).toThrow(/--section/);
  });

  it('refuses a flag nobody has on activity', () => {
    expect(() => parseCommand('activity', ['half way through', '--bogus'])).toThrow(/--bogus/);
  });

  it('names activity in its usage', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);
    expect(said.join('\n')).toContain('fuda activity <text> [--section <id>]');
  });

  it('refuses an activity flag before it needs any configuration', async () => {
    vi.stubEnv('FUDA_SENDER', '');
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    await expect(run(['activity', 'half way through', '--state', 'all'], report)).rejects.toThrow(/--state/);
    expect(said).toEqual([]);
  });

  it('lets reply take a section id, a file or -, and --json', () => {
    const viaFile = parseCommand('reply', ['01ABC', '--file', 'reply.json', '--json']);

    expect(viaFile.positionals).toEqual(['01ABC']);
    expect(viaFile.values).toEqual({ file: 'reply.json', json: true });

    const viaStdin = parseCommand('reply', ['01ABC', '-']);

    expect(viaStdin.positionals).toEqual(['01ABC', '-']);
  });

  it.each([
    ['defer', '01ABC'],
    ['resume', '01DEF'],
    ['withdraw', '01GHI'],
  ])('lets %s take its id and --json', (command, id) => {
    const { values, positionals } = parseCommand(command, [id, '--json']);

    expect(positionals).toEqual([id]);
    expect(values).toEqual({ json: true });
  });

  it('refuses a flag that belongs to another subcommand on the answering commands', () => {
    expect(() => parseCommand('defer', ['01ABC', '--file', 'r.json'])).toThrow(/--file/);
    expect(() => parseCommand('resume', ['01ABC', '--section', '01ABC'])).toThrow(/--section/);
    expect(() => parseCommand('withdraw', ['01ABC', '--state', 'all'])).toThrow(/--state/);
    expect(() => parseCommand('reply', ['01ABC', '--recipient', 'person'])).toThrow(/--recipient/);
    expect(() => parseCommand('reply', ['01ABC', '--bogus'])).toThrow(/--bogus/);
    expect(() => parseCommand('list', ['--file', 'r.json'])).toThrow(/--file/);
    expect(() => parseCommand('write', ['--file', 'r.json'])).toThrow(/--file/);
  });

  it('names reply, defer, resume and withdraw in its usage', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);

    for (const line of [
      'fuda reply <section-id>',
      'fuda defer <section-id>',
      'fuda resume <section-id>',
      'fuda withdraw <item-id>',
    ]) {
      expect(said.join('\n')).toContain(line);
    }
  });

  it('prints the usage line of each answering command exactly', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);

    const lines = said.join('\n').split('\n');

    for (const line of [
      '  fuda reply <section-id> [--file <f>]   answer a section addressed to you',
      '  fuda defer <section-id>                postpone a section addressed to you',
      '  fuda resume <section-id>               bring a postponed section back',
      '  fuda withdraw <item-id>                close an item you raised',
    ]) {
      expect(lines).toContain(line);
    }
  });

  it('refuses --file on resume and withdraw as it does on defer', () => {
    expect(() => parseCommand('resume', ['01ABC', '--file', 'r.json'])).toThrow(/--file/);
    expect(() => parseCommand('withdraw', ['01ABC', '--file', 'r.json'])).toThrow(/--file/);
  });

  it('refuses an answering flag before it needs any configuration', async () => {
    vi.stubEnv('FUDA_SENDER', '');
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    await expect(run(['defer', '01ABC', '--file', 'r.json'], report)).rejects.toThrow(/--file/);
    expect(said).toEqual([]);
  });

  it('names mcp in its usage', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);
    expect(said.join('\n')).toContain('fuda mcp ');
  });

  describe('fuda mcp as a process', () => {
    it.skipIf(process.platform !== 'linux')(
      'keeps exit 1 for a stdout that failed during the session',
      async () => {
        const full = openSync('/dev/full', 'w');
        const child = spawn('bun', [cliEntry, 'mcp'], {
          env: cleanEnv({ FUDA_URL: 'http://127.0.0.1:1', FUDA_SENDER: 'session:me' }),
          stdio: ['pipe', full, 'pipe'],
        });
        const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
        const errors: Buffer[] = [];
        const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);

        child.stderr?.on('data', (chunk: Buffer) => errors.push(chunk));

        try {
          child.stdin?.write(
            `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } } })}\n`,
          );
          // Long enough for the answer to be written and fail before the session ends.
          await new Promise((resolve) => setTimeout(resolve, 1000));
          child.stdin?.end();

          const code = await exited;

          expect(Buffer.concat(errors).toString()).toContain('ENOSPC');
          expect(code).toBe(1);
        } finally {
          clearTimeout(timer);
          child.kill('SIGKILL');
          closeSync(full);
        }
      },
      30_000,
    );

    it('refuses an argument with exit 1, saying so on stderr and leaving stdout empty', () => {
      const refused = mcp('extra');

      expect(refused.code).toBe(1);
      expect(refused.err).toContain('fuda mcp takes no arguments');
      expect(refused.out).toBe('');
    });

    it('refuses --json, which mcp does not have, with exit 1 and an empty stdout', () => {
      const refused = mcp('--json');

      expect(refused.code).toBe(1);
      expect(refused.err).toContain('--json');
      expect(refused.out).toBe('');
    });
  });

  it('refuses an --attribution key with a colon instead of sending a different filter', async () => {
    vi.stubEnv('FUDA_SENDER', 'session:me');
    vi.stubEnv('FUDA_URL', 'http://fuda.test');

    const fetchMock = vi.fn(async () => new Response('{"items":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    const report = createReporter(
      () => {},
      () => {},
    );

    try {
      await expect(run(['list', '--attribution', 'a:b=c'], report)).rejects.toThrow(/a:b/);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('refuses a list flag on show', () => {
    expect(() => parseCommand('show', ['01ABC', '--state', 'all'])).toThrow(/--state/);
  });

  it('refuses a list flag on write', () => {
    expect(() => parseCommand('write', ['--recipient', 'person'])).toThrow(/--recipient/);
  });

  it('refuses a flag nobody has', () => {
    expect(() => parseCommand('list', ['--bogus'])).toThrow(/--bogus/);
  });

  it('still refuses an unknown subcommand', () => {
    expect(() => parseCommand('bogus', [])).toThrow(/no such command: bogus/);
  });

  it('refuses before it needs any configuration', async () => {
    // Pinned empty rather than left to the shell: with a sender exported, a
    // refusal that came after reading the configuration would look the same.
    vi.stubEnv('FUDA_SENDER', '');
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    await expect(run(['show', '01ABC', '--state', 'all'], report)).rejects.toThrow(/--state/);
    expect(said).toEqual([]);
  });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

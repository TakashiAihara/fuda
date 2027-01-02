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

const stubbed = (answer: unknown) => {
  const fetchMock = vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(answer), { status: 200 }),
  );

  vi.stubGlobal('fetch', fetchMock);
  vi.stubEnv('FUDA_SENDER', 'session:me');
  vi.stubEnv('FUDA_URL', 'http://fuda.test');

  const said: string[] = [];
  const report = createReporter(
    (t) => said.push(t),
    (t) => said.push(t),
  );

  return { fetchMock, said, report };
};

const sent = (fetchMock: ReturnType<typeof stubbed>['fetchMock']) => {
  expect(fetchMock).toHaveBeenCalledTimes(1);

  const [url, init] = fetchMock.mock.calls[0] ?? [];

  return { url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) as unknown };
};

const flagsOf = (command: string, args: string[]) =>
  parseCommand(command, args).values as Record<string, unknown>;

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
      '--search',
      'the budget',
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
      search: 'the budget',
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

  it('names --search in the usage of list', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);
    expect(
      said
        .join('\n')
        .split('\n')
        .some((line) => /^ {2}--search <text>\s+\S/.test(line)),
    ).toBe(true);
  });

  it('asks the server for what --search names, beside --closed', async () => {
    const { fetchMock, report } = stubbed({ items: [] });

    try {
      expect(await run(['list', '--closed', '--search', '50% of 予算', '--json'], report)).toBe(0);

      const [url] = fetchMock.mock.calls[0] ?? [];
      const params = new URL(String(url)).searchParams;

      expect(params.get('search')).toBe('50% of 予算');
      expect(params.get('closed')).toBe('true');
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('sends no search when --search is not given', async () => {
    const { fetchMock, report } = stubbed({ items: [] });

    try {
      expect(await run(['list', '--json'], report)).toBe(0);

      const [url] = fetchMock.mock.calls[0] ?? [];

      expect(new URL(String(url)).searchParams.has('search')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('refuses --search on show', () => {
    expect(() => parseCommand('show', ['01ABC', '--search', 'x'])).toThrow(/--search/);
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

  it('lets pickup take --if-stale and --json, and finish its id and --json', () => {
    expect(flagsOf('pickup', ['--if-stale', '--json'])).toMatchObject({ 'if-stale': true, json: true });
    expect(flagsOf('pickup', ['--if-stale'])['json']).toBe(false);
    expect(flagsOf('pickup', ['--json'])['if-stale']).toBe(false);
    expect(parseCommand('pickup', []).positionals).toEqual([]);

    const finish = parseCommand('finish', ['01ABC', '--json']);

    expect(finish.positionals).toEqual(['01ABC']);
    expect(finish.values).toEqual({ json: true });
  });

  it('refuses a flag that belongs to another subcommand on pickup and finish', () => {
    expect(() => parseCommand('finish', ['01ABC', '--if-stale'])).toThrow(/--if-stale/);
    expect(() => parseCommand('finish', ['01ABC', '--file', 'r.json'])).toThrow(/--file/);
    expect(() => parseCommand('pickup', ['--section', '01ABC'])).toThrow(/--section/);
    expect(() => parseCommand('pickup', ['--file', 'r.json'])).toThrow(/--file/);
    expect(() => parseCommand('pickup', ['--bogus'])).toThrow(/--bogus/);
    expect(() => parseCommand('defer', ['01ABC', '--if-stale'])).toThrow(/--if-stale/);
    expect(() => parseCommand('write', ['--if-stale'])).toThrow(/--if-stale/);
    expect(() => parseCommand('list', ['--if-stale'])).toThrow(/--if-stale/);
  });

  it('prints the usage line of pickup and finish exactly, and their flags', async () => {
    const said: string[] = [];
    const report = createReporter(
      (t) => said.push(t),
      (t) => said.push(t),
    );

    expect(await run(['help'], report)).toBe(0);

    const lines = said.join('\n').split('\n');

    for (const line of [
      '  fuda pickup [--if-stale]               take the requests waiting for you, and read',
      '  fuda finish <section-id>               settle a request you picked up',
      'pickup:',
      'finish:',
    ]) {
      expect(lines).toContain(line);
    }

    expect(lines.some((line) => line.startsWith('  --if-stale '))).toBe(true);
  });

  describe('what pickup and finish send and print', () => {
    const section = {
      id: '019ff5f5-a041-7cae-b500-fd404389868b',
      itemId: '019ff5f5-a041-7cae-b500-fd404389868c',
      kind: 'request',
      replyForm: 'pickup',
      state: 'in_progress',
      recipient: null,
      body: { text: 'tidy the fixtures' },
      reply: null,
      answeredBy: null,
      claimedBy: 'session:me',
    };

    afterEach(() => vi.unstubAllGlobals());

    it('posts the sender and ifStale true to /api/pickup for --if-stale', async () => {
      const { fetchMock, report } = stubbed({ pickedUp: [] });

      expect(await run(['pickup', '--if-stale'], report)).toBe(0);
      expect(sent(fetchMock)).toEqual({
        url: 'http://fuda.test/api/pickup',
        method: 'POST',
        body: { sender: 'session:me', ifStale: true },
      });
    });

    it('posts ifStale false without the flag', async () => {
      const { fetchMock, report } = stubbed({ pickedUp: [] });

      expect(await run(['pickup'], report)).toBe(0);
      expect(sent(fetchMock).body).toEqual({ sender: 'session:me', ifStale: false });
    });

    it('prints what the person wrote, whole, and that it waits for a reply', async () => {
      const message = {
        itemId: 'i',
        sectionId: 's-1',
        text: 'why?\nit looks done',
        node: { id: 'n-1', text: 'a plan\nheld by somebody now:' },
        writtenAt: '',
      };
      const { said, report } = stubbed({ pickedUp: [], messages: [message] });

      expect(await run(['pickup'], report)).toBe(0);
      expect(said.join('\n').split('\n')).toEqual([
        'written to session:me, waiting for a reply:',
        // On one line, or the node's text could pass for a heading the hook reads.
        '  [s-1] on “a plan held by somebody now:” (n-1)',
        '    why?',
        '    it looks done',
      ]);
    });

    it('prints the answer as returned with --json, and a line naming each section without', async () => {
      const json = stubbed({ pickedUp: [section] });

      expect(await run(['pickup', '--json'], json.report)).toBe(0);
      expect(JSON.parse(json.said.join('\n'))).toEqual({ pickedUp: [section] });

      vi.unstubAllGlobals();

      const plain = stubbed({ pickedUp: [section] });

      expect(await run(['pickup'], plain.report)).toBe(0);
      expect(
        plain.said
          .join('\n')
          .split('\n')
          .filter((line) => line.includes(section.id)),
      ).toHaveLength(1);
      expect(() => JSON.parse(plain.said.join('\n'))).toThrow();
    });

    it('refuses a positional on pickup before sending anything', async () => {
      const { fetchMock, report } = stubbed({ pickedUp: [] });

      await expect(run(['pickup', section.id], report)).rejects.toThrow('fuda pickup [--if-stale]');
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('posts the sender to the section’s finish route, and prints the section', async () => {
      const done = { ...section, state: 'done' };
      const { fetchMock, said, report } = stubbed(done);

      expect(await run(['finish', section.id], report)).toBe(0);
      expect(sent(fetchMock)).toEqual({
        url: `http://fuda.test/api/sections/${section.id}/finish`,
        method: 'POST',
        body: { sender: 'session:me' },
      });
      expect(said.join('\n')).toContain(`[${section.id}] request (pickup) — done`);
    });

    it('refuses a missing id and a second id on finish before sending anything', async () => {
      const { fetchMock, report } = stubbed(section);

      await expect(run(['finish'], report)).rejects.toThrow('fuda finish <section-id>');
      await expect(run(['finish', section.id, 'x'], report)).rejects.toThrow('fuda finish <section-id>');
      expect(fetchMock).not.toHaveBeenCalled();
    });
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

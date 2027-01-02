import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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

type ToolResult = { isError?: boolean; content: { type: string; text?: string }[] };

const jsonLine = (message: Record<string, unknown>) => `${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`;

const toolCall = (id: number, name: string, args?: unknown) =>
  jsonLine({
    id,
    method: 'tools/call',
    params: { name, ...(args === undefined ? {} : { arguments: args }) },
  });

const textOf = (result: ToolResult) => {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe('text');

  return result.content[0]?.text ?? '';
};

type Frame = { jsonrpc?: string; id?: number; result?: unknown; error?: unknown };

/** `fuda mcp` spoken to by hand, so every line it writes to stdout can be read raw. */
const rawSession = (env: { FUDA_URL: string; FUDA_SENDER: string }) => {
  const child = spawn('bun', [cliEntry, 'mcp'], {
    env: { ...env, PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
    stdio: ['pipe', 'pipe', 'ignore'],
  });

  let buffer = '';
  const lines: string[] = [];
  const waiting = new Map<number, (frame: Frame) => void>();
  const arrived = new Map<number, Frame>();

  child.stdout.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();

    for (let at = buffer.indexOf('\n'); at >= 0; at = buffer.indexOf('\n')) {
      const line = buffer.slice(0, at);
      buffer = buffer.slice(at + 1);
      lines.push(line);

      try {
        const frame = JSON.parse(line) as Frame;

        if (typeof frame.id === 'number') {
          arrived.set(frame.id, frame);
          waiting.get(frame.id)?.(frame);
        }
      } catch {
        // a line that is not JSON is for the assertion on `lines` to report
      }
    }
  });

  const exited = new Promise<number | null>((resolve) => child.on('close', resolve));

  const send = (message: Record<string, unknown>) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

  const response = (id: number) =>
    new Promise<Frame>((resolve, reject) => {
      const early = arrived.get(id);

      if (early !== undefined) return resolve(early);

      const timer = setTimeout(() => reject(new Error(`no response to ${id}`)), 15_000);

      waiting.set(id, (frame) => {
        clearTimeout(timer);
        resolve(frame);
      });
    });

  const start = async () => {
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0.0.0' },
      },
    });
    await response(1);
    send({ method: 'notifications/initialized' });
  };

  const callTool = (id: number, name: string, args: Record<string, unknown>) =>
    send({ id, method: 'tools/call', params: { name, arguments: args } });

  return { child, lines, exited, response, start, callTool };
};

const ids = (sections: { id: string }[]) => sections.map((section) => section.id).toSorted();

const asked = (recipient: string | null) => ({
  kind: 'question',
  replyForm: 'approval',
  ...(recipient === null ? {} : { recipient }),
  body: { text: 'ok?' },
});

/** `fuda mcp` listens for as long as it runs, which is not one of the calls a stub is there to count. */
const isListening = (request: IncomingMessage, response: ServerResponse): boolean => {
  if (request.url?.startsWith('/api/events') !== true) return false;
  response.writeHead(404).end();
  return true;
};

/**
 * `fuda mcp` as a process, spoken to over its stdio by the real MCP client,
 * against the real server and database. The point is the protocol surface an
 * agent sees: which tools exist, what a result and a refusal look like, and
 * that nothing but the protocol reaches stdout.
 */
describe.skipIf(!url)('fuda mcp', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  const sender = 'session:01K6Ss';
  const open: Client[] = [];

  const connect = async (env: { FUDA_URL?: string; FUDA_SENDER?: string } = {}) => {
    const client = new Client({ name: 'acceptance', version: '0.0.0' });
    const transport = new StdioClientTransport({
      command: 'bun',
      args: [cliEntry, 'mcp'],
      env: {
        FUDA_URL: env.FUDA_URL ?? fudaUrl,
        FUDA_SENDER: env.FUDA_SENDER ?? sender,
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
      },
    });

    open.push(client);
    await client.connect(transport);

    return client;
  };

  const call = async (client: Client, name: string, args: Record<string, unknown>) =>
    (await client.callTool({ name, arguments: args })) as ToolResult;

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
      await new Promise((r) => setTimeout(r, 200));
    }
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGTERM');
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  afterEach(async () => {
    await Promise.all(open.splice(0).map((client) => client.close()));
  });

  const exchange = {
    summary: 'two things before I continue',
    sections: [
      { kind: 'report', body: { text: 'moved the reader behind the interface' } },
      { kind: 'request', replyForm: 'pickup', body: { text: 'tidy the fixtures' } },
    ],
  };

  type Stored = { id: string; sender: string; summary: string; sections: { id: string; kind: string }[] };

  const getItem = async (id: string) => (await (await fetch(`${fudaUrl}/api/items/${id}`)).json()) as Stored;

  // fuda_write answers the item with what it pulled beside it; the item is what
  // the other tools return, so it is split off here. What it pulled is pinned
  // where the pickup is.
  const written = async (client: Client) => {
    const {
      pickedUp: _pickedUp,
      messages: _messages,
      ...item
    } = JSON.parse(textOf(await call(client, 'fuda_write', exchange))) as Stored & {
      pickedUp?: unknown;
      messages?: unknown;
    };

    return item;
  };

  it('offers the operations on items, on requests, on projects and tasks, and suggesting', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      'fuda_activity',
      'fuda_defer',
      'fuda_finish',
      'fuda_list',
      'fuda_next',
      'fuda_node_add',
      'fuda_node_edit',
      'fuda_node_show',
      'fuda_pickup',
      'fuda_reply',
      'fuda_resume',
      'fuda_show',
      'fuda_suggest',
      'fuda_suggestions',
      'fuda_task_finish',
      'fuda_task_list',
      'fuda_task_release',
      'fuda_task_take',
      'fuda_withdraw',
      'fuda_write',
    ]);

    for (const name of tools.map((tool) => tool.name)) {
      expect(tools.find((tool) => tool.name === name)?.description?.length).toBeGreaterThan(0);
    }

    // The Claude API answers 400 to every request that carries a tool with one
    // of these, so one such tool takes the whole session down.
    const refused = tools.filter(({ inputSchema }) =>
      ['oneOf', 'anyOf', 'allOf'].some((choice) => choice in inputSchema),
    );
    expect(refused.map((tool) => tool.name)).toEqual([]);
  }, 30_000);

  it('says in the fuda_write description that a write also takes waiting requests', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.find((tool) => tool.name === 'fuda_write')?.description).toContain('pickedUp');
  }, 30_000);

  it('names itself fuda, and advertises an item shape with no sender in it', async () => {
    const client = await connect();
    const { tools } = await client.listTools();
    const schema = tools.find((tool) => tool.name === 'fuda_write')?.inputSchema as {
      properties?: Record<string, unknown>;
      required?: string[];
    };

    expect(client.getServerVersion()?.name).toBe('fuda');
    expect(Object.keys(schema.properties ?? {})).toContain('summary');
    expect(Object.keys(schema.properties ?? {})).not.toContain('sender');
    expect(schema.required ?? []).not.toContain('sender');
  }, 30_000);

  it('writes an item as the sender, and answers with the stored item as JSON text', async () => {
    const client = await connect();
    const result = await call(client, 'fuda_write', exchange);

    expect(result.isError).not.toBe(true);

    const { pickedUp, messages, ...item } = JSON.parse(textOf(result)) as Stored & {
      pickedUp: unknown;
      messages: unknown;
    };

    expect(item.summary).toBe('two things before I continue');
    expect(item.sender).toBe(sender);
    expect([pickedUp, messages]).toEqual([[], []]);

    const stored = await getItem(item.id);

    expect(stored.sender).toBe(sender);
    expect(stored).toEqual(item);
  }, 30_000);

  it('lists what the server lists by default, as the server returned it', async () => {
    const client = await connect();
    const item = await written(client);

    const listed = await call(client, 'fuda_list', {});
    const body = JSON.parse(textOf(listed)) as { items: { id: string }[] };

    expect(listed.isError).not.toBe(true);
    expect(body.items.map((i) => i.id)).toEqual([item.id]);
    expect(body).toEqual(await (await fetch(`${fudaUrl}/api/items`)).json());
  }, 30_000);

  it('filters the way fuda list does', async () => {
    const client = await connect();

    await written(client);

    const toSomeoneElse = await call(client, 'fuda_list', { recipients: ['session:worker'] });

    expect((JSON.parse(textOf(toSomeoneElse)) as { items: unknown[] }).items).toEqual([]);
  }, 30_000);

  describe('each filter changes the answer', () => {
    const post = async (path: string, body: unknown) => {
      const response = await fetch(`${fudaUrl}/api/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

      expect(response.ok).toBe(true);

      return (await response.json()) as Stored;
    };

    const question = (summary: string, recipient: string | null, repository: string) => ({
      summary,
      sender,
      attribution: { repository },
      sections: [{ kind: 'question', replyForm: 'free_text', recipient, body: { text: summary } }],
    });

    // Written in this order, so what each filter must find is neither first nor last.
    const seed = async () => {
      await post('items', question('asked', 'person', 'fuda'));

      const putOff = await post('items', question('put off', 'person', 'other'));

      await post(`sections/${putOff.sections[0]?.id}/defer`, { sender: 'person' });
      await post('items', question('to nobody', null, 'fuda'));
      await post('items', {
        summary: 'reported',
        sender,
        attribution: { repository: 'fuda' },
        sections: [{ kind: 'report', body: { text: 'nothing is owed' } }],
      });

      const retired = await post('items', question('retired', 'person', 'fuda'));

      await post(`items/${retired.id}/close`, { sender });
    };

    const summaries = async (client: Client, query: Record<string, unknown>) =>
      (JSON.parse(textOf(await call(client, 'fuda_list', query))) as { items: { summary: string }[] }).items
        .map((i) => i.summary)
        .toSorted();

    it('tells unanswered, open and all apart', async () => {
      const client = await connect();

      await seed();

      expect(await summaries(client, { state: 'unanswered' })).toEqual(['asked', 'to nobody']);
      expect(await summaries(client, { state: 'open' })).toEqual(['asked', 'put off', 'to nobody']);
      expect(await summaries(client, { state: 'all' })).toEqual([
        'asked',
        'put off',
        'reported',
        'to nobody',
      ]);
    }, 30_000);

    it('asks for closed items with closed', async () => {
      const client = await connect();

      await seed();

      expect(await summaries(client, { closed: true, state: 'all' })).toEqual(['retired']);
      expect(await summaries(client, { closed: true })).toEqual(['retired']);
    }, 30_000);

    it('lists every closed item, the settled ones too, unless a state narrows it', async () => {
      const client = await connect();

      await seed();

      const settled = await post('items', {
        summary: 'settled',
        sender,
        sections: [{ kind: 'report', body: { text: 'nothing is owed' } }],
      });

      await post(`items/${settled.id}/close`, { sender });

      expect(await summaries(client, { closed: true, state: 'all' })).toEqual(['retired', 'settled']);
      expect(await summaries(client, { closed: true, state: 'open' })).toEqual(['retired']);
      expect(await summaries(client, { closed: true })).toEqual(['retired', 'settled']);
    }, 30_000);

    it('searches with search, closed ones too, and refuses a search that is not a string', async () => {
      const client = await connect();

      await seed();

      expect(await summaries(client, { search: 'ask' })).toEqual(['asked']);
      expect(await summaries(client, { search: 'ret', closed: true })).toEqual(['retired']);
      expect(await summaries(client, { search: 'ret' })).toEqual([]);
      expect((await call(client, 'fuda_list', { search: 5 })).isError).toBe(true);
    }, 30_000);

    it('narrows by attribution', async () => {
      const client = await connect();

      await seed();

      expect(await summaries(client, { attribution: [['repository', 'other']] })).toEqual(['put off']);
    }, 30_000);

    it('finds what is addressed to nobody with a null recipient', async () => {
      const client = await connect();

      await seed();

      expect(await summaries(client, { recipients: [null] })).toEqual(['to nobody']);
    }, 30_000);
  });

  it('shows one item by id', async () => {
    const client = await connect();
    const item = await written(client);

    const shown = await call(client, 'fuda_show', { id: item.id });

    expect(shown.isError).not.toBe(true);
    expect(JSON.parse(textOf(shown))).toEqual(item);
  }, 30_000);

  it('refuses an id that is not a uuid, and a section id that is not one, at the tool', async () => {
    const client = await connect();

    const shown = await call(client, 'fuda_show', { id: 'not-an-id' });

    expect(shown.isError).toBe(true);
    expect(textOf(shown)).toMatch(/\bid\b.*uuid/i);

    const added = await call(client, 'fuda_activity', { text: 'x', sectionId: 'not-a-section' });

    expect(added.isError).toBe(true);
    expect(textOf(added)).toMatch(/sectionId.*uuid/i);
  }, 30_000);

  it('says no such item as a tool error, not a crash', async () => {
    const client = await connect();
    const shown = await call(client, 'fuda_show', { id: '019ff5f5-a041-7cae-b500-fd404389867a' });

    expect(shown.isError).toBe(true);
    expect(textOf(shown)).toContain('no such item');
  }, 30_000);

  it('writes an activity line as the sender, and refuses one on a section that is not a pickup', async () => {
    const client = await connect();
    const item = await written(client);
    const pickup = item.sections.find((s) => s.kind === 'request');
    const report = item.sections.find((s) => s.kind === 'report');

    const added = await call(client, 'fuda_activity', { text: 'half way through', sectionId: pickup?.id });

    expect(added.isError).not.toBe(true);
    expect(JSON.parse(textOf(added))).toMatchObject({ text: 'half way through', sender });

    const lines = (
      (await (await fetch(`${fudaUrl}/api/activity`)).json()) as { activity: { sender: string }[] }
    ).activity;

    expect(lines.map((l) => l.sender)).toEqual([sender]);

    const refused = await call(client, 'fuda_activity', { text: 'no', sectionId: report?.id });

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain('is not a pickup request');
  }, 30_000);

  it('hands a refused item back as the server’s own words', async () => {
    const client = await connect();
    const invalid = { summary: 'nothing in it', sections: [] };

    const direct = await fetch(`${fudaUrl}/api/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...invalid, sender }),
    });
    const expected = ((await direct.json()) as { error: string }).error;

    expect(direct.status).toBe(400);
    expect(expected.length).toBeGreaterThan(0);

    const refused = await call(client, 'fuda_write', invalid);

    expect(refused.isError).toBe(true);
    expect(textOf(refused)).toContain(expected);
  }, 30_000);

  describe('the sender cannot be claimed in a call', () => {
    it('refuses a sender that is not FUDA_SENDER, with the words fuda write uses, and stores nothing', async () => {
      const client = await connect();
      const refused = await call(client, 'fuda_write', { ...exchange, sender: 'session:someone-else' });

      expect(refused.isError).toBe(true);
      expect(textOf(refused)).toContain(
        `this says it is from session:someone-else, but FUDA_SENDER is ${sender}`,
      );

      const listed = (await (await fetch(`${fudaUrl}/api/items`)).json()) as { items: unknown[] };

      expect(listed.items).toEqual([]);
    }, 30_000);

    it('accepts the same sender as FUDA_SENDER', async () => {
      const client = await connect();
      const result = await call(client, 'fuda_write', { ...exchange, sender });

      expect(result.isError).not.toBe(true);
      expect((JSON.parse(textOf(result)) as Stored).sender).toBe(sender);
    }, 30_000);
  });

  it('adds each problem the server found, as path: message, after its error', async () => {
    const client = await connect();
    const invalid = { summary: 'x', sections: 'not an array' };

    const direct = await fetch(`${fudaUrl}/api/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...invalid, sender }),
    });
    const body = (await direct.json()) as {
      error: string;
      problems: { path: (string | number)[]; message: string }[];
    };
    const lines = body.problems.map((p) => `${p.path.join('.')}: ${p.message}`);

    expect(direct.status).toBe(400);
    expect(lines.some((line) => line.startsWith('sections: '))).toBe(true);

    const refused = await call(client, 'fuda_write', invalid);
    const text = textOf(refused);

    expect(refused.isError).toBe(true);
    expect(text).toContain(body.error);

    for (const line of lines) expect(text).toContain(line);

    expect(text.indexOf(body.error)).toBeLessThan(text.indexOf(lines[0] as string));
  }, 30_000);

  it('writes nothing but protocol frames to stdout, refusals included', async () => {
    const session = rawSession({ FUDA_URL: fudaUrl, FUDA_SENDER: sender });

    await session.start();

    const calls: [string, Record<string, unknown>][] = [
      ['fuda_write', exchange],
      ['fuda_list', {}],
      ['fuda_show', { id: '019ff5f5-a041-7cae-b500-fd404389867a' }],
      ['fuda_activity', { text: 'a line' }],
      ['fuda_write', { summary: 'x', sections: [] }],
    ];

    for (const [at, [name, args]] of calls.entries()) {
      session.callTool(10 + at, name, args);
      await session.response(10 + at);
    }

    session.child.stdin.end();

    expect(await session.exited).toBe(0);
    // the initialize answer and one answer per call, and no line besides
    expect(session.lines).toHaveLength(calls.length + 1);

    for (const line of session.lines) {
      expect((JSON.parse(line) as Frame).jsonrpc).toBe('2.0');
    }
  }, 60_000);

  it('answers a call that was in flight when the client hung up, and exits successfully', async () => {
    const slow = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];

      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const forward = async () => {
          const upstream = await fetch(`${fudaUrl}${request.url ?? ''}`, {
            method: request.method ?? 'GET',
            headers: { 'content-type': 'application/json' },
            ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
          });

          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(await upstream.text());
        };
        const delay = request.method === 'POST' && request.url === '/api/items' ? 800 : 0;

        setTimeout(() => void forward(), delay);
      });
    });

    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));

    try {
      const address = slow.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      const session = rawSession({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: sender });

      await session.start();
      session.callTool(2, 'fuda_write', exchange);
      session.child.stdin.end();

      const result = (await session.response(2)).result as ToolResult;

      expect(result.isError).not.toBe(true);

      const item = JSON.parse(textOf(result)) as Stored;

      expect((await getItem(item.id)).summary).toBe(exchange.summary);
      expect(await session.exited).toBe(0);
    } finally {
      slow.close();
    }
  }, 60_000);

  it('answers two overlapping calls when the client hangs up, and stores both', async () => {
    const slow = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];

      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const body = Buffer.concat(chunks);
        const forward = async () => {
          const upstream = await fetch(`${fudaUrl}${request.url ?? ''}`, {
            method: request.method ?? 'GET',
            headers: { 'content-type': 'application/json' },
            ...(request.method === 'POST' ? { body } : {}),
          });

          response.writeHead(upstream.status, { 'content-type': 'application/json' });
          response.end(await upstream.text());
        };
        const posting = request.method === 'POST' && request.url === '/api/items';
        const delay = posting ? (body.toString().includes('late one') ? 900 : 300) : 0;

        setTimeout(() => void forward(), delay);
      });
    });

    await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));

    const address = slow.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    const session = rawSession({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: sender });

    try {
      await session.start();
      session.callTool(2, 'fuda_write', { ...exchange, summary: 'early one' });
      session.callTool(3, 'fuda_write', { ...exchange, summary: 'late one' });
      session.child.stdin.end();

      const results = [
        (await session.response(2)).result,
        (await session.response(3)).result,
      ] as ToolResult[];

      for (const result of results) expect(result.isError).not.toBe(true);

      const stored = results.map((result) => JSON.parse(textOf(result)) as Stored);

      expect((await getItem(stored[0]?.id ?? '')).summary).toBe('early one');
      expect((await getItem(stored[1]?.id ?? '')).summary).toBe('late one');
      expect(await session.exited).toBe(0);
    } finally {
      session.child.kill('SIGKILL');
      slow.close();
    }
  }, 60_000);

  it('does not take a numeric sender for a claim, and stores the item as the configured sender', async () => {
    const client = await connect();
    const item = JSON.parse(textOf(await call(client, 'fuda_write', { ...exchange, sender: 42 }))) as Stored;

    expect((await getItem(item.id)).sender).toBe(sender);
  }, 30_000);

  describe('list takes a limit', () => {
    const seedThree = async () => {
      for (const summary of ['one', 'two', 'three']) {
        const response = await fetch(`${fudaUrl}/api/items`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ summary, sender, sections: [{ kind: 'report', body: { text: summary } }] }),
        });

        expect(response.ok).toBe(true);
      }
    };

    it('passes it to the server', async () => {
      const client = await connect();

      await seedThree();

      const all = JSON.parse(textOf(await call(client, 'fuda_list', { state: 'all' }))) as {
        items: unknown[];
      };
      const some = JSON.parse(textOf(await call(client, 'fuda_list', { state: 'all', limit: 2 }))) as {
        items: unknown[];
      };

      expect(all.items).toHaveLength(3);
      expect(some.items).toHaveLength(2);
    }, 30_000);

    it('refuses a limit of 0', async () => {
      const client = await connect();

      expect((await call(client, 'fuda_list', { limit: 0 })).isError).toBe(true);
    }, 30_000);
  });

  describe('what the tools say about themselves', () => {
    it('names the configured sender, and does not say "reaches only"', async () => {
      const client = await connect();
      const { tools } = await client.listTools();

      for (const name of ['fuda_write', 'fuda_list', 'fuda_show', 'fuda_activity']) {
        const description = tools.find((tool) => tool.name === name)?.description ?? '';

        expect(description).toContain(sender);
        expect(description).not.toContain('reaches only');
      }
    }, 30_000);

    it('says what a null recipient and an empty list mean', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const description = tools.find((tool) => tool.name === 'fuda_list')?.description ?? '';

      expect(description).toContain('null');
      expect(description).toMatch(/\[\]|empty/i);
    }, 30_000);

    it('marks the reading tools read-only, and the writing ones not', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const hint = (name: string) => tools.find((tool) => tool.name === name)?.annotations?.readOnlyHint;

      expect(hint('fuda_list')).toBe(true);
      expect(hint('fuda_show')).toBe(true);
      expect(hint('fuda_write')).not.toBe(true);
      expect(hint('fuda_activity')).not.toBe(true);
    }, 30_000);

    it('says no tool reaches beyond fuda', async () => {
      const client = await connect();
      const { tools } = await client.listTools();

      expect(tools.map((tool) => [tool.name, tool.annotations?.openWorldHint]).toSorted()).toEqual([
        ['fuda_activity', false],
        ['fuda_defer', false],
        ['fuda_finish', false],
        ['fuda_list', false],
        ['fuda_next', false],
        ['fuda_node_add', false],
        ['fuda_node_edit', false],
        ['fuda_node_show', false],
        ['fuda_pickup', false],
        ['fuda_reply', false],
        ['fuda_resume', false],
        ['fuda_show', false],
        ['fuda_suggest', false],
        ['fuda_suggestions', false],
        ['fuda_task_finish', false],
        ['fuda_task_list', false],
        ['fuda_task_release', false],
        ['fuda_task_take', false],
        ['fuda_withdraw', false],
        ['fuda_write', false],
      ]);
    }, 30_000);

    it('says who answers and who withdraws, naming the configured sender', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const description = (name: string) => tools.find((tool) => tool.name === name)?.description ?? '';

      for (const name of ['fuda_reply', 'fuda_defer', 'fuda_resume', 'fuda_withdraw']) {
        expect(description(name)).toContain(sender);
      }

      for (const name of ['fuda_reply', 'fuda_defer', 'fuda_resume']) {
        expect(description(name)).toContain('nobody');
      }

      expect(description('fuda_withdraw')).toContain('raised');
    }, 30_000);

    it('says the writing tools destroy nothing', async () => {
      const client = await connect();
      const { tools } = await client.listTools();

      for (const name of ['fuda_write', 'fuda_activity']) {
        expect(tools.find((tool) => tool.name === name)?.annotations?.destructiveHint).toBe(false);
      }
    }, 30_000);
  });

  it('lets go within five seconds, successfully, when the client hangs up', async () => {
    const child = spawn('bun', [cliEntry, 'mcp'], {
      env: {
        FUDA_URL: fudaUrl,
        FUDA_SENDER: sender,
        PATH: process.env['PATH'] ?? '',
        HOME: process.env['HOME'] ?? '',
      },
      stdio: ['pipe', 'pipe', 'ignore'],
    });

    const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
    const answered = new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));

    // Served for real before it is left: a process that never started serving
    // would also exit when its stdin closed.
    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'hangup', version: '0.0.0' },
        },
      })}\n`,
    );
    await answered;

    child.stdin.end();

    const timeout = new Promise<'still running'>((resolve) =>
      setTimeout(() => resolve('still running'), 5_000),
    );
    const code = await Promise.race([exited, timeout]);

    if (code === 'still running') child.kill('SIGKILL');

    expect(code).toBe(0);
  }, 30_000);

  it('says when it cannot reach fuda, as a tool error with a message', async () => {
    const client = await connect({ FUDA_URL: 'http://127.0.0.1:1' });
    const listed = await call(client, 'fuda_list', {});

    expect(listed.isError).toBe(true);
    expect(textOf(listed).length).toBeGreaterThan(0);
  }, 30_000);

  it('refuses to start without knowing who is writing, saying so on stderr only', async () => {
    const child = spawn('bun', [cliEntry, 'mcp'], {
      env: { FUDA_URL: fudaUrl, PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString()));

    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

    expect(code).toBe(1);
    // The same words the CLI's other configuration errors use, not "no such command".
    expect(err).toContain('who is writing');
    expect(out).toBe('');
  }, 30_000);

  describe('answering', () => {
    type Answered = {
      id: string;
      closedAt: string | null;
      sections: { id: string; state: string | null; reply: unknown; answeredBy: string | null }[];
    };

    const other = 'session:other';

    const raise = async (sections: Record<string, unknown>[], from: string) =>
      (await (
        await fetch(`${fudaUrl}/api/items`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ summary: 'to be answered', sender: from, sections }),
        })
      ).json()) as Answered;

    const stored = async (id: string) =>
      (await (await fetch(`${fudaUrl}/api/items/${id}`)).json()) as Answered;

    it('replies as the sender, to what is addressed to it and to nobody', async () => {
      const client = await connect();
      const item = await raise([asked(sender), asked(null), asked(sender)], other);

      const first = await call(client, 'fuda_reply', {
        sectionId: item.sections[0]?.id,
        reply: { decision: 'proceed', note: 'go' },
      });

      expect(first.isError).not.toBe(true);
      expect(JSON.parse(textOf(first))).toMatchObject({
        id: item.sections[0]?.id,
        state: 'answered',
        answeredBy: sender,
      });

      const second = await call(client, 'fuda_reply', {
        sectionId: item.sections[1]?.id,
        reply: { decision: 'decline' },
      });

      expect(second.isError).not.toBe(true);

      const after = await stored(item.id);

      expect(after.sections.map((s) => s.state)).toEqual(['answered', 'answered', 'unanswered']);
      expect(after.sections[0]?.reply).toEqual({ decision: 'proceed', note: 'go' });
      expect(after.sections[1]?.reply).toEqual({ decision: 'decline' });
      expect(after.sections.map((s) => s.answeredBy)).toEqual([sender, sender, null]);
    }, 30_000);

    it('defers and resumes a section', async () => {
      const client = await connect();
      const item = await raise([asked(sender), asked(sender), asked(sender)], other);
      const target = item.sections[1]?.id;

      const deferred = await call(client, 'fuda_defer', { sectionId: target });

      expect(deferred.isError).not.toBe(true);
      expect(JSON.parse(textOf(deferred))).toMatchObject({ id: target, state: 'deferred' });
      expect((await stored(item.id)).sections.map((s) => s.state)).toEqual([
        'unanswered',
        'deferred',
        'unanswered',
      ]);

      const resumed = await call(client, 'fuda_resume', { sectionId: target });

      expect(resumed.isError).not.toBe(true);
      expect(JSON.parse(textOf(resumed))).toMatchObject({ id: target, state: 'unanswered' });
      expect((await stored(item.id)).sections.map((s) => s.state)).toEqual([
        'unanswered',
        'unanswered',
        'unanswered',
      ]);
    }, 30_000);

    it('withdraws an item the sender raised', async () => {
      const client = await connect();
      const mine = await raise([asked(other)], sender);
      const bystander = await raise([asked(other)], other);

      const withdrawn = await call(client, 'fuda_withdraw', { itemId: mine.id });

      expect(withdrawn.isError).not.toBe(true);
      expect(JSON.parse(textOf(withdrawn))).toMatchObject({ id: mine.id });
      expect((await stored(mine.id)).closedAt).not.toBeNull();
      expect((await stored(bystander.id)).closedAt).toBeNull();
    }, 30_000);

    it('refuses what is addressed to somebody else, in the server’s words, and changes nothing', async () => {
      const client = await connect();
      const item = await raise([asked(other), asked(other)], other);
      const target = item.sections[0]?.id;

      const replied = await call(client, 'fuda_reply', { sectionId: target, reply: { decision: 'proceed' } });

      expect(replied.isError).toBe(true);
      expect(textOf(replied)).toContain(`this is waiting on ${other}, not on ${sender}`);

      const deferred = await call(client, 'fuda_defer', { sectionId: target });

      expect(deferred.isError).toBe(true);
      expect(textOf(deferred)).toContain('this is not waiting on you');

      const resumed = await call(client, 'fuda_resume', { sectionId: item.sections[1]?.id });

      expect(resumed.isError).toBe(true);
      expect(textOf(resumed)).toContain('this is not waiting on you');

      expect((await stored(item.id)).sections.map((s) => s.state)).toEqual(['unanswered', 'unanswered']);
    }, 30_000);

    it('refuses to withdraw what another sender raised, and a reply the form does not take', async () => {
      const client = await connect();
      const theirs = await raise([asked(sender)], other);

      const withdrawn = await call(client, 'fuda_withdraw', { itemId: theirs.id });

      expect(withdrawn.isError).toBe(true);
      expect(textOf(withdrawn)).toContain('only the person, or whoever raised it, can close this');
      expect((await stored(theirs.id)).closedAt).toBeNull();

      const malformed = await call(client, 'fuda_reply', {
        sectionId: theirs.sections[0]?.id,
        reply: { decision: 'maybe' },
      });

      expect(malformed.isError).toBe(true);
      expect((await stored(theirs.id)).sections[0]?.state).toBe('unanswered');

      // Positive control: the same section takes a good reply afterwards.
      const good = await call(client, 'fuda_reply', {
        sectionId: theirs.sections[0]?.id,
        reply: { decision: 'proceed' },
      });

      expect(good.isError).not.toBe(true);
    }, 30_000);

    it('says no such section and no such item as tool errors, and refuses ids that are not uuids at the tool', async () => {
      const client = await connect();
      const nobody = '019ff5f5-a041-7cae-b500-fd404389868b';

      for (const name of ['fuda_reply', 'fuda_defer', 'fuda_resume']) {
        const unknown = await call(client, name, { sectionId: nobody, reply: { decision: 'proceed' } });

        expect(unknown.isError).toBe(true);
        expect(textOf(unknown)).toContain('no such section');

        const malformed = await call(client, name, {
          sectionId: 'not-an-id',
          reply: { decision: 'proceed' },
        });

        expect(malformed.isError).toBe(true);
        expect(textOf(malformed)).toMatch(/sectionId.*uuid/i);
      }

      const noItem = await call(client, 'fuda_withdraw', { itemId: nobody });

      expect(noItem.isError).toBe(true);
      expect(textOf(noItem)).toContain('no such item');

      const badItem = await call(client, 'fuda_withdraw', { itemId: 'not-an-id' });

      expect(badItem.isError).toBe(true);
      expect(textOf(badItem)).toMatch(/itemId.*uuid/i);
    }, 30_000);

    it('takes no sender argument: a claimed sender does not change who answers', async () => {
      const client = await connect();
      const item = await raise([asked(other)], other);

      const replied = await call(client, 'fuda_reply', {
        sectionId: item.sections[0]?.id,
        reply: { decision: 'proceed' },
        sender: other,
      });

      expect(replied.isError).toBe(true);
      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
    }, 30_000);

    const postJson = (path: string, body: unknown) =>
      fetch(`${fudaUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    it.each([
      {
        tool: 'fuda_reply',
        seed: async () => {
          const item = await raise([asked(sender)], other);

          return { item, args: { sectionId: item.sections[0]?.id, reply: { decision: 'proceed' } } };
        },
        settled: (item: Answered) => item.sections[0]?.state === 'answered',
      },
      {
        tool: 'fuda_defer',
        seed: async () => {
          const item = await raise([asked(sender)], other);

          return { item, args: { sectionId: item.sections[0]?.id } };
        },
        settled: (item: Answered) => item.sections[0]?.state === 'deferred',
      },
      {
        tool: 'fuda_resume',
        seed: async () => {
          const item = await raise([asked(sender), asked(sender)], other);

          expect((await postJson(`/api/sections/${item.sections[0]?.id}/defer`, { sender })).ok).toBe(true);

          return { item, args: { sectionId: item.sections[0]?.id } };
        },
        settled: (item: Answered) => item.sections[0]?.state === 'unanswered',
      },
      {
        tool: 'fuda_withdraw',
        seed: async () => {
          const item = await raise([asked(other)], sender);

          return { item, args: { itemId: item.id } };
        },
        settled: (item: Answered) => item.closedAt !== null,
      },
      {
        tool: 'fuda_pickup',
        seed: async () => {
          const item = await raise([{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy' } }], other);

          return { item, args: {} };
        },
        settled: (item: Answered) => item.sections[0]?.state === 'in_progress',
      },
      {
        tool: 'fuda_finish',
        seed: async () => {
          const item = await raise([{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy' } }], other);

          expect((await postJson('/api/pickup', { sender })).ok).toBe(true);

          return { item, args: { sectionId: item.sections[0]?.id } };
        },
        settled: (item: Answered) => item.sections[0]?.state === 'done',
      },
    ])(
      'answers $tool when the client hangs up with it in flight',
      async ({ tool, seed, settled }) => {
        const { item, args } = await seed();

        const slow = createHttpServer((request, response) => {
          const chunks: Buffer[] = [];

          request.on('data', (chunk: Buffer) => chunks.push(chunk));
          request.on('end', () => {
            const forward = async () => {
              const upstream = await fetch(`${fudaUrl}${request.url ?? ''}`, {
                method: request.method ?? 'GET',
                headers: { 'content-type': 'application/json' },
                ...(request.method === 'POST' ? { body: Buffer.concat(chunks) } : {}),
              });

              response.writeHead(upstream.status, { 'content-type': 'application/json' });
              response.end(await upstream.text());
            };
            const answering =
              request.method === 'POST' &&
              /\/(reply|defer|resume|close|finish|pickup)$/.test(request.url ?? '');

            setTimeout(() => void forward(), answering ? 800 : 0);
          });
        });

        await new Promise<void>((resolve) => slow.listen(0, '127.0.0.1', resolve));

        const address = slow.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        const session = rawSession({ FUDA_URL: `http://127.0.0.1:${port}`, FUDA_SENDER: sender });

        try {
          await session.start();
          session.callTool(2, tool, args);
          session.child.stdin.end();

          const result = (await session.response(2)).result as ToolResult;

          expect(result.isError).not.toBe(true);
          expect(settled(await stored(item.id))).toBe(true);
          expect(await session.exited).toBe(0);
        } finally {
          session.child.kill('SIGKILL');
          slow.close();
        }
      },
      60_000,
    );

    it('refuses fuda_reply without a reply, and with a reply that is not an object, before it reaches fuda', async () => {
      const received: string[] = [];
      const stub = createHttpServer((request, response) => {
        if (isListening(request, response)) return;
        request.resume();
        request.on('end', () => {
          received.push(`${request.method} ${request.url}`);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{}');
        });
      });

      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

      try {
        const address = stub.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        const client = await connect({ FUDA_URL: `http://127.0.0.1:${port}` });
        const sectionId = '019ff5f5-a041-7cae-b500-fd404389868b';

        for (const args of [{ sectionId }, { sectionId, reply: 'text' }]) {
          const refused = await call(client, 'fuda_reply', args);

          expect(refused.isError).toBe(true);
          expect(textOf(refused)).toMatch(/reply/i);
        }

        expect(received).toEqual([]);

        // Positive control: an object reply does reach fuda.
        await call(client, 'fuda_reply', { sectionId, reply: { decision: 'proceed' } });

        expect(received).toEqual([`POST /api/sections/${sectionId}/reply`]);
      } finally {
        stub.close();
      }
    }, 30_000);

    // Answering and withdrawing cannot be undone (there is no reopen);
    // postponing and bringing back undo each other.
    it('marks the tools that cannot be undone as destructive', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const hint = (name: string) => tools.find((tool) => tool.name === name)?.annotations?.destructiveHint;

      expect(['fuda_defer', 'fuda_reply', 'fuda_resume', 'fuda_withdraw'].map(hint)).toEqual([
        false,
        true,
        false,
        true,
      ]);
    }, 30_000);
  });

  describe('pickup', () => {
    type Taken = { id: string; itemId: string; state: string | null; claimedBy: string | null };
    type Queued = { id: string; sections: Taken[] };

    const raiser = 'session:raiser';
    const other = 'session:other';

    const post = (path: string, body: unknown) =>
      fetch(`${fudaUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const raiseRequest = async (text: string, over: Record<string, unknown> = {}, from = raiser) => {
      const response = await post('/api/items', {
        summary: 'to be picked up',
        sender: from,
        sections: [{ kind: 'request', replyForm: 'pickup', body: { text }, ...over }],
      });

      return ((await response.json()) as Queued).sections[0] as Taken;
    };

    const stateOf = async (section: Taken) => {
      const item = (await (await fetch(`${fudaUrl}/api/items/${section.itemId}`)).json()) as Queued;

      return item.sections.find((candidate) => candidate.id === section.id)?.state;
    };

    const pickedUpBy = async (client: Client, args: Record<string, unknown> = {}) => {
      const result = await call(client, 'fuda_pickup', args);

      expect(result.isError).not.toBe(true);

      return JSON.parse(textOf(result)) as { pickedUp: Taken[] };
    };

    it('reports what a write took in pickedUp, beside the item', async () => {
      const client = await connect();
      const unaddressed = await raiseRequest('tidy the fixtures');
      const forMe = await raiseRequest('for the sender', { recipient: sender });
      const forThem = await raiseRequest('for somebody else', { recipient: other });

      const result = await call(client, 'fuda_write', exchange);

      expect(result.isError).not.toBe(true);

      const body = JSON.parse(textOf(result)) as { summary: string; pickedUp: Taken[] };

      expect(body.summary).toBe('two things before I continue');
      expect(ids(body.pickedUp)).toEqual(ids([unaddressed, forMe]));

      for (const section of body.pickedUp) {
        expect(section.state).toBe('in_progress');
        expect(section.claimedBy).toBe(sender);
      }

      expect(await stateOf(forThem)).toBe('not_started');
    }, 30_000);

    it('takes what the sender may and answers { pickedUp, messages } as JSON text', async () => {
      const client = await connect();
      const unaddressed = await raiseRequest('tidy the fixtures');
      const forMe = await raiseRequest('for the sender', { recipient: sender });
      const forThem = await raiseRequest('for somebody else', { recipient: other });

      const taken = await pickedUpBy(client);

      expect(ids(taken.pickedUp)).toEqual(ids([unaddressed, forMe]));
      expect(Object.keys(taken)).toEqual(['pickedUp', 'messages']);

      for (const section of taken.pickedUp) {
        expect(section.state).toBe('in_progress');
        expect(section.claimedBy).toBe(sender);
      }

      expect(await stateOf(forThem)).toBe('not_started');
      expect((await pickedUpBy(client)).pickedUp).toEqual([]);
    }, 30_000);

    it('answers an empty list, not an error, when there is nothing to take', async () => {
      const client = await connect();

      await raiseRequest('for somebody else', { recipient: other });

      expect(await pickedUpBy(client)).toEqual({ pickedUp: [], messages: [] });
    }, 30_000);

    it('takes nothing with ifStale right after a write, and takes it once the sender has been quiet', async () => {
      const client = await connect();

      await written(client);

      const request = await raiseRequest('tidy the fixtures');

      expect(await pickedUpBy(client, { ifStale: true })).toEqual({ pickedUp: [], messages: [] });
      expect(await stateOf(request)).toBe('not_started');

      // the same call, once the last write is old: the flag is what held it back
      await database.sql`update items set created_at = now() - interval '3 hours' where sender = ${sender}`;

      expect(ids((await pickedUpBy(client, { ifStale: true })).pickedUp)).toEqual([request.id]);
      expect(await stateOf(request)).toBe('in_progress');
    }, 30_000);

    it('takes it with ifStale false, or without, however recently the sender wrote', async () => {
      const client = await connect();

      await written(client);

      const first = await raiseRequest('tidy the fixtures');

      expect(ids((await pickedUpBy(client, { ifStale: false })).pickedUp)).toEqual([first.id]);

      const second = await raiseRequest('rename the helper');

      expect(ids((await pickedUpBy(client)).pickedUp)).toEqual([second.id]);
    }, 30_000);

    it('takes no sender argument: a claimed sender does not change who picks up', async () => {
      const client = await connect();
      const request = await raiseRequest('tidy the fixtures');

      const taken = await pickedUpBy(client, { sender: other });

      expect(taken.pickedUp.map((section) => section.claimedBy)).toEqual([sender]);
      expect(ids(taken.pickedUp)).toEqual([request.id]);
    }, 30_000);

    it('settles a request the sender took, answering the section', async () => {
      const client = await connect();
      const request = await raiseRequest('tidy the fixtures');
      const bystander = await raiseRequest('for somebody else', { recipient: other });

      await pickedUpBy(client);

      const finished = await call(client, 'fuda_finish', { sectionId: request.id });

      expect(finished.isError).not.toBe(true);
      expect(JSON.parse(textOf(finished))).toMatchObject({
        id: request.id,
        state: 'done',
        claimedBy: sender,
      });
      expect(await stateOf(request)).toBe('done');
      expect(await stateOf(bystander)).toBe('not_started');
    }, 30_000);

    it('refuses what another sender took, what nobody took and what is done, in the server’s words, as tool errors', async () => {
      const client = await connect();
      const theirs = await raiseRequest('tidy the fixtures');
      const untaken = await raiseRequest('for a third', { recipient: 'session:third' });

      await post('/api/pickup', { sender: other });

      // `sender` is not an argument: naming the taker does not make it theirs to finish
      const notYours = await call(client, 'fuda_finish', { sectionId: theirs.id, sender: other });

      expect(notYours.isError).toBe(true);
      expect(textOf(notYours)).toContain(`this request was picked up by ${other}, not by ${sender}`);
      expect(await stateOf(theirs)).toBe('in_progress');

      const nobody = await call(client, 'fuda_finish', { sectionId: untaken.id });

      expect(nobody.isError).toBe(true);
      expect(textOf(nobody)).toContain('nobody has picked this up');
      expect(await stateOf(untaken)).toBe('not_started');

      const mine = await raiseRequest('mine to finish', { recipient: sender });

      await pickedUpBy(client);
      expect((await call(client, 'fuda_finish', { sectionId: mine.id })).isError).not.toBe(true);

      const again = await call(client, 'fuda_finish', { sectionId: mine.id });

      expect(again.isError).toBe(true);
      expect(textOf(again)).toContain('this request is already done');
    }, 30_000);

    it('says no such section as a tool error', async () => {
      const client = await connect();
      const unknown = await call(client, 'fuda_finish', {
        sectionId: '019ff5f5-a041-7cae-b500-fd404389868b',
      });

      expect(unknown.isError).toBe(true);
      expect(textOf(unknown)).toContain('no such section');
    }, 30_000);

    it('refuses what is not a uuid for fuda_finish, and a non-boolean ifStale, before it reaches fuda', async () => {
      const received: string[] = [];
      const stub = createHttpServer((request, response) => {
        if (isListening(request, response)) return;
        request.resume();
        request.on('end', () => {
          received.push(`${request.method} ${request.url}`);
          response.writeHead(200, { 'content-type': 'application/json' });
          response.end('{"pickedUp":[]}');
        });
      });

      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

      try {
        const address = stub.address();
        const port = typeof address === 'object' && address !== null ? address.port : 0;
        const client = await connect({ FUDA_URL: `http://127.0.0.1:${port}` });

        for (const [tool, args, said] of [
          ['fuda_finish', { sectionId: 'not-an-id' }, /sectionId/i],
          ['fuda_finish', {}, /sectionId/i],
          ['fuda_pickup', { ifStale: 'yes' }, /ifStale/i],
        ] as const) {
          const refused = await call(client, tool, args);

          expect(refused.isError).toBe(true);
          expect(textOf(refused)).toMatch(said);
        }

        expect(received).toEqual([]);

        // Positive control: a uuid and a boolean do reach fuda.
        const sectionId = '019ff5f5-a041-7cae-b500-fd404389868b';

        await call(client, 'fuda_finish', { sectionId });
        await call(client, 'fuda_pickup', { ifStale: true });

        expect(received).toEqual([`POST /api/sections/${sectionId}/finish`, 'POST /api/pickup']);
      } finally {
        stub.close();
      }
    }, 30_000);

    it('advertises ifStale alone for fuda_pickup, and a required sectionId alone for fuda_finish', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const schema = (name: string) =>
        tools.find((tool) => tool.name === name)?.inputSchema as {
          properties?: Record<string, { type?: string }>;
          required?: string[];
        };

      expect(Object.keys(schema('fuda_pickup').properties ?? {})).toEqual(['ifStale']);
      expect(schema('fuda_pickup').properties?.['ifStale']?.type).toBe('boolean');
      expect(schema('fuda_pickup').required ?? []).toEqual([]);

      expect(Object.keys(schema('fuda_finish').properties ?? {})).toEqual(['sectionId']);
      expect(schema('fuda_finish').required).toEqual(['sectionId']);
    }, 30_000);

    it('marks finish as destructive, since done cannot be undone, and pickup as not', async () => {
      const client = await connect();
      const { tools } = await client.listTools();
      const annotations = (name: string) => tools.find((tool) => tool.name === name)?.annotations;

      expect(annotations('fuda_finish')?.destructiveHint).toBe(true);
      expect(annotations('fuda_pickup')?.destructiveHint).toBe(false);
      expect(annotations('fuda_finish')?.openWorldHint).toBe(false);
      expect(annotations('fuda_pickup')?.openWorldHint).toBe(false);
      expect(annotations('fuda_finish')?.readOnlyHint).not.toBe(true);
      expect(annotations('fuda_pickup')?.readOnlyHint).not.toBe(true);
    }, 30_000);

    it('names the configured sender in both descriptions', async () => {
      const client = await connect({ FUDA_SENDER: 'session:somebody-new' });
      const { tools } = await client.listTools();

      for (const name of ['fuda_pickup', 'fuda_finish']) {
        const description = tools.find((tool) => tool.name === name)?.description ?? '';

        expect(description).toContain('session:somebody-new');
        expect(description).not.toContain(sender);
      }
    }, 30_000);
  });

  describe('follow-ups', () => {
    const stubbed = async (
      handler: (request: string, body: string) => { delay?: number; reply?: string },
    ) => {
      const requests: string[] = [];
      const stub = createHttpServer((request, response) => {
        if (isListening(request, response)) return;
        const chunks: Buffer[] = [];

        request.on('data', (chunk: Buffer) => chunks.push(chunk));
        request.on('end', () => {
          const body = Buffer.concat(chunks).toString();
          const label = `${request.method} ${request.url}`;

          requests.push(label);

          const { delay = 0, reply } = handler(label, body);

          setTimeout(() => {
            void (async () => {
              if (reply !== undefined) {
                response.writeHead(200, { 'content-type': 'application/json' });
                response.end(reply);
                return;
              }

              const upstream = await fetch(`${fudaUrl}${request.url ?? ''}`, {
                method: request.method ?? 'GET',
                headers: { 'content-type': 'application/json' },
                ...(request.method === 'POST' ? { body } : {}),
              });

              response.writeHead(upstream.status, { 'content-type': 'application/json' });
              response.end(await upstream.text());
            })();
          }, delay);
        });
      });

      await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));

      const address = stub.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;

      return { url: `http://127.0.0.1:${port}`, requests, stub };
    };

    const initialize = jsonLine({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-06-18',
        capabilities: {},
        clientInfo: { name: 'raw', version: '0.0.0' },
      },
    });
    const initialized = jsonLine({ method: 'notifications/initialized' });

    const env = (target: string) => ({
      FUDA_URL: target,
      FUDA_SENDER: sender,
      PATH: process.env['PATH'] ?? '',
      HOME: process.env['HOME'] ?? '',
    });

    /** All of `input` in one write, then EOF; stdout is only read after `readAfterMs`. */
    const drive = async (target: string, input: string, readAfterMs = 0) => {
      const child = spawn('bun', [cliEntry, 'mcp'], { env: env(target), stdio: ['pipe', 'pipe', 'ignore'] });
      const exited = new Promise<number | null>((resolve) => child.on('close', resolve));
      const chunks: Buffer[] = [];

      child.stdout.pause();

      const timer = setTimeout(() => child.kill('SIGKILL'), 20_000);

      try {
        child.stdin.end(input);
        await new Promise((resolve) => setTimeout(resolve, readAfterMs));
        child.stdout.on('data', (chunk: Buffer) => chunks.push(chunk));
        child.stdout.resume();

        const code = await exited;
        const lines = Buffer.concat(chunks)
          .toString()
          .split('\n')
          .filter((line) => line !== '');

        return { code, frames: lines.map((line) => JSON.parse(line) as Frame) };
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
      }
    };

    it('delivers an answer far larger than a pipe when the client has hung up and reads late', async () => {
      const big = JSON.stringify({
        items: Array.from({ length: 2000 }, (_, at) => ({ id: `item-${at}`, summary: 'x'.repeat(1000) })),
      });
      const { url: stubUrl, stub } = await stubbed(() => ({ reply: big }));

      try {
        const { code, frames } = await drive(
          stubUrl,
          initialize + initialized + toolCall(2, 'fuda_list', { limit: 500 }),
          500,
        );
        const result = frames.find((f) => f.id === 2)?.result as ToolResult | undefined;

        expect(big.length).toBeGreaterThan(1_900_000);
        expect(result?.isError).not.toBe(true);
        expect((JSON.parse(textOf(result as ToolResult)) as { items: unknown[] }).items).toHaveLength(2000);
        expect(code).toBe(0);
      } finally {
        stub.close();
      }
    }, 60_000);

    it('answers every request it was sent in one write before EOF, once each', async () => {
      const { code, frames } = await drive(
        fudaUrl,
        initialize +
          initialized +
          jsonLine({ id: 2, method: 'tools/list' }) +
          toolCall(3, 'fuda_show', { id: 'not-an-id' }) +
          toolCall(4, 'fuda_write', exchange),
      );

      expect(frames.map((f) => f.id).toSorted()).toEqual([1, 2, 3, 4]);
      const resultOf = (id: number) => frames.find((f) => f.id === id)?.result as ToolResult | undefined;

      expect(resultOf(3)?.isError).toBe(true);
      expect(resultOf(4)?.isError).not.toBe(true);
      expect(code).toBe(0);
    }, 60_000);

    it('still answers a slow call after the client hangs up once a fast one has been answered', async () => {
      const {
        url: stubUrl,
        requests,
        stub,
      } = await stubbed((request, body) => ({
        delay: request === 'POST /api/items' && body.includes('slow one') ? 800 : 0,
      }));
      const session = rawSession({ FUDA_URL: stubUrl, FUDA_SENDER: sender });

      try {
        await session.start();
        session.callTool(2, 'fuda_write', { ...exchange, summary: 'fast one' });
        session.callTool(3, 'fuda_write', { ...exchange, summary: 'slow one' });

        expect(((await session.response(2)).result as ToolResult).isError).not.toBe(true);

        session.child.stdin.end();

        const slow = (await session.response(3)).result as ToolResult;

        expect(slow.isError).not.toBe(true);
        expect((JSON.parse(textOf(slow)) as Stored).summary).toBe('slow one');
        expect(requests.filter((r) => r === 'POST /api/items')).toHaveLength(2);
        expect(await session.exited).toBe(0);
      } finally {
        session.child.kill('SIGKILL');
        stub.close();
      }
    }, 60_000);

    it('fails with one line on stderr, not a stack, when stdin cannot be read', async () => {
      const directory = mkdtempSync(join(tmpdir(), 'fuda-stdin-'));
      const fd = openSync(directory, 'r');
      const child = spawn('bun', [cliEntry, 'mcp'], { env: env(fudaUrl), stdio: [fd, 'pipe', 'pipe'] });

      let err = '';
      child.stderr?.on('data', (chunk: Buffer) => (err += chunk.toString()));

      const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);

      try {
        const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

        expect(code).toBe(1);
        expect(err.trim().split('\n')).toHaveLength(1);
        expect(err).not.toMatch(/^\s+at /m);
      } finally {
        clearTimeout(timer);
        child.kill('SIGKILL');
        closeSync(fd);
        rmSync(directory, { recursive: true });
      }
    }, 30_000);

    it('fuda_write with arguments omitted is the server’s refusal, not a TypeError, and stores nothing', async () => {
      const { code, frames } = await drive(fudaUrl, initialize + initialized + toolCall(2, 'fuda_write'));
      const result = frames.find((f) => f.id === 2)?.result as ToolResult;
      const text = result.content.map((c) => c.text ?? '').join('\n');

      expect(result.isError).toBe(true);
      expect(text).not.toContain('TypeError');
      expect(text).toContain('the item is not writable');
      expect(code).toBe(0);

      const listed = (await (await fetch(`${fudaUrl}/api/items?state=all`)).json()) as { items: unknown[] };

      expect(listed.items).toEqual([]);
    }, 30_000);

    it('fuda_write with arguments null is answered once, as invalid params, not a TypeError, and stores nothing', async () => {
      const { code, frames } = await drive(
        fudaUrl,
        initialize + initialized + toolCall(2, 'fuda_write', null),
      );
      const answers = frames.filter((f) => f.id === 2);

      expect(answers).toHaveLength(1);
      expect(JSON.stringify(answers[0])).not.toContain('TypeError');
      expect((answers[0]?.error as { code?: number } | undefined)?.code).toBe(-32602);
      expect(code).toBe(0);

      const listed = (await (await fetch(`${fudaUrl}/api/items?state=all`)).json()) as { items: unknown[] };

      expect(listed.items).toEqual([]);
    }, 30_000);

    it('fuda write with null on stdin exits 1 with the server’s refusal, not a TypeError', () => {
      const result = spawnSync('bun', [cliEntry, 'write'], {
        env: env(fudaUrl),
        input: 'null',
        encoding: 'utf8',
        timeout: 15_000,
      });

      expect(result.status).toBe(1);
      expect(result.stderr).not.toContain('TypeError');
      expect(result.stderr).toContain('the item is not writable');
    }, 30_000);

    it('takes a null sectionId as no section, as the HTTP API does', async () => {
      const client = await connect();
      const added = await call(client, 'fuda_activity', { text: 'no section', sectionId: null });

      expect(added.isError).not.toBe(true);
      expect(JSON.parse(textOf(added))).toMatchObject({ text: 'no section', sectionId: null, sender });

      const lines = (
        (await (await fetch(`${fudaUrl}/api/activity`)).json()) as {
          activity: { text: string; sectionId: string | null }[];
        }
      ).activity;

      expect(lines.map((l) => [l.text, l.sectionId])).toEqual([['no section', null]]);
    }, 30_000);

    it('refuses an empty attribution key, naming the problem, and sends nothing', async () => {
      const { url: stubUrl, requests, stub } = await stubbed(() => ({ reply: '{"items":[]}' }));

      try {
        const client = await connect({ FUDA_URL: stubUrl });
        const refused = await call(client, 'fuda_list', { attribution: [['', 'c']] });

        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('attribution key cannot be empty');
        expect(requests).toEqual([]);
      } finally {
        stub.close();
      }
    }, 30_000);

    it('refuses an attribution key with a colon, naming it, and sends nothing', async () => {
      const { url: stubUrl, requests, stub } = await stubbed(() => ({ reply: '{"items":[]}' }));

      try {
        const client = await connect({ FUDA_URL: stubUrl });
        const refused = await call(client, 'fuda_list', { attribution: [['a:b', 'c']] });

        expect(refused.isError).toBe(true);
        expect(textOf(refused)).toContain('a:b');
        expect(requests).toEqual([]);
      } finally {
        stub.close();
      }
    }, 30_000);
  });
});

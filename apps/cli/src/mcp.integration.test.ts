import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const cliEntry = new URL('./main.ts', import.meta.url).pathname;
const serverEntry = new URL('../../server/src/index.ts', import.meta.url).pathname;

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

const textOf = (result: ToolResult) => {
  expect(result.content).toHaveLength(1);
  expect(result.content[0]?.type).toBe('text');

  return result.content[0]?.text ?? '';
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

  const written = async (client: Client) =>
    JSON.parse(textOf(await call(client, 'fuda_write', exchange))) as Stored;

  it('offers the four agent operations that exist, and nothing of answering yet', async () => {
    const client = await connect();
    const { tools } = await client.listTools();

    expect(tools.map((tool) => tool.name).toSorted()).toEqual([
      'fuda_activity',
      'fuda_list',
      'fuda_show',
      'fuda_write',
    ]);

    for (const name of ['fuda_list', 'fuda_show']) {
      expect(tools.find((tool) => tool.name === name)?.description?.length).toBeGreaterThan(0);
    }
  }, 30_000);

  it('writes an item as the sender, and answers with the stored item as JSON text', async () => {
    const client = await connect();
    const result = await call(client, 'fuda_write', exchange);

    expect(result.isError).not.toBe(true);

    const item = JSON.parse(textOf(result)) as Stored;

    expect(item.summary).toBe('two things before I continue');
    expect(item.sender).toBe(sender);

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

  it('shows one item by id', async () => {
    const client = await connect();
    const item = await written(client);

    const shown = await call(client, 'fuda_show', { id: item.id });

    expect(shown.isError).not.toBe(true);
    expect(JSON.parse(textOf(shown))).toEqual(item);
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
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));

    const code = await new Promise<number | null>((resolve) => child.on('close', resolve));

    expect(code).toBe(1);
    // The same words the CLI's other configuration errors use, not "no such command".
    expect(err).toContain('who is writing');
    expect(out).toBe('');
  }, 30_000);
});

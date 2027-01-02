import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.ts';
import { createDatabase, type Database } from '../db/client.ts';
import { assertDisposable } from '../db/disposable.ts';
import { emptyDatabase } from '../db/empty.ts';
import { runMigrations } from '../db/migrate.ts';
import { createChanges } from '../events.ts';
import { createActivityRepository } from '../repository/activity.ts';
import { createAnsweringRepository } from '../repository/answering.ts';
import { createImportRepository } from '../repository/imports.ts';
import { createItemRepository } from '../repository/items.ts';
import { createMessageRepository } from '../repository/messages.ts';
import { createNodeRepository, type Node } from '../repository/nodes.ts';
import { createPickupRepository } from '../repository/pickup.ts';
import { createSenderRepository } from '../repository/senders.ts';
import { createSuggestionRepository } from '../repository/suggestions.ts';
import { accessFor } from '../test-support/access.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const TOKEN = 'integration-test-token-of-32-chars';
const TAXES = 'claude.ai: tax papers';
const TRIP = 'claude.ai: the trip';

type Called = { isError?: boolean; content: { text?: string }[] };

describe.skipIf(!url)('MCP over HTTP', () => {
  let database: Database;
  let app: ReturnType<typeof createApp>;
  let build: (token: string | null) => ReturnType<typeof createApp>;
  const open: Client[] = [];

  const connect = async (headers: Record<string, string> = {}) => {
    const client = new Client({ name: 'elsewhere', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL('http://localhost:8787/mcp'), {
        requestInit: { headers: { authorization: `Bearer ${TOKEN}`, ...headers } },
        fetch: async (input, init) => app.fetch(new Request(String(input), init)),
      }),
    );
    open.push(client);
    return client;
  };
  const call = async <T>(client: Client, name: string, args: Record<string, unknown>) => {
    const { isError, content } = (await client.callTool({ name, arguments: args })) as Called;
    const text = content[0]?.text ?? '';
    return isError === true ? { refused: text } : { answer: JSON.parse(text) as T };
  };
  const asPerson = async <T>(path: string, body: unknown): Promise<T> => {
    const response = await app.request(`/api${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify(body),
    });
    expect(response.ok).toBe(true);
    return (await response.json()) as T;
  };
  const post = (headers: Record<string, string>, body = '{}') =>
    app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body,
    });
  const project = async () =>
    (await asPerson<Node>('/nodes', { role: 'project', text: 'a project', parentId: null })).id;

  beforeAll(async () => {
    database = createDatabase(url as string);
    await runMigrations(database);
    const settings = { personIdentity: 'person', timeZone: 'UTC' };
    const nodes = createNodeRepository(database, {
      ...settings,
      taskStallAfterMs: 259_200_000,
      handTimeoutMs: 120_000,
    });
    const repository = createItemRepository(database);
    build = (token) =>
      createApp({
        access: accessFor({ token }),
        probeDatabase: database.probe,
        repository,
        answering: createAnsweringRepository(database),
        activity: createActivityRepository(database),
        pickup: createPickupRepository(database, { staleAfterMs: 1_800_000 }),
        nodes,
        suggestions: createSuggestionRepository(database, { nodes, personIdentity: 'person' }),
        imports: createImportRepository(database, settings),
        messages: createMessageRepository(database, { items: repository, personIdentity: 'person' }),
        senders: createSenderRepository(database, { ...settings, activityRetentionMs: 2_592_000_000 }),
        pickupMinIntervalMs: 1_800_000,
        changes: createChanges(),
        personIdentity: 'person',
        // Under a path, as behind a proxy that takes it off.
        mcp: token === null ? null : { baseUrl: 'http://localhost:8787/fuda/', token },
      });
    app = build(TOKEN);
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  afterEach(async () => {
    await Promise.all(open.splice(0).map((client) => client.close()));
  });

  afterAll(async () => {
    await database.close();
  });

  it('asks every tool that acts as somebody, or reads what is theirs, who that is', async () => {
    const { tools } = await (await connect()).listTools();
    const required = (name: string) => tools.find((tool) => tool.name === name)?.inputSchema.required ?? [];

    expect(tools).toHaveLength(20);
    expect(tools.filter(({ name }) => !required(name).includes('sender')).map(({ name }) => name)).toEqual([
      'fuda_list',
      'fuda_show',
      'fuda_node_show',
    ]);
    // A tool whose schema is a choice at the top is refused by the Claude API, with the whole session.
    for (const { inputSchema } of tools) {
      expect(inputSchema.type).toBe('object');
      expect(Object.keys(inputSchema)).not.toEqual(expect.arrayContaining(['oneOf', 'anyOf', 'allOf']));
    }
  });

  it('keeps the conversations of one connection apart', async () => {
    const client = await connect();
    const under = await project();
    const filed = await call<Node>(client, 'fuda_node_add', {
      sender: TAXES,
      role: 'task',
      text: 'sort them',
      parentId: under,
    });
    const id = filed.answer?.id;

    expect(filed.answer).toMatchObject({ addedBy: TAXES });
    expect((await call<Node>(client, 'fuda_task_take', { sender: TAXES, id })).answer).toMatchObject({
      heldBy: TAXES,
    });
    expect(await call(client, 'fuda_task_finish', { sender: TRIP, id })).toHaveProperty('refused');
    expect(
      (await call<{ tasks: Node[] }>(client, 'fuda_task_list', { sender: TRIP, mine: true })).answer?.tasks,
    ).toEqual([]);
    expect((await call<Node>(client, 'fuda_task_finish', { sender: TAXES, id })).answer).toMatchObject({
      taskState: 'done',
      finishedBy: TAXES,
    });
  });

  it('brings what the person wrote to the conversation it was written to', async () => {
    const client = await connect();
    await call(client, 'fuda_activity', { sender: TAXES, text: 'here' });
    await call(client, 'fuda_activity', { sender: TRIP, text: 'here too' });
    await asPerson('/messages', { recipient: TAXES, text: 'the blue folder first', nodeId: await project() });

    const waiting = async (sender: string) =>
      (await call<{ messages: { text: string }[] }>(client, 'fuda_pickup', { sender })).answer?.messages;
    expect(await waiting(TRIP)).toEqual([]);
    expect(await waiting(TAXES)).toMatchObject([{ text: 'the blue folder first' }]);
  });

  it('refuses a call that does not say who it is from, and one from the person', async () => {
    const client = await connect();

    expect((await call(client, 'fuda_activity', { text: 'here' })).refused).toContain('say who you are');
    expect((await call(client, 'fuda_activity', { text: 'here', sender: 'person' })).refused).toContain(
      'a name of your own',
    );
    expect(await call(client, 'fuda_list', {})).toEqual({ answer: { items: [] } });
  });

  it('takes the sender of the connection for a call that names none', async () => {
    const client = await connect({ 'x-fuda-sender': 'my script' });

    expect((await call(client, 'fuda_activity', { text: 'here' })).answer).toMatchObject({
      sender: 'my script',
    });
    expect((await call(client, 'fuda_activity', { text: 'here', sender: TAXES })).answer).toMatchObject({
      sender: TAXES,
    });
  });

  // What hosted assistants speak as this is written: an exchange of hellos first, and then calls that name it.
  it.each(['2025-03-26', '2025-06-18', '2025-11-25'])(
    'answers a client of the %s protocol',
    async (version) => {
      const say = async (method: string, params: unknown) => {
        const response = await post(
          {
            authorization: `Bearer ${TOKEN}`,
            accept: 'application/json, text/event-stream',
            ...(method === 'initialize' ? {} : { 'mcp-protocol-version': version }),
          },
          JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        );
        expect(response.status).toBe(200);
        const text = await response.text();
        return JSON.parse(/^data: (.+)$/m.exec(text)?.[1] ?? text) as { result: Record<string, unknown> };
      };

      const hello = await say('initialize', {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: 'raw', version: '0.0.0' },
      });
      expect(hello.result).toMatchObject({
        protocolVersion: version,
        instructions: expect.stringContaining('"sender"'),
      });
      const { result } = await say('tools/call', {
        name: 'fuda_activity',
        arguments: { sender: TAXES, text: 'here' },
      });
      expect(JSON.stringify(result)).toContain(TAXES);
    },
  );

  it.each([
    ['the name of the person', 'Person'],
    ['a name a header cannot carry', 'caf\u00e9'],
  ])('refuses a connection that goes by %s', async (_, sender) => {
    const response = await post({ authorization: `Bearer ${TOKEN}`, 'x-fuda-sender': sender });

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ reason: 'sender' });
  });

  it('answers a refusal of fuda in its own words', async () => {
    const client = await connect();
    const { refused } = await call(client, 'fuda_node_add', {
      sender: TAXES,
      role: 'task',
      text: 'nowhere',
      parentId: '019ff5f5-a041-7cae-b500-fd404389868b',
    });

    expect(refused).toMatch(/\S/);
    expect(refused).not.toContain('cannot reach');
  });

  it('is there for nobody without the token, nor for a page elsewhere', async () => {
    expect((await post({})).status).toBe(401);
    expect((await post({ authorization: 'Bearer wrong' })).status).toBe(401);
    expect(
      (await post({ authorization: `Bearer ${TOKEN}`, origin: 'https://elsewhere.example' })).status,
    ).toBe(403);
    expect((await post({ authorization: `Bearer ${TOKEN}`, 'sec-fetch-site': 'cross-site' })).status).toBe(
      403,
    );
  });

  it('is not served by a fuda that has no token, which says so', async () => {
    const response = await build(null).request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });

    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ reason: 'no_token' });
  });
});

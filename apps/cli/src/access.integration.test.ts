import { type ChildProcess, spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const TOKEN = 'integration-test-token-of-32-chars';
const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const serverEntry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address !== null ? address.port : 0));
    });
  });

/**
 * The server as it is run, with a token: what the checks read of a request
 * (its body, where it came from) is the runtime's to say, and the unit tests
 * run on another.
 */
describe.skipIf(!url)('a fuda with a token', () => {
  let database: Database;
  let server: ChildProcess;
  let base: string;

  const fuda = (args: string[], token: string) =>
    new Promise<{ out: string; err: string; code: number | null }>((resolve) => {
      const child = spawn('bun', [cliEntry, ...args], {
        env: { ...process.env, FUDA_URL: base, FUDA_SENDER: 'session:a', FUDA_TOKEN: token },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
      child.stdin.end();
      child.on('close', (code) => resolve({ out, err, code }));
    });
  const signIn = (token: string) =>
    fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: base },
      body: JSON.stringify({ token }),
    });

  beforeAll(async () => {
    database = createDatabase(url as string);
    const port = await freePort();
    base = `http://127.0.0.1:${port}`;
    server = spawn('bun', ['run', serverEntry], {
      env: { ...process.env, FUDA_DATABASE_URL: url as string, FUDA_PORT: String(port), FUDA_TOKEN: TOKEN },
      stdio: 'ignore',
    });
    await vi.waitFor(async () => expect((await fetch(`${base}/health`)).ok).toBe(true), {
      timeout: 30_000,
      interval: 200,
    });
    await emptyDatabase(database);
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGTERM');
    await database.close();
  });

  it('answers the command that has it, and tells the one that has not what is missing', async () => {
    const written = await fuda(['activity', 'here'], TOKEN);
    expect(written).toMatchObject({ code: 0 });

    const refused = await fuda(['list'], '');
    expect(refused.code).toBe(1);
    expect(refused.err).toContain('FUDA_TOKEN');
    expect((await fuda(['list'], `${TOKEN}x`)).code).toBe(1);
  });

  it('takes a write with no body by the cookie, and refuses a body that says nothing of its type', async () => {
    const cookie = ((await signIn(TOKEN)).headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const headers = { cookie, origin: base };
    const item = `${base}/api/items/019ff5f5-a041-7cae-b500-fd404389868b/close`;

    // Past the checks, to an item there is not.
    expect((await fetch(item, { method: 'POST', headers })).status).toBe(404);
    expect((await fetch(item, { method: 'POST', headers, body: new Blob(['{}']) })).status).toBe(415);
    expect((await fetch(item, { method: 'POST', headers: { cookie } })).status).toBe(403);
  });

  it('opens the event stream to the cookie and to nobody else', async () => {
    const cookie = ((await signIn(TOKEN)).headers.get('set-cookie') ?? '').split(';')[0] ?? '';
    const open = await fetch(`${base}/api/events`, { headers: { cookie } });

    expect(open.status).toBe(200);
    await open.body?.cancel();
    expect((await fetch(`${base}/api/events`)).status).toBe(401);
  });

  it('serves an agent elsewhere, which names itself in each call', async () => {
    const client = new Client({ name: 'elsewhere', version: '0.0.0' });
    const headers = { authorization: `Bearer ${TOKEN}` };
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }),
    );

    const args = { sender: 'claude.ai: tax papers', text: 'from afar' };
    const written = await client.callTool({ name: 'fuda_activity', arguments: args });
    await client.close();

    expect(written.isError).not.toBe(true);
    expect(JSON.stringify(written.content)).toContain('claude.ai: tax papers');
    expect((await fetch(`${base}/mcp`, { method: 'POST' })).status).toBe(401);
  });

  it('has nobody listening once only the headers of the stream were asked for', async () => {
    const headers = { authorization: `Bearer ${TOKEN}` };
    await fetch(`${base}/api/events?listen=session:fake`, { method: 'HEAD', headers });

    const { senders } = (await (await fetch(`${base}/api/senders`, { headers })).json()) as {
      senders: { sender: string }[];
    };
    expect(senders.map(({ sender }) => sender)).not.toContain('session:fake');
  });

  it('lets no page show the screen in a frame', async () => {
    for (const path of ['/', '/health', '/api/me']) {
      const response = await fetch(`${base}${path}`);
      expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    }
  });

  it('reads no more of a token than one could be long', async () => {
    expect((await signIn('x'.repeat(5000))).status).toBe(413);
  });

  // Last, because it is this address that is then kept waiting.
  it('counts wrong tokens by the address they come from', async () => {
    for (let turn = 0; turn < 10; turn += 1) expect((await signIn('wrong')).status).toBe(401);
    expect((await signIn(TOKEN)).status).toBe(429);
    // Whoever has it already is not kept out by somebody guessing.
    expect((await fuda(['list'], TOKEN)).code).toBe(0);
  });
});

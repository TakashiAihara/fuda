import { Hono } from 'hono';
import { beforeEach, describe, expect, it } from 'vitest';
import type { AccessOptions } from './access.ts';
import { accessFor } from './test-support/access.ts';

const TOKEN = 'a'.repeat(32);
const BASE = 'http://localhost:8787';

/** An app behind the checks that says which of its routes was reached. */
const behind = (options: Partial<AccessOptions> = {}) => {
  const access = accessFor({ baseUrl: BASE, ...options });
  const app = new Hono();
  app.use(access.guard);
  app.post('/api/session', access.signIn);
  app.all('*', (c) => c.text('reached'));
  return app;
};

type Sent = { method?: string; host?: string; body?: string } & Record<string, string | undefined>;

const ask = (app: Hono, path: string, { method = 'GET', body, ...headers }: Sent = {}) =>
  app.request(`${BASE}${path}`, {
    method,
    headers: Object.fromEntries(
      Object.entries(headers).filter((pair): pair is [string, string] => pair[1] !== undefined),
    ),
    ...(body === undefined ? {} : { body }),
  });
const cookieOf = (response: Response) => (response.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
const json = { method: 'POST', 'content-type': 'application/json', body: '{}' };
const bearer = { authorization: `Bearer ${TOKEN}` };
const reason = async (response: Response) => ((await response.json()) as { reason: string }).reason;

describe('the address fuda is asked by', () => {
  const status = async (app: Hono, host: string) => (await ask(app, '/api/items', { host })).status;

  it.each(['localhost:8787', 'LOCALHOST:8787', '127.0.0.1:8787', '[::1]:8787'])('may be %s', async (host) => {
    expect(await status(behind(), host)).toBe(200);
  });

  it.each(['rebound.example', 'rebound.example:8787', 'localhost:9999', 'localhost.evil.example:8787', '@'])(
    'may not be %s, which would let a page rebound to this address read it',
    async (host) => {
      const response = await ask(behind(), '/api/items', { host });
      expect(response.status).toBe(421);
      expect(await reason(response)).toBe('host');
    },
  );

  it('may be what the person opens it by, and what else it was told of', async () => {
    const app = behind({
      baseUrl: 'https://fuda.example',
      allowedHosts: ['192.168.1.10:8787', 'Fuda.Internal'],
    });

    expect(await status(app, 'fuda.example')).toBe(200);
    expect(await status(app, 'fuda.example:443')).toBe(200);
    expect(await status(app, '192.168.1.10:8787')).toBe(200);
    expect(await status(app, 'fuda.internal')).toBe(200);
    expect(await status(app, '192.168.1.10')).toBe(421);
    // The healthcheck and the command on the same machine.
    expect(await status(app, 'localhost:8787')).toBe(200);
  });

  it('may be any loopback name on the port compose publishes, when that is another', async () => {
    const app = behind({ baseUrl: 'http://localhost:9000' });

    expect(await status(app, '127.0.0.1:9000')).toBe(200);
    expect(await status(app, 'localhost:8787')).toBe(200);
  });

  it('may be a loopback name on the port the LAN address of a compose is published on', async () => {
    const app = behind({ baseUrl: 'http://192.168.1.10:9000' });
    expect(await status(app, 'localhost:9000')).toBe(200);
  });

  it('is checked for everything, the health check included', async () => {
    expect((await ask(behind(), '/health', { host: 'rebound.example' })).status).toBe(421);
  });
});

describe('a write', () => {
  it.each(['text/plain', 'application/x-www-form-urlencoded', 'text/plain; application/json'])(
    'has to be JSON, which another page cannot send unasked: not %s',
    async (type) => {
      const response = await ask(behind(), '/api/items', { ...json, 'content-type': type });
      expect(response.status).toBe(415);
      expect(await reason(response)).toBe('content_type');
    },
  );

  it('may not have a body that says nothing of its type', async () => {
    const untyped = new Request(`${BASE}/api/items`, { method: 'POST', body: new Blob(['{}']) });
    expect(untyped.headers.get('content-type')).toBeNull();
    expect((await behind().request(untyped)).status).toBe(415);
  });

  it('may have no body at all, as closing an item does', async () => {
    expect((await ask(behind(), '/api/items/1/close', { method: 'POST' })).status).toBe(200);
    expect((await ask(behind(), '/api/nodes/1', { method: 'DELETE' })).status).toBe(200);
  });

  it('may say which charset its JSON is in', async () => {
    const type = 'application/json; charset=utf-8';
    expect((await ask(behind(), '/api/items', { ...json, 'content-type': type })).status).toBe(200);
  });

  it.each(['https://elsewhere.example', 'null', 'http://localhost:3000', 'https://localhost:8787'])(
    'is refused from a page at %s',
    async (origin) => {
      for (const sent of [json, { method: 'POST' }, { method: 'DELETE' }]) {
        const response = await ask(behind(), '/api/items', { ...sent, origin });
        expect(response.status).toBe(403);
        expect(await reason(response)).toBe('origin');
      }
    },
  );

  it.each([BASE, 'http://127.0.0.1:8787', 'http://192.168.1.10:8787'])(
    'is taken from a page at %s, which is one of its own',
    async (origin) => {
      const app = behind({ allowedHosts: ['192.168.1.10:8787'] });
      const { host } = new URL(origin);
      expect((await ask(app, '/api/items', { ...json, host, origin })).status).toBe(200);
    },
  );

  it('is taken from a listed address over http too, where the base URL is https', async () => {
    const app = behind({ baseUrl: 'https://fuda.example', allowedHosts: ['192.168.1.10:8787'] });
    const direct = { host: '192.168.1.10:8787', origin: 'http://192.168.1.10:8787' };

    expect((await ask(app, '/api/items', { ...json, ...direct })).status).toBe(200);
    // And past the proxy, which may put its own name for fuda in Host.
    const proxied = { host: 'localhost:8787', origin: 'https://fuda.example' };
    expect((await ask(app, '/api/items', { ...json, ...proxied })).status).toBe(200);
  });

  it('is taken from a loopback name over https too, where that is how fuda is served', async () => {
    const app = behind({ baseUrl: 'https://fuda.example' });
    for (const host of ['localhost', 'localhost:443', '127.0.0.1', 'localhost:8787']) {
      // As a browser writes it, which leaves 443 out.
      const sent = { ...json, host, origin: new URL(`https://${host}`).origin };
      expect((await ask(app, '/api/items', sent)).status).toBe(200);
    }
  });

  it('is refused from http on a name alone, which is port 80 and another program, where fuda is on 443', async () => {
    const app = behind({ baseUrl: 'https://fuda.example' });
    const sent = { ...json, host: 'localhost', origin: 'http://localhost' };
    expect((await ask(app, '/api/items', sent)).status).toBe(403);
  });

  it('is refused from a program on this machine that only shares a port with the base URL', async () => {
    const app = behind({ baseUrl: 'http://fuda.example' });
    const sent = { ...json, host: 'fuda.example', origin: 'http://localhost' };
    expect((await ask(app, '/api/items', sent)).status).toBe(403);
  });

  it('is taken from what sends no Origin, as the command does not', async () => {
    expect((await ask(behind(), '/api/items', json)).status).toBe(200);
  });
});

describe('a page elsewhere', () => {
  it.each(['cross-site', 'same-site'])(
    'cannot have anything asked of the API, as the browser says it is %s',
    async (site) => {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const sent = { method, 'sec-fetch-site': site };
        expect((await ask(behind(), '/api/events?listen=session:fake', sent)).status).toBe(403);
      }
      expect((await ask(behind(), '/api/me', { origin: 'https://elsewhere.example' })).status).toBe(403);
    },
  );

  it('can link to the screen, but not show it in a frame', async () => {
    const response = await ask(behind(), '/', { 'sec-fetch-site': 'cross-site' });

    expect(response.status).toBe(200);
    expect(response.headers.get('content-security-policy')).toBe("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });

  it('is not what the screen or the command is', async () => {
    expect((await ask(behind(), '/api/me', { 'sec-fetch-site': 'same-origin' })).status).toBe(200);
    expect((await ask(behind(), '/api/me', { 'sec-fetch-site': 'none' })).status).toBe(200);
    expect((await ask(behind(), '/api/me')).status).toBe(200);
  });
});

describe('with a token', () => {
  let app: Hono;
  const signIn = (token: string, more: Sent = {}) =>
    ask(app, '/api/session', { ...json, origin: BASE, body: JSON.stringify({ token }), ...more });

  beforeEach(() => {
    app = behind({ token: TOKEN });
  });

  it.each(['/api/items', '/api/events', '/api/me', '/index.html', '/assets'])(
    'refuses %s without it',
    async (path) => {
      const response = await ask(app, path);
      expect(response.status).toBe(401);
      expect(await reason(response)).toBe('token');
    },
  );

  it.each(['/', '/?item=1', '/health', '/assets/x.js'])(
    'answers %s, which holds nothing of anybody’s',
    async (path) => {
      expect((await ask(app, path)).status).toBe(200);
    },
  );

  it('does not take a write at a path that may be read without it', async () => {
    expect((await ask(app, '/', json)).status).toBe(401);
    expect((await ask(app, '/assets/x.js', json)).status).toBe(401);
  });

  it('takes it as a bearer header, for reading and for writing', async () => {
    expect((await ask(app, '/api/items', bearer)).status).toBe(200);
    expect((await ask(app, '/api/items', { ...json, ...bearer })).status).toBe(200);
  });

  it.each([`Bearer ${TOKEN}a`, `Bearer ${TOKEN.slice(1)}`, `Basic ${TOKEN}`, TOKEN, 'Bearer '])(
    'does not take the header %s',
    async (authorization) => {
      expect((await ask(app, '/api/items', { authorization })).status).toBe(401);
    },
  );

  it('still refuses another page’s write and another name', async () => {
    const write = { ...json, ...bearer };
    expect((await ask(app, '/api/items', { ...write, origin: 'https://elsewhere.example' })).status).toBe(
      403,
    );
    expect((await ask(app, '/api/items', { ...write, host: 'rebound.example' })).status).toBe(421);
  });

  it('gives a browser a cookie for it, which is not the token', async () => {
    const response = await signIn(TOKEN);
    const set = response.headers.get('set-cookie') ?? '';

    expect(response.status).toBe(204);
    expect(set).toMatch(/HttpOnly/);
    expect(set).toMatch(/SameSite=Strict/);
    expect(set).not.toMatch(/Secure|Max-Age|Expires/);
    expect(set).not.toContain(TOKEN);

    const cookie = cookieOf(response);
    expect((await ask(app, '/api/events', { cookie })).status).toBe(200);
    expect((await ask(app, '/api/items', { ...json, cookie, origin: BASE })).status).toBe(200);
  });

  it('does not take a write with the cookie that says nothing of where it is from', async () => {
    const cookie = cookieOf(await signIn(TOKEN));
    const response = await ask(app, '/api/items', { ...json, cookie });

    expect(response.status).toBe(403);
    expect((await ask(app, '/api/items', { ...json, cookie, ...bearer })).status).toBe(200);
  });

  it('keeps the cookie to https where that is what fuda is opened by', async () => {
    app = behind({ token: TOKEN, baseUrl: 'https://fuda.example' });
    const response = await signIn(TOKEN, { host: 'fuda.example', origin: 'https://fuda.example' });
    expect(response.headers.get('set-cookie')).toMatch(/Secure/);
  });

  it('ends every cookie when it is replaced', async () => {
    const cookie = cookieOf(await signIn(TOKEN));
    expect((await ask(behind({ token: 'b'.repeat(32) }), '/api/items', { cookie })).status).toBe(401);
    expect((await ask(app, '/api/items', { cookie: 'fuda_session_8787=made-up' })).status).toBe(401);
  });

  it('gives each fuda on a host its own cookie, since a browser keeps one jar for all its ports', async () => {
    const other = { host: '127.0.0.1:9000', origin: 'http://127.0.0.1:9000' };
    app = behind({ token: TOKEN, baseUrl: 'http://127.0.0.1:9000' });

    expect(cookieOf(await signIn(TOKEN))).toMatch(/^fuda_session_8787=/);
    expect(cookieOf(await signIn(TOKEN, other))).toMatch(/^fuda_session_9000=/);
  });

  it('is not given away by a wrong one or by something else entirely', async () => {
    for (const body of ['{"token":"wrong"}', '{}', '{', 'null']) {
      const response = await ask(app, '/api/session', { ...json, body });
      expect(response.status).toBe(401);
      expect(response.headers.get('set-cookie')).toBeNull();
    }
  });

  it('is not asked about more than ten wrong times a minute from one address', async () => {
    let now = 0;
    let address = '192.0.2.1';
    app = behind({ token: TOKEN, now: () => now, addressOf: () => address });

    for (let turn = 0; turn < 10; turn += 1) expect((await signIn('wrong')).status).toBe(401);
    expect((await signIn(TOKEN)).status).toBe(429);

    address = '192.0.2.2';
    expect((await signIn(TOKEN)).status).toBe(204);

    address = '192.0.2.1';
    now = 59_999;
    expect((await signIn(TOKEN)).status).toBe(429);
    now = 60_000;
    expect((await signIn(TOKEN)).status).toBe(204);
  });
});

import type { Context, MiddlewareHandler } from 'hono';
import { getCookie, setCookie } from 'hono/cookie';
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';

/**
 * Who may ask fuda anything.
 *
 * Three of the checks are about a page the person visits elsewhere, and hold
 * with or without a token: Host stops a name that was pointed at fuda's address
 * from reading it, content type and Origin stop a form or a script from writing
 * to it. The token is for everybody else who can reach the port.
 */
export type AccessOptions = {
  baseUrl: string;
  port: number;
  /** `host[:port]` people also open fuda by, as a browser writes it. */
  allowedHosts: readonly string[];
  token: string | null;
  /** Where a request came from, which is what wrong tokens are counted by. */
  addressOf: (c: Context) => string;
  now?: () => number;
};

const LOOPBACK = ['localhost', '127.0.0.1', '[::1]'];
const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** Another port of the same machine is the same site, and another program. */
const ELSEWHERE = new Set(['cross-site', 'same-site']);
const WRONG_AT_MOST = 10;
const WRONG_WITHIN_MS = 60_000;

/** The one asked for, or nothing where a request (HTTP/1.0) names none. */
const hostOf = (c: Context) =>
  (c.req.header('host') ?? URL.parse(c.req.url)?.host ?? '').trim().toLowerCase();

/** By port, because a browser's cookies are not: two fudas on one host would take each other's. */
const cookieName = (c: Context) => `fuda_session_${/:(\d+)$/.exec(hostOf(c))?.[1] ?? 'default'}`;

const sessionSchema = z.object({ token: z.string() });

/** As a browser writes it: lower case, and no port where it is the scheme's own. */
const written = (scheme: string, host: string) => URL.parse(`${scheme}//${host}`)?.host;

/** Hashed first, so that neither where they differ nor how long they are shows in the time it takes. */
const same = (a: string, b: string) =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

/** What is answered without the token: the screen, which has nothing in it until it asks, and what it asks with. */
const needsNone = (c: Context) => {
  const { method, path } = c.req;
  if (method === 'POST') return path === '/api/session';
  return (
    (method === 'GET' || method === 'HEAD') &&
    (path === '/' || path === '/health' || path.startsWith('/assets/'))
  );
};

/** Counts wrong tokens by address, and forgets an address a minute after its first one. */
function createTries(now: () => number) {
  const wrong = new Map<string, { count: number; since: number }>();

  const current = (address: string) => {
    const seen = wrong.get(address);
    return seen === undefined || now() - seen.since >= WRONG_WITHIN_MS ? undefined : seen;
  };

  return {
    spent: (address: string) => (current(address)?.count ?? 0) >= WRONG_AT_MOST,
    failed(address: string) {
      for (const [other, { since }] of wrong) {
        if (now() - since >= WRONG_WITHIN_MS) wrong.delete(other);
      }
      const seen = current(address) ?? { count: 0, since: now() };
      wrong.set(address, { ...seen, count: seen.count + 1 });
    },
  };
}

export function createAccess(options: AccessOptions) {
  const { token, addressOf, now = Date.now } = options;
  const base = new URL(options.baseUrl);

  // The port it listens on, and the one compose publishes it on, which the base
  // URL names.
  const ports = new Set([String(options.port), base.port || (base.protocol === 'https:' ? '443' : '80')]);
  const loopback = LOOPBACK.flatMap((name) =>
    [...ports].flatMap((port) => [
      new URL(`http://${name}:${port}`),
      new URL(`${base.protocol}//${name}:${port}`),
    ]),
  );
  // Over http as well as https: a fuda behind TLS is still opened directly by
  // the addresses of its own network.
  const allowed = options.allowedHosts.flatMap((host) => [
    new URL(`http://${host}`),
    new URL(`https://${host}`),
  ]);

  const hosts = new Set([base.host, ...[...loopback, ...allowed].map(({ host }) => host)]);
  const origins = new Set([base, ...allowed].map(({ origin }) => origin));

  // Not the token itself, so that a cookie that got out does not give it away;
  // and made from it, so that a new token ends every cookie.
  const cookie = token === null ? null : createHmac('sha256', token).update('fuda_session').digest('hex');
  const tries = createTries(now);

  const knowsHost = (host: string) => hosts.has(host) || hosts.has(written(base.protocol, host) ?? '');

  // A loopback page is fuda's only when it is the address asked: on any other
  // port it is some other program on that machine.
  const knowsOrigin = (origin: string, host: string) =>
    origins.has(origin) ||
    loopback.some((address) => address.host === written(address.protocol, host) && address.origin === origin);

  const hasBearer = (c: Context) => {
    const sent = /^bearer +(.+)$/i.exec(c.req.header('authorization') ?? '')?.[1];
    return token !== null && sent !== undefined && same(sent, token);
  };

  const hasCookie = (c: Context) => {
    const sent = getCookie(c, cookieName(c));
    return cookie !== null && sent !== undefined && same(sent, cookie);
  };

  /** What is wrong with a request, as the answer to it, or nothing. */
  const refusal = (c: Context): Response | null => {
    const host = hostOf(c);
    if (!knowsHost(host)) {
      return c.json(
        {
          error:
            'fuda does not answer to this address. Open it by FUDA_BASE_URL, or add this host to FUDA_ALLOWED_HOSTS',
          reason: 'host',
        },
        421,
      );
    }

    const origin = c.req.header('origin');

    if (WRITES.has(c.req.method)) {
      const type = c.req.header('content-type')?.split(';')[0]?.trim().toLowerCase();

      // A page elsewhere can send a body of no type at all without asking, so
      // that is refused like a wrong one.
      if (type === undefined ? c.req.raw.body !== null : type !== 'application/json') {
        return c.json({ error: 'a body has to be application/json', reason: 'content_type' }, 415);
      }
    }
    // Reading too, which a page elsewhere gets no answer from but which can still
    // do something, as listening does. It says where it is only in some requests;
    // browsers say of the others that they are from elsewhere.
    if (
      (origin !== undefined && !knowsOrigin(origin, host)) ||
      ((c.req.path.startsWith('/api/') || c.req.path === '/mcp') &&
        ELSEWHERE.has(c.req.header('sec-fetch-site') ?? ''))
    ) {
      return c.json({ error: 'this page may not ask fuda anything', reason: 'origin' }, 403);
    }

    if (token === null || needsNone(c) || hasBearer(c)) return null;

    if (!hasCookie(c)) {
      c.header('www-authenticate', 'Bearer');
      return c.json({ error: 'this fuda needs its token, as FUDA_TOKEN', reason: 'token' }, 401);
    }
    // Every browser that sends the cookie says where a write comes from.
    if (WRITES.has(c.req.method) && origin === undefined) {
      return c.json({ error: 'a write with the cookie has to carry its Origin', reason: 'origin' }, 403);
    }
    return null;
  };

  const guard: MiddlewareHandler = async (c, next) => {
    // In a frame, a page elsewhere could have the person click what it does not show.
    c.header('content-security-policy', "frame-ancestors 'none'");
    c.header('x-frame-options', 'DENY');

    return refusal(c) ?? (await next());
  };

  /** The token for a cookie: a browser cannot put a header on a page load or on the event stream. */
  const signIn = async (c: Context) => {
    if (token === null || cookie === null) return c.body(null, 204);

    // Read first: nothing may come between counting and comparing.
    const sent = sessionSchema.safeParse(await c.req.json().catch(() => null));
    const address = addressOf(c);
    if (tries.spent(address)) {
      return c.json({ error: 'too many wrong tokens. Try again in a minute', reason: 'too_many' }, 429);
    }

    if (!sent.success || !same(sent.data.token, token)) {
      tries.failed(address);
      return c.json({ error: 'that is not the token', reason: 'token' }, 401);
    }

    setCookie(c, cookieName(c), cookie, {
      httpOnly: true,
      sameSite: 'Strict',
      secure: base.protocol === 'https:',
      path: '/',
    });
    return c.body(null, 204);
  };

  return { guard, signIn };
}

export type Access = ReturnType<typeof createAccess>;

import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { notifyOnce, type NotificationMessage, type NotifyDeps } from './notify.ts';
import { createNoneTarget, createWebhookTarget } from './notify-targets.ts';
import { type FakeServer, listen, refusedUrl } from './test-support/http-server.ts';

const message: NotificationMessage = {
  kind: 'new',
  count: 3,
  url: 'https://fuda.example.internal',
  items: [{ id: 'item-1', summary: '承認してください' }],
};

const open: FakeServer[] = [];

const serve = async (...args: Parameters<typeof listen>) => {
  const server = await listen(...args);
  open.push(server);

  return server;
};

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((server) => server.close()));
});

describe('the none target', () => {
  it('accepts a message and does nothing with it', async () => {
    await expect(createNoneTarget().deliver(message)).resolves.toBeUndefined();
  });
});

describe('the webhook target', () => {
  it('POSTs the message as JSON', async () => {
    const server = await serve((_, response) => response.writeHead(200).end());

    await createWebhookTarget({ url: server.url, timeoutMs: 5000 }).deliver(message);

    expect(server.received).toHaveLength(1);
    expect(server.received[0]?.method).toBe('POST');
    expect(server.received[0]?.headers['content-type']).toBe('application/json');
    expect(JSON.parse(server.received[0]?.body ?? '')).toEqual(message);
  });

  it.each([200, 204, 299])('takes %i as delivered', async (status) => {
    const server = await serve((_, response) => response.writeHead(status).end());

    await expect(
      createWebhookTarget({ url: server.url, timeoutMs: 5000 }).deliver(message),
    ).resolves.toBeUndefined();
  });

  it.each([300, 400, 404, 500, 503])('fails on a %i answer', async (status) => {
    const server = await serve((_, response) => response.writeHead(status).end());

    await expect(
      createWebhookTarget({ url: server.url, timeoutMs: 5000 }).deliver(message),
    ).rejects.toThrow();
    expect(server.received).toHaveLength(1);
  });

  it('posts to exactly the configured url, path and query included', async () => {
    const requested: (string | undefined)[] = [];
    const server = await serve((request, response) => {
      requested.push(request.url);
      response.writeHead(200).end();
    });
    const url = server.url.replace('/hook', '/a/b?token=x&y=1');

    await createWebhookTarget({ url, timeoutMs: 5000 }).deliver(message);

    expect(requested).toEqual(['/a/b?token=x&y=1']);
  });

  it('names the status when the answer is not a 2xx', async () => {
    const server = await serve((_, response) => response.writeHead(503).end());

    await expect(createWebhookTarget({ url: server.url, timeoutMs: 5000 }).deliver(message)).rejects.toThrow(
      'the webhook answered 503',
    );
  });

  it('fails on a server that answers after twice the timeout', async () => {
    const server = await serve((_, response) => {
      setTimeout(() => response.writeHead(200).end(), 700);
    });

    await expect(createWebhookTarget({ url: server.url, timeoutMs: 350 }).deliver(message)).rejects.toThrow();
  });

  it('succeeds on a server that answers well within the timeout', async () => {
    const server = await serve((_, response) => {
      setTimeout(() => response.writeHead(200).end(), 300);
    });

    await expect(
      createWebhookTarget({ url: server.url, timeoutMs: 1500 }).deliver(message),
    ).resolves.toBeUndefined();
  });

  it('fails when nothing is listening', async () => {
    const url = await refusedUrl();

    await expect(createWebhookTarget({ url, timeoutMs: 5000 }).deliver(message)).rejects.toThrow();
  });

  it('does not follow a redirect, and fails', async () => {
    const elsewhere = await serve((_, response) => response.writeHead(200).end());
    const server = await serve((_, response) => response.writeHead(302, { location: elsewhere.url }).end());

    await expect(
      createWebhookTarget({ url: server.url, timeoutMs: 5000 }).deliver(message),
    ).rejects.toThrow();

    expect(server.received).toHaveLength(1);
    expect(elsewhere.received).toHaveLength(0);
  });

  it('gives up on a server that never answers, after the timeout and not long after', async () => {
    const server = await serve(() => {});
    const started = Date.now();

    await expect(createWebhookTarget({ url: server.url, timeoutMs: 150 }).deliver(message)).rejects.toThrow();

    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

const HIDDEN = 'hook-path-4f9a';

const everythingAbout = (error: unknown) =>
  [String(error), inspect(error, { depth: 10 }), (error as Error).stack ?? ''].join('\n');

const leaks = (text: string, url: string) => {
  const parsed = new URL(url);

  return [url, parsed.host, parsed.pathname, HIDDEN, parsed.port].filter((needle) => text.includes(needle));
};

const hidden = (url: string) => url.replace('/hook', `/${HIDDEN}?k=v`);

const scenarios: [string, () => Promise<{ url: string; timeoutMs: number; expected: string }>][] = [
  [
    'a refused connection',
    async () => ({ url: hidden(await refusedUrl()), timeoutMs: 5000, expected: 'the webhook' }),
  ],
  [
    'a 500 answer',
    async () => {
      const server = await serve((_, response) => response.writeHead(500).end());

      return { url: hidden(server.url), timeoutMs: 5000, expected: 'the webhook answered 500' };
    },
  ],
  [
    'a timeout',
    async () => {
      const server = await serve(() => {});

      return { url: hidden(server.url), timeoutMs: 150, expected: 'the webhook' };
    },
  ],
];

describe('the webhook target keeps its address out of failures', () => {
  it.each(scenarios)('says what failed but not where, for %s', async (_, setup) => {
    const { url, timeoutMs, expected } = await setup();
    const error = await createWebhookTarget({ url, timeoutMs })
      .deliver(message)
      .then(
        () => expect.unreachable('the delivery must fail'),
        (rejected: unknown) => rejected,
      );

    expect((error as Error).message).toContain(expected);
    expect(leaks(everythingAbout(error), url)).toEqual([]);
  });

  it.each(scenarios)(
    'logs nothing that names the address, for %s, when a pass reports it',
    async (_, setup) => {
      const { url, timeoutMs } = await setup();
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      const deps = {
        notifications: {
          findNew: async () => [{ id: 's1', itemId: 'i1', summary: 'x' }],
          findReminders: async () => [],
          stampNotified: async () => {},
          stampReminded: async () => {},
        },
        target: createWebhookTarget({ url, timeoutMs }),
        baseUrl: 'https://fuda.example.internal',
        content: 'count',
      } as unknown as NotifyDeps;

      await notifyOnce(deps, new Date());

      expect(logged).toHaveBeenCalled();
      expect(
        leaks(
          logged.mock.calls
            .flat()
            .map((arg) => inspect(arg, { depth: 10 }))
            .join('\n'),
          url,
        ),
      ).toEqual([]);
    },
  );
});

/** A stubbed fetch whose body only counts as handled once it is read to the end or cancelled. */
const answering = (status: number) => {
  const state = { read: false, cancelled: false };
  let sent = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent) {
        state.read = true;
        controller.close();
      } else {
        sent = true;
        controller.enqueue(new TextEncoder().encode('ok'));
      }
    },
    cancel() {
      state.cancelled = true;
    },
  });

  vi.stubGlobal('fetch', async () => new Response(body, { status }));

  return state;
};

describe('the webhook target and the answer body', () => {
  // 204 is left out: a 204 cannot carry a body, so the stub could not build one.
  it.each([200, 500])('reads or cancels the body of a %i answer before it returns', async (status) => {
    const state = answering(status);

    await createWebhookTarget({ url: 'http://127.0.0.1:1/hook', timeoutMs: 5000 })
      .deliver(message)
      .catch(() => {});

    expect(state.read || state.cancelled).toBe(true);
  });
});

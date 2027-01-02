import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, ServerError } from './client.ts';

const config = { url: 'http://fuda.test', sender: 'session:me', token: null };

const refusedWith = async (status: number, body: unknown) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );

  return createClient(config)
    .show('x')
    .then(
      () => expect.unreachable('a refusal must throw'),
      (error: unknown) => error as ServerError,
    );
};

afterEach(() => vi.unstubAllGlobals());

describe('what a refusal says', () => {
  it('joins a nested path with dots', async () => {
    const error = await refusedWith(400, {
      error: 'invalid item',
      problems: [{ path: ['sections', 0, 'body'], message: 'required' }],
    });

    expect(error.status).toBe(400);
    expect(error.message).toBe('invalid item\nsections.0.body: required');
  });

  it('puts each problem on its own line, in order', async () => {
    const error = await refusedWith(400, {
      error: 'invalid item',
      problems: [
        { path: ['summary'], message: 'too short' },
        { path: ['sections'], message: 'empty' },
      ],
    });

    expect(error.message).toBe('invalid item\nsummary: too short\nsections: empty');
  });

  it('keeps a problem that has no path', async () => {
    const error = await refusedWith(400, { error: 'invalid item', problems: [{ message: 'bad' }] });

    expect(error.message).toBe('invalid item\nbad');
  });

  it('names the path alone for a problem with no message', async () => {
    const error = await refusedWith(400, { error: 'invalid item', problems: [{ path: ['summary'] }] });

    expect(error.message).toBe('invalid item\nsummary');
  });

  it('says only the error when there are no problems', async () => {
    const error = await refusedWith(409, { error: 'closed' });

    expect(error.message).toBe('closed');
  });

  it('falls back to the status when the body has no error', async () => {
    const error = await refusedWith(503, {});

    expect(error.message).toBe('fuda answered 503');
  });
});

describe('a sender that is not a string', () => {
  it('is not taken for a claim: the item goes out as the configured sender', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).write({ summary: 's', sections: [], sender: 42 });

    const sent = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as { sender: unknown };

    expect(sent.sender).toBe('session:me');
  });
});

describe('an item that is not an object', () => {
  it('goes out as it is, for the server to refuse', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).write(7 as never);

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('7');
  });
});

describe('an item that is an array', () => {
  it('goes out unchanged, with no sender added, for the server to refuse', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).write([1, 2] as never);

    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('[1,2]');
  });
});

describe('a problem that is not an object', () => {
  it('is skipped, leaving the error alone', async () => {
    const error = await refusedWith(400, { error: 'invalid item', problems: ['bad'] });

    expect(error.message).toBe('invalid item');
  });
});

describe('a refusal body that is not the shape it should be', () => {
  it.each([
    ['problems is a string', { error: 'invalid item', problems: 'oops' }],
    ['problems holds a null', { error: 'invalid item', problems: [null] }],

    [
      'a problem path is a string',
      { error: 'invalid item', problems: [{ path: 'summary', message: 'bad' }] },
    ],
  ])('still refuses with the status and the error when %s', async (_name, body) => {
    const error = await refusedWith(400, body);

    expect(error).toBeInstanceOf(ServerError);
    expect(error.name).toBe('ServerError');
    expect(error.status).toBe(400);
    expect(error.message.split('\n')[0]).toBe('invalid item');
  });
});

describe('an attribution key that the query cannot carry', () => {
  it('is refused naming the key, and nothing is sent', async () => {
    const fetchMock = vi.fn(async () => new Response('{"items":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createClient(config).list({ attribution: [['a:b', 'c']] })).rejects.toThrow(/a:b/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('the closed list', () => {
  it('sends no state of its own, so every closed item comes back; an asked-for state still goes', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request) => new Response('{"items":[]}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).list({ closed: true, search: 'gryphon' });
    await createClient(config).list({ closed: true, state: 'unanswered' });

    const [first, second] = fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams);

    expect(first?.has('state')).toBe(false);
    expect(first?.get('closed')).toBe('true');
    expect(second?.get('state')).toBe('unanswered');
  });
});

describe('a search', () => {
  it('goes to the server as search, with what it contains kept literal', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request) => new Response('{"items":[]}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).list({ search: '50% & 予算=1', closed: true });

    const params = new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams;

    expect(params.get('search')).toBe('50% & 予算=1');
    expect(params.get('closed')).toBe('true');
  });

  it('sends an empty or padded search as given, for the server to refuse or trim', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request) => new Response('{"items":[]}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).list({ search: '' });
    await createClient(config).list({ search: '  Otter ' });

    const sent = fetchMock.mock.calls.map((call) => new URL(String(call[0])).searchParams.get('search'));

    // An empty search silently dropped would list everything.
    expect(sent).toEqual(['', '  Otter ']);
  });

  it('is left out of the query when it is not asked for', async () => {
    const fetchMock = vi.fn(
      async (_url: string | URL | Request) => new Response('{"items":[]}', { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchMock);

    await createClient(config).list({ state: 'all' });

    expect(new URL(String(fetchMock.mock.calls[0]?.[0])).searchParams.has('search')).toBe(false);
  });
});

describe('an empty attribution key', () => {
  it('is refused saying so, and nothing is sent', async () => {
    const fetchMock = vi.fn(async () => new Response('{"items":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(createClient(config).list({ attribution: [['', 'c']] })).rejects.toThrow(
      'attribution key cannot be empty',
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('what a write answers', () => {
  it('keeps pickedUp, the requests the write took, beside the item', async () => {
    const answer = { id: 'item-1', summary: 's', sections: [], pickedUp: [{ id: 'section-9' }] };

    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify(answer), { status: 201 })),
    );

    expect(await createClient(config).write({ summary: 's', sections: [] })).toEqual(answer);
  });
});

describe('a fuda with a token', () => {
  it('gets it with every request, beside what the request carries itself', async () => {
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ items: [] }));
    vi.stubGlobal('fetch', fetchMock);
    const client = createClient({ ...config, token: 'secret' });

    await client.list();
    await client.write({ summary: 's', sections: [] });

    expect(fetchMock.mock.calls.map(([, init]) => init.headers)).toEqual([
      { authorization: 'Bearer secret' },
      { authorization: 'Bearer secret', 'content-type': 'application/json' },
    ]);
  });
});

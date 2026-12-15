import { afterEach, describe, expect, it, vi } from 'vitest';
import { createClient, ServerError } from './client.ts';

const config = { url: 'http://fuda.test', sender: 'session:me' };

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

    expect(error.message).toBe('invalid item\n: bad');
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

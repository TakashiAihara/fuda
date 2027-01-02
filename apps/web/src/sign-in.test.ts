import { QueryClient, QueryObserver } from '@tanstack/react-query';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Refused } from './api.ts';
import { noticingTokenNeeded, signIn } from './sign-in.ts';

const answers = (...responses: (() => Response)[]) => {
  const fetchMock = vi.fn(async (_path: string, _init?: RequestInit) => {
    const next = responses.shift();
    if (next === undefined) throw new TypeError('fetch failed');
    return next();
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
};
const me = () => Response.json({ identity: 'person' });
const refused = (status: number) => () => Response.json({ error: 'no' }, { status });
const signedIn = () => new Response(null, { status: 204 });

afterEach(() => vi.unstubAllGlobals());

describe('giving fuda its token', () => {
  it('sends it in the body, never in the address', async () => {
    const fetchMock = answers(signedIn, me);

    expect(await signIn('a secret')).toBeNull();
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/session');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{"token":"a secret"}');
  });

  it('says what is wrong: the token, too many of them, or the connection', async () => {
    answers(refused(401));
    expect(await signIn('x')).toMatch(/not the token/);
    answers(refused(429));
    expect(await signIn('x')).toMatch(/in a minute/);
    answers(refused(500));
    expect(await signIn('x')).toMatch(/500/);
    answers();
    expect(await signIn('x')).toMatch(/could not be reached/);
  });

  it('says so when the browser did not keep the cookie, rather than asking for the token again', async () => {
    answers(signedIn, refused(401));
    expect(await signIn('x')).toMatch(/did not keep/);
  });
});

describe('a cookie that stops being good while the screen is open', () => {
  it('has who the person is asked again, whichever question hears of it first', async () => {
    const client: QueryClient = new QueryClient({
      ...noticingTokenNeeded(() => client),
      defaultOptions: { queries: { retry: false } },
    });
    const person = vi.fn(async () => 'person');
    const watching = new QueryObserver(client, {
      queryKey: ['person'],
      queryFn: person,
      staleTime: Infinity,
    });
    const stop = watching.subscribe(() => undefined);
    await vi.waitFor(() => expect(watching.getCurrentResult().data).toBe('person'));

    const failing = (error: Error) =>
      client.fetchQuery({ queryKey: ['items'], queryFn: () => Promise.reject(error) }).catch(() => undefined);

    await failing(new Refused(500, 'broken'));
    expect(person).toHaveBeenCalledTimes(1);

    person.mockRejectedValue(new Refused(401, 'needs its token'));
    await failing(new Refused(401, 'needs its token'));
    await vi.waitFor(() => expect(watching.getCurrentResult().error).toMatchObject({ status: 401 }));
    // And its own refusal does not have it asked again.
    expect(person).toHaveBeenCalledTimes(2);

    // Nor does one that was still on its way: asked afresh, it would take the
    // field away from whoever is typing in it.
    await failing(new Refused(401, 'needs its token'));
    expect(person).toHaveBeenCalledTimes(2);
    expect(watching.getCurrentResult().error).toMatchObject({ status: 401 });
    stop();
  });
});

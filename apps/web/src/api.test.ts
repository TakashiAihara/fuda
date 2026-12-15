import { afterEach, describe, expect, it, vi } from 'vitest';
import { complaint, listActivity, listItems, noteFor, noteShown, personIdentity, Refused } from './api.ts';

describe('what a refused answer says', () => {
  it('repeats what the server said, because it knows what is wrong', () => {
    expect(complaint(new Refused(400, 'x is not one of the options offered'))).toBe(
      'x is not one of the options offered',
    );
    expect(complaint(new Refused(403, 'this is waiting on session:worker, not on person'))).toContain(
      'waiting on session:worker',
    );
  });

  it('says the section changed rather than who changed it', () => {
    // A 409 does not say whether somebody answered it or somebody postponed it,
    // so naming either would be a guess about another actor's intent.
    expect(complaint(new Refused(409, 'this is no longer waiting for an answer'))).toBe(
      'not recorded: this section changed while it was open, so it is being reloaded — have another look',
    );
  });

  it('says the answer may not have got there when the connection broke', () => {
    // The request may have been recorded before the reply was lost, so saying
    // it did not reach fuda would be a verdict nobody can give.
    expect(complaint(new TypeError('fetch failed'))).toBe(
      'the answer may not have reached fuda — what is shown is what fuda last said it holds',
    );
  });

  it('says the same about a server error, which can follow a write that happened', () => {
    expect(complaint(new Refused(503, 'fuda answered 503'))).toBe(
      'the answer may not have reached fuda — what is shown is what fuda last said it holds',
    );
    expect(complaint(new Refused(500, 'fuda answered 500'))).toBe(
      'the answer may not have reached fuda — what is shown is what fuda last said it holds',
    );
  });

  it('keeps the server words for the last status below a server error', () => {
    expect(complaint(new Refused(499, 'closed before an answer'))).toBe('closed before an answer');
  });
});

describe('how long a note about a failed call is shown', () => {
  it('keeps a 409 note after the section has moved on', () => {
    const note = noteFor(new Refused(409, 'no longer waiting'), 'unanswered');

    expect(noteShown(note, 'answered')).toContain('not recorded');
  });

  it('keeps the other notes only while the section is as it was when sent', () => {
    const note = noteFor(new TypeError('fetch failed'), 'unanswered');

    expect(noteShown(note, 'unanswered')).toContain('may not have reached fuda');
    expect(noteShown(note, 'answered')).toBeNull();
    expect(noteShown(note, 'deferred')).toBeNull();
  });

  it('shows nothing when there is no note', () => {
    expect(noteShown(null, 'unanswered')).toBeNull();
  });
});

/** A `fetch` that answers with one status and one body, whatever was asked. */
const answeringWith = (status: number, body: unknown) => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { status })),
  );
};

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('who the person is', () => {
  it('takes the name the server gives', async () => {
    answeringWith(200, { identity: 'person' });

    expect(await personIdentity()).toBe('person');
  });

  it('keeps what the server said when it failed', async () => {
    // The same turn the rest of the client makes: a server that knows what is
    // wrong says so, and a screen that answered this one differently would
    // report a server fault as a missing name.
    answeringWith(500, { error: 'the database is not reachable' });

    await expect(personIdentity()).rejects.toThrow(new Refused(500, 'the database is not reachable'));
  });

  it('fails on an error body that says nothing at all', async () => {
    answeringWith(500, {});

    await expect(personIdentity()).rejects.toThrow(new Refused(500, 'fuda answered 500'));
  });

  it('refuses a success that carries no name', async () => {
    // A 200 is not a name. Showing the list under no identity at all would
    // quietly filter it to nothing, which looks like an empty inbox.
    answeringWith(200, {});

    await expect(personIdentity()).rejects.toThrow('fuda did not say who the person is');
  });

  it('refuses a name that is not a string', async () => {
    answeringWith(200, { identity: null });

    await expect(personIdentity()).rejects.toThrow('fuda did not say who the person is');

    answeringWith(200, { identity: 42 });

    await expect(personIdentity()).rejects.toThrow('fuda did not say who the person is');
  });

  it('refuses a name the server left blank', async () => {
    answeringWith(200, { identity: '' });

    await expect(personIdentity()).rejects.toThrow('fuda did not say who the person is');
  });
});

describe('asking for one page of the list', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for the person, for nobody, and for the page by offset and limit', async () => {
    const fetched = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
    vi.stubGlobal('fetch', fetched);

    await listItems('person', 200, 100);

    const url = new URL(String((fetched.mock.calls[0] as unknown[])[0]), 'http://fuda.test');

    expect(url.pathname).toBe('/api/items');
    expect(url.searchParams.getAll('recipient')).toEqual(['person', '']);
    expect(url.searchParams.get('offset')).toBe('200');
    expect(url.searchParams.get('limit')).toBe('100');
  });
});

const askedUrl = async (filters: { closed?: boolean }) => {
  const fetched = vi.fn(async () => new Response(JSON.stringify({ items: [] }), { status: 200 }));
  vi.stubGlobal('fetch', fetched);

  await listItems('person', 0, 100, filters);

  return new URL(String((fetched.mock.calls[0] as unknown[])[0]), 'http://fuda.test');
};

describe('asking for the closed view of the list', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks for closed items without a recipient or a state', async () => {
    const url = await askedUrl({ closed: true });

    expect(url.searchParams.get('closed')).toBe('true');
    expect(url.searchParams.has('recipient')).toBe(false);
    expect(url.searchParams.has('state')).toBe(false);
  });

  it('keeps the recipient filter on the open view', async () => {
    const url = await askedUrl({ closed: false });

    expect(url.searchParams.getAll('recipient')).toEqual(['person', '']);
    expect(url.searchParams.has('closed')).toBe(false);
  });
});

describe('asking for the activity', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const line = {
    id: '019ff600-0000-7000-8000-000000000001',
    itemId: null,
    sectionId: null,
    sender: 'session:01K6Ss',
    text: 'half way through',
    writtenAt: '2026-08-13T10:00:00.000Z',
  };

  it('asks for everybody, up to the limit given', async () => {
    const fetched = vi.fn(async () => new Response(JSON.stringify({ activity: [line] }), { status: 200 }));
    vi.stubGlobal('fetch', fetched);

    const lines = await listActivity(40);

    const url = new URL(String((fetched.mock.calls[0] as unknown[])[0]), 'http://fuda.test');

    expect(url.pathname).toBe('/api/activity');
    expect(url.searchParams.get('limit')).toBe('40');
    expect(url.searchParams.has('sender')).toBe(false);
    expect(lines).toEqual([line]);
  });

  it('says what the server said when it refuses', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'the query is not usable' }), { status: 400 })),
    );

    await expect(listActivity(0)).rejects.toMatchObject({
      status: 400,
      message: 'the query is not usable',
    });
  });
});

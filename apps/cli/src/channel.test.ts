import { afterEach, describe, expect, it, vi } from 'vitest';
import { channelEvent, createFrames, listenAs, type Word } from './channel.ts';

describe('reading an event stream', () => {
  it('finds the same frames wherever the bytes were cut', () => {
    const stream =
      'event: open\ndata: {}\nid: a-1\n\nevent: ping\ndata: \n\nevent: word\ndata: {"a: b":1}\nid: a-2\n\n';
    const whole = createFrames()(stream);

    expect(whole).toEqual([
      { event: 'open', data: '{}', id: 'a-1' },
      { event: 'ping', data: '', id: undefined },
      { event: 'word', data: '{"a: b":1}', id: 'a-2' },
    ]);
    for (let cut = 1; cut < stream.length; cut += 1) {
      const frames = createFrames();
      expect([...frames(stream.slice(0, cut)), ...frames(stream.slice(cut))]).toEqual(whole);
    }
  });
});

describe('what is handed to the agent', () => {
  it('says what was asked and what was answered', () => {
    const event = channelEvent({
      type: 'answer',
      item: { id: 'i1', summary: 'the port' },
      section: {
        id: 's1',
        position: 0,
        kind: 'question',
        replyForm: 'free_text',
        recipient: 'me',
        state: 'answered',
        body: { text: 'which port?' },
        reply: { text: '8787' },
        answeredBy: 'me',
      } as Extract<Word, { type: 'answer' }>['section'],
    });

    expect(event?.content).toMatch(/“the port”[^]*which port\?[^]*answered by me: 8787/);
    // An attribute of the channel tag has to be an identifier, or it is dropped.
    expect(event?.meta).toEqual({ kind: 'answer', item_id: 'i1', section_id: 's1' });
  });

  it('says what the person wrote, where, and which section the reply goes to', () => {
    const message = { itemId: 'i1', sectionId: 's1', text: 'still\ntrue?', writtenAt: '' };
    const event = channelEvent({
      type: 'message',
      message: { ...message, node: { id: 'n1', text: 'a plan' } },
    });

    expect(event?.content).toMatch(/reply to s1:[^]*“a plan” \(n1\)\n {4}still\n {4}true\?/);
    expect(event?.meta).toEqual({ kind: 'message', item_id: 'i1', section_id: 's1', node_id: 'n1' });
    expect(channelEvent({ type: 'message', message: { ...message, node: null } })?.meta).not.toHaveProperty(
      'node_id',
    );
  });

  it('passes over a word it does not know', () => {
    expect(channelEvent({ type: 'something new' } as unknown as Word)).toBeNull();
  });
});

const stream = (...frames: string[]) =>
  new Response(new Blob(frames.map((frame) => `${frame}\n\n`)).stream());

describe('listening', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('connects again when the connection goes, from the last thing it heard, until it is told to stop', async () => {
    // Only these: the body is read with the others.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const over = new AbortController();
    const heard: unknown[] = [];
    const asked: [string, unknown][] = [];
    const answers = [
      () => Promise.reject(new Error('not started yet')),
      () => stream('event: open\ndata: {}\nid: a-1', 'event: word\ndata: {"type":"one"}\nid: a-2'),
      () => Promise.reject(new Error('refused')),
      () => new Response('starting', { status: 503 }),
      () => stream('event: open\ndata: {}\nid: a-2', 'event: word\ndata: {"type":"two"}\nid: a-3'),
    ];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      asked.push([url, init.headers]);
      return (answers.shift() ?? (() => Promise.reject(new Error('nothing more'))))();
    });

    const listening = listenAs(
      { url: 'http://fuda', sender: 'session:a', token: null },
      (word) => heard.push(word),
      over.signal,
    );
    for (let turn = 0; turn < 100 && heard.length < 2; turn += 1) {
      await vi.advanceTimersByTimeAsync(1000);
      // The body is read outside the timers.
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect(heard).toEqual([{ type: 'one' }, { type: 'two' }]);
    over.abort();
    await listening;

    expect(asked.slice(0, 5)).toEqual([
      ['http://fuda/api/events?listen=session%3Aa', { 'x-fuda-client': 'cli' }],
      ['http://fuda/api/events?listen=session%3Aa', { 'x-fuda-client': 'cli', 'last-event-id': 'never' }],
      ...Array.from({ length: 3 }, () => [
        'http://fuda/api/events?listen=session%3Aa',
        { 'x-fuda-client': 'cli', 'last-event-id': 'a-2' },
      ]),
    ]);
  });

  it('carries the token, where there is one', async () => {
    const over = new AbortController();
    const asked: unknown[] = [];
    vi.stubGlobal('fetch', async (_: string, init: RequestInit) => {
      asked.push(init.headers);
      over.abort();
      return stream('event: open\ndata: {}');
    });

    await listenAs({ url: 'http://fuda', sender: 'session:a', token: 'secret' }, () => {}, over.signal);

    expect(asked).toEqual([{ 'x-fuda-client': 'cli', authorization: 'Bearer secret' }]);
  });

  it('passes over a word it cannot read or hand on, and hears the ones after it', async () => {
    const over = new AbortController();
    const heard: unknown[] = [];
    vi.stubGlobal('fetch', async () =>
      stream(
        'event: word\ndata: {"type":\nid: a-1',
        'event: word\ndata: {"type":"odd"}\nid: a-2',
        'event: word\ndata: {"type":"fine"}\nid: a-3',
      ),
    );

    await listenAs(
      { url: 'http://fuda', sender: 'session:a', token: null },
      (word) => {
        if ((word.type as string) === 'odd') throw new Error('what is this');
        heard.push(word);
        over.abort();
      },
      over.signal,
    );

    expect(heard).toEqual([{ type: 'fine' }]);
  });
});

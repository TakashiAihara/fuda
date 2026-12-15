import { afterEach, describe, expect, it, vi } from 'vitest';
import { composeMessage, type DueSection, notifyOnce, type NotifyDeps } from './notify.ts';

const BASE = 'https://fuda.example.internal';
const NOW = new Date('2026-12-15T09:30:00Z');

const due = (id: string, itemId: string, summary: string): DueSection => ({ id, itemId, summary });

afterEach(() => {
  vi.restoreAllMocks();
});

describe('composeMessage text', () => {
  const seven = Array.from({ length: 7 }, (_, i) => due(`s${i}`, `i${i}`, `secret question ${i}`));

  it.each(['new', 'reminder'] as const)(
    'gives a %s message a readable text with the count and the url, and no summary under count',
    (kind) => {
      const message = composeMessage(kind, seven, { baseUrl: BASE, content: 'count' });

      expect(typeof message.text).toBe('string');
      expect(message.text).toContain('7');
      expect(message.text).toContain(BASE);
      expect(message.text).not.toContain('secret question');
    },
  );

  it.each(['new', 'reminder'] as const)('counts sections, not items, in a %s text', (kind) => {
    const message = composeMessage(kind, [due('s1', 'i1', 'x'), due('s2', 'i1', 'x'), due('s3', 'i1', 'x')], {
      baseUrl: BASE,
      content: 'summary',
    });

    expect(message.text).toContain('3');
    expect(message.text).toContain(BASE);
  });
});

describe('composeMessage', () => {
  const sections = [
    due('s1', 'i1', 'deploy gate'),
    due('s2', 'i2', 'rotate the key'),
    due('s3', 'i3', 'pick a name'),
  ];

  it('says how many and where, and nothing else, when content is count', () => {
    expect(composeMessage('new', sections, { baseUrl: BASE, content: 'count' })).toEqual(
      expect.objectContaining({
        kind: 'new',
        count: 3,
        url: BASE,
      }),
    );
  });

  it('carries the kind it is given', () => {
    expect(composeMessage('reminder', sections, { baseUrl: BASE, content: 'count' })).toEqual(
      expect.objectContaining({
        kind: 'reminder',
        count: 3,
        url: BASE,
      }),
    );
  });

  it('keeps every summary out of a count message, wherever it might hide', () => {
    const text = JSON.stringify(composeMessage('new', sections, { baseUrl: BASE, content: 'count' }));

    for (const summary of ['deploy gate', 'rotate the key', 'pick a name'])
      expect(text).not.toContain(summary);
    expect(text).not.toContain('i2');
    expect(text).not.toContain('s2');
  });

  it('adds one entry per item, in the order given, when content is summary', () => {
    expect(composeMessage('new', sections, { baseUrl: BASE, content: 'summary' })).toEqual(
      expect.objectContaining({
        kind: 'new',
        count: 3,
        url: BASE,
        items: [
          { id: 'i1', summary: 'deploy gate' },
          { id: 'i2', summary: 'rotate the key' },
          { id: 'i3', summary: 'pick a name' },
        ],
      }),
    );
  });

  it('counts sections but lists an item once, at the place its first section came', () => {
    const message = composeMessage(
      'reminder',
      [
        due('s1', 'i1', 'first'),
        due('s2', 'i2', 'second'),
        due('s3', 'i2', 'second'),
        due('s4', 'i3', 'third'),
      ],
      { baseUrl: BASE, content: 'summary' },
    );

    expect(message.count).toBe(4);
    expect(message.items).toEqual([
      { id: 'i1', summary: 'first' },
      { id: 'i2', summary: 'second' },
      { id: 'i3', summary: 'third' },
    ]);
  });
});

type Call = string;

/** A repository and a target that write down what was called, in order. */
const fixture = (
  over: { new?: DueSection[]; reminders?: DueSection[]; deliver?: (kind: string) => Promise<void> } = {},
) => {
  const calls: Call[] = [];
  const notifications = {
    findNew: vi.fn(async (_now: Date) => over.new ?? []),
    findReminders: vi.fn(async (_now: Date) => over.reminders ?? []),
    stampNotified: vi.fn(async (_ids: string[], _now: Date) => {
      calls.push('stampNotified');
    }),
    stampReminded: vi.fn(async (_ids: string[], _now: Date) => {
      calls.push('stampReminded');
    }),
  };
  const deliver = vi.fn(async (message: { kind: string }) => {
    calls.push(`deliver:${message.kind}`);
    await over.deliver?.(message.kind);
  });
  const deps = {
    notifications,
    target: { deliver },
    baseUrl: BASE,
    content: 'count',
  } as unknown as NotifyDeps;

  return { calls, notifications, deliver, deps };
};

describe('notifyOnce', () => {
  const fresh = [due('n1', 'i1', 'a'), due('n2', 'i2', 'b'), due('n3', 'i3', 'c')];
  const old = [due('r1', 'i4', 'd'), due('r2', 'i5', 'e')];

  it('delivers nothing, and stamps nothing, when nothing is due', async () => {
    const { deps, deliver, notifications } = fixture();

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 0, reminded: 0 });

    expect(deliver).not.toHaveBeenCalled();
    expect(notifications.stampNotified).not.toHaveBeenCalled();
    expect(notifications.stampReminded).not.toHaveBeenCalled();
  });

  it('asks for both kinds with the time it was given', async () => {
    const { deps, notifications } = fixture();

    await notifyOnce(deps, NOW);

    expect(notifications.findNew.mock.calls[0]?.[0]).toEqual(NOW);
    expect(notifications.findReminders.mock.calls[0]?.[0]).toEqual(NOW);
  });

  it('sends one message for all new sections, then stamps exactly those at the given time', async () => {
    const { deps, deliver, notifications, calls } = fixture({ new: fresh });

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 3, reminded: 0 });

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ kind: 'new', count: 3, url: BASE }));
    expect(notifications.stampNotified).toHaveBeenCalledTimes(1);
    expect(notifications.stampNotified.mock.calls[0]).toEqual([['n1', 'n2', 'n3'], NOW]);
    expect(notifications.stampReminded).not.toHaveBeenCalled();
    expect(calls).toEqual(['deliver:new', 'stampNotified']);
  });

  it('sends one reminder message for all due reminders, then stamps those as reminded', async () => {
    const { deps, deliver, notifications, calls } = fixture({ reminders: old });

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 0, reminded: 2 });

    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reminder', count: 2, url: BASE }));
    expect(notifications.stampReminded.mock.calls[0]).toEqual([['r1', 'r2'], NOW]);
    expect(notifications.stampNotified).not.toHaveBeenCalled();
    expect(calls).toEqual(['deliver:reminder', 'stampReminded']);
  });

  it('does both, new first, each stamped only after its own delivery', async () => {
    const { deps, calls } = fixture({ new: fresh, reminders: old });

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 3, reminded: 2 });

    expect(calls).toEqual(['deliver:new', 'stampNotified', 'deliver:reminder', 'stampReminded']);
  });

  it('uses summary content when told to', async () => {
    const { deps, deliver } = fixture({ new: [due('n1', 'i1', 'deploy gate')] });

    await notifyOnce({ ...deps, content: 'summary' }, NOW);

    expect(deliver).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'new',
        count: 1,
        url: BASE,
        items: [{ id: 'i1', summary: 'deploy gate' }],
      }),
    );
  });

  it('stamps nothing when delivery of new sections fails, reports it, and still sends the reminders', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, notifications, calls } = fixture({
      new: fresh,
      reminders: old,
      deliver: async (kind) => {
        if (kind === 'new') throw new Error('the webhook is down');
      },
    });

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 0, reminded: 2 });

    expect(notifications.stampNotified).not.toHaveBeenCalled();
    expect(notifications.stampReminded.mock.calls[0]).toEqual([['r1', 'r2'], NOW]);
    expect(calls).toEqual(['deliver:new', 'deliver:reminder', 'stampReminded']);
    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('the webhook is down');
  });

  it('does not finish before the reminder stamp is written', async () => {
    const { deps, calls } = fixture({ reminders: old });

    deps.notifications.stampReminded = vi.fn(async () => {
      await new Promise((resolve) => setTimeout(resolve, 30));
      calls.push('stampReminded:written');
    });

    await notifyOnce(deps, NOW);

    expect(calls).toEqual(['deliver:reminder', 'stampReminded:written']);
  });

  it('reports the error itself when delivery of reminders fails', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps } = fixture({
      reminders: old,
      deliver: async () => {
        throw new Error('the reminder webhook is down');
      },
    });

    await notifyOnce(deps, NOW);

    expect(error).toHaveBeenCalledTimes(1);
    expect(String(error.mock.calls[0]?.[1])).toContain('the reminder webhook is down');
  });

  it('stamps nothing when delivery of reminders fails, and keeps what it already stamped', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const { deps, notifications } = fixture({
      new: fresh,
      reminders: old,
      deliver: async (kind) => {
        if (kind === 'reminder') throw new Error('the webhook is down');
      },
    });

    expect(await notifyOnce(deps, NOW)).toEqual({ notified: 3, reminded: 0 });

    expect(notifications.stampNotified).toHaveBeenCalledTimes(1);
    expect(notifications.stampReminded).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledTimes(1);
  });
});

import type { Reply, SectionBody } from '@fuda/core';
import type { Config } from './config.ts';

export type Section = {
  id: string;
  position: number;
  kind: string;
  replyForm: string | null;
  recipient: string | null;
  state: string | null;
  body: SectionBody;
  unansweredSince: string | null;
  /** What was answered, in the shape of the reply form that answers it. */
  reply: Reply | null;
  answeredBy: string | null;
};

/**
 * A request that was taken: the stored section with its claim on it. What a
 * write's `pickedUp`, `pickup` and `finish` answer.
 */
export type TakenSection = Section & {
  itemId: string;
  claimedBy: string | null;
  claimedAt: string | null;
  settledAt: string | null;
};

export type Item = {
  id: string;
  summary: string;
  sender: string;
  attribution: Record<string, string>;
  createdAt: string;
  readAt: string | null;
  closedAt: string | null;
  sections: Section[];
};

export type ListedItem = {
  id: string;
  summary: string;
  sender: string;
  attribution: Record<string, string>;
  createdAt: string;
  readAt: string | null;
  closedAt: string | null;
  oldestUnansweredAt: string | null;
  unansweredCount: number;
  deferredCount: number;
  openRequestCount: number;
  sectionCount: number;
};

export type ListQuery = {
  state?: 'unanswered' | 'open' | 'all' | undefined;
  closed?: boolean | undefined;
  search?: string | undefined;
  attribution?: [string, string][] | undefined;
  recipients?: (string | null)[] | undefined;
  limit?: number | undefined;
};

export type ActivityLine = {
  id: string;
  itemId: string | null;
  sectionId: string | null;
  sender: string;
  text: string;
  writtenAt: string;
};

/** What fuda said when it refused. Carries the status so callers can tell why. */
export class ServerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'ServerError';
  }
}

async function refuse(response: Response): Promise<never> {
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    problems?: unknown;
  } | null;

  const problems: unknown[] = Array.isArray(body?.problems) ? body.problems : [];

  const lines = problems.flatMap((problem) => {
    if (typeof problem !== 'object' || problem === null) return [];

    const { path, message } = problem as { path?: unknown; message?: unknown };
    const where = Array.isArray(path) ? path.join('.') : '';

    if (typeof message === 'string') return [`${where}: ${message}`];

    return where === '' ? [] : [where];
  });

  throw new ServerError(
    response.status,
    [body?.error ?? `fuda answered ${response.status}`, ...lines].join('\n'),
  );
}

export function createClient(config: Config) {
  const call = async (path: string, init?: RequestInit) => {
    const response = await fetch(`${config.url}${path}`, init).catch((cause: unknown) => {
      // A connection that never opened is a different problem from a request
      // that was refused, and saying which saves the reader a guess.
      throw new Error(`cannot reach fuda at ${config.url}: ${String(cause)}`);
    });

    if (!response.ok) await refuse(response);

    return response.json();
  };

  const post = (path: string, body: unknown) =>
    call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  return {
    /** The sender is put on here, not asked for, so it cannot be forgotten. */
    async write(item: Record<string, unknown>): Promise<Item & { pickedUp: TakenSection[] }> {
      // JSON.parse hands over null, scalars and arrays as happily as
      // objects; only a plain object can carry a sender claim or take one on.
      const writable = item !== null && typeof item === 'object' && !Array.isArray(item);
      const claimed = writable ? item['sender'] : undefined;

      if (typeof claimed === 'string' && claimed !== config.sender) {
        // Refusing rather than overwriting: an item that says it came from
        // somewhere else is worth stopping over, since attribution cannot be
        // corrected after the fact.
        throw new Error(`this says it is from ${claimed}, but FUDA_SENDER is ${config.sender}`);
      }

      // pickedUp is not part of the item show returns, but it is part of this
      // answer: what the write claimed is the first thing the caller prints.
      return (await call('/api/items', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(writable ? { ...item, sender: config.sender } : item),
      })) as Item & { pickedUp: TakenSection[] };
    },

    async list(query: ListQuery = {}): Promise<ListedItem[]> {
      const params = new URLSearchParams();

      // The closed list keeps the open list's default of what is still owed;
      // the settled ones are asked for with state=all.
      const state = query.state ?? (query.closed === true ? 'open' : undefined);

      if (state !== undefined) params.set('state', state);
      if (query.closed === true) params.set('closed', 'true');
      if (query.search !== undefined) params.set('search', query.search);
      if (query.limit !== undefined) params.set('limit', String(query.limit));

      for (const [key, value] of query.attribution ?? []) {
        // ':value' reaches the server as an empty key it drops, so the
        // filter would silently not apply.
        if (key === '') throw new Error('attribution key cannot be empty');

        // The server splits each pair at the first colon, so a key holding
        // one would arrive as a different key than the caller named.
        if (key.includes(':')) {
          throw new Error(`attribution key "${key}" cannot contain a colon`);
        }

        params.append('attribution', `${key}:${value}`);
      }

      // Repeatable, and an empty value asks for sections addressed to nobody.
      for (const recipient of query.recipients ?? []) {
        params.append('recipient', recipient ?? '');
      }

      const search = params.toString();
      const { items } = (await call(`/api/items${search === '' ? '' : `?${search}`}`)) as {
        items: ListedItem[];
      };

      return items;
    },

    async show(id: string): Promise<Item> {
      return (await call(`/api/items/${encodeURIComponent(id)}`)) as Item;
    },

    /** A line on the work. It is not an item and never asks for an answer. */
    async activity(text: string, sectionId?: string | null): Promise<ActivityLine> {
      return (await call('/api/activity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          ...(sectionId === undefined ? {} : { sectionId }),
          sender: config.sender,
        }),
      })) as ActivityLine;
    },

    /** The server, not this client, decides whether the section is addressed to the sender. */
    async reply(sectionId: string, reply: unknown): Promise<Section> {
      return (await post(`/api/sections/${encodeURIComponent(sectionId)}/reply`, {
        reply,
        sender: config.sender,
      })) as Section;
    },

    /** Postponing and resuming are the same route shape; only the verb differs. */
    defer(sectionId: string): Promise<Section> {
      return post(`/api/sections/${encodeURIComponent(sectionId)}/defer`, {
        sender: config.sender,
      }) as Promise<Section>;
    },

    resume(sectionId: string): Promise<Section> {
      return post(`/api/sections/${encodeURIComponent(sectionId)}/resume`, {
        sender: config.sender,
      }) as Promise<Section>;
    },

    /** The server decides what the sender may take; `ifStale` is its floor on how recently it was active. */
    pickup(ifStale: boolean): Promise<{ pickedUp: TakenSection[] }> {
      return post('/api/pickup', { sender: config.sender, ifStale }) as Promise<{
        pickedUp: TakenSection[];
      }>;
    },

    /** Only the session that claimed a request finishes it; the server says so. */
    finish(sectionId: string): Promise<TakenSection> {
      return post(`/api/sections/${encodeURIComponent(sectionId)}/finish`, {
        sender: config.sender,
      }) as Promise<TakenSection>;
    },

    async withdraw(itemId: string): Promise<Item> {
      await post(`/api/items/${encodeURIComponent(itemId)}/close`, { sender: config.sender });

      // close answers with the item row alone; it is read back so the caller
      // gets the same shape write and show return.
      return (await call(`/api/items/${encodeURIComponent(itemId)}`)) as Item;
    },
  };
}

export type Client = ReturnType<typeof createClient>;

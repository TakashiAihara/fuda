import {
  asSummary,
  type KaneoImport,
  type Marker,
  type NodeLink,
  type NodeRole,
  type Outline,
  type Repeat,
  type Reply,
  type SectionBody,
  type SuggestedContent,
  type SuggestionInput,
  type SuggestionKind,
  type SuggestionState,
  type Place,
  type TaskState,
} from '@fuda/core';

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

/** What the person wrote to this sender from the mind map. Answered with a reply to `sectionId`. */
export type Message = {
  itemId: string;
  sectionId: string;
  text: string;
  node: { id: string; text: string } | null;
  writtenAt: string;
};

/** What a pull brings: the requests it took, and what the person wrote that is not answered yet. */
export type Pulled = {
  pickedUp: TakenSection[];
  /** Absent from a server older than this command. */
  messages?: Message[];
};

export type Item = {
  id: string;
  summary: string;
  sender: string;
  attribution: Record<string, string>;
  createdAt: string;
  readAt: string | null;
  closedAt: string | null;
  taskNodeId: string | null;
  sections: Section[];
};

export type Suggestion = {
  id: string;
  sender: string;
  kind: SuggestionKind;
  /** The node the change is about; for `add`, the one the new node goes under. */
  nodeId: string | null;
  otherNodeId: string | null;
  /** What was suggested, with the texts its nodes had then. */
  payload: SuggestedContent & {
    place?: Place;
    nodeText: string | null;
    otherNodeText: string | null;
    afterText: string | null;
  };
  state: SuggestionState;
  /** Why the last adoption was refused, when one was. */
  outcomeNote: string | null;
  createdAt: string;
  settledAt: string | null;
  adoptedNodeId: string | null;
};

/** On the answer to a write that named a task its sender no longer holds. */
type Unlinked = { unlinkedTaskNodeId?: string };

export type Node = {
  id: string;
  parentId: string | null;
  text: string;
  note: string | null;
  links: NodeLink[];
  markers: Marker[];
  role: NodeRole | null;
  taskState: TaskState | null;
  recipient: string | null;
  heldBy: string | null;
  finishedBy: string | null;
  dueOn: string | null;
  plannedOn: string | null;
  plannedTime: string | null;
  repeat: Repeat | null;
  addedBy: string;
  stalled: boolean;
  importedFrom: { source: string; key?: string; number?: number } | null;
};

type NextStep = { itemId: string; text: string; sender: string; writtenAt: string };
type NodeName = { id: string; text: string };

export type ListedTask = Node & { project: NodeName | null; nextStep: NextStep | null };

export type NodeDetail = Node & {
  path: (NodeName & { role: NodeRole | null })[];
  nextStep: NextStep | null;
  items: { id: string; summary: string; sender: string; createdAt: string; closedAt: string | null }[];
};

export type TaskQuery = {
  states?: readonly TaskState[] | undefined;
  under?: string | undefined;
  /** Only the ones this sender holds. */
  mine?: boolean | undefined;
  limit?: number | undefined;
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
  itemSummary: string | null;
  sectionId: string | null;
  taskNodeId: string | null;
  sender: string;
  text: string;
  writtenAt: string;
};

/** Where fuda is, and who is asking. */
export type Connection = {
  url: string;
  sender: string;
  token: string | null;
};

/** What every request carries: the token, where there is one. */
export const credentials = ({ token }: Pick<Connection, 'token'>): Record<string, string> =>
  token === null ? {} : { authorization: `Bearer ${token}` };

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

/** What a hand that is not open any more is answered with, and nothing else is. */
const isOver = (error: unknown) =>
  error instanceof ServerError && (error.status === 409 || error.status === 404);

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

    if (typeof message === 'string') return [where === '' ? message : `${where}: ${message}`];

    return where === '' ? [] : [where];
  });

  throw new ServerError(
    response.status,
    [body?.error ?? `fuda answered ${response.status}`, ...lines].join('\n'),
  );
}

type Request = { method?: string; headers?: Record<string, string>; body?: string };
/** How a request gets to fuda. */
export type Ask = (url: string, request: Request) => Response | Promise<Response>;

/** `ask` is for whoever has fuda in the same process, and no need of the network. */
export function createClient(config: Connection, ask: Ask = (url, request) => fetch(url, request)) {
  const call = async (path: string, init: Request = {}) => {
    const headers = { ...init.headers, ...credentials(config) };
    const response = await Promise.resolve(ask(`${config.url}${path}`, { ...init, headers })).catch(
      (cause: unknown) => {
        // A connection that never opened is a different problem from a request
        // that was refused, and saying which saves the reader a guess.
        throw new Error(`cannot reach fuda at ${config.url}: ${String(cause)}`);
      },
    );

    if (!response.ok) await refuse(response);

    return response.json();
  };

  const post = (path: string, body: unknown) =>
    call(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  const write = async (item: Record<string, unknown>): Promise<Item & Pulled & Unlinked> => {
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

    // What it pulled is not part of the item show returns, but it is part of
    // this answer, and the caller prints it.
    return (await post('/api/items', writable ? { ...item, sender: config.sender } : item)) as Item &
      Pulled &
      Unlinked;
  };

  const tasks = async (query: TaskQuery = {}): Promise<ListedTask[]> => {
    const params = new URLSearchParams();

    for (const state of query.states ?? []) params.append('state', state);
    if (query.under !== undefined) params.set('under', query.under);
    if (query.mine === true) params.set('holder', config.sender);
    if (query.limit !== undefined) params.set('limit', String(query.limit));

    return ((await call(`/api/tasks?${params}`)) as { tasks: ListedTask[] }).tasks;
  };

  return {
    /** The sender is put on here, not asked for, so it cannot be forgotten. */
    write,

    async list(query: ListQuery = {}): Promise<ListedItem[]> {
      const params = new URLSearchParams();

      if (query.state !== undefined) params.set('state', query.state);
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
    async activity(
      text: string,
      sectionId?: string | null,
      taskNodeId?: string | null,
    ): Promise<ActivityLine & Unlinked> {
      return (await call('/api/activity', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          text,
          ...(sectionId === undefined ? {} : { sectionId }),
          ...(taskNodeId === undefined ? {} : { taskNodeId }),
          sender: config.sender,
        }),
      })) as ActivityLine & Unlinked;
    },

    /** A node and what is under it, or the whole tree, flat and with siblings in order. */
    async tree({ root, depth }: { root?: string; depth?: number | undefined } = {}): Promise<Node[]> {
      const params = new URLSearchParams();
      if (root !== undefined) params.set('root', root);
      if (depth !== undefined) params.set('depth', String(depth));

      return ((await call(`/api/nodes?${params}`)) as { nodes: Node[] }).nodes;
    },

    async node(id: string): Promise<NodeDetail> {
      return (await call(`/api/nodes/${encodeURIComponent(id)}`)) as NodeDetail;
    },

    addNode(node: Record<string, unknown>): Promise<Node> {
      return post('/api/nodes', { ...node, sender: config.sender }) as Promise<Node>;
    },

    editNode(id: string, change: { text?: string; note?: string | null }): Promise<Node> {
      return call(`/api/nodes/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...change, sender: config.sender }),
      }) as Promise<Node>;
    },

    tasks,

    suggest(suggestion: SuggestionInput): Promise<Suggestion> {
      return post('/api/suggestions', { ...suggestion, sender: config.sender }) as Promise<Suggestion>;
    },

    /** This sender's own, newest first. */
    async suggestions({
      states = [],
      limit,
    }: { states?: SuggestionState[] | undefined; limit?: number | undefined } = {}): Promise<Suggestion[]> {
      const params = new URLSearchParams({ sender: config.sender });
      for (const state of states) params.append('state', state);
      if (limit !== undefined) params.set('limit', String(limit));

      return ((await call(`/api/suggestions?${params}`)) as { suggestions: Suggestion[] }).suggestions;
    },

    /** When a Kaneo workspace was imported, or null. */
    async imported(workspace: string): Promise<string | null> {
      const { importedAt } = (await call(`/api/import/kaneo?${new URLSearchParams({ workspace })}`)) as {
        importedAt: string | null;
      };
      return importedAt;
    },

    /** Sent without a sender, which is the person: an import is theirs to run. */
    importKaneo(input: KaneoImport): Promise<{
      inProgress: { id: string; text: string; project: string }[];
    }> {
      return post('/api/import/kaneo', input) as Promise<{
        inProgress: { id: string; text: string; project: string }[];
      }>;
    },

    importXmind(parentId: string | null, nodes: Outline): Promise<{ nodeId: string }> {
      return post('/api/import/xmind', { parentId, nodes }) as Promise<{ nodeId: string }>;
    },

    /** False when it is not this runner's to start: claimed by another, or no longer wanted. */
    async claimHand(taskId: string, handId: string, as: string): Promise<boolean> {
      try {
        await post(`/api/tasks/${taskId}/hand/claim`, { handId, as });
        return true;
      } catch (error) {
        if (isOver(error)) return false;
        throw error;
      }
    },
    /** False when it is over: the task was taken, or is somebody's by now. */
    async settleHand(taskId: string, handId: string, error: string | null): Promise<boolean> {
      try {
        await post(`/api/tasks/${taskId}/hand/result`, { handId, error });
        return true;
      } catch (refusal) {
        if (isOver(refusal)) return false;
        throw refusal;
      }
    },

    operateTask(
      id: string,
      operation: 'take' | 'finish' | 'release',
    ): Promise<Node & { nextRound: Node | null }> {
      return post(`/api/tasks/${encodeURIComponent(id)}/${operation}`, {
        sender: config.sender,
      }) as Promise<Node & { nextRound: Node | null }>;
    },

    /**
     * Leaves the next step on a task this sender holds: an item with one notice
     * marked as it. Without an id, on the only one it holds.
     */
    async next(text: string, taskId?: string) {
      let id = taskId;

      if (id === undefined) {
        const held = await tasks({ mine: true, states: ['in_progress'] });
        const [only] = held;
        if (only === undefined) throw new Error('you hold no task to leave a next step on');
        if (held.length > 1) {
          const names = held.map((task) => `  ${task.id}  ${task.text}`).join('\n');
          throw new Error(`which task? You hold ${held.length}:\n${names}`);
        }
        id = only.id;
      }

      return write({
        // The list shows one line; the section keeps the whole of it.
        summary: asSummary(`next: ${text.replace(/\s+/g, ' ').trim()}`),
        taskNodeId: id,
        sections: [{ kind: 'notice', body: { text, next: true } }],
      });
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
    pickup(ifStale: boolean): Promise<Pulled> {
      return post('/api/pickup', { sender: config.sender, ifStale }) as Promise<Pulled>;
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

import type {
  HandState,
  Marker,
  NodeChange,
  NodeLink,
  NodeRole,
  Outline,
  Place,
  Repeat,
  TaskOperation,
  TaskState,
} from '@fuda/core';
import { asked, Refused } from './api.ts';
import type { Message } from './messages.ts';

/** A node as it comes off the wire: times are text there. */
export type MapNode = {
  id: string;
  parentId: string | null;
  position: string;
  role: NodeRole | null;
  text: string;
  note: string | null;
  links: NodeLink[];
  markers: Marker[];
  collapsed: boolean;
  taskState: TaskState | null;
  recipient: string | null;
  /** Handing it to a new session, until one takes it. */
  handState: HandState | null;
  handedAt: string | null;
  handError: string | null;
  heldBy: string | null;
  finishedBy: string | null;
  finishedAt: string | null;
  dueOn: string | null;
  plannedOn: string | null;
  plannedTime: string | null;
  repeat: Repeat | null;
  /** The round finishing this one made, while there is one. */
  nextRoundId: string | null;
  addedBy: string;
  addedAt: string;
  changedBy: string;
  changedAt: string;
  stalled: boolean;
};

export type NodeName = { id: string; text: string };
export type NextStep = { itemId: string; text: string; sender: string; writtenAt: string };
export type ListedTask = MapNode & { project: NodeName | null; nextStep: NextStep | null };
export type NodeDetail = MapNode & {
  path: (NodeName & { role: NodeRole | null })[];
  nextStep: NextStep | null;
  items: { id: string; summary: string; sender: string; createdAt: string; closedAt: string | null }[];
  messages: Message[];
};

const at = (id: string) => `/api/nodes/${encodeURIComponent(id)}`;

/** The sender is left out of all of these; the server stamps the person. */
const send = <T>(path: string, method: string, body: unknown = {}) =>
  asked<T>(path, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

export const listNodes = async (): Promise<MapNode[]> =>
  (await asked<{ nodes: MapNode[] }>('/api/nodes')).nodes;
export const readNode = (id: string) => asked<NodeDetail>(at(id));

export const addNode = (node: { parentId: string | null; text: string; place: Place }) =>
  send<MapNode>('/api/nodes', 'POST', node);
export const editNode = (id: string, change: NodeChange) => send<MapNode>(at(id), 'PATCH', change);
export const moveNode = (id: string, parentId: string | null, place: Place) =>
  send<MapNode>(`${at(id)}/move`, 'POST', { parentId, place });
export const deleteNode = (id: string) => send<{ deleted: string[] }>(at(id), 'DELETE');
export const changeRole = (id: string, role: NodeRole | null) =>
  send<MapNode>(`${at(id)}/role`, 'POST', { role });
export const makeLeavesTasks = (id: string) =>
  send<{ made: MapNode[]; skipped: MapNode[] }>(`${at(id)}/role`, 'POST', { role: 'task', leaves: true });
/** A tree read from a file, under a node or at the top. */
export const importXmind = (parentId: string | null, nodes: Outline) =>
  send<{ nodeId: string }>('/api/import/xmind', 'POST', { parentId, nodes });
/** Where a node, or everything, is as markdown. */
export const markdownOf = (id: string | null) =>
  `/api/export.md${id === null ? '' : `?root=${encodeURIComponent(id)}`}`;
export const operate = (id: string, operation: TaskOperation) =>
  send<MapNode & { nextRound: MapNode | null }>(
    `/api/tasks/${encodeURIComponent(id)}/${operation.replaceAll('_', '-')}`,
    'POST',
  );

/** Asks a hand runner to start a session on a task. */
export const handOver = (id: string) => send<MapNode>(`/api/tasks/${encodeURIComponent(id)}/hand`, 'POST');

/** How many tasks are asked for. The server gives the first ones in its own order. */
export const tasksShown = 500;

export async function listTasks(filters: { done: boolean; under: string | null }): Promise<ListedTask[]> {
  const params = new URLSearchParams({ limit: String(tasksShown) });
  for (const state of filters.done ? ['done'] : ['in_progress', 'not_started']) params.append('state', state);
  if (filters.under !== null) params.set('under', filters.under);

  return (await asked<{ tasks: ListedTask[] }>(`/api/tasks?${params}`)).tasks;
}

/**
 * What the person is told when a change to a node does not go through. The
 * server's own words when it refused, with the tasks in the way by name; when
 * it could not be reached, only what is known.
 */
export function nodeComplaint(error: unknown): string {
  if (!(error instanceof Refused) || error.status >= 500) {
    return 'the change may not have reached fuda — what is shown is what fuda last said it holds';
  }

  const names = error.inTheWay.slice(0, 3).map(({ text }) => `“${text}”`);
  const more = error.inTheWay.length - names.length;
  return names.length === 0
    ? error.message
    : `${error.message}: ${names.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

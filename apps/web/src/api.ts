import type { RaisedItem } from './raise.ts';
import type { Reply, ReplyForm, SectionBody, SectionKind, SectionState } from '@fuda/core';

/**
 * What comes off the wire.
 *
 * The settled axes are the domain's own types, reached from here rather than
 * restated — one definition, validated by the server and rendered by the
 * screen. What is added here is the envelope a row carries: which section this
 * is, where it sits in its item, and what has been done to it.
 */
export type Section = {
  id: string;
  position: number;
  kind: SectionKind;
  replyForm: ReplyForm | null;
  recipient: string | null;
  state: SectionState | null;
  body: SectionBody;
  reply: Reply | null;
  answeredBy: string | null;
  unansweredSince: string | null;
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

export type Item = {
  id: string;
  summary: string;
  sender: string;
  attribution: Record<string, string>;
  createdAt: string;
  readAt: string | null;
  closedAt: string | null;
  /** The task it advances, when it advances one. */
  taskNodeId: string | null;
  sections: Section[];
};

/**
 * One line of what an agent said it was doing. `itemId` and `itemSummary`
 * name the item the line advances, read off its section — null when it
 * advances nothing in particular.
 */
export type ActivityLine = {
  id: string;
  itemId: string | null;
  itemSummary: string | null;
  sectionId: string | null;
  sender: string;
  text: string;
  writtenAt: string;
};

/** What fuda said when it refused. The status is what tells the cases apart. */
export class Refused extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** The tasks that were in the way, when that is why. */
    readonly inTheWay: readonly { text: string }[] = [],
  ) {
    super(message);
    this.name = 'Refused';
  }
}

async function refused(response: Response): Promise<never> {
  const body = (await response.json().catch(() => null)) as {
    error?: string;
    protected?: { text: string }[];
  } | null;

  throw new Refused(response.status, body?.error ?? `fuda answered ${response.status}`, body?.protected);
}

export async function asked<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, init);

  if (!response.ok) await refused(response);

  return (await response.json()) as T;
}

/**
 * What the server stamps on anything sent from here.
 *
 * Asked for rather than assumed: the name is configuration, and a screen that
 * guessed it would quietly filter its own list down to nothing the moment the
 * name changed. A failure is turned into a refusal the way it is anywhere else,
 * so a server that cannot answer says why rather than being read as no name.
 */
export async function personIdentity(): Promise<string> {
  const response = await fetch('/api/me');

  if (!response.ok) await refused(response);

  const body = (await response.json().catch(() => null)) as { identity?: unknown } | null;
  const person = body?.identity;

  if (typeof person !== 'string' || person === '') {
    throw new Refused(response.status, 'fuda did not say who the person is');
  }

  return person;
}

/**
 * One page of the list the screen shows.
 *
 * The open view is "waiting on the person or on nobody": two recipient
 * values rather than one, because that cannot be said as a single value, and
 * asking twice would break both the ordering and the limit the API applies.
 * The empty one is the request for sections addressed to nobody. The closed
 * view asks for every closed item instead, so it sends no recipient filter.
 *
 * `offset` walks that same ordering, so one page continues where the last ended.
 * The limit is always sent, because the screen measures a page against it to
 * decide whether anything is behind the one it is holding.
 *
 * `search` narrows either view rather than replacing it.
 */
export async function listItems(
  person: string,
  offset: number,
  limit: number,
  filters: { search?: string | undefined; closed?: boolean | undefined } = {},
): Promise<ListedItem[]> {
  const params = new URLSearchParams();

  if (filters.closed !== true) {
    params.append('recipient', person);
    params.append('recipient', '');
  }

  params.append('offset', String(offset));
  params.append('limit', String(limit));

  if (filters.search !== undefined) params.set('search', filters.search);
  if (filters.closed === true) params.set('closed', 'true');

  const { items } = await asked<{ items: ListedItem[] }>(`/api/items?${params.toString()}`);

  return items;
}

export function readItem(id: string): Promise<Item> {
  return asked<Item>(`/api/items/${encodeURIComponent(id)}`);
}

/**
 * The newest lines from every sender — the region is what everyone wrote,
 * not a filtered view. With a task, only what was written about that one.
 */
export async function listActivity(limit: number, taskNodeId?: string): Promise<ActivityLine[]> {
  const about = taskNodeId === undefined ? '' : `&taskNodeId=${encodeURIComponent(taskNodeId)}`;
  const { activity } = await asked<{ activity: ActivityLine[] }>(`/api/activity?limit=${limit}${about}`);

  return activity;
}

/**
 * The read mark, set when the item is opened rather than when it arrives.
 *
 * A mark and not a state, so nothing waits on it and nothing is owed by it. The
 * server keeps the first one it is given, which is what lets the screen ask
 * once per open without having to work out whether it already did.
 */
export function markRead(id: string): Promise<Item> {
  return asked<Item>(`/api/items/${encodeURIComponent(id)}/read`, { method: 'POST' });
}

/** The sender is left out on purpose; the server puts its own identity on it. */
export function sendReply(sectionId: string, reply: Reply): Promise<unknown> {
  return asked(`/api/sections/${encodeURIComponent(sectionId)}/reply`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ reply }),
  });
}

/** The sender is left out; the server stamps the person. */
export function raiseItem(item: RaisedItem): Promise<{ id: string }> {
  return asked<{ id: string }>('/api/items', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(item),
  });
}

/** Postponing and taking back up are the same call to different paths. */
export function setPostponed(sectionId: string, postponed: boolean): Promise<unknown> {
  return asked(`/api/sections/${encodeURIComponent(sectionId)}/${postponed ? 'defer' : 'resume'}`, {
    method: 'POST',
  });
}

/** The sender is left out here too; closing is the flag, not an answer. */
export function closeItem(id: string): Promise<unknown> {
  return asked(`/api/items/${encodeURIComponent(id)}/close`, { method: 'POST' });
}

/** Shown above data a refetch could not replace, so it is not read as current. */
export const stillShowing = 'could not reload from fuda — showing what was last loaded';

/**
 * What the person is told when an answer does not go through.
 *
 * A 4xx is the server reading the answer and saying no, so its own words go on
 * screen — except a 409, which says the section stopped waiting without saying
 * whether somebody answered it or postponed it.
 *
 * A broken connection or a 5xx says nothing about whether the answer was
 * recorded: the write may have happened before the reply was lost. So the
 * screen says only that it may not have, and the reload shows what was.
 */
export function complaint(error: unknown): string {
  if (error instanceof Refused && error.status === 409) {
    return 'not recorded: this section changed while it was open, so it is being reloaded — have another look';
  }

  if (error instanceof Refused && error.status < 500) return error.message;

  return 'the answer may not have reached fuda — what is shown is what fuda last said it holds';
}

/** What was said about a failed call, and what it was said about. */
export type Note = { text: string; outlives: boolean; sentAt: SectionState | null };

/**
 * The note for a call that failed, tied to the state the section was in when
 * the call was made.
 *
 * Only a 409 outlives the section moving on: it says the click was refused, and
 * that stays true however the section changed. Anything else is a statement
 * about the section as it was, and a reload that lands first can make it false.
 */
export function noteFor(error: unknown, sentAt: SectionState | null): Note {
  return { text: complaint(error), outlives: error instanceof Refused && error.status === 409, sentAt };
}

/** Compared when shown rather than cleared on a change, so a reload landing before the failure does not leave it up. */
export function noteShown(note: Note | null, state: SectionState | null): string | null {
  if (note === null) return null;

  return note.outlives || note.sentAt === state ? note.text : null;
}

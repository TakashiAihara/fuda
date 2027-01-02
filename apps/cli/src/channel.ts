import { CLIENT_HEADER } from '@fuda/core';
import type { Message, Section, Suggestion } from './client.ts';
import { type Config, credentials } from './config.ts';
import { formatMessage, formatSection, formatSuggestion } from './format.ts';

/**
 * What fuda tells a sender while it runs: its question was answered, its
 * suggestion was decided, the person wrote to it. `fuda mcp` listens for it and hands it to the agent
 * through Claude Code's channel.
 */

export type Word =
  | { type: 'answer'; item: { id: string; summary: string }; section: Section }
  | { type: 'suggestion'; suggestion: Suggestion }
  | { type: 'message'; message: Message };

/** The parameters of a channel notification. Claude Code drops a `meta` key that is not an identifier. */
export type ChannelEvent = { content: string; meta: Record<string, string> };

/** As it is handed to the agent. Null for a word this version does not know. */
export function channelEvent(word: Word): ChannelEvent | null {
  switch (word.type) {
    case 'answer':
      return {
        content: `Answered, in “${word.item.summary}”:\n${formatSection(word.section)}`,
        meta: { kind: 'answer', item_id: word.item.id, section_id: word.section.id },
      };
    case 'suggestion':
      return {
        content: `Your suggestion was decided:\n${formatSuggestion(word.suggestion)}`,
        meta: { kind: 'suggestion', suggestion_id: word.suggestion.id, state: word.suggestion.state },
      };
    case 'message': {
      const { itemId, sectionId, node } = word.message;
      return {
        content: `The person wrote to you, and waits for your reply to ${sectionId}:\n${formatMessage(word.message)}`,
        meta: {
          kind: 'message',
          item_id: itemId,
          section_id: sectionId,
          ...(node === null ? {} : { node_id: node.id }),
        },
      };
    }
    default:
      return null;
  }
}

type Frame = { event: string; data: string; id: string | undefined };

/** Splits an event stream into its frames, whatever way its bytes were cut. */
export function createFrames(): (chunk: string) => Frame[] {
  let rest = '';

  return (chunk) => {
    const blocks = (rest + chunk).split('\n\n');
    rest = blocks.pop() ?? '';

    return blocks.map((block) => {
      const fields = block.split('\n').map((line): [string, string] => {
        const colon = line.indexOf(':');
        return [line.slice(0, colon), line.slice(colon + 1).replace(/^ /, '')];
      });
      const all = (name: string) => fields.filter(([field]) => field === name).map(([, value]) => value);
      return { event: all('event').at(-1) ?? 'message', data: all('data').join('\n'), id: all('id').at(-1) };
    });
  };
}

/** The server says something every 25 seconds, so this long without a byte is a connection that is gone. */
const SILENT_MS = 70_000;
const RETRY_MS = 1000;
const RETRY_AT_MOST_MS = 30_000;

/**
 * Listens until `signal` says to stop, connecting again whenever the connection
 * goes. Quiet about it: nothing depends on this, since the same things are read
 * by asking.
 */
export const listenAs = (
  { sender, ...config }: Config,
  hear: (word: Word) => void,
  signal: AbortSignal,
): Promise<void> =>
  followEvents(config, { listen: sender }, signal, {
    frame: ({ event, data }) => {
      if (event === 'word') hear(JSON.parse(data) as Word);
    },
  });

/** Follows one of the server's event streams, across the connections it takes. */
export async function followEvents(
  { url, token }: Omit<Config, 'sender'>,
  query: Record<string, string>,
  signal: AbortSignal,
  on: {
    frame: (frame: Frame) => void;
    /** Told when it connects, with null, and each time it cannot, with why. */
    connection?: (problem: string | null) => void;
  },
): Promise<void> {
  let last: string | undefined;
  let wait = RETRY_MS;

  while (!signal.aborted) {
    const connection = new AbortController();
    const hangUp = () => connection.abort();
    signal.addEventListener('abort', hangUp, { once: true });
    let silence = setTimeout(hangUp, SILENT_MS);

    try {
      const response = await fetch(`${url}/api/events?${new URLSearchParams(query)}`, {
        headers: {
          [CLIENT_HEADER]: 'cli',
          ...credentials({ token }),
          ...(last === undefined ? {} : { 'last-event-id': last }),
        },
        signal: connection.signal,
      });
      if (!response.ok || response.body === null) throw new Error(`fuda answered ${response.status}`);

      const frames = createFrames();
      const decoder = new TextDecoder();

      for await (const bytes of response.body) {
        clearTimeout(silence);
        silence = setTimeout(hangUp, SILENT_MS);

        for (const frame of frames(decoder.decode(bytes, { stream: true }))) {
          if (frame.event === 'open') {
            wait = RETRY_MS;
            on.connection?.(null);
          }
          last = frame.id ?? last;
          // One that cannot be read, say from a newer server, is passed over:
          // asked for again, it would come back each time and hold up the rest.
          try {
            on.frame(frame);
          } catch {
            continue;
          }
        }
      }
      throw new Error('fuda closed the connection');
    } catch (error) {
      // Gone, or never there. Either way it is tried again.
      if (!signal.aborted) on.connection?.(error instanceof Error ? error.message : String(error));
    } finally {
      // And asked for what was told meanwhile: an id fuda did not give is from
      // before all of it.
      last ??= 'never';
      clearTimeout(silence);
      signal.removeEventListener('abort', hangUp);
    }

    await pause(wait, signal);
    wait = Math.min(wait * 2, RETRY_AT_MOST_MS);
  }
}

/** Waits, and not past the signal to stop. */
export const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const over = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', over);
      resolve();
    };
    const timer = setTimeout(over, ms);
    signal.addEventListener('abort', over, { once: true });
  });

import type { SuggestionInput, SuggestionState } from '@fuda/core';
import type { ParseArgsOptionsConfig } from 'node:util';
import type { Client } from '@fuda/agent';
import { formatSuggestion, formatSuggestions } from './format.ts';
import type { Reporter } from './report.ts';

/** `fuda suggest …`, one change put before the person, and `fuda suggestions`, what came of them. */

const json: ParseArgsOptionsConfig = { json: { type: 'boolean', default: false } };
const wordOptions: ParseArgsOptionsConfig = {
  note: { type: 'string' },
  link: { type: 'string', multiple: true },
};

export const suggestOptions: Record<string, ParseArgsOptionsConfig> = {
  'suggest add': { ...json, ...wordOptions, under: { type: 'string' } },
  'suggest edit': { ...json, ...wordOptions, text: { type: 'string' } },
  'suggest move': {
    ...json,
    under: { type: 'string' },
    top: { type: 'boolean', default: false },
    after: { type: 'string' },
    first: { type: 'boolean', default: false },
  },
  'suggest merge': { ...json, into: { type: 'string' } },
  'suggest delete': json,
  suggestions: { ...json, state: { type: 'string', multiple: true }, limit: { type: 'string' } },
};

export type SuggestFlags = {
  json?: boolean;
  text?: string;
  note?: string;
  link?: string[];
  under?: string;
  top?: boolean;
  after?: string;
  first?: boolean;
  into?: string;
  state?: string[];
  limit?: string;
};

export async function runSuggest(
  command: string,
  { values, positionals }: { values: SuggestFlags; positionals: string[] },
  { client, report, readNote }: { client: Client; report: Reporter; readNote: () => Promise<string> },
): Promise<number> {
  const say = (value: unknown, readable: string) =>
    report.say(values.json ? JSON.stringify(value, null, 2) : readable);

  if (command === 'suggestions') {
    if (positionals.length > 0) throw new Error('fuda suggestions [--state <s>] [--limit <n>]');
    if (values.limit !== undefined && !/^\d+$/.test(values.limit)) {
      throw new Error(`--limit wants a number, got ${values.limit}`);
    }
    const found = await client.suggestions({
      states: values.state as SuggestionState[] | undefined,
      limit: values.limit === undefined ? undefined : Number(values.limit),
    });
    say(found, formatSuggestions(found));
    return 0;
  }

  const input = await suggestionFrom(command, values, positionals, readNote);
  const suggestion = await client.suggest(input);
  say(suggestion, formatSuggestion(suggestion));
  return 0;
}

async function suggestionFrom(
  command: string,
  values: SuggestFlags,
  positionals: string[],
  readNote: () => Promise<string>,
): Promise<SuggestionInput> {
  /** The one argument it takes; a second would be silently dropped, which is worse than refusing. */
  const only = (usage: string): string => {
    const [first] = positionals;
    if (first === undefined || positionals.length > 1) throw new Error(`fuda ${command} ${usage}`);
    return first;
  };
  const words = async () => ({
    ...(values.note === undefined ? {} : { note: values.note === '-' ? await readNote() : values.note }),
    ...(values.link === undefined ? {} : { links: values.link.map((url) => ({ url })) }),
  });

  switch (command) {
    case 'suggest add': {
      const text = only('<text> [--under <id>] [--note <text> | --note -] [--link <url>]');
      return { kind: 'add', nodeId: values.under ?? null, text, ...(await words()) };
    }

    case 'suggest edit': {
      const nodeId = only('<id> [--text <text>] [--note <text> | --note -] [--link <url>]');
      if (values.text === undefined && values.note === undefined && values.link === undefined) {
        throw new Error('nothing to change. Give --text, --note or --link');
      }
      return {
        kind: 'edit',
        nodeId,
        ...(values.text === undefined ? {} : { text: values.text }),
        ...(await words()),
      };
    }

    case 'suggest move': {
      const nodeId = only('<id> --under <id> | --top [--after <id> | --first]');
      // Left out, it would mean the top, which is a big move to make by omission.
      if ((values.under === undefined) !== (values.top === true)) {
        throw new Error('where to? Give --under <id>, or --top for the top of the tree');
      }
      if (values.after !== undefined && values.first === true) {
        throw new Error('--after and --first are two places. Give one');
      }
      return {
        kind: 'move',
        nodeId,
        otherNodeId: values.under ?? null,
        ...(values.after === undefined ? {} : { place: { after: values.after } }),
        ...(values.first === true ? { place: 'first' } : {}),
      };
    }

    case 'suggest merge': {
      const nodeId = only('<id> --into <id>');
      if (values.into === undefined) throw new Error('into which? Give --into <id>, the one that stays');
      return { kind: 'merge', nodeId, otherNodeId: values.into };
    }

    case 'suggest delete':
      return { kind: 'delete', nodeId: only('<id>') };

    default:
      throw new Error(`no such command: ${command}. Try fuda help`);
  }
}

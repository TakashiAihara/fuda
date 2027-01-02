import type { TaskState } from '@fuda/core';
import type { ParseArgsOptionsConfig } from 'node:util';
import type { Client } from './client.ts';
import { formatNode, formatPulled, formatTask, formatTasks, formatTree } from './format.ts';
import type { Reporter } from './report.ts';

/** `fuda node …`, `fuda project …`, `fuda task …` and `fuda next`. */

const json: ParseArgsOptionsConfig = { json: { type: 'boolean', default: false } };
const text: ParseArgsOptionsConfig = { note: { type: 'string' }, under: { type: 'string' } };

export const treeOptions: Record<string, ParseArgsOptionsConfig> = {
  'node show': { ...json, depth: { type: 'string' } },
  'node add': { ...json, ...text },
  'node edit': { ...json, text: { type: 'string' }, note: { type: 'string' } },
  'project add': { ...json, ...text },
  'task add': {
    ...json,
    ...text,
    priority: { type: 'string' },
    due: { type: 'string' },
    planned: { type: 'string' },
  },
  'task list': {
    ...json,
    under: { type: 'string' },
    state: { type: 'string', multiple: true },
    mine: { type: 'boolean', default: false },
    limit: { type: 'string' },
  },
  'task show': json,
  'task take': json,
  'task finish': json,
  'task release': json,
  next: { ...json, task: { type: 'string' } },
};

/** The first words that need a second one. */
export const groups = new Set(
  Object.keys(treeOptions).flatMap((name) => (name.includes(' ') ? [name.split(' ')[0]] : [])),
);

export type TreeFlags = {
  json?: boolean;
  note?: string;
  under?: string;
  text?: string;
  priority?: string;
  due?: string;
  planned?: string;
  state?: string[];
  mine?: boolean;
  limit?: string;
  depth?: string;
  task?: string;
};

/** `2027-01-04`, or with a time: `2027-01-04 09:30`, `2027-01-04T09:30`. The server says what is not one. */
const planned = (value: string | undefined) => {
  if (value === undefined) return {};
  // Whatever follows the date is the time, so what is not one is refused, not dropped.
  const [plannedOn, ...rest] = value.trim().split(/[T ]+/);
  return { plannedOn, ...(rest.length === 0 ? {} : { plannedTime: rest.join(' ') }) };
};

const number = (value: string | undefined, name: string): number | undefined => {
  if (value === undefined) return undefined;
  if (!/^\d+$/.test(value)) throw new Error(`${name} wants a number, got ${value}`);
  return Number(value);
};

export async function runTree(
  command: string,
  { values, positionals }: { values: TreeFlags; positionals: string[] },
  {
    client,
    report,
    sender,
    readNote,
  }: { client: Client; report: Reporter; sender: string; readNote: () => Promise<string> },
): Promise<number> {
  /** The one argument a command takes; a second would be silently dropped, which is worse than refusing. */
  const only = (usage: string): string => {
    const [first] = positionals;
    if (first === undefined || positionals.length > 1) throw new Error(`fuda ${command} ${usage}`);
    return first;
  };
  const say = (value: unknown, readable: string) =>
    report.say(values.json ? JSON.stringify(value, null, 2) : readable);
  // A description is often longer than a shell argument is comfortable with.
  const note = async () =>
    values.note === undefined ? {} : { note: values.note === '-' ? await readNote() : values.note };

  switch (command) {
    case 'node show': {
      if (positionals.length > 1) throw new Error('fuda node show [<id>] [--depth <n>]');
      const [id] = positionals;
      const depth = number(values.depth, '--depth');

      if (id === undefined) {
        const nodes = await client.tree({ depth });
        say(nodes, formatTree(nodes));
        return 0;
      }

      const [node, below] = await Promise.all([client.node(id), client.tree({ root: id, depth })]);
      say({ ...node, below: below.filter((each) => each.id !== id) }, formatNode(node, below));
      return 0;
    }

    case 'node add':
    case 'project add':
    case 'task add': {
      const role = command.split(' ')[0];
      const line = only('<text> [--under <id>] [--note <text> | --note -]');
      const priority = number(values.priority, '--priority');
      const node = await client.addNode({
        ...(role === 'node' ? {} : { role }),
        text: line,
        ...(values.under === undefined ? {} : { parentId: values.under }),
        ...(await note()),
        ...(priority === undefined ? {} : { priority }),
        ...(values.due === undefined ? {} : { dueOn: values.due }),
        ...planned(values.planned),
      });
      say(node, formatTask(node));
      return 0;
    }

    case 'node edit': {
      const id = only('<id> [--text <text>] [--note <text> | --note -]');
      if (values.text === undefined && values.note === undefined) {
        throw new Error('nothing to change. Give --text or --note');
      }
      const node = await client.editNode(id, {
        ...(values.text === undefined ? {} : { text: values.text }),
        ...(await note()),
      });
      say(node, formatTask(node));
      return 0;
    }

    case 'task list': {
      if (positionals.length > 0) throw new Error('fuda task list [--under <id>] [--state <s>] [--mine]');
      const tasks = await client.tasks({
        // What is done is history; it is asked for by name.
        states: (values.state as TaskState[] | undefined) ?? ['in_progress', 'not_started'],
        under: values.under,
        mine: values.mine,
        limit: number(values.limit, '--limit'),
      });
      say(tasks, formatTasks(tasks));
      return 0;
    }

    case 'task show': {
      const node = await client.node(only('<id>'));
      say(node, formatNode(node, []));
      return 0;
    }

    case 'task take':
    case 'task finish':
    case 'task release': {
      const operation = command.split(' ')[1] as 'take' | 'finish' | 'release';
      const task = await client.operateTask(only('<id>'), operation);
      say(
        task,
        [
          formatTask(task),
          ...(task.nextRound === null ? [] : [`next round:\n${formatTask(task.nextRound)}`]),
        ].join('\n'),
      );
      return 0;
    }

    case 'next': {
      const written = await client.next(only('<text> [--task <id>]'), values.task);
      const lost = written.unlinkedTaskNodeId;
      say(
        written,
        [
          lost === undefined
            ? `${written.id}  next step left on ${written.taskNodeId}`
            : `${written.id}  kept, but not on the task: you no longer hold ${lost}`,
          ...formatPulled(written, sender),
        ].join('\n'),
      );
      return 0;
    }

    default:
      throw new Error(`no such command: ${command}. Try fuda help`);
  }
}

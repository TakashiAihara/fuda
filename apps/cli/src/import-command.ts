import { type KaneoWorkspace, kaneoTaskState, type TaskState } from '@fuda/core';
import { writeFile } from 'node:fs/promises';
import type { ParseArgsOptionsConfig } from 'node:util';
import type { Client } from './client.ts';
import { ConfigError } from './config.ts';
import { createKaneo, type NotCarried } from './kaneo.ts';
import type { Reporter } from './report.ts';

export const importOptions: Record<string, ParseArgsOptionsConfig> = {
  'import kaneo': {
    workspace: { type: 'string' },
    'person-user': { type: 'string' },
    'done-column': { type: 'string', multiple: true, default: [] },
    'dry-run': { type: 'boolean', default: false },
  },
};

export type ImportFlags = {
  workspace?: string;
  'person-user'?: string;
  'done-column'?: string[];
  'dry-run'?: boolean;
};

const SAID: Record<TaskState, string> = {
  not_started: 'not started',
  in_progress: 'in progress, held by you',
  done: 'done',
};

/** How many tasks each of Kaneo's states holds, and what it becomes. */
function mapping(workspace: KaneoWorkspace, doneColumns: readonly string[]): string[] {
  const groups = new Map<string, { count: number; becomes: TaskState }>();

  for (const task of workspace.projects.flatMap((project) => project.tasks)) {
    const becomes = kaneoTaskState(task, doneColumns);
    const name = `${task.columnName ?? task.status} -> ${SAID[becomes]}`;
    groups.set(name, { count: (groups.get(name)?.count ?? 0) + 1, becomes });
  }

  return [...groups]
    .toSorted(([, a], [, b]) => b.count - a.count)
    .map(([name, { count }]) => `  ${String(count).padStart(5)}  ${name}`);
}

function leftBehind(notCarried: NotCarried, heading: string): string[] {
  const counted = Object.entries(notCarried).filter(([, count]) => count > 0);

  return [
    heading,
    ...counted.map(([name, count]) => `  ${String(count).padStart(5)}  ${name}`),
    '      ?  time entries, which are not looked at',
  ];
}

const choices = (list: { id: string; name: string }[]) =>
  list.map(({ id, name }) => `\n  ${id}  ${name}`).join('');

export async function runImport(
  values: ImportFlags,
  positionals: string[],
  { client, report, env }: { client: Client; report: Reporter; env: Record<string, string | undefined> },
): Promise<number> {
  if (positionals.length > 0) {
    throw new Error('fuda import kaneo --workspace <id> --person-user <id> [--done-column <c>] [--dry-run]');
  }

  const url = env['KANEO_URL'] ?? '';
  const key = env['KANEO_API_KEY'] ?? '';
  const missing = [
    ...(url === '' ? ['KANEO_URL: where Kaneo is'] : []),
    ...(key === '' ? ['KANEO_API_KEY: a key that can read the workspace'] : []),
  ];
  if (missing.length > 0) throw new ConfigError(missing);

  const kaneo = createKaneo({ url, key, progress: report.note });

  // Both are ids nobody knows by heart, so leaving one out is how to ask.
  const { workspace: id, 'person-user': personUser } = values;
  if (id === undefined) {
    throw new Error(`which workspace? Give --workspace, one of:${choices(await kaneo.workspaces())}`);
  }
  // Asked first, because a workspace is taken once, and the Kaneo it came
  // from may be gone by the time somebody tries again.
  const before = await client.imported(id);
  if (before !== null) {
    throw new Error(`this workspace was imported on ${before.slice(0, 10)}, and is imported only once`);
  }

  const members = await kaneo.members(id);
  if (personUser === undefined) {
    throw new Error(
      `who are you in Kaneo? Their comments become yours. Give --person-user, one of:${choices(members)}`,
    );
  }
  // A mistyped one would make every comment of theirs somebody else's, in a
  // workspace that is taken only once.
  if (!members.some((member) => member.id === personUser)) {
    throw new Error(
      `nobody in the workspace has the id ${personUser}. --person-user is one of:${choices(members)}`,
    );
  }

  const read = await kaneo.readWorkspace(id);
  const { workspace } = read;
  const doneColumns = values['done-column'] ?? [];
  const tasks = workspace.projects.flatMap((project) => project.tasks);
  const comments = tasks.reduce((sum, task) => sum + task.comments.length, 0);
  const counted = `${workspace.projects.length} projects, ${tasks.length} tasks, ${comments} comments`;

  if (values['dry-run'] === true) {
    report.say(
      [
        `${workspace.name}: ${counted}. Nothing was imported.`,
        ...mapping(workspace, doneColumns),
        ...leftBehind(
          read.notCarried,
          'would not be carried over (this run writes no backup, an import does):',
        ),
      ].join('\n'),
    );
    return 0;
  }

  // On disk before anything is sent, readable by this user only, and never over
  // an earlier one.
  const stamp = new Date().toISOString().replaceAll(/[:.]/g, '-');
  const backupName = `kaneo-${id.replaceAll(/[^\w-]/g, '_')}-${stamp}.json`;
  await writeFile(
    backupName,
    JSON.stringify({
      source: 'kaneo',
      url,
      workspace: id,
      readAt: new Date().toISOString(),
      answers: read.raw,
    }),
    { mode: 0o600, flag: 'wx' },
  );
  report.note(`backup written to ${backupName}`);

  const result = await client.importKaneo({ data: workspace, personUser, doneColumns, backupName });

  report.say(
    [
      `imported ${workspace.name}: ${counted}`,
      ...mapping(workspace, doneColumns),
      ...(result.inProgress.length === 0
        ? []
        : [
            'in progress, and held by you. Release the ones a session should take:',
            ...result.inProgress.map((task) => `  ${task.id}  ${task.project}: ${task.text}`),
          ]),
      ...leftBehind(read.notCarried, 'not carried over (the backup has them):'),
      `the backup is ${backupName}`,
    ].join('\n'),
  );
  return 0;
}

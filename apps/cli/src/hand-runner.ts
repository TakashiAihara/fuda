import { type ChildProcess, spawn } from 'node:child_process';
import { z } from 'zod';
import { followEvents, pause } from './channel.ts';
import type { Client } from './client.ts';
import type { Config } from './config.ts';
import type { Reporter } from './report.ts';

/**
 * Starts sessions on the tasks the person hands over, on the machine where
 * sessions run. The server says which task; which command runs is said only
 * here, and nothing of the task is ever part of it.
 */

const handSchema = z.object({
  handId: z.uuid(),
  taskId: z.uuid(),
  title: z.string(),
  project: z.object({ id: z.uuid(), text: z.string() }).nullable(),
});
export type Hand = z.infer<typeof handSchema>;

const commandSchema = z.tuple([z.string().min(1)], z.string());
export type SpawnCommand = z.infer<typeof commandSchema>;

/** FUDA_SPAWN_COMMAND: a program and its arguments, and no shell to read them. */
export function spawnCommand(value: string | undefined): SpawnCommand {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value ?? '');
  } catch {
    parsed = undefined;
  }
  const command = commandSchema.safeParse(parsed);
  if (!command.success) {
    throw new Error(
      'FUDA_SPAWN_COMMAND has to be the command that starts a session, as a JSON array: ' +
        '["/path/to/start-session.sh"]',
    );
  }
  return command.data;
}

/** Whether what is sent there crosses a network unencrypted. */
const isReadable = (url: string) => {
  const { protocol, hostname } = new URL(url);
  return protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(hostname);
};

const TITLE_AT_MOST = 1000;

/**
 * What the command is run with: the runner's own environment, and the task in
 * variables, so that no text of it can be read as an option or a shell word.
 */
export function taskEnvironment(
  env: Record<string, string | undefined>,
  { taskId, title, project }: Hand,
): Record<string, string | undefined> {
  // The session has to get a sender of its own, and not the runner's.
  const { FUDA_SENDER: _sender, ...own } = env;
  return {
    ...own,
    FUDA_TASK_ID: taskId,
    FUDA_TASK_TITLE: [...title].slice(0, TITLE_AT_MOST).join(''),
    FUDA_TASK_PROJECT_ID: project?.id ?? '',
    FUDA_TASK_PROJECT: project?.text ?? '',
  };
}

const problem = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type RunnerOptions = {
  config: Omit<Config, 'sender'>;
  client: Pick<Client, 'claimHand' | 'settleHand'>;
  command: SpawnCommand;
  env: Record<string, string | undefined>;
  report: Reporter;
  signal: AbortSignal;
  retryMs?: number;
};

export async function runHands({
  config,
  client,
  command: [program, ...args],
  env,
  report,
  signal,
  retryMs = 1000,
}: RunnerOptions): Promise<void> {
  /** Tries for about a minute, which a restart of the server fits in. Once stopped, once more and no longer. */
  const insist = async <T>(call: () => Promise<T>): Promise<T> => {
    for (let wait = retryMs; ; wait *= 2) {
      const isLast = signal.aborted || wait > retryMs * 32;
      try {
        return await call();
      } catch (error) {
        if (isLast) throw error;
        await pause(wait, signal);
      }
    }
  };

  const settle = ({ taskId }: Hand, as: string, failure: string | null) =>
    insist(() => client.settleHand(taskId, as, failure)).then(
      () => undefined,
      (error: unknown) => report.note(`fuda was not told what came of ${taskId}: ${problem(error)}`),
    );

  const start = async (hand: Hand) => {
    // Its own id for it, so that a claim whose answer was lost can be made again.
    const as = crypto.randomUUID();
    if (!(await insist(() => client.claimHand(hand.taskId, hand.handId, as)))) return;

    if (signal.aborted) {
      await settle(hand, as, 'the hand runner was stopped');
      return;
    }

    // One after the other, so that a command that fails at once is not
    // reported as started after it was reported as failed.
    let told = Promise.resolve();
    const tell = (failure: string | null) => {
      report.note(
        failure === null
          ? `started a session on ${hand.taskId}`
          : `${hand.taskId} was not started: ${failure}`,
      );
      told = told.then(() => settle(hand, as, failure));
    };

    let child: ChildProcess;
    try {
      // On its own, so that it goes on when the runner is stopped.
      child = spawn(program, args, {
        env: taskEnvironment(env, hand),
        detached: true,
        stdio: ['ignore', 'inherit', 'inherit'],
      });
    } catch (error) {
      tell(problem(error));
      return;
    }

    child.once('spawn', () => tell(null));
    child.once('error', (error) => tell(problem(error)));
    // Told whenever it comes. Once the task is taken fuda has no use for it, and
    // before that it is a launcher that could not start a session.
    child.once('exit', (code, killed) => {
      if (code !== 0)
        tell(`${program} ${code === null ? `was stopped by ${killed}` : `exited with ${code}`}`);
    });
    child.unref();
  };

  if (config.token !== null && isReadable(config.url)) {
    report.note(`${config.url} is plain http: whoever can watch the network can read FUDA_TOKEN`);
  }

  let connected: boolean | null = null;
  await followEvents(config, { hands: 'true' }, signal, {
    frame: ({ event, data }) => {
      if (event !== 'hand') return;
      const hand = handSchema.parse(JSON.parse(data));
      start(hand).catch((error: unknown) =>
        report.note(`${hand.taskId} could not be claimed: ${problem(error)}`),
      );
    },
    // Said when it changes, and not each time it is tried again.
    connection: (trouble) => {
      if (trouble === null && connected !== true) {
        report.note(`waiting at ${config.url} for tasks to start a session on`);
      }
      if (trouble !== null && connected !== false) {
        report.note(`not connected to ${config.url}, trying again: ${trouble}`);
      }
      connected = trouble === null;
    },
  });
}

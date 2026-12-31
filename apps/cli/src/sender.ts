import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * One sender for everything one agent runs.
 *
 * `fuda mcp` learns the session's id when it starts and keeps it for its life.
 * The commands the same agent runs, and the hook, start later and may be told
 * another id: clearing a session gives it a new one while `fuda mcp` goes on
 * under the old. So `fuda mcp` writes down who it is, and the others look that
 * up by the one thing they share with it, the agent's process.
 *
 * Measured with Claude Code 2.1.358 (2026-12-31): CLAUDE_CODE_SESSION_ID in the
 * environment of a stdio MCP server equals the `session_id` its hooks are
 * given, and after a clear the hooks get a new one while the server is neither
 * restarted nor told.
 */

/** A process, with when it started: an id alone is used again for another one. */
export type Process = { pid: number; parent: number; startedAt: string };
export type ReadProcess = (pid: number) => Process | null;

function fromProc(pid: number): Process | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The second field is the command in parentheses and may hold anything,
    // spaces and parentheses included, so the rest is counted from its end.
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const [parent, startedAt] = [fields[1], fields[19]];
    return parent === undefined || startedAt === undefined
      ? null
      : { pid, parent: Number(parent), startedAt };
  } catch {
    return null;
  }
}

/** Where there is no /proc, as on macOS. */
export function fromPs(pid: number): Process | null {
  const { stdout } = spawnSync('ps', ['-o', 'ppid=,lstart=', '-p', String(pid)], {
    encoding: 'utf8',
    // The start time is compared as text, so it has to be spelled one way.
    env: { ...process.env, LC_ALL: 'C', TZ: 'UTC' },
  });
  const found = /^\s*(\d+)\s+(\S.*\S)\s*$/.exec(stdout ?? '');
  return found === null ? null : { pid, parent: Number(found[1]), startedAt: found[2] ?? '' };
}

export const readProcess: ReadProcess = (pid) =>
  existsSync('/proc/self/stat') ? fromProc(pid) : fromPs(pid);

/** The processes above one, nearest first. */
export function ancestorsOf(pid: number, read: ReadProcess = readProcess): Process[] {
  const above: Process[] = [];
  let next = read(pid)?.parent ?? 0;

  // Process 1 started everything, so sharing it says nothing.
  while (next > 1 && !above.some((seen) => seen.pid === next)) {
    const found = read(next);
    if (found === null) break;
    above.push(found);
    next = found.parent;
  }

  return above;
}

const announcementSchema = z.object({
  sender: z.string().trim().min(1),
  /** When the `fuda mcp` that wrote this started. Its pid is the file's name. */
  startedAt: z.string(),
  agent: z.object({ pid: z.number(), startedAt: z.string() }),
});

export const announcements = (env: Record<string, string | undefined>): string =>
  join(env['XDG_STATE_HOME'] || join(env['HOME'] || homedir(), '.local', 'state'), 'fuda', 'senders');

/**
 * Says that the agent which started this process writes as `sender`. Answers a
 * function that takes it back.
 */
export function announce(folder: string, sender: string, read: ReadProcess = readProcess): () => void {
  const self = read(process.pid);
  const agent = self === null ? null : read(self.parent);
  if (self === null || agent === null || agent.pid <= 1) return () => {};

  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const file = join(folder, String(process.pid));
  // Renamed into place, so nobody reads half of it.
  writeFileSync(
    `${file}.new`,
    JSON.stringify({
      sender,
      startedAt: self.startedAt,
      agent: { pid: agent.pid, startedAt: agent.startedAt },
    }),
    { mode: 0o600 },
  );
  renameSync(`${file}.new`, file);

  return () => rmSync(file, { force: true });
}

/**
 * The sender announced for the agent this process runs under, or null.
 *
 * Only an ancestor counts, and only the one that started the `fuda mcp`: two
 * agents in one terminal share the terminal, and must not share a sender. A
 * file left by a process that is gone is passed over, never cleaned up here,
 * because it is not this process's to judge for others.
 */
export function announcedSender(
  folder: string,
  pid: number = process.pid,
  read: ReadProcess = readProcess,
): string | null {
  let names: string[];
  try {
    names = readdirSync(folder).filter((name) => /^\d+$/.test(name));
  } catch {
    return null;
  }

  const announced = names.flatMap((name) => {
    try {
      const said = announcementSchema.parse(JSON.parse(readFileSync(join(folder, name), 'utf8')));
      if (read(Number(name))?.startedAt !== said.startedAt) return [];
      return [{ ...said, writtenAt: statSync(join(folder, name)).mtimeMs }];
    } catch {
      return [];
    }
  });
  if (announced.length === 0) return null;

  // The newest first: an agent that connected to fuda again can still have the
  // one before running for a moment, and is who it says it is now.
  announced.sort((a, b) => b.writtenAt - a.writtenAt);

  // The nearest, so an agent started by another agent is itself.
  for (const above of ancestorsOf(pid, read)) {
    const found = announced.find(
      ({ agent }) => agent.pid === above.pid && agent.startedAt === above.startedAt,
    );
    if (found !== undefined) return found.sender;
  }

  return null;
}

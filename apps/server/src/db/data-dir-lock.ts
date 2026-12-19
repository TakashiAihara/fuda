import { linkSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * PGlite reads the data directory into its own process and writes it back,
 * so two processes on one directory do not fail — the last to write wins and
 * the other's writes are gone. Measured with PGlite 0.6.3: two servers on one
 * FUDA_DATA_DIR both answered 201, and after a restart only the second one's
 * item was there. A second server or `db:migrate` against a running one is
 * refused here instead.
 *
 * REMOVE WHEN: PGlite's NodeFS locks the directory itself
 * (electric-sql/pglite#892, open as of 2026-12-20). Its lock is `<dir>.lock`,
 * so this one is named apart to keep the two from refusing each other.
 *
 * Inside the directory rather than beside it: the parent may not be writable
 * (a volume mounted at the directory), and two hosts sharing the volume see
 * the same file. PGlite opens a directory with an extra file in it (measured).
 */

/**
 * Keyed on the directory's real path, so `data`, `./data`, `data/` and a
 * symlink to it are one lock. The directory has to exist to resolve.
 */
export function lockPathFor(dataDir: string): string {
  return join(realpathSync(dataDir), 'fuda.lock');
}

/**
 * The locks this process holds. A lock file naming this process's pid that
 * is not in here was left by an earlier process that had the same pid — a
 * container's server is pid 1 on every start — and is stale.
 */
const held = new Set<string>();

function holderIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: the process exists and belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Creates the directory if it is missing, readable by its owner only (it
 * holds every item), and takes it for this process, or throws naming the
 * holder. A lock whose process is gone (the server was killed) is taken over.
 *
 * shortcut: two processes starting at the same instant after a crash can both
 * take over the stale lock; upstream's lock handles that race, so this stays
 * simple until it lands.
 */
export function lockDataDir(dataDir: string): () => void {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  const path = lockPathFor(dataDir);

  for (let attempt = 0; attempt < 2; attempt++) {
    // Written aside and linked into place, so the lock appears with the pid
    // already in it: a lock seen empty is never one being taken. The link
    // fails if the lock exists, which is what makes taking it one step.
    const pending = `${path}.${process.pid}`;
    writeFileSync(pending, String(process.pid));

    try {
      linkSync(pending, path);
      unlinkSync(pending);
      held.add(path);

      return () => {
        held.delete(path);

        try {
          unlinkSync(path);
        } catch {
          // Already gone: nothing is held.
        }
      };
    } catch (error) {
      unlinkSync(pending);
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const holder = Number.parseInt(readFileSync(path, 'utf8'), 10);
    // A second open in this process loses writes the same way a second
    // process does, so a lock this process holds refuses too. Only a positive
    // pid names one process; 0 and -1 would ask about whole groups and always
    // answer alive.
    const live = holder === process.pid ? held.has(path) : holder > 0 && holderIsAlive(holder);

    if (live) {
      throw new Error(
        `${dataDir} is in use by process ${holder}. Stop it first; if it is not fuda, delete ${path}.`,
      );
    }

    unlinkSync(path);
  }

  throw new Error(`could not take ${path}`);
}

import { closeSync, mkdirSync, openSync, readFileSync, unlinkSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';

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
 */
export function lockPathFor(dataDir: string): string {
  return `${dataDir}.fuda-lock`;
}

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
 * Takes the directory for this process, or throws naming the holder. A lock
 * whose process is gone (the server was killed) is taken over.
 *
 * shortcut: two processes starting at the same instant after a crash can both
 * take over the stale lock; upstream's lock handles that race, so this stays
 * simple until it lands.
 */
export function lockDataDir(dataDir: string): () => void {
  const path = lockPathFor(dataDir);

  mkdirSync(dirname(path), { recursive: true });

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, 'wx');
      writeSync(fd, String(process.pid));
      closeSync(fd);

      return () => {
        try {
          unlinkSync(path);
        } catch {
          // Already gone: nothing is held.
        }
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }

    const holder = Number.parseInt(readFileSync(path, 'utf8'), 10);

    // This process counts as a holder too: a second instance in one process
    // loses writes the same way a second process does. Only a positive pid
    // names one process; 0 and -1 would ask about whole groups and always
    // answer alive.
    if (holder > 0 && holderIsAlive(holder)) {
      throw new Error(
        `${dataDir} is in use by process ${holder}. Stop it first; if it is not fuda, delete ${path}.`,
      );
    }

    unlinkSync(path);
  }

  throw new Error(`could not take ${path}`);
}

import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

/**
 * How long the health probe waits before calling the database unreachable.
 *
 * Without a deadline the probe does not fail — it hangs. A stopped database
 * leaves the driver waiting on a socket that will never answer, the request
 * stays open until the HTTP server times it out, and the caller gets no
 * response at all rather than a 503. A health check that hangs is worse than
 * one that lies, because nothing downstream can tell it apart from the server
 * itself being gone. Observed by stopping the database under a running server.
 */
const PROBE_DEADLINE_MS = 2_500;

/**
 * Kept below the probe deadline on purpose. Racing a promise does not cancel
 * what it raced against, so a deadline alone would leave a connection attempt
 * running after the probe has already answered — one per health check, for as
 * long as the database stays away. Letting the driver give up first means the
 * deadline is a backstop rather than the usual path.
 */
const CONNECT_TIMEOUT_SECONDS = 2;

export type Database = {
  sql: postgres.Sql;
  db: ReturnType<typeof drizzle>;
  probe: () => Promise<boolean>;
  close: () => Promise<void>;
};

/**
 * The transaction a repository method can be handed to join a caller's
 * transaction, so two writes that must land or fail together can share one.
 */
export type Transaction = Parameters<Parameters<Database['db']['transaction']>[0]>[0];

/** True if `attempt` succeeds in time; false if it fails, or outstays `ms`. */
export async function succeedsWithin(attempt: () => Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  const deadline = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });

  try {
    return await Promise.race([
      // Called inside the chain, so an attempt that throws before it ever
      // returns a promise is a false like any other failure. Outside it, the
      // throw would escape and the health route would answer 500 instead of
      // the 503 it exists to give.
      Promise.resolve()
        .then(attempt)
        .then(
          () => true,
          () => false,
        ),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createDatabase(url: string): Database {
  const options = {
    max: 10,
    // Fail rather than queue behind a database that is not there.
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    // Postgres notices are not events anyone here acts on, and they arrive on
    // the same stream as things that are.
    onnotice: () => {},
  };

  const sql = postgres(url, options);
  // drizzle() rewrites its client's date and time parsers so it can map them
  // itself. On a shared client that would leave `sql` returning the raw
  // strings drizzle wants, not the Dates a plain postgres.js caller gets —
  // so the ORM gets a client of its own and the two never share options.
  const orm = postgres(url, options);
  const db = drizzle(orm);

  return {
    sql,
    db,
    probe: () => succeedsWithin(() => sql`select 1`, PROBE_DEADLINE_MS),
    close: async () => {
      await Promise.all([sql.end({ timeout: 5 }), orm.end({ timeout: 5 })]);
    },
  };
}

import type { Extension, PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import type { PgDatabase, PgQueryResultHKT } from 'drizzle-orm/pg-core';
import { mkdirSync } from 'node:fs';
import postgres from 'postgres';
import { lockDataDir } from './data-dir-lock.ts';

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

/**
 * What the server needs from either store. The repositories use only the
 * query builder, so they run unchanged on a PostgreSQL server and on the
 * embedded one.
 */
export type Database = {
  db: PgDatabase<PgQueryResultHKT>;
  /** Applies the migrations in `folder` that this database has not seen. */
  migrate: (folder: string) => Promise<void>;
  probe: () => Promise<boolean>;
  close: () => Promise<void>;
};

/** A PostgreSQL server, with the raw client the test suites write through. */
export type ServerDatabase = Database & { sql: postgres.Sql };

/** The embedded store, with its client for the test suites' raw SQL. */
export type EmbeddedDatabase = Database & { client: PGlite };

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

export function createDatabase(url: string): ServerDatabase {
  const sql = postgres(url, {
    max: 10,
    // Fail rather than queue behind a database that is not there.
    connect_timeout: CONNECT_TIMEOUT_SECONDS,
    // Postgres notices are not events anyone here acts on, and they arrive on
    // the same stream as things that are.
    onnotice: () => {},
  });

  const db = drizzle(sql);

  return {
    sql,
    db,
    migrate: (migrationsFolder) => migrate(db, { migrationsFolder }),
    probe: () => succeedsWithin(() => sql`select 1`, PROBE_DEADLINE_MS),
    close: () => sql.end({ timeout: 5 }),
  };
}

/** The store the configuration names: a PostgreSQL server, or a data directory. */
export async function openDatabase(
  config: { databaseUrl: string | null; dataDir: string | null },
  assets?: EmbeddedAssets,
): Promise<Database> {
  if (config.databaseUrl !== null) return createDatabase(config.databaseUrl);
  if (config.dataDir !== null) return createEmbeddedDatabase(config.dataDir, assets);

  throw new Error('neither a database URL nor a data directory is configured');
}

/**
 * The files PGlite loads at start. Left out, it finds them beside its own
 * module, which is what a run from the repository does; a compiled binary has
 * no such directory and hands them over from what it embedded.
 */
export type EmbeddedAssets = {
  pgliteWasm: WebAssembly.Module;
  initdbWasm: WebAssembly.Module;
  fsBundle: Blob;
  pgTrgm: Extension;
};

/**
 * PostgreSQL compiled to wasm, in this process, keeping its files in
 * `dataDir`: fuda without a database server.
 *
 * One connection, so queries run one at a time. PGlite queues a query behind
 * an open transaction rather than failing it — so inside a transaction every
 * query has to go through its `tx`. One sent through `db` waits for the
 * transaction, which waits for it, and the request never answers; on a
 * PostgreSQL server the same mistake would only take a second connection.
 */
export async function createEmbeddedDatabase(
  dataDir: string,
  assets?: EmbeddedAssets,
): Promise<EmbeddedDatabase> {
  // Loaded here rather than at the top, so a server on PostgreSQL does not
  // carry PGlite in memory (22 MB of RSS, measured).
  const [{ PGlite }, { pg_trgm }, { drizzle: drizzlePglite }, { migrate: migratePglite }] = await Promise.all(
    [
      import('@electric-sql/pglite'),
      import('@electric-sql/pglite/contrib/pg_trgm'),
      import('drizzle-orm/pglite'),
      import('drizzle-orm/pglite/migrator'),
    ],
  );

  const inMemory = dataDir.startsWith('memory://');

  // Created here, before PGlite, so it is the person's alone: the directory
  // holds every item they have.
  if (!inMemory) mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  // An in-memory store is this process's alone; there is nothing to lock.
  const release = inMemory ? () => {} : lockDataDir(dataDir);
  let client: PGlite;

  try {
    client = await PGlite.create(dataDir, {
      extensions: { pg_trgm: assets?.pgTrgm ?? pg_trgm },
      ...(assets === undefined
        ? {}
        : {
            pgliteWasmModule: assets.pgliteWasm,
            initdbWasmModule: assets.initdbWasm,
            fsBundle: assets.fsBundle,
          }),
    });
  } catch (error) {
    release();
    throw error;
  }

  const db = drizzlePglite(client);

  return {
    client,
    db,
    migrate: (migrationsFolder) => migratePglite(db, { migrationsFolder }),
    probe: () => succeedsWithin(() => client.query('select 1'), PROBE_DEADLINE_MS),
    close: async () => {
      await client.close();
      release();
    },
  };
}

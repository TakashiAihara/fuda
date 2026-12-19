import type { Extension } from '@electric-sql/pglite';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.ts';
import { type EmbeddedAssets, openDatabase } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { startServer } from './start.ts';
import { serveEmbeddedWeb } from './web.ts';

/**
 * What `scripts/build-binary.ts` embeds, as the paths the compiled binary
 * reads them back from.
 */
export type EmbeddedFiles = {
  /** URL path (`/index.html`, `/assets/…`) to file. */
  screen: Record<string, string>;
  /** Path inside the migrations folder (`0000_x.sql`, `meta/_journal.json`) to file. */
  migrations: Record<string, string>;
  pglite: { wasm: string; initdbWasm: string; data: string; pgTrgm: string };
};

async function copyOut(path: string, to: string): Promise<string> {
  await mkdir(dirname(to), { recursive: true });
  await Bun.write(to, Bun.file(path));

  return to;
}

/**
 * Two things are copied to a scratch directory before they can be used,
 * because what reads them goes through the filesystem in a way Bun's
 * embedded files do not answer: drizzle's migrator reads a folder by name,
 * and PGlite opens an extension bundle with a read stream. Both are read
 * before the server listens, and the directory is removed then. A start
 * killed before that leaves one `fuda-*` directory in TMPDIR.
 */
export async function runBinary(files: EmbeddedFiles): Promise<void> {
  const config = loadConfig(process.env);
  const scratch = await mkdtemp(join(tmpdir(), 'fuda-'));

  try {
    const migrationsFolder = join(scratch, 'migrations');

    for (const [inFolder, path] of Object.entries(files.migrations)) {
      await copyOut(path, join(migrationsFolder, inFolder));
    }

    let assets: EmbeddedAssets | undefined;

    if (config.dataDir !== null) {
      const pgTrgmBundle = pathToFileURL(await copyOut(files.pglite.pgTrgm, join(scratch, 'pg_trgm.tar.gz')));
      const pgTrgm: Extension = { name: 'pg_trgm', setup: async () => ({ bundlePath: pgTrgmBundle }) };

      assets = {
        pgliteWasm: await WebAssembly.compile(await Bun.file(files.pglite.wasm).arrayBuffer()),
        initdbWasm: await WebAssembly.compile(await Bun.file(files.pglite.initdbWasm).arrayBuffer()),
        fsBundle: Bun.file(files.pglite.data),
        pgTrgm,
      };
    }

    const database = await openDatabase(config, assets);

    await startServer(config, database, {
      migrate: async () => {
        await runMigrations(database, migrationsFolder);
        await rm(scratch, { recursive: true, force: true });
      },
      serveScreen: (app) => serveEmbeddedWeb(app, files.screen),
    });
  } catch (error) {
    // A start that failed before migrating has not removed it yet.
    await rm(scratch, { recursive: true, force: true });
    throw error;
  }
}

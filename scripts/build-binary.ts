/**
 * Builds fuda as one executable: the server, the screen, the migrations and
 * the embedded PostgreSQL in a single file.
 *
 *   bun scripts/build-binary.ts [--target bun-linux-arm64] [--outfile dist/fuda]
 *
 * The files are embedded by generating an entry module that imports each one
 * with `{ type: 'file' }` and hands the resulting paths to runBinary. The
 * screen's file names change with every build, so the list cannot be written
 * by hand.
 */
import { Glob } from 'bun';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const root = resolve(import.meta.dir, '..');
const server = join(root, 'apps/server');
const screen = join(root, 'apps/web/dist');
const migrations = join(server, 'drizzle');

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: { target: { type: 'string' }, outfile: { type: 'string', default: join(root, 'dist/fuda') } },
});

// Against where it was run from, as a path on the command line reads; the
// build itself runs from the root.
const outfile = resolve(values.outfile);

const run = (cmd: string[]) => {
  const { exitCode } = Bun.spawnSync(cmd, { cwd: root, stdio: ['inherit', 'inherit', 'inherit'] });
  if (exitCode !== 0) throw new Error(`${cmd.join(' ')} exited with ${exitCode}`);
};

const list = (dir: string, pattern: string) => [...new Glob(pattern).scanSync({ cwd: dir })].toSorted();

run(['bun', 'run', 'build:web']);

// Resolved from the server package, which is the one that depends on it.
const pglite = dirname(Bun.resolveSync('@electric-sql/pglite', server));
const pgliteFiles = {
  wasm: 'pglite.wasm',
  initdbWasm: 'initdb.wasm',
  data: 'pglite.data',
  pgTrgm: 'pg_trgm.tar.gz',
};

const screenFiles = list(screen, '**/*');
// Only what drizzle's migrator reads: the journal and the SQL. The snapshots
// are for drizzle-kit.
const migrationFiles = [...list(migrations, '*.sql'), 'meta/_journal.json'];

if (!screenFiles.includes('index.html')) throw new Error(`no index.html in ${screen}`);
if (migrationFiles.length < 2) throw new Error(`no migrations in ${migrations}`);

const entry = join(server, 'dist/binary-entry.ts');
const lines: string[] = [];
let n = 0;
const embed = (path: string) => {
  const name = `f${n++}`;
  lines.push(`import ${name} from ${JSON.stringify(path)} with { type: 'file' };`);
  return name;
};

const screenMap = screenFiles.map((f) => `${JSON.stringify(`/${f}`)}: ${embed(join(screen, f))}`);
const migrationMap = migrationFiles.map((f) => `${JSON.stringify(f)}: ${embed(join(migrations, f))}`);
const pgliteMap = Object.entries(pgliteFiles).map(([key, f]) => `${key}: ${embed(join(pglite, f))}`);

lines.push(
  `import { runBinary } from ${JSON.stringify(relative(dirname(entry), join(server, 'src/binary.ts')))};`,
  '',
  'await runBinary({',
  `  screen: { ${screenMap.join(', ')} },`,
  `  migrations: { ${migrationMap.join(', ')} },`,
  `  pglite: { ${pgliteMap.join(', ')} },`,
  '});',
  '',
);

mkdirSync(dirname(entry), { recursive: true });
writeFileSync(entry, lines.join('\n'));

run([
  'bun',
  'build',
  '--compile',
  ...(values.target === undefined ? [] : ['--target', values.target]),
  entry,
  '--outfile',
  outfile,
]);

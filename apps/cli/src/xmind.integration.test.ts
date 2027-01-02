import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { zipFile } from '../../../packages/core/src/test-support/zip-file.ts';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';

const url = process.env['FUDA_TEST_DATABASE_URL'];

if (url !== undefined) assertDisposable(url, process.env['FUDA_DATABASE_URL']);

const cliEntry = fileURLToPath(new URL('./main.ts', import.meta.url));
const serverEntry = fileURLToPath(new URL('../../server/src/index.ts', import.meta.url));

const freePort = async () =>
  new Promise<number>((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, () => {
      const address = probe.address();
      const port = typeof address === 'object' && address !== null ? address.port : 0;
      probe.close(() => resolve(port));
    });
  });

const sheet = (title: string, rootTopic: unknown) => ({ class: 'sheet', title, rootTopic });
const MAP = zipFile({
  'content.json': JSON.stringify([
    sheet('Plans', {
      title: 'centre',
      labels: ['x'],
      children: { attached: [{ title: 'a', markers: [{ markerId: 'priority-1' }] }, { title: 'b' }] },
    }),
    sheet('Other', { title: 'second centre' }),
  ]),
});

describe.skipIf(!url)('fuda import xmind, against a real server', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  let folder: string;

  const importing = (...args: string[]) =>
    new Promise<{ out: string; err: string; code: number }>((resolve) => {
      const child = spawn('bun', [cliEntry, 'import', 'xmind', ...args], {
        cwd: folder,
        env: { PATH: process.env['PATH'] ?? '', HOME: folder, FUDA_URL: fudaUrl },
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
      child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));
      child.stdin.end();
      child.on('close', (code) => resolve({ out, err, code: code ?? 0 }));
    });
  const markdown = async () => (await fetch(`${fudaUrl}/api/export.md`)).text();

  beforeAll(async () => {
    database = createDatabase(url as string);
    const port = await freePort();
    fudaUrl = `http://127.0.0.1:${port}`;
    server = spawn('bun', ['run', serverEntry], {
      env: { ...process.env, FUDA_DATABASE_URL: url as string, FUDA_PORT: String(port) },
      stdio: 'ignore',
    });
    await vi.waitFor(async () => expect((await fetch(`${fudaUrl}/health`)).ok).toBe(true), {
      timeout: 30_000,
      interval: 100,
    });
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGTERM');
    await database.close();
  });

  beforeEach(async () => {
    folder = mkdtempSync(join(tmpdir(), 'fuda-xmind-'));
    writeFileSync(join(folder, 'map.xmind'), MAP);
    await emptyDatabase(database);
    return () => rmSync(folder, { recursive: true, force: true });
  });

  it('brings the first sheet over, and says what stayed behind and what else there is', async () => {
    const { out, code } = await importing('map.xmind');

    expect(code).toBe(0);
    expect(out).toContain('imported Plans: 3 nodes');
    expect(out).toContain('1  labels');
    expect(out).toContain('2  Other');
    expect(await markdown()).toBe('- centre\n  - a\n  - b\n');
  }, 60_000);

  it('brings another sheet, under a node', async () => {
    await importing('map.xmind');
    const { nodes } = (await (await fetch(`${fudaUrl}/api/nodes`)).json()) as {
      nodes: { id: string; text: string }[];
    };
    const under = nodes.find(({ text }) => text === 'b')?.id ?? '';

    const { out, code } = await importing('map.xmind', '--sheet', '2', '--under', under);

    expect([code, out]).toEqual([0, expect.stringContaining('imported Other: 1 nodes')]);
    expect(await markdown()).toBe('- centre\n  - a\n  - b\n    - second centre\n');
  }, 60_000);

  it('only counts on a dry run', async () => {
    const { out, code } = await importing('map.xmind', '--dry-run');
    expect([code, out]).toEqual([0, expect.stringContaining('Nothing was imported')]);
    expect(await markdown()).toBe('');
  }, 60_000);

  it('says what is wrong, and writes nothing', async () => {
    writeFileSync(join(folder, 'notes.txt'), 'not a map, and a little longer than the end of a zip');
    const wrong = await Promise.all([
      importing(),
      importing('gone.xmind'),
      importing('notes.txt'),
      importing('map.xmind', '--sheet', '3'),
      importing('map.xmind', '--under', 'b'),
      importing('map.xmind', '--under', '00000000-0000-4000-8000-000000000000'),
    ]);

    expect(wrong.map(({ code }) => code)).toEqual([1, 1, 1, 1, 1, 1]);
    expect(wrong.map(({ err }) => err)).toEqual([
      expect.stringContaining('fuda import xmind <file>'),
      expect.stringContaining('gone.xmind'),
      expect.stringContaining('not a zip file'),
      expect.stringContaining('1  Plans'),
      expect.stringContaining('--under is the id of a node'),
      expect.stringContaining('no node to put it under'),
    ]);
    expect(await markdown()).toBe('');
  }, 60_000);
});

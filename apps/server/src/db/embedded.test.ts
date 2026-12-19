import { existsSync, statSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createEmbeddedDatabase } from './client.ts';
import { lockPathFor } from './data-dir-lock.ts';

let root = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fuda-embedded-'));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it('refuses a second open of one data directory, and allows it again after close', async () => {
  const dataDir = join(root, 'data');
  const first = await createEmbeddedDatabase(dataDir);

  await expect(createEmbeddedDatabase(dataDir)).rejects.toThrow('is in use by process');

  await first.close();
  expect(existsSync(lockPathFor(dataDir))).toBe(false);

  // The directory holds every item, so only its owner may read it.
  expect(statSync(dataDir).mode & 0o777).toBe(0o700);

  const again = await createEmbeddedDatabase(dataDir);
  expect(await again.probe()).toBe(true);
  await again.close();
}, 30_000);

it('releases the lock when the store fails to open', async () => {
  // A file where the directory should be: PGlite cannot open it.
  const dataDir = join(root, 'not-a-directory');
  await writeFile(dataDir, 'x');

  await expect(createEmbeddedDatabase(dataDir)).rejects.toThrow();
  expect(existsSync(lockPathFor(dataDir))).toBe(false);
}, 30_000);

it('takes no lock for an in-memory store, so two can be open at once', async () => {
  const one = await createEmbeddedDatabase('memory://');
  const two = await createEmbeddedDatabase('memory://');

  expect(await one.probe()).toBe(true);
  expect(await two.probe()).toBe(true);

  await one.close();
  await two.close();
}, 30_000);

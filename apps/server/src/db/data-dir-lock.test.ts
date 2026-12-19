import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { lockDataDir, lockPathFor } from './data-dir-lock.ts';

let root = '';
let dataDir = '';

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'fuda-lock-'));
  dataDir = join(root, 'nested', 'data');
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

// A process that has already exited, so its pid names nobody.
const deadPid = () => spawnSync('true').pid as number;

describe('lockDataDir', () => {
  it('creates the directory, readable by its owner only, and writes this process into a lock beside it', () => {
    lockDataDir(dataDir);

    expect(statSync(dataDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(dataDir, 'fuda.lock'), 'utf8')).toBe(String(process.pid));
  });

  it.each(['/', '/./', '/../data'])(
    'takes one lock for the directory however it is spelled (%s appended)',
    (suffix) => {
      lockDataDir(dataDir);

      expect(() => lockDataDir(`${dataDir}${suffix}`)).toThrow(`in use by process ${process.pid}`);
    },
  );

  it('takes one lock for a symlink and its target', () => {
    lockDataDir(dataDir);
    symlinkSync(dataDir, join(root, 'link'));

    expect(() => lockDataDir(join(root, 'link'))).toThrow(`in use by process ${process.pid}`);
  });

  it('takes over a lock naming this pid that this process does not hold, as after a restart in a container', () => {
    const release = lockDataDir(dataDir);
    release();
    writeFileSync(lockPathFor(dataDir), String(process.pid));

    lockDataDir(dataDir);

    expect(readFileSync(lockPathFor(dataDir), 'utf8')).toBe(String(process.pid));
  });

  it('refuses a second taker while held, naming the holder', () => {
    lockDataDir(dataDir);

    expect(() => lockDataDir(dataDir)).toThrow(`in use by process ${process.pid}`);
  });

  it('leaves nothing beside the lock, taken or refused', () => {
    lockDataDir(dataDir);
    expect(() => lockDataDir(dataDir)).toThrow('in use');

    expect(readdirSync(dataDir)).toEqual(['fuda.lock']);
  });

  it('refuses a lock held by another live process', () => {
    lockDataDir(dataDir);
    writeFileSync(lockPathFor(dataDir), String(process.ppid));

    expect(() => lockDataDir(dataDir)).toThrow(`in use by process ${process.ppid}`);
  });

  it('is free again once released', () => {
    lockDataDir(dataDir)();

    expect(existsSync(lockPathFor(dataDir))).toBe(false);
    expect(() => lockDataDir(dataDir)).not.toThrow();
  });

  it('takes over a lock whose process is gone', () => {
    lockDataDir(dataDir);
    const dead = deadPid();
    writeFileSync(lockPathFor(dataDir), String(dead));

    lockDataDir(dataDir);

    expect(readFileSync(lockPathFor(dataDir), 'utf8')).toBe(String(process.pid));
  });

  it.each(['', '0', '-1', 'not a pid'])('takes over a lock holding %j, which names no process', (content) => {
    lockDataDir(dataDir);
    writeFileSync(lockPathFor(dataDir), content);

    lockDataDir(dataDir);

    expect(readFileSync(lockPathFor(dataDir), 'utf8')).toBe(String(process.pid));
  });
});

import { spawnSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  ancestorsOf,
  announce,
  announcedSender,
  announcements,
  fromPs,
  type Process,
  readProcess,
} from './sender.ts';

let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'fuda-senders-'));
});

afterEach(() => {
  rmSync(folder, { recursive: true, force: true });
});

/** `parent > child` for each process, all of them started at the same time unless said otherwise. */
const machine = (parents: Record<number, number>, startedAt: Record<number, string> = {}) => {
  return (pid: number): Process | null => {
    const parent = parents[pid];
    return parent === undefined ? null : { pid, parent, startedAt: startedAt[pid] ?? 'boot' };
  };
};

const say = (pid: number, sender: string, agent: number, startedAt = 'boot') =>
  writeFileSync(
    join(folder, String(pid)),
    JSON.stringify({ sender, startedAt, agent: { pid: agent, startedAt: 'boot' } }),
  );

// A terminal (10) with two agents in it (20, 30), each with its fuda mcp (21,
// 31) and a shell (25, 35) that runs a command (26, 36).
const terminal = { 10: 1, 20: 10, 21: 20, 25: 20, 26: 25, 30: 10, 31: 30, 35: 30, 36: 35 };

describe('who a command writes as', () => {
  it('is the sender of the agent that ran it, however many shells sit in between', () => {
    say(21, 'session:a', 20);
    say(31, 'session:b', 30);

    expect(announcedSender(folder, 26, machine(terminal))).toBe('session:a');
    expect(announcedSender(folder, 36, machine(terminal))).toBe('session:b');
  });

  it('is nobody in the terminal beside the agents, or under an agent without fuda mcp', () => {
    say(21, 'session:a', 20);

    expect(announcedSender(folder, 11, machine({ ...terminal, 11: 10 }))).toBeNull();
    expect(announcedSender(folder, 36, machine(terminal))).toBeNull();
  });

  it('is the inner agent when one agent runs another', () => {
    const nested = machine({ ...terminal, 40: 26, 41: 40, 45: 40 });
    say(21, 'session:a', 20);
    say(41, 'session:inner', 40);

    expect(announcedSender(folder, 45, nested)).toBe('session:inner');
  });

  it('is the newer one while an agent has two fuda mcp running, whatever their ids', () => {
    const two = machine({ ...terminal, 9: 20 });
    say(21, 'session:new', 20);
    say(9, 'session:old', 20);
    utimesSync(join(folder, '9'), 1, 1);
    expect(announcedSender(folder, 26, two)).toBe('session:new');

    utimesSync(join(folder, '21'), 0, 0);
    expect(announcedSender(folder, 26, two)).toBe('session:old');
  });

  it('passes over what a fuda mcp that is gone left behind', () => {
    say(22, 'session:old', 20);
    expect(announcedSender(folder, 26, machine(terminal))).toBeNull();

    // Its id was given to another process since.
    expect(announcedSender(folder, 26, machine({ ...terminal, 22: 1 }, { 22: 'later' }))).toBeNull();

    // Not this process's file, so it is left where it is.
    expect(readdirSync(folder)).toEqual(['22']);
  });

  it('is not taken from an agent whose id was given to another process', () => {
    say(21, 'session:a', 20);

    expect(announcedSender(folder, 26, machine(terminal, { 20: 'later' }))).toBeNull();
  });

  it('passes over a file it cannot read, and a folder that is not there', () => {
    writeFileSync(join(folder, '31'), '{"sender":');
    writeFileSync(join(folder, 'notes'), 'x');
    say(21, 'session:a', 20);

    expect(announcedSender(folder, 26, machine(terminal))).toBe('session:a');
    expect(announcedSender(join(folder, 'missing'), 26, machine(terminal))).toBeNull();
  });
});

describe('announcing', () => {
  it('names the process that started this one, for this user only, until taken back', () => {
    const inside = join(folder, 'state', 'senders');
    const takeBack = announce(inside, 'session:a');
    const file = join(inside, String(process.pid));

    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
      sender: 'session:a',
      agent: { pid: process.ppid },
    });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(inside).mode & 0o777).toBe(0o700);
    expect(announcedSender(inside)).toBe('session:a');

    takeBack();
    expect(readdirSync(inside)).toEqual([]);
  });

  it('replaces what an earlier process with the same id left', () => {
    mkdirSync(folder, { recursive: true });
    say(process.pid, 'session:old', 1, 'long ago');

    const takeBack = announce(folder, 'session:new');

    expect(announcedSender(folder)).toBe('session:new');
    takeBack();
  });

  it('goes where state belongs', () => {
    expect(announcements({ HOME: '/home/me' })).toBe('/home/me/.local/state/fuda/senders');
    expect(announcements({ HOME: '/home/me', XDG_STATE_HOME: '/state' })).toBe('/state/fuda/senders');
  });
});

describe('reading processes', () => {
  it('finds the ones above this one, and says nothing about one that is gone', () => {
    expect(ancestorsOf(process.pid)[0]?.pid).toBe(process.ppid);
    // The largest id Linux gives out, plus one.
    expect(readProcess(4_194_305)).toBeNull();
  });

  // What is used where there is no /proc. Any system with a ps can check it.
  it.skipIf(spawnSync('ps', ['-p', '1']).error !== undefined)('reads the same from ps', () => {
    const self = fromPs(process.pid);

    expect(self?.parent).toBe(process.ppid);
    expect(self?.startedAt).toMatch(/\d{2}:\d{2}:\d{2}/);
    expect(fromPs(process.pid)).toEqual(self);
    expect(fromPs(4_194_305)).toBeNull();
  });
});

import { type ChildProcess, spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, type Database } from '@fuda/server/src/db/client.ts';
import { assertDisposable } from '@fuda/server/src/db/disposable.ts';
import { emptyDatabase } from '@fuda/server/src/db/empty.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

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

const run = (command: string[], env: Record<string, string>, input?: string) =>
  new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const child = spawn('bun', ['run', ...command], { env: { ...process.env, ...env } });

    let out = '';
    let err = '';
    child.stdout.on('data', (chunk: Buffer) => (out += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (err += chunk.toString()));

    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();

    child.on('close', (code) => resolve({ out, err, code: code ?? 0 }));
  });

const ids = (sections: { id: string }[]) => sections.map((section) => section.id).toSorted();

const linesWith = (out: string, id: string) => out.split('\n').filter((line) => line.includes(id));

const choice = (recipient: string | null) => ({
  kind: 'question',
  replyForm: 'choice',
  ...(recipient === null ? {} : { recipient }),
  body: {
    text: 'which name?',
    options: [
      { value: 'a', label: 'pickup' },
      { value: 'b', label: 'claim' },
    ],
  },
});

const withTempFile = async (text: string, use: (path: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'fuda-reply-'));

  try {
    const path = join(dir, 'reply.json');
    writeFileSync(path, text);
    await use(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

/**
 * The command run as a command, against the server run as a server, against a
 * real database. Calling the functions directly would skip argument parsing,
 * exit codes and which stream each thing lands on — three of the ways a CLI is
 * wrong in practice, and none of them visible from inside the process.
 */
describe.skipIf(!url)('the fuda command', () => {
  let database: Database;
  let server: ChildProcess;
  let fudaUrl: string;
  const sender = 'session:01K6Ss';

  const fuda = (args: string[], input?: string) =>
    run([cliEntry, ...args], { FUDA_URL: fudaUrl, FUDA_SENDER: sender }, input);

  beforeAll(async () => {
    database = createDatabase(url as string);

    const port = await freePort();
    fudaUrl = `http://127.0.0.1:${port}`;

    server = spawn('bun', ['run', serverEntry], {
      env: { ...process.env, FUDA_DATABASE_URL: url as string, FUDA_PORT: String(port) },
      stdio: 'ignore',
    });

    // The server migrates on start, so it is not up until it says so.
    const deadline = Date.now() + 30_000;
    for (;;) {
      const healthy = await fetch(`${fudaUrl}/health`)
        .then((r) => r.ok)
        .catch(() => false);

      if (healthy) break;
      if (Date.now() > deadline) throw new Error('the server never became healthy');
      await new Promise((r) => setTimeout(r, 200));
    }
  }, 60_000);

  afterAll(async () => {
    server.kill('SIGTERM');
    await database.close();
  });

  beforeEach(async () => {
    await emptyDatabase(database);
  });

  const exchange = {
    summary: 'two questions before I continue',
    attribution: { repository: 'fuda', branch: 'main' },
    sections: [
      { kind: 'report', body: { text: 'moved the reader behind the interface' } },
      {
        kind: 'question',
        replyForm: 'choice',
        recipient: 'person',
        body: {
          text: 'which name?',
          options: [
            { value: 'a', label: 'pickup' },
            { value: 'b', label: 'claim' },
          ],
        },
      },
    ],
  };

  it('adds each problem the server found, as path: message, after its error', async () => {
    const invalid = { summary: 'x', sections: 'not an array' };

    const direct = await fetch(`${fudaUrl}/api/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...invalid, sender }),
    });
    const body = (await direct.json()) as {
      error: string;
      problems: { path: (string | number)[]; message: string }[];
    };
    const lines = body.problems.map((p) => `${p.path.join('.')}: ${p.message}`);

    expect(direct.status).toBe(400);
    expect(lines.some((line) => line.startsWith('sections: '))).toBe(true);

    const refused = await fuda(['write'], JSON.stringify(invalid));

    expect(refused.code).toBe(1);
    expect(refused.err).toContain(body.error);

    for (const line of lines) expect(refused.err).toContain(line);

    expect(refused.err.indexOf(body.error)).toBeLessThan(refused.err.indexOf(lines[0] as string));
    expect(refused.out).toBe('');
  });

  it('writes what is piped in, and says what it wrote', async () => {
    const written = await fuda(['write'], JSON.stringify(exchange));

    expect(written.code).toBe(0);
    expect(written.out).toContain('two questions before I continue');
    expect(written.out).toContain('question (choice) — unanswered → person');
    expect(written.err).toBe('');
  });

  it('puts the answer on stdout and nothing else there', async () => {
    // stdout is what the agent reads. A warning landing there would be
    // indistinguishable from part of the answer.
    const listed = await fuda(['list', '--json']);

    expect(listed.code).toBe(0);
    expect(() => JSON.parse(listed.out)).not.toThrow();
  });

  it('names itself, so nothing has to type a sender', async () => {
    await fuda(['write'], JSON.stringify(exchange));

    const listed = await fuda(['list', '--json']);
    const [item] = JSON.parse(listed.out) as { sender: string }[];

    expect(item?.sender).toBe(sender);
  });

  it('refuses to write something claiming to be from somebody else', async () => {
    // Attribution cannot be corrected afterwards, so this is worth stopping
    // over rather than quietly overwriting.
    const written = await fuda(['write'], JSON.stringify({ ...exchange, sender: 'session:other' }));

    expect(written.code).toBe(1);
    expect(written.err).toContain('session:other');
    expect(written.out).toBe('');
  });

  it('shows one item by id', async () => {
    await fuda(['write'], JSON.stringify(exchange));

    const listed = await fuda(['list', '--json']);
    const [item] = JSON.parse(listed.out) as { id: string }[];
    const shown = await fuda(['show', item?.id ?? '']);

    expect(shown.code).toBe(0);
    expect(shown.out).toContain('which name?');
    expect(shown.out).toContain('- a: pickup');
  });

  it('filters the way the person’s own screen does', async () => {
    await fuda(['write'], JSON.stringify(exchange));
    await fuda(
      ['write'],
      JSON.stringify({
        summary: 'for another agent',
        sections: [
          {
            kind: 'question',
            replyForm: 'approval',
            recipient: 'session:worker',
            body: { text: 'ok?' },
          },
        ],
      }),
    );

    const mine = await fuda(['list', '--recipient', 'person', '--recipient', '', '--json']);
    const summaries = (JSON.parse(mine.out) as { summary: string }[]).map((i) => i.summary);

    expect(summaries).toEqual(['two questions before I continue']);
  });

  it('says what it cannot find, and says it on stderr', async () => {
    const missing = await fuda(['show', '019ff5f5-a041-7cae-b500-fd404389867a']);

    expect(missing.code).toBe(1);
    expect(missing.err).toContain('no such item');
    expect(missing.out).toBe('');
  });

  it('says when it cannot reach fuda, rather than looking empty', async () => {
    const unreachable = await run([cliEntry, 'list'], {
      FUDA_URL: 'http://127.0.0.1:1',
      FUDA_SENDER: sender,
    });

    expect(unreachable.code).toBe(1);
    expect(unreachable.err).toContain('cannot reach fuda');
    expect(unreachable.out).toBe('');
  });

  it('refuses to run without knowing who is writing', async () => {
    const anonymous = await run([cliEntry, 'list'], { FUDA_URL: fudaUrl, FUDA_SENDER: '' });

    expect(anonymous.code).toBe(1);
    expect(anonymous.err).toContain('who is writing');
  });

  it('refuses a flag that belongs to another subcommand, and one nobody has', async () => {
    const cases: [string[], string][] = [
      [['show', '01ABC', '--state', 'all'], '--state'],
      [['write', '--recipient', 'person'], '--recipient'],
      [['list', '--bogus'], '--bogus'],
    ];

    for (const [args, flag] of cases) {
      const attempt = await fuda(args);

      expect(attempt.code).toBe(1);
      expect(attempt.err).toContain(flag);
      expect(attempt.out).toBe('');
    }
  });

  describe('activity', () => {
    type StoredLine = { id: string; sender: string; text: string; sectionId: string | null };

    const stored = async () =>
      ((await (await fetch(`${fudaUrl}/api/activity`)).json()) as { activity: StoredLine[] }).activity;

    const raisedRequest = async () => {
      const written = await fuda(
        ['write', '--json'],
        JSON.stringify({
          summary: 'a request being worked on',
          sections: [{ kind: 'request', replyForm: 'pickup', body: { text: 'tidy the fixtures' } }],
        }),
      );

      expect(written.code).toBe(0);

      return (JSON.parse(written.out) as { sections: { id: string }[] }).sections[0]?.id ?? '';
    };

    it('writes a line as the sender and says what it wrote', async () => {
      const added = await fuda(['activity', 'half way through the reader']);

      expect(added.code).toBe(0);
      expect(added.err).toBe('');

      const [line] = await stored();

      expect(line?.sender).toBe(sender);
      expect(line?.text).toBe('half way through the reader');
      expect(line?.sectionId).toBeNull();
      // The stored line's own id and text are what it prints, whole.
      expect(added.out).toContain(line?.id ?? 'no line was stored');
      expect(added.out).toContain('half way through the reader');
    });

    it('records the section it advances', async () => {
      const sectionId = await raisedRequest();

      const added = await fuda(['activity', 'taking the fixtures now', '--section', sectionId]);

      expect(added.code).toBe(0);

      const [line] = await stored();

      expect(line?.sectionId).toBe(sectionId);
      expect(line?.text).toBe('taking the fixtures now');
    });

    it('refuses a missing text as a usage error, on stderr, and writes nothing', async () => {
      const added = await fuda(['activity']);

      expect(added.code).toBe(1);
      expect(added.err).toContain('fuda activity <text>');
      expect(added.out).toBe('');
      expect(await stored()).toEqual([]);
    });

    it('refuses two positionals as a usage error instead of dropping the second, and writes nothing', async () => {
      const split = await fuda(['activity', 'half', 'way']);

      expect(split.code).toBe(1);
      expect(split.err).toContain('fuda activity <text>');
      expect(split.out).toBe('');
      expect(await stored()).toEqual([]);

      const quoted = await fuda(['activity', 'half way']);

      expect(quoted.code).toBe(0);
      expect((await stored()).map((line) => line.text)).toEqual(['half way']);
    });

    it('reports a refusal from the server and exits non-zero', async () => {
      const unknown = await fuda([
        'activity',
        'for nothing',
        '--section',
        '019ff5f5-a041-7cae-b500-fd404389868b',
      ]);
      const malformed = await fuda(['activity', 'for nothing', '--section', 'not-a-uuid']);
      const twoLines = await fuda(['activity', 'one line\nanother line']);

      for (const attempt of [unknown, malformed, twoLines]) {
        expect(attempt.code).toBe(1);
        expect(attempt.out).toBe('');
      }

      expect(unknown.err).toContain('no such section');
      expect(malformed.err).toContain('the line is not writable');
      expect(twoLines.err).toContain('the line is not writable');

      // Positive control: a good line goes in afterwards, so an empty read is
      // not an unreachable server.
      expect((await fuda(['activity', 'control'])).code).toBe(0);
      expect((await stored()).map((line) => line.text)).toEqual(['control']);
    });

    it('refuses an unknown flag with exit 1 and writes nothing', async () => {
      const attempt = await fuda(['activity', 'half way', '--bogus']);

      expect(attempt.code).toBe(1);
      expect(attempt.err).toContain('--bogus');
      expect(attempt.out).toBe('');
      expect(await stored()).toEqual([]);
    });

    it('refuses to run without knowing who is writing', async () => {
      const anonymous = await run([cliEntry, 'activity', 'half way'], { FUDA_URL: fudaUrl, FUDA_SENDER: '' });

      expect(anonymous.code).toBe(1);
      expect(anonymous.err).toContain('who is writing');
      expect(await stored()).toEqual([]);
    });
  });

  describe('answering', () => {
    type Stored = {
      id: string;
      closedAt: string | null;
      sections: {
        id: string;
        state: string | null;
        reply: unknown;
        answeredBy: string | null;
        recipient: string | null;
      }[];
    };

    const raiser = 'session:raiser';
    const other = 'session:other';

    const post = (path: string, body: unknown) =>
      fetch(`${fudaUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Written over HTTP so the item can come from somebody else; the command
    // only ever writes as FUDA_SENDER.
    const raise = async (sections: Record<string, unknown>[], from = raiser) =>
      (await (
        await post('/api/items', { summary: 'to be answered', sender: from, sections })
      ).json()) as Stored;

    const stored = async (id: string) => (await (await fetch(`${fudaUrl}/api/items/${id}`)).json()) as Stored;

    it('replies from a file as the sender, and prints the answered section', async () => {
      const item = await raise([choice(sender), choice(sender), choice(sender)]);
      const target = item.sections[1]?.id ?? '';

      await withTempFile(JSON.stringify({ option: 'b', note: 'claim reads better' }), async (path) => {
        const replied = await fuda(['reply', target, '--file', path, '--json']);

        expect(replied.code).toBe(0);
        expect(replied.err).toBe('');

        const printed = JSON.parse(replied.out) as { id: string; state: string; answeredBy: string };

        expect(printed.id).toBe(target);
        expect(printed.state).toBe('answered');
        expect(printed.answeredBy).toBe(sender);
      });

      const after = await stored(item.id);

      expect(after.sections.map((s) => s.state)).toEqual(['unanswered', 'answered', 'unanswered']);
      expect(after.sections[1]?.reply).toEqual({ option: 'b', note: 'claim reads better' });
      expect(after.sections[1]?.answeredBy).toBe(sender);
    });

    it('replies from stdin with -, and says something readable without --json', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      const replied = await fuda(['reply', target, '-'], JSON.stringify({ option: 'a' }));

      expect(replied.code).toBe(0);
      expect(replied.err).toBe('');
      expect(replied.out).toContain(target);

      const after = await stored(item.id);

      expect(after.sections[0]?.state).toBe('answered');
      expect(after.sections[0]?.reply).toEqual({ option: 'a' });
    });

    it('answers a section addressed to nobody', async () => {
      const item = await raise([choice(null)]);
      const replied = await fuda(
        ['reply', item.sections[0]?.id ?? '', '-'],
        JSON.stringify({ note: 'neither' }),
      );

      expect(replied.code).toBe(0);
      expect((await stored(item.id)).sections[0]?.answeredBy).toBe(sender);
    });

    it('refuses a section addressed to somebody else, with the server’s words, and leaves it unanswered', async () => {
      const item = await raise([choice(other)]);
      const target = item.sections[0]?.id ?? '';

      const replied = await fuda(['reply', target, '-'], JSON.stringify({ option: 'a' }));

      expect(replied.code).toBe(1);
      expect(replied.err).toContain(`this is waiting on ${other}, not on ${sender}`);
      expect(replied.out).toBe('');
      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
    });

    it('refuses a reply the section’s form does not take, and an unknown or malformed id', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      const wrong = await fuda(['reply', target, '-'], JSON.stringify({ option: 'zz' }));

      expect(wrong.code).toBe(1);
      expect(wrong.err).toContain('zz is not one of the options offered');
      expect(wrong.out).toBe('');

      const unknown = await fuda(['reply', '019ff5f5-a041-7cae-b500-fd404389868b', '-'], '{"option":"a"}');

      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain('no such section');

      const malformed = await fuda(['reply', 'not-an-id', '-'], '{"option":"a"}');

      expect(malformed.code).toBe(1);
      expect(malformed.err).toContain('not a section id');

      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
      // Positive control: the same section takes a good reply afterwards.
      expect((await fuda(['reply', target, '-'], '{"option":"a"}')).code).toBe(0);
    });

    it('refuses a reply that is not JSON, an empty stdin and a missing id, without touching the section', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      const garbled = await fuda(['reply', target, '-'], 'not json');
      const empty = await fuda(['reply', target, '-'], '');
      const noId = await fuda(['reply']);

      for (const attempt of [garbled, empty, noId]) {
        expect(attempt.code).toBe(1);
        expect(attempt.out).toBe('');
      }

      expect(noId.err).toContain('fuda reply <section-id>');
      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
    });

    it('defers a section, and resumes it', async () => {
      const item = await raise([choice(sender), choice(sender), choice(sender)]);
      const target = item.sections[1]?.id ?? '';

      const deferred = await fuda(['defer', target, '--json']);

      expect(deferred.code).toBe(0);
      expect(deferred.err).toBe('');
      expect((JSON.parse(deferred.out) as { id: string; state: string }).state).toBe('deferred');
      expect((await stored(item.id)).sections.map((s) => s.state)).toEqual([
        'unanswered',
        'deferred',
        'unanswered',
      ]);

      const resumed = await fuda(['resume', target, '--json']);

      expect(resumed.code).toBe(0);
      expect((JSON.parse(resumed.out) as { id: string; state: string }).state).toBe('unanswered');
      expect((await stored(item.id)).sections.map((s) => s.state)).toEqual([
        'unanswered',
        'unanswered',
        'unanswered',
      ]);

      const plain = await fuda(['defer', target]);

      expect(plain.code).toBe(0);
      expect(plain.out).toContain(target);
    });

    it('refuses to defer or resume what is addressed to somebody else, what is not in that state, and what is unknown', async () => {
      const mine = await raise([choice(sender)]);
      const theirs = await raise([choice(other)]);

      const notMine = await fuda(['defer', theirs.sections[0]?.id ?? '']);

      expect(notMine.code).toBe(1);
      expect(notMine.err).toContain('this is not waiting on you');
      expect(notMine.out).toBe('');
      expect((await stored(theirs.id)).sections[0]?.state).toBe('unanswered');

      const notDeferred = await fuda(['resume', mine.sections[0]?.id ?? '']);

      expect(notDeferred.code).toBe(1);
      expect(notDeferred.err).toContain('this is not deferred');

      const unknown = await fuda(['resume', '019ff5f5-a041-7cae-b500-fd404389868b']);

      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain('no such section');

      const noId = await fuda(['defer']);

      expect(noId.code).toBe(1);
      expect(noId.err).toContain('fuda defer <section-id>');
      expect((await fuda(['resume'])).err).toContain('fuda resume <section-id>');
    });

    it('withdraws an item this sender raised, and prints it closed', async () => {
      const mine = await raise([choice(raiser)], sender);
      const bystander = await raise([choice(sender)]);

      const withdrawn = await fuda(['withdraw', mine.id, '--json']);

      expect(withdrawn.code).toBe(0);
      expect(withdrawn.err).toBe('');

      const printed = JSON.parse(withdrawn.out) as { id: string; closedAt: string | null };

      expect(printed.id).toBe(mine.id);
      expect(printed.closedAt).not.toBeNull();
      expect((await stored(mine.id)).closedAt).not.toBeNull();
      expect((await stored(bystander.id)).closedAt).toBeNull();

      const again = await fuda(['withdraw', mine.id]);

      expect(again.code).toBe(0);
      expect(again.out).toContain(mine.id);
    });

    it('refuses to withdraw what another sender raised, and what is unknown', async () => {
      const theirs = await raise([choice(sender)]);

      const refused = await fuda(['withdraw', theirs.id]);

      expect(refused.code).toBe(1);
      expect(refused.err).toContain('only the person, or whoever raised it, can close this');
      expect(refused.out).toBe('');
      expect((await stored(theirs.id)).closedAt).toBeNull();

      const unknown = await fuda(['withdraw', '019ff5f5-a041-7cae-b500-fd404389867a']);

      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain('no such item');

      const malformed = await fuda(['withdraw', 'not-an-id']);

      expect(malformed.code).toBe(1);
      expect(malformed.err).toContain('not a item id');

      const noId = await fuda(['withdraw']);

      expect(noId.code).toBe(1);
      expect(noId.err).toContain('fuda withdraw <item-id>');
    });

    it('refuses a flag the command does not have, before sending anything', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      for (const args of [
        ['defer', target, '--file', 'x.json'],
        ['resume', target, '--section', target],
        ['withdraw', item.id, '--state', 'all'],
        ['reply', target, '--bogus'],
      ]) {
        const attempt = await fuda(args, '{"option":"a"}');

        expect(attempt.code).toBe(1);
        expect(attempt.err).toContain(args[2] as string);
        expect(attempt.out).toBe('');
      }

      const after = await stored(item.id);

      expect(after.sections[0]?.state).toBe('unanswered');
      expect(after.closedAt).toBeNull();
    });

    it('refuses to run without knowing who is answering', async () => {
      const item = await raise([choice(sender)]);
      const anonymous = await run([cliEntry, 'defer', item.sections[0]?.id ?? ''], {
        FUDA_URL: fudaUrl,
        FUDA_SENDER: '',
      });

      expect(anonymous.code).toBe(1);
      expect(anonymous.err).toContain('who is writing');
      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
    });

    it('replies from a file named by --file when the file is the only input', async () => {
      const item = await raise([choice(sender)]);

      await withTempFile(JSON.stringify({ note: 'from a file' }), async (path) => {
        const replied = await fuda(['reply', item.sections[0]?.id ?? '', '--file', path], '');

        expect(replied.code).toBe(0);
      });

      expect((await stored(item.id)).sections[0]?.reply).toEqual({ note: 'from a file' });
    });

    it('replies from a file given as a positional', async () => {
      const item = await raise([choice(sender)]);

      await withTempFile(JSON.stringify({ note: 'from a positional' }), async (path) => {
        const replied = await fuda(['reply', item.sections[0]?.id ?? '', path], '');

        expect(replied.code).toBe(0);
      });

      expect((await stored(item.id)).sections[0]?.reply).toEqual({ note: 'from a positional' });
    });

    it('refuses a third positional, and --file together with a positional file, leaving the section alone', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      await withTempFile(JSON.stringify({ option: 'a' }), async (path) => {
        for (const args of [
          ['reply', target, path, 'extra'],
          ['reply', target, path, '--file', path],
        ]) {
          const attempt = await fuda(args, '');

          expect(attempt.code).toBe(1);
          expect(attempt.err).toContain('fuda reply <section-id>');
          expect(attempt.out).toBe('');
          expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
        }

        // Positive control: the same file alone does answer.
        expect((await fuda(['reply', target, path], '')).code).toBe(0);
      });
    });

    it('refuses a second id on defer, resume and withdraw, touching neither', async () => {
      const item = await raise([choice(sender), choice(sender), choice(sender)]);
      const [first, second] = [item.sections[0]?.id ?? '', item.sections[1]?.id ?? ''];
      const another = await raise([choice(sender)]);

      const deferred = await fuda(['defer', first, second], '');

      expect(deferred.code).toBe(1);
      expect(deferred.err).toContain('fuda defer <section-id>');
      expect((await stored(item.id)).sections.map((section) => section.state)).toEqual([
        'unanswered',
        'unanswered',
        'unanswered',
      ]);

      expect((await fuda(['defer', first], '')).code).toBe(0);
      expect((await fuda(['defer', second], '')).code).toBe(0);

      const resumed = await fuda(['resume', first, second], '');

      expect(resumed.code).toBe(1);
      expect(resumed.err).toContain('fuda resume <section-id>');
      expect((await stored(item.id)).sections.map((section) => section.state)).toEqual([
        'deferred',
        'deferred',
        'unanswered',
      ]);

      const withdrawn = await fuda(['withdraw', item.id, another.id], '');

      expect(withdrawn.code).toBe(1);
      expect(withdrawn.err).toContain('fuda withdraw <item-id>');
      expect((await stored(item.id)).closedAt).toBeNull();
      expect((await stored(another.id)).closedAt).toBeNull();
    });

    it('refuses a whitespace-only stdin as it does an empty one, naming reply', async () => {
      const item = await raise([choice(sender)]);
      const target = item.sections[0]?.id ?? '';

      for (const input of ['', '  \n\t\n']) {
        const attempt = await fuda(['reply', target, '-'], input);

        expect(attempt.code).toBe(1);
        expect(attempt.err).toContain('nothing to reply');
        expect(attempt.out).toBe('');
      }

      expect((await stored(item.id)).sections[0]?.state).toBe('unanswered');
    });

    it('prints reply, defer, resume and withdraw as readable text, not JSON, without --json', async () => {
      const item = await raise([choice(sender), choice(sender)]);
      const [first, second] = [item.sections[0]?.id ?? '', item.sections[1]?.id ?? ''];
      const mine = await raise([choice(raiser)], sender);

      const printed = [
        { id: first, ...(await fuda(['reply', first, '-'], '{"option":"a"}')) },
        { id: second, ...(await fuda(['defer', second])) },
        { id: second, ...(await fuda(['resume', second])) },
        { id: mine.id, ...(await fuda(['withdraw', mine.id])) },
      ];

      for (const { id, out, code } of printed) {
        expect(code).toBe(0);
        expect(out.trim()).not.toBe('');
        expect(out.trimStart().startsWith('{')).toBe(false);
        expect(() => JSON.parse(out)).toThrow();
        expect(out).toContain(id);
      }
    });
  });

  describe('pickup', () => {
    type Taken = { id: string; itemId: string; state: string | null; claimedBy: string | null };
    type Stored = { id: string; sections: Taken[] };

    const raiser = 'session:raiser';
    const other = 'session:other';

    const post = (path: string, body: unknown) =>
      fetch(`${fudaUrl}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    // Written over HTTP so the request can come from somebody else; the
    // command only ever writes as FUDA_SENDER.
    const raiseRequest = async (text: string, over: Record<string, unknown> = {}, from = raiser) => {
      const response = await post('/api/items', {
        summary: 'to be picked up',
        sender: from,
        sections: [{ kind: 'request', replyForm: 'pickup', body: { text }, ...over }],
      });

      return ((await response.json()) as Stored).sections[0] as Taken;
    };

    const stateOf = async (section: Taken) => {
      const item = (await (await fetch(`${fudaUrl}/api/items/${section.itemId}`)).json()) as Stored;

      return item.sections.find((candidate) => candidate.id === section.id)?.state;
    };

    const note = JSON.stringify({
      summary: 'a note',
      sections: [{ kind: 'report', body: { text: 'finished a thing' } }],
    });

    describe('on write', () => {
      it('takes what it may and reports the item with pickedUp, as JSON', async () => {
        const unaddressed = await raiseRequest('tidy the fixtures');
        const forMe = await raiseRequest('for the sender', { recipient: sender });
        const forThem = await raiseRequest('for somebody else', { recipient: other });

        const written = await fuda(['write', '--json'], note);

        expect(written.code).toBe(0);
        expect(written.err).toBe('');

        const { pickedUp, messages, ...item } = JSON.parse(written.out) as {
          id: string;
          summary: string;
          sender: string;
          sections: unknown[];
          pickedUp: Taken[];
          messages: unknown[];
        };

        expect(messages).toEqual([]);
        expect(item.summary).toBe('a note');
        expect(item.sender).toBe(sender);
        expect(item.sections).toHaveLength(1);
        expect(ids(pickedUp)).toEqual(ids([unaddressed, forMe]));

        for (const section of pickedUp) {
          expect(section.state).toBe('in_progress');
          expect(section.claimedBy).toBe(sender);
        }

        expect(await stateOf(unaddressed)).toBe('in_progress');
        expect(await stateOf(forMe)).toBe('in_progress');
        expect(await stateOf(forThem)).toBe('not_started');

        // the item is the stored one; pickedUp is the only thing added to it
        const stored = await (await fetch(`${fudaUrl}/api/items/${item.id}`)).json();

        expect(item).toEqual(stored);
      });

      it('names each taken section on a line of its own, and prints the item as show does', async () => {
        const first = await raiseRequest('tidy the fixtures');
        const second = await raiseRequest('rename the helper');
        await raiseRequest('for somebody else', { recipient: other });

        const written = await fuda(['write'], note);

        expect(written.code).toBe(0);
        expect(written.err).toBe('');
        expect(() => JSON.parse(written.out)).toThrow();

        expect(linesWith(written.out, first.id)).toHaveLength(1);
        expect(linesWith(written.out, second.id)).toHaveLength(1);

        const itemId = (written.out.split('\n')[0] as string).split('  ')[0] as string;
        const shown = await fuda(['show', itemId]);
        const [stored, taken] = written.out.split(`held by ${sender} now:\n`);

        expect(stored?.trimEnd()).toBe(shown.out.trimEnd());
        expect(taken?.trimEnd().split('\n')).toHaveLength(2);
      });

      it('prints nothing extra when nothing was taken, though requests are waiting', async () => {
        const forThem = await raiseRequest('for somebody else', { recipient: other });
        const mine = await raiseRequest('raised by the sender', {}, sender);

        const written = await fuda(['write'], note);

        expect(written.code).toBe(0);
        expect(written.err).toBe('');

        const itemId = (written.out.split('\n')[0] as string).split('  ')[0] as string;
        const shown = await fuda(['show', itemId]);

        expect(written.out).toBe(shown.out);
        expect(written.out).not.toContain(forThem.id);
        expect(written.out).not.toContain(mine.id);

        const again = await fuda(['write', '--json'], note);

        expect((JSON.parse(again.out) as { pickedUp: unknown }).pickedUp).toEqual([]);
        expect(await stateOf(forThem)).toBe('not_started');
        expect(await stateOf(mine)).toBe('not_started');
      });
    });

    describe('fuda pickup', () => {
      it('takes what the sender may and prints { pickedUp, messages } as the server returned it', async () => {
        const unaddressed = await raiseRequest('tidy the fixtures');
        const forMe = await raiseRequest('for the sender', { recipient: sender });
        const forThem = await raiseRequest('for somebody else', { recipient: other });

        const taken = await fuda(['pickup', '--json']);

        expect(taken.code).toBe(0);
        expect(taken.err).toBe('');

        const printed = JSON.parse(taken.out) as { pickedUp: Taken[] };

        expect(Object.keys(printed)).toEqual(['pickedUp', 'messages']);
        expect(ids(printed.pickedUp)).toEqual(ids([unaddressed, forMe]));

        for (const section of printed.pickedUp) {
          expect(section.state).toBe('in_progress');
          expect(section.claimedBy).toBe(sender);
        }

        expect(await stateOf(unaddressed)).toBe('in_progress');
        expect(await stateOf(forMe)).toBe('in_progress');
        expect(await stateOf(forThem)).toBe('not_started');
      });

      it('prints one line per taken section, naming it, without --json', async () => {
        const first = await raiseRequest('tidy the fixtures');
        const second = await raiseRequest('rename the helper');

        const taken = await fuda(['pickup']);

        expect(taken.code).toBe(0);
        expect(taken.err).toBe('');
        expect(() => JSON.parse(taken.out)).toThrow();
        expect(linesWith(taken.out, first.id)).toHaveLength(1);
        expect(linesWith(taken.out, second.id)).toHaveLength(1);
      });

      it('exits 0 with an empty list when there is nothing to take', async () => {
        await raiseRequest('for somebody else', { recipient: other });

        const taken = await fuda(['pickup', '--json']);

        expect(taken.code).toBe(0);
        expect(taken.err).toBe('');
        expect(JSON.parse(taken.out)).toEqual({ pickedUp: [], messages: [] });

        const plain = await fuda(['pickup']);

        expect(plain.code).toBe(0);
        expect(plain.err).toBe('');
      });

      it('does not take the same request twice', async () => {
        const request = await raiseRequest('tidy the fixtures');

        await fuda(['pickup']);

        const again = await fuda(['pickup', '--json']);

        expect(again.code).toBe(0);
        expect(JSON.parse(again.out)).toEqual({ pickedUp: [], messages: [] });
        expect(await stateOf(request)).toBe('in_progress');
      });

      it('takes nothing with --if-stale right after a write, and takes it once the sender has been quiet', async () => {
        const wrote = await fuda(['write', '--json'], note);
        const request = await raiseRequest('tidy the fixtures');

        expect(wrote.code).toBe(0);

        const fresh = await fuda(['pickup', '--if-stale', '--json']);

        expect(fresh.code).toBe(0);
        expect(fresh.err).toBe('');
        expect(JSON.parse(fresh.out)).toEqual({ pickedUp: [], messages: [] });
        expect(await stateOf(request)).toBe('not_started');

        // the same call, once the last write is old: the flag is what held it back
        await database.sql`update items set created_at = now() - interval '3 hours' where sender = ${sender}`;

        const quiet = await fuda(['pickup', '--if-stale', '--json']);

        expect(quiet.code).toBe(0);
        expect(ids((JSON.parse(quiet.out) as { pickedUp: Taken[] }).pickedUp)).toEqual([request.id]);
        expect(await stateOf(request)).toBe('in_progress');
      });

      it('takes it without --if-stale however recently the sender wrote', async () => {
        await fuda(['write', '--json'], note);

        const request = await raiseRequest('tidy the fixtures');
        const taken = await fuda(['pickup', '--json']);

        expect(ids((JSON.parse(taken.out) as { pickedUp: Taken[] }).pickedUp)).toEqual([request.id]);
      });

      it('refuses a positional and a flag it does not have as usage errors, taking nothing', async () => {
        const request = await raiseRequest('tidy the fixtures');

        const positional = await fuda(['pickup', request.id]);

        expect(positional.code).toBe(1);
        expect(positional.err).toContain('fuda pickup [--if-stale]');
        expect(positional.out).toBe('');

        for (const flag of ['--bogus', '--section', '--file']) {
          const refused = await fuda(['pickup', flag, 'x']);

          expect(refused.code).toBe(1);
          expect(refused.err).toContain(flag);
          expect(refused.out).toBe('');
        }

        expect(await stateOf(request)).toBe('not_started');
      });

      it('refuses to run without knowing who is picking up', async () => {
        const request = await raiseRequest('tidy the fixtures');
        const anonymous = await run([cliEntry, 'pickup'], { FUDA_URL: fudaUrl, FUDA_SENDER: '' });

        expect(anonymous.code).toBe(1);
        expect(anonymous.err).toContain('who is writing');
        expect(anonymous.out).toBe('');
        expect(await stateOf(request)).toBe('not_started');
      });
    });

    describe('fuda finish', () => {
      it('settles a request the sender took, and prints the section as JSON', async () => {
        const request = await raiseRequest('tidy the fixtures');
        const bystander = await raiseRequest('rename the helper', { recipient: other });

        await fuda(['pickup']);

        const finished = await fuda(['finish', request.id, '--json']);

        expect(finished.code).toBe(0);
        expect(finished.err).toBe('');

        const printed = JSON.parse(finished.out) as Taken;

        expect(printed.id).toBe(request.id);
        expect(printed.state).toBe('done');
        expect(printed.claimedBy).toBe(sender);
        expect(await stateOf(request)).toBe('done');
        expect(await stateOf(bystander)).toBe('not_started');
      });

      it('prints the settled section as readable text without --json', async () => {
        const request = await raiseRequest('tidy the fixtures');

        await fuda(['pickup']);

        const finished = await fuda(['finish', request.id]);

        expect(finished.code).toBe(0);
        expect(finished.err).toBe('');
        expect(() => JSON.parse(finished.out)).toThrow();
        expect(finished.out).toContain(`[${request.id}] request (pickup) — done`);
        expect(finished.out).toContain('tidy the fixtures');
      });

      it('refuses a request another sender took, in the server’s words, and leaves it in progress', async () => {
        const request = await raiseRequest('tidy the fixtures');

        await post('/api/pickup', { sender: other });

        const refused = await fuda(['finish', request.id]);

        expect(refused.code).toBe(1);
        expect(refused.err).toContain(`this request was picked up by ${other}, not by ${sender}`);
        expect(refused.out).toBe('');
        expect(await stateOf(request)).toBe('in_progress');
      });

      it('refuses a request nobody took, and one that is already done', async () => {
        const request = await raiseRequest('tidy the fixtures');

        const untaken = await fuda(['finish', request.id]);

        expect(untaken.code).toBe(1);
        expect(untaken.err).toContain('nobody has picked this up');
        expect(untaken.out).toBe('');
        expect(await stateOf(request)).toBe('not_started');

        await fuda(['pickup']);
        expect((await fuda(['finish', request.id])).code).toBe(0);

        const again = await fuda(['finish', request.id]);

        expect(again.code).toBe(1);
        expect(again.err).toContain('this request is already done');
        expect(again.out).toBe('');
        expect(await stateOf(request)).toBe('done');
      });

      it('refuses an unknown id and a malformed one', async () => {
        const unknown = await fuda(['finish', '019ff5f5-a041-7cae-b500-fd404389868b']);

        expect(unknown.code).toBe(1);
        expect(unknown.err).toContain('no such section');
        expect(unknown.out).toBe('');

        const malformed = await fuda(['finish', 'not-an-id']);

        expect(malformed.code).toBe(1);
        expect(malformed.err).toContain('not a section id');
        expect(malformed.out).toBe('');
      });

      it('refuses a missing id and a second id as usage errors, finishing neither', async () => {
        const first = await raiseRequest('tidy the fixtures');
        const second = await raiseRequest('rename the helper');

        await fuda(['pickup']);

        const none = await fuda(['finish']);

        expect(none.code).toBe(1);
        expect(none.err).toContain('fuda finish <section-id>');
        expect(none.out).toBe('');

        const two = await fuda(['finish', first.id, second.id]);

        expect(two.code).toBe(1);
        expect(two.err).toContain('fuda finish <section-id>');
        expect(two.out).toBe('');
        expect(await stateOf(first)).toBe('in_progress');
        expect(await stateOf(second)).toBe('in_progress');
      });

      it('refuses a flag the command does not have, before sending anything', async () => {
        const request = await raiseRequest('tidy the fixtures');

        await fuda(['pickup']);

        for (const flag of ['--if-stale', '--bogus', '--file']) {
          const refused = await fuda(['finish', request.id, flag]);

          expect(refused.code).toBe(1);
          expect(refused.err).toContain(flag);
          expect(refused.out).toBe('');
        }

        expect(await stateOf(request)).toBe('in_progress');
      });

      it('refuses to run without knowing who is finishing', async () => {
        const request = await raiseRequest('tidy the fixtures');

        await fuda(['pickup']);

        const anonymous = await run([cliEntry, 'finish', request.id], {
          FUDA_URL: fudaUrl,
          FUDA_SENDER: '',
        });

        expect(anonymous.code).toBe(1);
        expect(anonymous.err).toContain('who is writing');
        expect(anonymous.out).toBe('');
        expect(await stateOf(request)).toBe('in_progress');
      });
    });
  });

  it('has no close command: the sender withdraws, the person closes', async () => {
    const attempt = await fuda(['close']);

    expect(attempt.code).toBe(1);
    expect(attempt.err).toContain('no such command');
  });
});

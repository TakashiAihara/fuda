import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { listenAs } from './channel.ts';
import { createClient, ServerError } from '@fuda/agent';
import { ConfigError, loadConfig } from './config.ts';
import { formatActivity, formatItem, formatList, formatPulled, formatSection } from './format.ts';
import { runHands, spawnCommand } from './hand-runner.ts';
import { type ImportFlags, importOptions, runImport } from './import-command.ts';
import { serveMcp } from './mcp.ts';
import { type Reporter, quietReporter, terminalReporter } from './report.ts';
import { announce, announcedSender, announcements } from './sender.ts';
import { runSuggest, type SuggestFlags, suggestOptions } from './suggest-command.ts';
import { groups, runTree, type TreeFlags, treeOptions } from './tree-commands.ts';

const usage = `fuda — a shared task queue between you and your coding agent

  fuda write [file]                      write an item; reads JSON from a file, or stdin
  fuda list                              what is open, waiting first and oldest first
  fuda show <id>                         one item, with its sections
  fuda activity <text> [--section <id>] [--task <id>]
                                         a line on the work, kept where the person can see it
  fuda reply <section-id> [--file <f>]   answer a section addressed to you
  fuda defer <section-id>                postpone a section addressed to you
  fuda resume <section-id>               bring a postponed section back
  fuda withdraw <item-id>                close an item you raised
  fuda pickup [--if-stale]               take the requests waiting for you, and read
                                         what the person wrote to you
  fuda finish <section-id>               settle a request you picked up

  fuda node show [<id>] [--depth <n>]    the mind map, or one node and what is under it
  fuda node edit <id>                    change the text or note of what you filed
  fuda project add <text>                file a project, at the top or --under another
  fuda task add <text> --under <id>      file a task under a project
  fuda task list                         the tasks that are not done, in progress first
  fuda task show <id>                    one task, with its next step and the items on it
  fuda task take <id>                    take a task; it is yours until you finish or release it
  fuda task finish <id>
  fuda task release <id>                 give a task back, not started
  fuda next <text> [--task <id>]         leave the next step on the task you hold

  fuda suggest add <text>                suggest a node, at the top or --under one; the person decides
  fuda suggest edit <id>                 suggest another text, note or links for a node
  fuda suggest move <id> --under <id>    suggest another place for it; --top for the top
  fuda suggest merge <id> --into <id>    suggest one node for two; what is under it goes along
  fuda suggest delete <id>
  fuda suggestions                       what you suggested, and what came of it

  fuda import kaneo                      bring a Kaneo workspace over, once
  fuda import xmind <file>               bring a sheet of an XMind file over, as plain nodes

  fuda mcp                               the same operations as MCP tools, for an agent that speaks it

  fuda hand-runner                       start a session with FUDA_SPAWN_COMMAND on each task
                                         handed over from the screen, until it is stopped

list:
  --state <s>              unanswered | open | all   (default: open; with --closed, every closed item)
  --closed                 closed items instead of open ones
  --search <text>          only items containing this text
  --attribution <k=v>      repeatable
  --recipient <who>        repeatable; an empty value means addressed to nobody
  --limit <n>
  --json

show:
  --json

write:
  --task <id>              the task it advances; you have to hold it
  --json

node edit, project add, task add:
  --note <text>            a longer description; - reads it from stdin
  --text <text>            (node edit) the line itself
  --under <id>             (add) the node to file it under
  --json

task add:
  --priority <1-4>         1 is the most urgent
  --due <date>             2027-01-08
  --planned <date>         when to start it, with a time if it has one: "2027-01-04 09:30"

task list:
  --under <id>             only what is under this node
  --state <s>              repeatable: not_started | in_progress | done
  --mine                   only what you hold
  --limit <n>
  --json

suggest add, suggest edit:
  --note <text>            a longer description; - reads it from stdin
  --link <url>             repeatable; on an edit, these replace the ones it has
  --text <text>            (edit) the line itself
  --under <id>             (add) the node to put it under
  --json

suggest move:
  --after <id>             right after this one; without it, last
  --first                  before all the others
  --json

suggestions:
  --state <s>              repeatable: waiting | adopted | adopted_rewritten | rejected | dropped
  --limit <n>
  --json

import kaneo:
  --workspace <id>         leave it out to see which there are
  --person-user <id>       who you are in Kaneo; leave it out to see who there is
  --done-column <name>     repeatable; a column whose tasks are done too, or "archived"
  --dry-run                read and count, and import nothing

import xmind:
  --under <id>             the node it goes under; at the top without it
  --sheet <n>              which sheet, counted from 1; the first without it
  --dry-run                read and count, and import nothing

activity:
  --section <id>           the section this line advances
  --task <id>              the task it advances; you have to hold it

reply:
  --file <path>            the reply as JSON, also given as <f> after the id;
                           omit both, or pass -, to read stdin
  --json

defer:
  --json

resume:
  --json

withdraw:
  --json

pickup:
  --if-stale                take only once you have been quiet a while
  --session <id>            take as session:<id> when nothing else says who you are;
                            for a hook, which is told the session's id
  --json

finish:
  --json

Configuration:
  FUDA_URL                 where fuda is (default: http://localhost:8787)
  KANEO_URL, KANEO_API_KEY where to import from, for fuda import kaneo
  FUDA_SPAWN_COMMAND       for fuda hand-runner: ["program", "argument", ...], run with
                           FUDA_TASK_ID, FUDA_TASK_TITLE, FUDA_TASK_PROJECT_ID and
                           FUDA_TASK_PROJECT in its environment
  FUDA_SENDER              who is writing, e.g. session:01K6Ss. Not needed under Claude Code
                           with fuda mcp running: both then write as the same session

reply, defer and resume act as FUDA_SENDER and reach only a section addressed
to it or to nobody; withdraw closes only what this sender raised; pickup takes
as FUDA_SENDER, and finish settles only a request it picked up.`;

/** On stderr, so the answer on stdout stays what it was asked to be. */
function noteUnlinked(taskId: string | undefined, report: Reporter): void {
  if (taskId !== undefined) report.note(`stored, but not on the task: you no longer hold ${taskId}`);
}

async function readInput(file: string | undefined, action: string): Promise<string> {
  if (file !== undefined && file !== '-') return Bun.file(file).text();

  const text = await Bun.stdin.text();

  if (text.trim() === '') {
    throw new Error(`nothing to ${action}. Give a file, or pipe JSON in`);
  }

  return text;
}

function parseAttribution(values: string[]): [string, string][] {
  return values.map((value) => {
    const at = value.indexOf('=');

    if (at <= 0) throw new Error(`--attribution wants key=value, got ${value}`);

    return [value.slice(0, at), value.slice(at + 1)] as [string, string];
  });
}

const json: ParseArgsOptionsConfig = { json: { type: 'boolean', default: false } };

const optionsFor: Record<string, ParseArgsOptionsConfig> = {
  write: { ...json, task: { type: 'string' } },
  show: json,
  reply: { ...json, file: { type: 'string' } },
  defer: json,
  resume: json,
  withdraw: json,
  pickup: { ...json, 'if-stale': { type: 'boolean', default: false }, session: { type: 'string' } },
  finish: json,
  list: {
    ...json,
    closed: { type: 'boolean', default: false },
    state: { type: 'string' },
    search: { type: 'string' },
    attribution: { type: 'string', multiple: true, default: [] },
    recipient: { type: 'string', multiple: true, default: [] },
    limit: { type: 'string' },
  },
  activity: {
    section: { type: 'string' },
    task: { type: 'string' },
  },
  mcp: {},
  'hand-runner': {},
  ...treeOptions,
  ...suggestOptions,
  ...importOptions,
};

type Flags = Omit<TreeFlags, 'state'> &
  Omit<SuggestFlags, 'state'> &
  ImportFlags & {
    /** One for `list`; `task list` takes several. */
    state?: string | string[];
    session?: string;
    closed?: boolean;
    search?: string;
    attribution?: string[];
    recipient?: string[];
    section?: string;
    file?: string;
    'if-stale'?: boolean;
  };

export function parseCommand(command: string, args: string[]) {
  if (!Object.hasOwn(optionsFor, command)) throw new Error(`no such command: ${command}. Try fuda help`);

  // Each subcommand gets only its own option table, so a flag meant for another
  // subcommand is unknown here and parseArgs refuses it. strict is its default;
  // it is spelled out because the refusal depends on it.
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    strict: true,
    options: optionsFor[command],
  });

  return { values: values as Flags, positionals };
}

/** Who a command writes as when FUDA_SENDER does not say. */
function derivedSender(
  command: string,
  flags: Flags,
  env: Record<string, string | undefined>,
): string | null {
  // Run by the person, whose name the server puts on what comes without one. The
  // runner writes nothing of anybody's.
  if (Object.hasOwn(importOptions, command) || command === 'hand-runner') return 'nobody';

  const session = command === 'mcp' ? env['CLAUDE_CODE_SESSION_ID'] : flags.session;
  // fuda mcp is what announces, so it does not look for another's.
  const announced = command === 'mcp' ? null : announcedSender(announcements(env));

  return announced ?? (session === undefined || session === '' ? null : `session:${session}`);
}

export async function run(argv: string[], report: Reporter): Promise<number> {
  const [first, ...rest] = argv;
  // `fuda task add` is one command of two words.
  const command =
    first !== undefined && (groups.has(first) || first === 'suggest' || first === 'import')
      ? [first, ...rest.splice(0, 1)].join(' ')
      : first;

  if (command === undefined || command === 'help' || command === '--help') {
    report.say(usage);
    return command === undefined ? 1 : 0;
  }

  const { values, positionals } = parseCommand(command, rest);

  const config = loadConfig(process.env, () => derivedSender(command, values, process.env));
  const client = createClient(config);

  if (Object.hasOwn(treeOptions, command)) {
    return runTree(
      command,
      { values: values as TreeFlags, positionals },
      {
        client,
        report,
        sender: config.sender,
        readNote: () => readInput('-', 'take as the note'),
      },
    );
  }

  if (Object.hasOwn(suggestOptions, command)) {
    return runSuggest(
      command,
      { values: values as SuggestFlags, positionals },
      { client, report, readNote: () => readInput('-', 'take as the note') },
    );
  }

  if (Object.hasOwn(importOptions, command)) {
    return runImport(command, values, positionals, { client, report, env: process.env });
  }

  if (command === 'write') {
    const input = JSON.parse(await readInput(positionals[0], 'write')) as Record<string, unknown>;
    const written = await client.write(
      values.task === undefined ? input : { ...input, taskNodeId: values.task },
    );

    // What the write pulled prints beside the item; with --json it is in the
    // JSON, as it is in the answer.
    report.say(
      values.json
        ? JSON.stringify(written, null, 2)
        : [formatItem(written), ...formatPulled(written, config.sender)].join('\n'),
    );
    noteUnlinked(written.unlinkedTaskNodeId, report);
    return 0;
  }

  if (command === 'list') {
    const items = await client.list({
      ...(values.state === undefined ? {} : { state: values.state as 'unanswered' | 'open' | 'all' }),
      ...(values.closed ? { closed: true } : {}),
      ...(values.search === undefined ? {} : { search: values.search }),
      attribution: parseAttribution(values.attribution ?? []),
      recipients: (values.recipient ?? []).map((value) => (value === '' ? null : value)),
      ...(values.limit === undefined ? {} : { limit: Number(values.limit) }),
    });

    report.say(values.json ? JSON.stringify(items, null, 2) : formatList(items));
    return 0;
  }

  if (command === 'show') {
    const id = positionals[0];

    if (id === undefined) throw new Error('which item? fuda show <id>');

    const item = await client.show(id);

    report.say(values.json ? JSON.stringify(item, null, 2) : formatItem(item));
    return 0;
  }

  if (command === 'activity') {
    const text = positionals[0];

    // One argument is the line; a second positional would be silently dropped,
    // which is worse than refusing.
    if (text === undefined || positionals.length > 1) {
      throw new Error('fuda activity <text> [--section <id>] [--task <id>]');
    }

    const line = await client.activity(text, values.section, values.task);

    report.say(formatActivity(line));
    noteUnlinked(line.unlinkedTaskNodeId, report);
    return 0;
  }

  if (command === 'reply') {
    const id = positionals[0];
    const file = positionals[1];

    // --file and a positional file name the same input; taking both, or a
    // third positional, would silently drop one of them.
    if (id === undefined || positionals.length > 2 || (values.file !== undefined && file !== undefined)) {
      throw new Error('fuda reply <section-id> [--file <path> | -]');
    }

    const reply = JSON.parse(await readInput(values.file ?? file, 'reply')) as unknown;
    const section = await client.reply(id, reply);

    report.say(values.json ? JSON.stringify(section, null, 2) : formatSection(section));
    return 0;
  }

  if (command === 'defer') {
    const id = positionals[0];

    if (id === undefined || positionals.length > 1) throw new Error('fuda defer <section-id>');

    const section = await client.defer(id);

    report.say(values.json ? JSON.stringify(section, null, 2) : formatSection(section));
    return 0;
  }

  if (command === 'resume') {
    const id = positionals[0];

    if (id === undefined || positionals.length > 1) throw new Error('fuda resume <section-id>');

    const section = await client.resume(id);

    report.say(values.json ? JSON.stringify(section, null, 2) : formatSection(section));
    return 0;
  }

  if (command === 'withdraw') {
    const id = positionals[0];

    if (id === undefined || positionals.length > 1) throw new Error('fuda withdraw <item-id>');

    const item = await client.withdraw(id);

    report.say(values.json ? JSON.stringify(item, null, 2) : formatItem(item));
    return 0;
  }

  if (command === 'pickup') {
    // What to take is the server's choice, so a positional would be silently
    // dropped — the same rule activity's arguments follow.
    if (positionals.length > 0) throw new Error('fuda pickup [--if-stale]');

    const pulled = await client.pickup(values['if-stale'] === true);
    const lines = values.json ? [JSON.stringify(pulled, null, 2)] : formatPulled(pulled, config.sender);

    report.say(lines.length === 0 ? 'nothing to pick up' : lines.join('\n'));
    return 0;
  }

  if (command === 'finish') {
    const id = positionals[0];

    if (id === undefined || positionals.length > 1) throw new Error('fuda finish <section-id>');

    const section = await client.finish(id);

    report.say(values.json ? JSON.stringify(section, null, 2) : formatSection(section));
    return 0;
  }

  if (command === 'mcp') {
    // A stray positional would be silently dropped, which is worse than
    // refusing — the same rule activity's arguments follow.
    if (positionals.length > 0) throw new Error('fuda mcp takes no arguments');

    // With FUDA_SENDER set, the commands beside it read the same variable, and
    // there is nothing to tell them.
    const takeBack =
      process.env['FUDA_SENDER'] === undefined
        ? announce(announcements(process.env), config.sender)
        : () => {};
    process.once('exit', takeBack);
    // The usual way an MCP server is stopped; without this it ends the process
    // before `exit`.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
      process.once(signal, () => process.exit(0));

    await serveMcp(client, report, config.sender, (hear, signal) => listenAs(config, hear, signal));
    return 0;
  }

  if (command === 'hand-runner') {
    if (positionals.length > 0)
      throw new Error('fuda hand-runner takes no arguments. Set FUDA_SPAWN_COMMAND');

    const stop = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) process.once(signal, () => stop.abort());
    await runHands({
      config,
      client,
      command: spawnCommand(process.env['FUDA_SPAWN_COMMAND']),
      env: process.env,
      report,
      signal: stop.signal,
    });
    return 0;
  }

  throw new Error(`no such command: ${command}. Try fuda help`);
}

if (import.meta.main) {
  // Under `mcp` stdout belongs to the protocol, so even the answer stream is
  // sent to stderr rather than trusted to stay silent.
  const report = process.argv[2] === 'mcp' ? quietReporter() : terminalReporter();

  // mcp's run lasts the whole session, so a stdout that fails mid-run
  // would be overwritten by the result the command returns at the end;
  // the failure is remembered and wins instead.
  let stdoutFailed = false;

  process.stdout.on('error', (error) => {
    // A reader that hangs up (`fuda list | head`) leaves nothing to deliver
    // to, so EPIPE ends the run quietly with the exit code it had.
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return;

    stdoutFailed = true;
    report.note(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });

  try {
    // exitCode, not process.exit: an answer can still be sitting in
    // stdout's buffer when run returns, and exit would cut it mid-write.
    const code = await run(process.argv.slice(2), report);
    process.exitCode = stdoutFailed ? 1 : code;
  } catch (error) {
    if (error instanceof ConfigError || error instanceof ServerError) {
      report.note(error.message);
    } else {
      report.note(error instanceof Error ? error.message : String(error));
    }

    process.exitCode = 1;
  }
}

import { type ParseArgsOptionsConfig, parseArgs } from 'node:util';
import { createClient, ServerError } from './client.ts';
import { ConfigError, loadConfig } from './config.ts';
import { formatActivity, formatItem, formatList } from './format.ts';
import { serveMcp } from './mcp.ts';
import { type Reporter, quietReporter, terminalReporter } from './report.ts';

const usage = `fuda — a shared task queue between you and your coding agent

  fuda write [file]                      write an item; reads JSON from a file, or stdin
  fuda list                              what is open, waiting first and oldest first
  fuda show <id>                         one item, with its sections
  fuda activity <text> [--section <id>]  a line on the work, kept where the person can see it
  fuda mcp                               the same operations as MCP tools, for an agent that speaks it

list:
  --state <s>              unanswered | open | all   (default: open)
  --closed                 closed items instead of open ones
  --attribution <k=v>      repeatable
  --recipient <who>        repeatable; an empty value means addressed to nobody
  --limit <n>
  --json

show:
  --json

write:
  --json

activity:
  --section <id>           the section this line advances

Configuration:
  FUDA_URL                 where fuda is (default: http://localhost:8787)
  FUDA_SENDER              who is writing, e.g. session:01K6Ss   (required)

There is no reply, defer or close here. Those belong to whoever a section is
addressed to, and reach fuda through the browser or, when it is addressed to an
agent, through the commands that arrive with pickup.`;

async function readInput(file: string | undefined): Promise<string> {
  if (file !== undefined && file !== '-') return Bun.file(file).text();

  const text = await Bun.stdin.text();

  if (text.trim() === '') {
    throw new Error('nothing to write. Give a file, or pipe JSON in');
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
  write: json,
  show: json,
  list: {
    ...json,
    closed: { type: 'boolean', default: false },
    state: { type: 'string' },
    attribution: { type: 'string', multiple: true, default: [] },
    recipient: { type: 'string', multiple: true, default: [] },
    limit: { type: 'string' },
  },
  activity: {
    section: { type: 'string' },
  },
  mcp: {},
};

type Flags = {
  json?: boolean;
  closed?: boolean;
  state?: string;
  attribution?: string[];
  recipient?: string[];
  limit?: string;
  section?: string;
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

export async function run(argv: string[], report: Reporter): Promise<number> {
  const [command, ...rest] = argv;

  if (command === undefined || command === 'help' || command === '--help') {
    report.say(usage);
    return command === undefined ? 1 : 0;
  }

  const { values, positionals } = parseCommand(command, rest);

  const config = loadConfig(process.env);
  const client = createClient(config);

  if (command === 'write') {
    const input = JSON.parse(await readInput(positionals[0])) as Record<string, unknown>;
    const written = await client.write(input);

    report.say(values.json ? JSON.stringify(written, null, 2) : formatItem(written));
    return 0;
  }

  if (command === 'list') {
    const items = await client.list({
      ...(values.state === undefined ? {} : { state: values.state as 'unanswered' | 'open' | 'all' }),
      ...(values.closed ? { closed: true } : {}),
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
      throw new Error('fuda activity <text> [--section <id>]');
    }

    const line = await client.activity(text, values.section);

    report.say(formatActivity(line));
    return 0;
  }

  if (command === 'mcp') {
    // A stray positional would be silently dropped, which is worse than
    // refusing — the same rule activity's arguments follow.
    if (positionals.length > 0) throw new Error('fuda mcp takes no arguments');

    await serveMcp(client, report, config.sender);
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

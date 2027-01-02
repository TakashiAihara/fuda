import { z } from 'zod';
import { parseDuration } from './duration.ts';

/**
 * Nothing here assumes a host, a platform or anyone's machine. Every value
 * except the database connection has a default that works out of the box, and
 * the connection itself is the one thing the operator must supply.
 */

const DEFAULT_PICKUP_STALE_AFTER_MS = 1_800_000;
const DEFAULT_ACTIVITY_RETENTION_MS = 2_592_000_000;

/** A duration written the way a person writes one: `30m`, `2h`, `1d`. */
const durationMs = z
  .string()
  .optional()
  .transform((value, ctx) => {
    if (value === undefined) return undefined;

    const ms = parseDuration(value);

    if (ms === null) {
      ctx.addIssue({ code: 'custom', message: 'is not a duration like 30m, 2h or 1d' });
      return undefined;
    }

    return ms;
  });

/**
 * A timing that paces work is an interval, not a deadline: zero would let it
 * fire on every call and every tick, and past a year it is a typo rather
 * than a setting.
 */
const intervalDurationMs = durationMs.refine(
  (ms) => ms === undefined || (ms > 0 && ms <= 365 * 86_400_000),
  'is not a duration between 1s and 365d',
);

// The batch window is the notify worker's setInterval delay, and a delay past
// the 32-bit range fires at once — it is capped at a day, not a year.
const batchWindowDurationMs = durationMs.refine(
  (ms) => ms === undefined || (ms > 0 && ms <= 86_400_000),
  'is not a duration between 1s and 24h',
);

/**
 * The one credential, and nothing slows a guess down but its length, so a short
 * one is refused. A header has to be able to carry it.
 */
const token = z
  .string()
  .regex(/^[\x21-\x7e]+$/, 'has to be visible ASCII characters without spaces')
  // The screen sends it in a body the server reads little of.
  .max(1000, 'is longer than 1000 characters')
  .min(32, 'is shorter than 32 characters. `openssl rand -hex 32` makes one');

/** `host[:port]`, comma-separated, as a browser writes them in its address bar. */
const hosts = z
  .string()
  .default('')
  .transform((value) =>
    value
      .split(',')
      .map((host) => host.trim())
      .filter((host) => host !== ''),
  )
  .refine(
    (list) =>
      list.every(
        (host) =>
          /^([a-z0-9._-]+|\[[0-9a-f:.]+\])(:\d+)?$/i.test(host) && URL.parse(`http://${host}`) !== null,
      ),
    'is not a list like 192.168.1.10:8787,fuda.internal',
  );

function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
    return true;
  } catch {
    return false;
  }
}

const schema = z
  .object({
    // Parsed and checked for scheme, not just non-empty, so a connection string
    // mangled by assembling it from separate values is refused at startup rather
    // than surfacing later as an authentication failure pointing at the wrong
    // thing.
    //
    // This catches less than it looks. A password containing / or # makes the URL
    // unparseable and is caught; a password containing @ does not — it parses,
    // silently, to a different host. `postgres://fuda:p@ss/word@db:5432/fuda`
    // reads as host `ss`, and nothing here can tell that apart from someone who
    // meant host `ss`. The only real defence is not assembling URLs from parts,
    // which is why compose takes FUDA_DATABASE_URL whole.
    FUDA_DATABASE_URL: z
      .string()
      .min(1)
      .refine(
        (value) => {
          const url = URL.parse(value);
          return url !== null && (url.protocol === 'postgres:' || url.protocol === 'postgresql:');
        },
        { message: 'is not a postgres:// URL. Percent-encode anything special in the password' },
      ),
    FUDA_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    FUDA_BASE_URL: z.url({ protocol: /^https?$/ }).default('http://localhost:8787'),
    // What else people open fuda by. Any other Host is refused.
    FUDA_ALLOWED_HOSTS: hosts,
    // An empty value is how compose passes an unset optional.
    FUDA_TOKEN: z.preprocess((value) => (value === '' ? undefined : value), token.optional()),
    // What the server stamps on anything the browser sends. A sender is required
    // on everything written, and the person does not type their own name; an
    // authenticated username replaces this once there is authentication to have.
    FUDA_PERSON_IDENTITY: z.string().min(1).default('person'),
    // How long an agent must go without writing or picking up before
    // `pickup --if-stale` is allowed to take work again. The floor exists so a
    // periodic caller does not disturb an agent that is mid-flow.
    FUDA_PICKUP_MIN_INTERVAL: intervalDurationMs,
    // How long a taken request may go without movement before it is returned to
    // not started. Movement is the newest activity line the claimer wrote
    // naming the section.
    FUDA_PICKUP_STALE_AFTER: intervalDurationMs,
    // How the person hears that something waits on them. `webhook` posts each
    // batch to FUDA_NOTIFY_WEBHOOK_URL, which is then required; `none` delivers
    // nothing and still stamps, so sections are not saved up for later.
    FUDA_NOTIFY_TARGET: z.enum(['none', 'webhook']).default('none'),
    // An empty value is how compose passes an unset optional, so it counts as
    // unset rather than as a url that fails to parse.
    FUDA_NOTIFY_WEBHOOK_URL: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    // `count` says only how many sections wait and where to look; `summary`
    // adds one line per item, which puts the questions themselves on the wire.
    FUDA_NOTIFY_CONTENT: z.enum(['count', 'summary']).default('count'),
    FUDA_NOTIFY_BATCH_WINDOW: batchWindowDurationMs,
    FUDA_NOTIFY_REMINDER_AFTER: intervalDurationMs,
    FUDA_ACTIVITY_RETENTION: intervalDurationMs,
    // How long a task an agent holds may go without movement before it is
    // marked for the person. Nothing acts on the mark.
    FUDA_TASK_STALL_AFTER: intervalDurationMs,
    // How long a task handed to a new session waits for it before it can be
    // handed again, and for a hand runner to claim it at all.
    FUDA_HAND_TIMEOUT: intervalDurationMs,
    // Where a day begins and ends, for planned and due dates and for repeats.
    // Not the host's own zone, which in a container is rarely the person's.
    FUDA_TIME_ZONE: z.string().default('UTC').refine(isTimeZone, 'is not a time zone like UTC or Asia/Tokyo'),
  })
  .superRefine((data, ctx) => {
    if (data.FUDA_NOTIFY_TARGET === 'webhook' && data.FUDA_NOTIFY_WEBHOOK_URL === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['FUDA_NOTIFY_WEBHOOK_URL'],
        message: 'is required when FUDA_NOTIFY_TARGET is webhook',
      });
    }

    // The sweep may not delete activity lines a stale check could still need:
    // retention shorter than the stale threshold would return live requests
    // to not started early. Compared as they will run, defaults included;
    // a value refused on its own (zero) is not reported twice.
    if (
      data.FUDA_ACTIVITY_RETENTION !== 0 &&
      (data.FUDA_ACTIVITY_RETENTION ?? DEFAULT_ACTIVITY_RETENTION_MS) <
        (data.FUDA_PICKUP_STALE_AFTER ?? DEFAULT_PICKUP_STALE_AFTER_MS)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['FUDA_ACTIVITY_RETENTION'],
        message: 'is shorter than FUDA_PICKUP_STALE_AFTER',
      });
    }
  });

export type Config = {
  databaseUrl: string;
  port: number;
  baseUrl: string;
  allowedHosts: string[];
  /** Null when fuda is open to whoever reaches it. */
  token: string | null;
  personIdentity: string;
  pickupMinIntervalMs: number;
  pickupStaleAfterMs: number;
  notifyTarget: 'none' | 'webhook';
  notifyWebhookUrl: string | null;
  notifyContent: 'count' | 'summary';
  notifyBatchWindowMs: number;
  notifyReminderAfterMs: number;
  activityRetentionMs: number;
  taskStallAfterMs: number;
  handTimeoutMs: number;
  timeZone: string;
};

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`configuration is not usable:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(env);

  if (!parsed.success) {
    // Report every problem at once. Reporting the first one turns a misconfigured
    // deployment into one restart per mistake.
    throw new ConfigError(parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`));
  }

  return {
    databaseUrl: parsed.data.FUDA_DATABASE_URL,
    port: parsed.data.FUDA_PORT,
    baseUrl: parsed.data.FUDA_BASE_URL,
    allowedHosts: parsed.data.FUDA_ALLOWED_HOSTS,
    token: parsed.data.FUDA_TOKEN ?? null,
    personIdentity: parsed.data.FUDA_PERSON_IDENTITY,
    pickupMinIntervalMs: parsed.data.FUDA_PICKUP_MIN_INTERVAL ?? 1_800_000,
    pickupStaleAfterMs: parsed.data.FUDA_PICKUP_STALE_AFTER ?? DEFAULT_PICKUP_STALE_AFTER_MS,
    notifyTarget: parsed.data.FUDA_NOTIFY_TARGET,
    notifyWebhookUrl: parsed.data.FUDA_NOTIFY_WEBHOOK_URL ?? null,
    notifyContent: parsed.data.FUDA_NOTIFY_CONTENT,
    notifyBatchWindowMs: parsed.data.FUDA_NOTIFY_BATCH_WINDOW ?? 60_000,
    notifyReminderAfterMs: parsed.data.FUDA_NOTIFY_REMINDER_AFTER ?? 14_400_000,
    activityRetentionMs: parsed.data.FUDA_ACTIVITY_RETENTION ?? DEFAULT_ACTIVITY_RETENTION_MS,
    taskStallAfterMs: parsed.data.FUDA_TASK_STALL_AFTER ?? 259_200_000,
    handTimeoutMs: parsed.data.FUDA_HAND_TIMEOUT ?? 120_000,
    timeZone: parsed.data.FUDA_TIME_ZONE,
  };
}

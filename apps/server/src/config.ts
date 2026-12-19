import { z } from 'zod';
import { parseDuration } from './duration.ts';

/**
 * Nothing here assumes a host, a platform or anyone's machine. Every value
 * except where the data lives has a default that works out of the box: a
 * PostgreSQL connection or a data directory is the one thing the operator
 * must supply.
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
    FUDA_DATABASE_URL: z.preprocess(
      (value) => (value === '' ? undefined : value),
      z
        .string()
        .min(1)
        .refine(
          (value) => {
            const url = URL.parse(value);
            return url !== null && (url.protocol === 'postgres:' || url.protocol === 'postgresql:');
          },
          { message: 'is not a postgres:// URL. Percent-encode anything special in the password' },
        )
        .optional(),
    ),
    // Where the embedded database keeps its files, for running without a
    // PostgreSQL server. Exactly one of this and FUDA_DATABASE_URL is set.
    FUDA_DATA_DIR: z
      .string()
      .refine((value) => value.trim() !== '', 'is empty')
      // PGlite reads `memory://` and `idb://` as stores that keep nothing on
      // disk, so a scheme here would start fine and lose everything at exit.
      .refine((value) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(value), 'is a URL, not a directory')
      .optional(),
    FUDA_PORT: z.coerce.number().int().min(1).max(65535).default(8787),
    FUDA_BASE_URL: z.url().default('http://localhost:8787'),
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
  databaseUrl: string | null;
  dataDir: string | null;
  port: number;
  baseUrl: string;
  personIdentity: string;
  pickupMinIntervalMs: number;
  pickupStaleAfterMs: number;
  notifyTarget: 'none' | 'webhook';
  notifyWebhookUrl: string | null;
  notifyContent: 'count' | 'summary';
  notifyBatchWindowMs: number;
  notifyReminderAfterMs: number;
  activityRetentionMs: number;
};

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`configuration is not usable:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/**
 * Checked beside the schema rather than in its superRefine, which zod skips
 * when any field fails — and a missing database next to a bad port is two
 * problems to report at once, not one.
 *
 * Both set is refused rather than one quietly winning: the other would be a
 * second copy of the person's data that nothing reads.
 */
function databaseProblem(env: Record<string, string | undefined>): string | null {
  // Empty is unset, as compose passes an unset optional.
  const hasUrl = env['FUDA_DATABASE_URL'] !== undefined && env['FUDA_DATABASE_URL'] !== '';
  const hasDir = env['FUDA_DATA_DIR'] !== undefined;

  if (hasUrl && hasDir) return 'FUDA_DATABASE_URL: and FUDA_DATA_DIR are both set; set one';
  if (!hasUrl && !hasDir) return 'FUDA_DATABASE_URL: is required unless FUDA_DATA_DIR is set';

  return null;
}

export function loadConfig(env: Record<string, string | undefined>): Config {
  const parsed = schema.safeParse(env);
  const database = databaseProblem(env);

  if (!parsed.success || database !== null) {
    // Report every problem at once. Reporting the first one turns a misconfigured
    // deployment into one restart per mistake.
    throw new ConfigError([
      ...(database === null ? [] : [database]),
      ...(parsed.success
        ? []
        : parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`)),
    ]);
  }

  return {
    databaseUrl: parsed.data.FUDA_DATABASE_URL ?? null,
    dataDir: parsed.data.FUDA_DATA_DIR ?? null,
    port: parsed.data.FUDA_PORT,
    baseUrl: parsed.data.FUDA_BASE_URL,
    personIdentity: parsed.data.FUDA_PERSON_IDENTITY,
    pickupMinIntervalMs: parsed.data.FUDA_PICKUP_MIN_INTERVAL ?? 1_800_000,
    pickupStaleAfterMs: parsed.data.FUDA_PICKUP_STALE_AFTER ?? DEFAULT_PICKUP_STALE_AFTER_MS,
    notifyTarget: parsed.data.FUDA_NOTIFY_TARGET,
    notifyWebhookUrl: parsed.data.FUDA_NOTIFY_WEBHOOK_URL ?? null,
    notifyContent: parsed.data.FUDA_NOTIFY_CONTENT,
    notifyBatchWindowMs: parsed.data.FUDA_NOTIFY_BATCH_WINDOW ?? 60_000,
    notifyReminderAfterMs: parsed.data.FUDA_NOTIFY_REMINDER_AFTER ?? 14_400_000,
    activityRetentionMs: parsed.data.FUDA_ACTIVITY_RETENTION ?? DEFAULT_ACTIVITY_RETENTION_MS,
  };
}

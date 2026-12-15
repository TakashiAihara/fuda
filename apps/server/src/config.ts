import { z } from 'zod';
import { parseDuration } from './duration.ts';

/**
 * Nothing here assumes a host, a platform or anyone's machine. Every value
 * except the database connection has a default that works out of the box, and
 * the connection itself is the one thing the operator must supply.
 */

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
 * A pickup timing is an interval, not a deadline: zero would let `--if-stale`
 * fire on every call and the sweep on every tick, and past a year it is a
 * typo rather than a setting.
 */
const pickupDurationMs = durationMs.refine(
  (ms) => ms === undefined || (ms > 0 && ms <= 365 * 86_400_000),
  'is not a duration between 1s and 365d',
);

const schema = z.object({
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
  FUDA_BASE_URL: z.url().default('http://localhost:8787'),
  // What the server stamps on anything the browser sends. A sender is required
  // on everything written, and the person does not type their own name; an
  // authenticated username replaces this once there is authentication to have.
  FUDA_PERSON_IDENTITY: z.string().min(1).default('person'),
  // How long an agent must go without writing or picking up before
  // `pickup --if-stale` is allowed to take work again. The floor exists so a
  // periodic caller does not disturb an agent that is mid-flow.
  FUDA_PICKUP_MIN_INTERVAL: pickupDurationMs,
  // How long a taken request may go without movement before it is returned to
  // not started. Movement is the newest activity line the claimer wrote
  // naming the section.
  FUDA_PICKUP_STALE_AFTER: pickupDurationMs,
});

export type Config = {
  databaseUrl: string;
  port: number;
  baseUrl: string;
  personIdentity: string;
  pickupMinIntervalMs: number;
  pickupStaleAfterMs: number;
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
    personIdentity: parsed.data.FUDA_PERSON_IDENTITY,
    pickupMinIntervalMs: parsed.data.FUDA_PICKUP_MIN_INTERVAL ?? 1_800_000,
    pickupStaleAfterMs: parsed.data.FUDA_PICKUP_STALE_AFTER ?? 1_800_000,
  };
}

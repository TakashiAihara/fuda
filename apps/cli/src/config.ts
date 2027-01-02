import { z } from 'zod';

/**
 * The sender comes from here rather than from a flag on every invocation. A
 * sender is required on everything written, and one that has to be typed each
 * time is one that eventually is not.
 */
const schema = z.object({
  FUDA_URL: z.url().default('http://localhost:8787'),
  FUDA_SENDER: z.string().trim().min(1),
  // Only where the server asks for one. Empty is unset.
  FUDA_TOKEN: z.string().trim().default(''),
});

export type Config = {
  url: string;
  sender: string;
  token: string | null;
};

/** What every request carries: the token, where there is one. */
export const credentials = ({ token }: Pick<Config, 'token'>): Record<string, string> =>
  token === null ? {} : { authorization: `Bearer ${token}` };

export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`fuda is not configured:\n${problems.map((p) => `  - ${p}`).join('\n')}`);
    this.name = 'ConfigError';
  }
}

/** `derive` is asked who is writing only when FUDA_SENDER does not say. */
export function loadConfig(
  env: Record<string, string | undefined>,
  derive: () => string | null = () => null,
): Config {
  const parsed = schema.safeParse({
    ...env,
    FUDA_SENDER: env['FUDA_SENDER'] ?? derive() ?? undefined,
  });

  if (!parsed.success) {
    throw new ConfigError(
      parsed.error.issues.map((issue) => {
        const name = issue.path.join('.');
        return name === 'FUDA_SENDER'
          ? 'FUDA_SENDER: who is writing. An agent names itself, e.g. session:01K6Ss. ' +
              'Under Claude Code with fuda mcp running it is found by itself'
          : `${name}: ${issue.message}`;
      }),
    );
  }

  return {
    url: parsed.data.FUDA_URL.replace(/\/+$/, ''),
    sender: parsed.data.FUDA_SENDER,
    token: parsed.data.FUDA_TOKEN === '' ? null : parsed.data.FUDA_TOKEN,
  };
}

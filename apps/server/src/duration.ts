const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/**
 * `<int><s|m|h|d>` and nothing else: no sign, no fraction, no unit word, no
 * whitespace. Anything looser — `1.5h`, `5m5s`, `30 m` — is refused rather than
 * guessed at, because a duration read wrong moves every threshold built on it.
 */
export function parseDuration(text: string): number | null {
  const match = /^(?<amount>\d+)(?<unit>[smhd])$/.exec(text);
  const amount = match?.groups?.['amount'];
  const unit = match?.groups?.['unit'];

  if (amount === undefined || unit === undefined) return null;

  return Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS];
}

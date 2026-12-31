/**
 * Where a node sits among its siblings, as a key that sorts as text. A node
 * goes between two others by taking a key between theirs, so inserting or
 * moving one never rewrites the rest.
 *
 * In byte order, which is also how JavaScript compares these strings. The
 * column has to compare the same way, or the two disagree about the order.
 */
const DIGITS = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

/**
 * No trailing zero: nothing fits between `V` and `V0`, so a key ending in one
 * would be a place nothing can ever be put in front of.
 */
export const POSITION_PATTERN = '^[0-9A-Za-z]*[1-9A-Za-z]$';
const POSITION = new RegExp(POSITION_PATTERN);

/**
 * A key after `before` and in front of `after`. Null is the open end, so
 * `(last, null)` appends, `(null, first)` prepends and `(null, null)` is the
 * first child there is.
 *
 * At an open end it takes the neighbouring digit rather than the middle one.
 * Adding at the end is what filing does all day, and halving what is left would
 * make the key one character longer every six nodes instead of every sixty.
 */
export function positionBetween(before: string | null, after: string | null): string {
  for (const key of [before, after]) {
    if (key !== null && !POSITION.test(key)) throw new Error(`not a position: ${JSON.stringify(key)}`);
  }
  if (before !== null && after !== null && before >= after) {
    throw new Error(`no position between ${before} and ${after}`);
  }

  const pick = (low: number, high: number): number => {
    if (before === null && after !== null) return high - 1;
    if (after === null && before !== null) return low + 1;
    return Math.floor((low + high) / 2);
  };

  let key = '';
  // Once the key is already in front of `after`, `after` no longer bounds it.
  let bounded = after !== null;

  for (let index = 0; ; index += 1) {
    const low = DIGITS.indexOf(before?.[index] ?? '0');
    const high = bounded ? DIGITS.indexOf(after?.[index] ?? '0') : DIGITS.length;

    if (high - low > 1) return key + DIGITS[pick(low, high)];

    key += DIGITS[low];
    if (high > low) bounded = false;
  }
}

import type { Duration } from './types.js';

const UNIT_MS: Record<string, number> = {
  ms: 1,
  s: 1_000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

const BARE_NUMBER = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;
const SEGMENT = /(\d+(?:\.\d*)?|\.\d+)(ms|s|m|h|d)/y;

/**
 * Convert a {@link Duration} to milliseconds.
 *
 * - Numbers are milliseconds and pass through (must be finite).
 * - Strings are a number with a unit: `'300ms'`, `'5s'`, `'2m'`, `'1h'`, `'1d'`,
 *   fractions (`'1.5s'`), an optional leading sign (`'-90s'`, used for "sent 90s ago"),
 *   and compound forms (`'1h30m'`, `'1m30.5s'`). A bare numeric string (`'250'`) is ms.
 *   Surrounding whitespace is ignored; units are lowercase.
 *
 * Throws a `TypeError` on anything else (empty, unknown unit, NaN, Infinity, ...).
 * The result may be fractional or negative; callers that need a delay clamp it.
 */
export function parseDuration(d: Duration): number {
  if (typeof d === 'number') {
    if (!Number.isFinite(d)) throw new TypeError(`parseDuration: not a finite number: ${d}`);
    return d;
  }
  if (typeof d !== 'string') throw new TypeError(`parseDuration: expected number or string, got ${typeof d}`);

  const s = d.trim();
  if (BARE_NUMBER.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n)) throw new TypeError(`parseDuration: invalid duration "${d}"`);
    return n;
  }

  let i = 0;
  let sign = 1;
  if (s[0] === '-' || s[0] === '+') {
    if (s[0] === '-') sign = -1;
    i = 1;
  }
  if (i >= s.length) throw new TypeError(`parseDuration: invalid duration "${d}"`);

  let total = 0;
  while (i < s.length) {
    SEGMENT.lastIndex = i;
    const m = SEGMENT.exec(s);
    if (!m) throw new TypeError(`parseDuration: invalid duration "${d}"`);
    total += Number(m[1]) * (UNIT_MS[m[2] as string] as number);
    i = SEGMENT.lastIndex;
  }
  if (!Number.isFinite(total)) throw new TypeError(`parseDuration: invalid duration "${d}"`);
  // Avoid -0 for '-0s'.
  return total === 0 ? 0 : sign * total;
}

/**
 * Vitest / Jest asymmetric matchers (`expect.stringMatching(…)`, `expect.any(…)`, `expect.objectContaining(…)`) inside
 * `DeepPartial` partials: recognised by their `asymmetricMatch` method, so no runner import is needed.
 */

/** Anything with an `asymmetricMatch` method. */
export interface AsymmetricMatcherLike {
  asymmetricMatch(other: unknown): boolean;
  toString?(): string;
  toAsymmetricMatcher?(): string;
}

export function isAsymmetricMatcher(v: unknown): v is AsymmetricMatcherLike {
  return v !== null && typeof v === 'object' && typeof (v as { asymmetricMatch?: unknown }).asymmetricMatch === 'function';
}

/**
 * The matcher as Vitest prints it: `toAsymmetricMatcher()` when it has one (`Any<Number>`), else its `toString()`
 * name with its sample (`StringMatching /^..\|get name$/`, `ObjectContaining {"a":1}`).
 */
export function describeAsymmetricMatcher(m: AsymmetricMatcherLike, describe: (v: unknown) => string): string {
  if (typeof m.toAsymmetricMatcher === 'function') {
    const s = m.toAsymmetricMatcher();
    if (typeof s === 'string') return s;
  }
  const str = typeof m.toString === 'function' ? m.toString() : '';
  const name = typeof str === 'string' && str !== '' && str !== '[object Object]' ? str : 'AsymmetricMatcher';
  if (!('sample' in m)) return name;
  const sample = (m as { sample: unknown }).sample;
  return `${name} ${sample instanceof RegExp ? String(sample) : describe(sample)}`;
}

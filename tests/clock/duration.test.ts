import { describe, expect, it } from 'vitest';
import { parseDuration } from '../../src/clock/duration.js';

describe('parseDuration', () => {
  it.each([
    [0, 0],
    [250, 250],
    [-5, -5],
    [1.5, 1.5],
    ['300ms', 300],
    ['5s', 5_000],
    ['2m', 120_000],
    ['1h', 3_600_000],
    ['1d', 86_400_000],
    ['1.5s', 1_500],
    ['.5s', 500],
    ['-90s', -90_000],
    ['+2s', 2_000],
    ['1h30m', 5_400_000],
    ['1m30.5s', 90_500],
    ['1m5ms', 60_005],
    ['  5s  ', 5_000],
    ['250', 250],
    ['-250', -250],
    ['0s', 0],
    ['-0s', 0],
  ])('%j -> %d', (input, ms) => {
    expect(parseDuration(input)).toBe(ms);
  });

  it.each(['', ' ', '-', 's', '5x', '5 s', '5S', 'five seconds', '1s-2s', '--5s', '5s5', 'NaN', 'Infinity'])(
    'rejects %j',
    (input) => {
      expect(() => parseDuration(input)).toThrow(TypeError);
    },
  );

  it('rejects non-finite numbers and non-string values', () => {
    expect(() => parseDuration(Number.NaN)).toThrow(TypeError);
    expect(() => parseDuration(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => parseDuration(null as unknown as string)).toThrow(TypeError);
    expect(() => parseDuration({} as unknown as string)).toThrow(TypeError);
  });
});

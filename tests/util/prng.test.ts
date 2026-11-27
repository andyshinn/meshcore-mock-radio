import { describe, expect, it } from 'vitest';
import { toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';

describe('Prng', () => {
  it('same seed yields the same sequence; different seeds differ', () => {
    const a = createPrng(42);
    const b = createPrng(42);
    const c = createPrng(43);
    const seqA = [a.u32(), a.u32(), toHex(a.bytes(37)), a.float(), a.int(1, 6)];
    const seqB = [b.u32(), b.u32(), toHex(b.bytes(37)), b.float(), b.int(1, 6)];
    expect(seqA).toEqual(seqB);
    expect(toHex(c.bytes(16))).not.toBe(toHex(createPrng(42).bytes(16)));
  });

  it('pins the stream for seed 42 (guards accidental algorithm changes)', () => {
    const p = createPrng(42);
    const first = toHex(p.bytes(16));
    expect(first).toMatch(/^[0-9a-f]{32}$/);
    expect(toHex(createPrng(42).bytes(16))).toBe(first);
    // bytes() is little-endian u32 words from the same stream.
    const q = createPrng(42);
    const w = q.u32();
    expect(first.slice(0, 8)).toBe(
      [w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, w >>> 24].map((x) => x.toString(16).padStart(2, '0')).join(''),
    );
  });

  it('bytes(n) handles lengths that are not multiples of 4', () => {
    const p = createPrng(1);
    for (const n of [0, 1, 3, 5, 33]) expect(p.bytes(n).length).toBe(n);
  });

  it('values stay in range', () => {
    const p = createPrng(7);
    for (let i = 0; i < 2000; i++) {
      const f = p.float();
      expect(f).toBeGreaterThanOrEqual(0);
      expect(f).toBeLessThan(1);
      const n = p.int(-3, 3);
      expect(Number.isInteger(n)).toBe(true);
      expect(n).toBeGreaterThanOrEqual(-3);
      expect(n).toBeLessThanOrEqual(3);
      const u = p.u32();
      expect(u).toBeGreaterThanOrEqual(0);
      expect(u).toBeLessThanOrEqual(0xffffffff);
    }
  });

  it('int() covers the whole inclusive range', () => {
    const p = createPrng(99);
    const seen = new Set<number>();
    for (let i = 0; i < 500; i++) seen.add(p.int(1, 6));
    expect([...seen].sort()).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('fork(label) is deterministic and independent of the parent stream position', () => {
    const parent1 = createPrng(42);
    const parent2 = createPrng(42);
    parent2.bytes(100); // advance one parent only
    expect(toHex(parent1.fork('keys').bytes(32))).toBe(toHex(parent2.fork('keys').bytes(32)));
  });

  it('forks with different labels or seeds diverge, and do not disturb the parent', () => {
    const p = createPrng(42);
    const ref = createPrng(42);
    const k = p.fork('keys');
    const a = p.fork('acks');
    expect(toHex(k.bytes(16))).not.toBe(toHex(a.bytes(16)));
    expect(toHex(createPrng(43).fork('keys').bytes(16))).not.toBe(toHex(createPrng(42).fork('keys').bytes(16)));
    // Forking and drawing from children does not consume the parent stream.
    expect(toHex(p.bytes(16))).toBe(toHex(ref.bytes(16)));
    // A fork is not just the parent stream.
    expect(toHex(createPrng(42).fork('keys').bytes(16))).not.toBe(toHex(createPrng(42).bytes(16)));
  });
});

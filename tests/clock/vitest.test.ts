import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { VitestClock } from '../../src/clock/vitest.js';

describe('VitestClock (under vi.useFakeTimers)', () => {
  beforeEach(() => {
    vi.useFakeTimers({ now: Date.UTC(2026, 0, 1) });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('shares one fake timeline with the client: now(), timer order and advance', async () => {
    const clock = new VitestClock({ advance: (ms) => vi.advanceTimersByTimeAsync(ms) });
    expect(clock.kind).toBe('vitest');
    const t0 = Date.now();
    expect(clock.now()).toBe(t0);

    const log: string[] = [];
    clock.setTimeout(() => log.push(`mock@${clock.now() - t0}`), '2s');
    setTimeout(() => log.push(`client@${Date.now() - t0}`), 1000);
    clock.setTimeout(() => log.push(`mock2@${clock.now() - t0}`), 3000);

    vi.advanceTimersByTime(2500);
    expect(log).toEqual(['client@1000', 'mock@2000']);
    expect(clock.now()).toBe(t0 + 2500);
    expect(clock.pending()).toBe(1);

    await clock.advance('500ms');
    expect(log).toEqual(['client@1000', 'mock@2000', 'mock2@3000']);
    expect(clock.pending()).toBe(0);
  });

  it('looks up globals at call time (constructed before fake timers were installed)', async () => {
    vi.useRealTimers();
    const clock = new VitestClock({ advance: (ms) => vi.advanceTimersByTimeAsync(ms) });
    vi.useFakeTimers({ now: 0 });
    expect(clock.now()).toBe(0);
    let fired = false;
    clock.setTimeout(() => {
      fired = true;
    }, '1h');
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(fired).toBe(true);
  });

  it('startTime goes through the setSystemTime hook; without one it throws', () => {
    const clock = new VitestClock({ startTime: 9_000, setSystemTime: (ms) => vi.setSystemTime(ms) });
    expect(clock.now()).toBe(9_000);
    expect(Date.now()).toBe(9_000);
    expect(() => new VitestClock({ startTime: 9_000 })).toThrow(/startTime needs a setSystemTime hook/);
  });

  it('sleep() resolves through advance(); nested promise chains settle', async () => {
    const clock = new VitestClock({ advance: (ms) => vi.advanceTimersByTimeAsync(ms) });
    const t0 = clock.now();
    const seen: number[] = [];
    const flow = (async () => {
      await clock.sleep('1s');
      seen.push(clock.now() - t0);
      await clock.sleep('1s');
      seen.push(clock.now() - t0);
    })();
    await clock.advance('5s');
    await flow;
    expect(seen).toEqual([1000, 2000]);
  });

  it('cancel() and dispose() clear fake timers', () => {
    const clock = new VitestClock();
    const log: string[] = [];
    const h = clock.setTimeout(() => log.push('a'), 10);
    clock.setTimeout(() => log.push('b'), 20);
    h.cancel();
    h.cancel();
    expect(clock.pending()).toBe(1);
    clock.dispose();
    expect(clock.pending()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(100);
    expect(log).toEqual([]);
  });

  it('advance() without an advancer rejects with guidance; negative rejects', async () => {
    await expect(new VitestClock().advance(1)).rejects.toThrow(/advanceTimersByTimeAsync/);
    const clock = new VitestClock({ advance: () => undefined });
    await expect(clock.advance('-1s')).rejects.toThrow(RangeError);
  });

  it('accepts the sync vi.advanceTimersByTime as the advancer', async () => {
    const clock = new VitestClock({ advance: (ms) => vi.advanceTimersByTime(ms) });
    let fired = false;
    clock.setTimeout(() => {
      fired = true;
    }, 50);
    await clock.advance(50);
    expect(fired).toBe(true);
  });
});

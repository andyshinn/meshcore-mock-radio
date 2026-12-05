import { describe, expect, it } from 'vitest';
import { createClock, RealClock, VirtualClock, VitestClock } from '../../src/clock/index.js';

describe('RealClock', () => {
  it('uses wall-clock time and real timers', async () => {
    const c = new RealClock();
    expect(c.kind).toBe('real');
    expect(Math.abs(c.now() - Date.now())).toBeLessThan(50);
    const start = Date.now();
    let fired = false;
    c.setTimeout(() => {
      fired = true;
    }, '20ms');
    expect(c.pending()).toBe(1);
    await c.advance('40ms');
    expect(fired).toBe(true);
    expect(c.pending()).toBe(0);
    expect(Date.now() - start).toBeGreaterThanOrEqual(35);
  });

  it('cancel() and dispose() stop timers; negative advance rejects', async () => {
    const c = new RealClock();
    let n = 0;
    const h = c.setTimeout(() => n++, 5);
    c.setTimeout(() => n++, 5);
    h.cancel();
    expect(c.pending()).toBe(1);
    c.dispose();
    expect(c.pending()).toBe(0);
    await c.sleep(20);
    expect(n).toBe(0);
    await expect(c.advance(-1)).rejects.toThrow(RangeError);
  });
});

describe('createClock', () => {
  it('builds each kind and defaults to virtual', () => {
    expect(createClock()).toBeInstanceOf(VirtualClock);
    expect(createClock('virtual', { startTime: 42 }).now()).toBe(42);
    expect(createClock('real')).toBeInstanceOf(RealClock);
    expect(createClock('vitest')).toBeInstanceOf(VitestClock);
  });

  it("passes startTime / setSystemTime to 'vitest'", () => {
    const set: number[] = [];
    createClock('vitest', { startTime: 42, setSystemTime: (ms) => set.push(ms) });
    expect(set).toEqual([42]);
    expect(() => createClock('vitest', { startTime: 42 })).toThrow(TypeError);
  });

  it('passes an existing Clock through', () => {
    const c = new VirtualClock();
    expect(createClock(c)).toBe(c);
  });

  it('rejects unknown kinds', () => {
    expect(() => createClock('bogus' as 'virtual')).toThrow(TypeError);
  });
});

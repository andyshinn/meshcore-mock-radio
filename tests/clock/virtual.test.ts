import { describe, expect, it } from 'vitest';
import { DEFAULT_VIRTUAL_START_TIME, VirtualClock } from '../../src/clock/virtual.js';

const T0 = 1_767_225_600_000; // 2026-01-01T00:00:00Z

describe('VirtualClock', () => {
  it('starts at 2026-01-01T00:00:00Z by default, or at startTime', () => {
    expect(DEFAULT_VIRTUAL_START_TIME).toBe(Date.UTC(2026, 0, 1));
    expect(new VirtualClock().now()).toBe(T0);
    expect(new VirtualClock({ startTime: 1000 }).now()).toBe(1000);
    expect(new VirtualClock().kind).toBe('virtual');
    expect(() => new VirtualClock({ startTime: Number.NaN })).toThrow(TypeError);
  });

  it('fires timers in due order, ties in insertion order, with now() at the due time', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    const at = (name: string) => () => log.push(`${name}@${c.now() - T0}`);
    c.setTimeout(at('c'), '3s');
    c.setTimeout(at('a1'), 1000);
    c.setTimeout(at('b'), '2s');
    c.setTimeout(at('a2'), '1s');
    c.setTimeout(at('a3'), '1000ms');
    expect(c.pending()).toBe(5);
    expect(c.nextTimerAt()).toBe(T0 + 1000);

    await c.advance('2500ms');
    expect(log).toEqual(['a1@1000', 'a2@1000', 'a3@1000', 'b@2000']);
    expect(c.now()).toBe(T0 + 2500);
    expect(c.pending()).toBe(1);

    await c.advance('500ms');
    expect(log.at(-1)).toBe('c@3000');
    expect(c.pending()).toBe(0);
    expect(c.nextTimerAt()).toBeUndefined();
  });

  it('fires timers due exactly at the end of the window, and zero/negative delays on advance(0)', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    c.setTimeout(() => log.push('edge'), 1000);
    c.setTimeout(() => log.push('zero'), 0);
    c.setTimeout(() => log.push('neg'), '-5s');
    await c.advance(0);
    expect(log).toEqual(['zero', 'neg']);
    expect(c.now()).toBe(T0);
    await c.advance(1000);
    expect(log).toEqual(['zero', 'neg', 'edge']);
  });

  it('runs timers scheduled by timers and by promise chains inside the same window', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    c.setTimeout(() => {
      log.push(`t1@${c.now() - T0}`);
      // Synchronously nested timer.
      c.setTimeout(() => log.push(`t2@${c.now() - T0}`), 500);
      // Promise chain with several awaits that ends up scheduling another timer.
      void (async () => {
        await Promise.resolve();
        await Promise.resolve();
        await c.sleep(200);
        log.push(`chain@${c.now() - T0}`);
        await c.sleep('1s');
        log.push(`chain2@${c.now() - T0}`);
      })();
    }, 1000);
    // Timer due later than the window end must not fire.
    c.setTimeout(() => log.push('late'), 5000);

    await c.advance('3s');
    expect(log).toEqual(['t1@1000', 'chain@1200', 't2@1500', 'chain2@2200']);
    expect(c.now()).toBe(T0 + 3000);
    expect(c.pending()).toBe(1);
  });

  it('lets an async flow started before advance() schedule timers within the window', async () => {
    const c = new VirtualClock();
    const log: number[] = [];
    const flow = (async () => {
      for (let i = 0; i < 3; i++) {
        await c.sleep('1s');
        log.push(c.now() - T0);
      }
    })();
    await c.advance('10s');
    await flow;
    expect(log).toEqual([1000, 2000, 3000]);
  });

  it('cancel() prevents firing, is idempotent, and is a no-op after firing', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    const h1 = c.setTimeout(() => log.push('x'), 100);
    const h2 = c.setTimeout(() => log.push('y'), 200);
    h1.cancel();
    h1.cancel();
    expect(c.pending()).toBe(1);
    await c.advance(1000);
    expect(log).toEqual(['y']);
    h2.cancel();
    expect(c.pending()).toBe(0);
  });

  it('a timer can cancel a later timer in the same window', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    const later = c.setTimeout(() => log.push('later'), 200);
    c.setTimeout(() => {
      log.push('first');
      later.cancel();
    }, 100);
    await c.advance(1000);
    expect(log).toEqual(['first']);
  });

  it('sleep() resolves after the delay on the virtual timeline', async () => {
    const c = new VirtualClock();
    let done = false;
    const p = c.sleep('5s').then(() => {
      done = true;
    });
    await c.advance('4999ms');
    expect(done).toBe(false);
    await c.advance(1);
    await p;
    expect(done).toBe(true);
    expect(c.now()).toBe(T0 + 5000);
  });

  it('serialises concurrent advance() calls', async () => {
    const c = new VirtualClock();
    const log: number[] = [];
    c.setTimeout(() => log.push(c.now() - T0), 1500);
    await Promise.all([c.advance(1000), c.advance(1000)]);
    expect(log).toEqual([1500]);
    expect(c.now()).toBe(T0 + 2000);
  });

  it('rejects going backwards', async () => {
    const c = new VirtualClock();
    await expect(c.advance('-1s')).rejects.toThrow(RangeError);
    await expect(c.advanceTo(T0 - 1)).rejects.toThrow(RangeError);
    await expect(c.advanceTo(Number.NaN)).rejects.toThrow(TypeError);
    // Clock still usable after a rejected call.
    await c.advance(10);
    expect(c.now()).toBe(T0 + 10);
  });

  it('advanceTo() moves to an absolute instant, firing due timers', async () => {
    const c = new VirtualClock();
    const log: number[] = [];
    c.setTimeout(() => log.push(c.now()), '1h');
    c.setTimeout(() => log.push(c.now()), '3h');
    await c.advanceTo(T0 + 2 * 3_600_000);
    expect(log).toEqual([T0 + 3_600_000]);
    expect(c.now()).toBe(T0 + 7_200_000);
    await c.advanceTo(c.now()); // no-op
    expect(c.now()).toBe(T0 + 7_200_000);
  });

  it('runAll() drains everything, including rescheduled timers, and reports the count', async () => {
    const c = new VirtualClock();
    const log: number[] = [];
    let n = 0;
    const tick = () => {
      log.push(c.now() - T0);
      if (++n < 3) c.setTimeout(tick, '1m');
    };
    c.setTimeout(tick, '1m');
    c.setTimeout(() => log.push(-1), '10m');
    const fired = await c.runAll();
    expect(fired).toBe(4);
    expect(log).toEqual([60_000, 120_000, 180_000, -1]);
    expect(c.now()).toBe(T0 + 600_000);
    expect(c.pending()).toBe(0);
  });

  it('runAll() throws when maxTimers is exceeded (runaway rescheduling)', async () => {
    const c = new VirtualClock();
    const loop = () => {
      c.setTimeout(loop, 1);
    };
    c.setTimeout(loop, 1);
    await expect(c.runAll({ maxTimers: 50 })).rejects.toThrow(/exceeded maxTimers \(50\)/);
    expect(c.pending()).toBe(1);
    c.dispose();
    expect(c.pending()).toBe(0);
  });

  it('timer errors do not stop the window and are rethrown at the end', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    c.setTimeout(() => {
      throw new Error('boom');
    }, 100);
    c.setTimeout(() => log.push('after'), 200);
    await expect(c.advance(1000)).rejects.toThrow('boom');
    expect(log).toEqual(['after']);
    expect(c.now()).toBe(T0 + 1000);

    c.setTimeout(() => {
      throw new Error('a');
    }, 1);
    c.setTimeout(() => {
      throw new Error('b');
    }, 2);
    await expect(c.advance(10)).rejects.toBeInstanceOf(AggregateError);
  });

  it('dispose() cancels all pending timers but keeps the clock usable', async () => {
    const c = new VirtualClock();
    const log: string[] = [];
    c.setTimeout(() => log.push('a'), 10);
    c.setTimeout(() => log.push('b'), 20);
    c.dispose();
    expect(c.pending()).toBe(0);
    await c.advance(100);
    expect(log).toEqual([]);
    c.setTimeout(() => log.push('c'), 10);
    await c.advance(10);
    expect(log).toEqual(['c']);
  });

  it('is deterministic: the same schedule yields the same trace', async () => {
    const run = async () => {
      const c = new VirtualClock({ startTime: 0 });
      const trace: string[] = [];
      for (let i = 0; i < 20; i++) {
        const d = (i * 7919) % 13;
        c.setTimeout(() => trace.push(`${i}@${c.now()}`), d);
      }
      await c.runAll();
      return trace;
    };
    expect(await run()).toEqual(await run());
  });
});

/**
 * `world.advanceUntil` (issue #29): move the world clock in steps until a condition holds or a promise settles, so a
 * test can await `radio.expectCommand` / `waitForPush` / a client call on a clock that only moves when told to.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { encodeCommand } from '../../src/codec/index.js';
import { ExpectationError } from '../../src/testing/expect.js';
import { createWorld } from '../../src/world/createWorld.js';
import { DEFAULT_ADVANCE_STEP_MS, type World } from '../../src/world/world.js';

let current: World | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

function world(opts: Parameters<typeof createWorld>[0] = {}): World {
  current = createWorld({ seed: 1, ...opts });
  return current;
}

describe('world.advanceUntil(condition)', () => {
  it('steps the clock until the condition holds', async () => {
    const w = world();
    const t0 = w.clock.now();
    let flag = false;
    w.timers.setTimeout(() => {
      flag = true;
    }, 1010);
    await w.advanceUntil(() => flag);
    expect(DEFAULT_ADVANCE_STEP_MS).toBe(25);
    expect(w.clock.now() - t0).toBe(1025); // first step boundary at or after 1010
  });

  it('does not move the clock when the condition already holds', async () => {
    const w = world();
    const t0 = w.clock.now();
    await w.advanceUntil(() => true);
    expect(w.clock.now()).toBe(t0);
  });

  it('takes Duration step and timeout', async () => {
    const w = world();
    const t0 = w.clock.now();
    await w.advanceUntil(() => w.clock.now() - t0 >= 3000, { step: '1s', timeout: '1m' });
    expect(w.clock.now() - t0).toBe(3000);
  });

  it('rejects with an ExpectationError after timeout, leaving the clock exactly timeout later', async () => {
    const w = world();
    const t0 = w.clock.now();
    const err = await w.advanceUntil(() => false, { timeout: '1s', step: 300 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExpectationError);
    expect((err as Error).message).toBe(
      'world.advanceUntil: timed out after 1000ms of clock time waiting for the condition',
    );
    expect(w.clock.now() - t0).toBe(1000); // 300 + 300 + 300 + 100
  });

  it('defaults to a 5000 ms timeout', async () => {
    const w = world();
    const t0 = w.clock.now();
    await expect(w.advanceUntil(() => false)).rejects.toThrow(/timed out after 5000ms/);
    expect(w.clock.now() - t0).toBe(5000);
  });

  it('timeout 0 checks once without moving the clock', async () => {
    const w = world();
    const t0 = w.clock.now();
    await expect(w.advanceUntil(() => false, { timeout: 0 })).rejects.toThrow(ExpectationError);
    await w.advanceUntil(() => true, { timeout: 0 });
    expect(w.clock.now()).toBe(t0);
  });

  it('names `what` in the error, calling a function only on timeout', async () => {
    const w = world();
    let calls = 0;
    const what = () => {
      calls++;
      return 'sync to finish';
    };
    await w.advanceUntil(() => true, { what });
    expect(calls).toBe(0);
    await expect(w.advanceUntil(() => false, { timeout: 100, what })).rejects.toThrow(
      'timed out after 100ms of clock time waiting for sync to finish',
    );
    expect(calls).toBe(1);
    await expect(w.advanceUntil(() => false, { timeout: 100, what: 'a frame' })).rejects.toThrow(/waiting for a frame$/);
  });

  it('rejects with what the condition throws', async () => {
    const w = world();
    const boom = new Error('boom');
    await expect(
      w.advanceUntil(() => {
        throw boom;
      }),
    ).rejects.toBe(boom);
  });

  it('rejects a condition that returns a promise', async () => {
    const w = world();
    const cond = (() => Promise.resolve(true)) as unknown as () => boolean;
    await expect(w.advanceUntil(cond)).rejects.toThrow(/the condition returned a promise/);
  });

  it('rejects with an error a timer callback threw during a step', async () => {
    const w = world();
    const boom = new Error('timer boom');
    w.clock.setTimeout(() => {
      throw boom;
    }, 50);
    await expect(w.advanceUntil(() => false)).rejects.toBe(boom);
  });

  it('validates its arguments', async () => {
    const w = world();
    await expect(w.advanceUntil(() => true, { step: 0 })).rejects.toThrow(RangeError);
    await expect(w.advanceUntil(() => true, { step: '-5ms' })).rejects.toThrow(RangeError);
    await expect(w.advanceUntil(() => true, { timeout: -1 })).rejects.toThrow(RangeError);
    await expect(w.advanceUntil(() => true, { timeout: 'soon' })).rejects.toThrow(TypeError);
    await expect(w.advanceUntil(42 as unknown as () => boolean)).rejects.toThrow(
      /expected a condition function or a promise/,
    );
  });
});

describe('world.advanceUntil(promise)', () => {
  it('resolves with the value of radio.expectCommand once the client sends it', async () => {
    const w = world();
    const radio = w.radio({ name: 'Base' });
    const transport = radio.connectInProcess();
    const t0 = w.clock.now();
    w.timers.setTimeout(() => void transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 })), 2000);

    const cmd = await w.advanceUntil(radio.expectCommand('DEVICE_QUERY'));
    expect(cmd).toEqual({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    expect(w.clock.now() - t0).toBe(2000);
  });

  it('works with waitForFrame: the reply the radio sends', async () => {
    const w = world();
    const radio = w.radio({ name: 'Base' });
    const transport = radio.connectInProcess();
    w.timers.setTimeout(() => void transport.send(encodeCommand({ type: 'GET_DEVICE_TIME' })), 300);
    const reply = await w.advanceUntil(radio.waitForFrame('CURR_TIME'));
    expect(reply.type).toBe('CURR_TIME');
  });

  it("surfaces the waiter's own timeout error when it times out first", async () => {
    const w = world();
    const radio = w.radio({ name: 'Base' });
    // Both default to 5000 ms; the expectation's timer fires inside the last step.
    await expect(w.advanceUntil(radio.expectCommand('DEVICE_QUERY'))).rejects.toThrow(
      /^expectCommand\('DEVICE_QUERY'\) timed out after 5000ms/,
    );
  });

  it('rejects with its own ExpectationError when the promise outlasts timeout', async () => {
    const w = world();
    const never = new Promise<never>(() => {});
    await expect(w.advanceUntil(never, { timeout: '1s' })).rejects.toThrow(
      'world.advanceUntil: timed out after 1000ms of clock time waiting for the promise',
    );
  });

  it("settles with the promise's rejection, without an unhandled rejection while time moves", async () => {
    const w = world();
    const boom = new Error('client gave up');
    const call = w.timers.sleep(400).then(() => {
      throw boom;
    });
    const t0 = w.clock.now();
    await expect(w.advanceUntil(call, { timeout: '60s' })).rejects.toBe(boom);
    expect(w.clock.now() - t0).toBe(400);
  });

  it('does not move the clock for an already-settled promise', async () => {
    const w = world();
    const t0 = w.clock.now();
    await expect(w.advanceUntil(Promise.resolve('now'))).resolves.toBe('now');
    await expect(w.advanceUntil(Promise.reject(new Error('already')))).rejects.toThrow('already');
    expect(w.clock.now()).toBe(t0);
  });

  it('accepts any thenable', async () => {
    const w = world();
    let fire: ((v: number) => void) | undefined;
    const thenable: PromiseLike<number> = {
      // biome-ignore lint/suspicious/noThenProperty: a hand-made thenable is the point of this test
      then: (ok, _err) => {
        fire = ok as (v: number) => void;
        return undefined as never;
      },
    };
    w.timers.setTimeout(() => fire?.(7), 100);
    await expect(w.advanceUntil(thenable)).resolves.toBe(7);
  });

  it('attaches its handlers before validating options', async () => {
    const w = world();
    // A rejecting promise with bad options: the RangeError wins and the rejection is still handled.
    await expect(w.advanceUntil(Promise.reject(new Error('x')), { step: 0 })).rejects.toThrow(RangeError);
  });
});

describe('world.advanceUntil on the real clock', () => {
  it('waits in real time', async () => {
    const w = world({ clock: 'real' });
    let flag = false;
    w.timers.setTimeout(() => {
      flag = true;
    }, 30);
    const started = Date.now();
    await w.advanceUntil(() => flag, { step: 5, timeout: '2s' });
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });
});

/**
 * The runner behind `world.play` (docs/M3-CONTRACTS.md §4.1, §4.4) on the virtual, real and vitest clocks.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createScenarioBuilder, runScenario, ScenarioStepError, ScenarioValidationError } from '../../src/scenario/index.js';
import type { ScenarioStep, StepEvent } from '../../src/scenario/types.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { WorldOptions } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';

const worlds: World[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const w of worlds.splice(0)) await w.stop();
});
function world(opts: WorldOptions = {}): World {
  const w = createWorld({ seed: 11, ...opts });
  worlds.push(w);
  return w;
}

/** alice ── bob, both companions on Public. */
function pair(w: World) {
  const alice = w.companion({ name: 'Alice', rtc: { offset: '-1h' } });
  const bob = w.companion({ name: 'Bob' });
  w.link(alice, bob, { snr: 5, rssi: -90 });
  return { alice, bob };
}

describe('world.play on the virtual clock', () => {
  it('channelPost sentAt is relative to the sender RTC; wait advances the world clock exactly', async () => {
    const w = world();
    const { alice, bob } = pair(w);
    const t0 = w.clock.now();
    const expectedTs = alice.rtc.resolve('-90s');
    const events: StepEvent[] = [];
    const result = await w.play(
      (s) =>
        s
          .channelPost({ from: alice, channel: 'Public', text: 'hi', sentAt: '-90s' })
          .wait('5s')
          .channelPost({ from: 'alice', channel: 'Public', text: 'now', senderName: 'Al' })
          .wait(1000),
      { onStep: (e) => events.push(e) },
    );
    expect(result).toEqual({ steps: 4, iterations: 1, startedAt: t0, endedAt: t0 + 6000, stopped: false });
    expect(events.map((e) => [e.index, e.at - t0, e.iteration])).toEqual([
      [0, 0, 0],
      [1, 0, 0],
      [2, 5000, 0],
      [3, 5000, 0],
    ]);
    expect(bob.channelMessages.map((m) => [m.text, m.timestamp])).toEqual([
      ['Alice: hi', expectedTs],
      ['Al: now', Math.floor((t0 + 5000 - 3_600_000) / 1000)],
    ]);
    expect(w.onAir.map((e) => [e.at - t0, e.from, e.payloadType])).toEqual([
      [0, 'alice', 'GRP_TXT'],
      [5000, 'alice', 'GRP_TXT'],
    ]);
  });

  it('dm defaults to the radio; defaultTarget overrides; the radio ACKs within settle', async () => {
    const w = world({ hopLatency: '200ms' });
    const radio = w.radio({ name: 'Base' });
    const { alice, bob } = pair(w);
    w.link(alice, radio, { snr: 8, rssi: -80 });
    radio.knows(alice);
    await w.play((s) => s.dm({ from: alice, text: 'psst', route: 'flood' }), { settle: '2s' });
    expect(w.onAir.filter((e) => e.from === 'alice' && e.payloadType === 'TXT_MSG')).toHaveLength(1);
    expect(w.onAir.some((e) => e.from === 'radio' && e.payloadType === 'PATH')).toBe(true);
    expect(bob.messages).toHaveLength(0);
    await w.play([{ dm: { from: 'alice', text: 'to bob' } }], { defaultTarget: 'bob', settle: '1s' });
    expect(bob.messages.map((m) => m.text)).toEqual(['to bob']);
  });

  it('advert, offline (with for), online, link and unlink steps', async () => {
    const w = world();
    const radio = w.radio();
    const rpt = w.repeater({ id: 'hill' });
    const { alice } = pair(w);
    const t0 = w.clock.now();
    const states: Array<[string, boolean]> = [];
    await w.play((s) =>
      s
        .advert({ from: rpt, flood: false, timestamp: '-1m' })
        .advert({ from: 'radio' })
        .link(radio, rpt)
        .link('alice', 'hill', { snr: -2, reverse: { snr: -4 } })
        .offline(alice, { for: '5s' })
        .wait('2s')
        .do(() => void states.push(['t+2s', alice.isOnline]))
        .wait('4s')
        .do(() => void states.push(['t+6s', alice.isOnline]))
        .offline('alice')
        .do(() => void states.push(['off', alice.isOnline]))
        .online('alice')
        .do(() => void states.push(['on', alice.isOnline]))
        .unlink('alice', 'bob'),
    );
    expect(states).toEqual([
      ['t+2s', false],
      ['t+6s', true],
      ['off', false],
      ['on', true],
    ]);
    const advert = w.onAir[0];
    expect([advert?.from, advert?.payloadType, advert?.routeType, advert?.hops]).toEqual(['hill', 'ADVERT', 'DIRECT', 0]);
    expect(w.onAir[1]?.from).toBe('radio');
    expect(w.links().map((l) => [l.a, l.b, l.ab.snr, l.ab.rssi, l.ba.snr])).toEqual([
      ['radio', 'hill', 10, -70, 10],
      ['alice', 'hill', -2, -70, -4],
    ]);
    expect(w.clock.now() - t0).toBe(6000);
  });

  it('cli installs a repeater override (string or null); log only reports', async () => {
    const w = world();
    const rpt = w.repeater({ id: 'hill' });
    const logs: string[] = [];
    await w.play(
      [
        { cli: { node: 'hill', command: 'ver', reply: 'v9.9.9' } },
        { cli: { node: 'hill', command: 'neighbors', reply: null } },
        { log: 'installed' },
      ],
      { onStep: (e) => 'log' in e.step && logs.push(e.step.log) },
    );
    const ctx = {} as Parameters<NonNullable<ReturnType<typeof rpt.cliHandlers.get>>>[1];
    expect(rpt.cliHandlers.get('ver')?.('', ctx)).toBe('v9.9.9');
    expect(rpt.cliHandlers.get('neighbors')?.('', ctx)).toBeUndefined();
    expect(logs).toEqual(['installed']);
  });

  it('cli with delay installs a late-reply override ({ reply, delay })', async () => {
    const w = world();
    const rpt = w.repeater({ id: 'hill' });
    await w.play([{ cli: { node: 'hill', command: 'ver', reply: 'v9', delay: '45s' } }]);
    const ctx = {} as Parameters<NonNullable<ReturnType<typeof rpt.cliHandlers.get>>>[1];
    expect(rpt.cliHandlers.get('ver')?.('', ctx)).toEqual({ reply: 'v9', delay: '45s' });
    await expect(w.play([{ cli: { node: 'hill', command: 'ver', reply: 'v9', delay: 'later' } }])).rejects.toThrow(/delay/);
  });

  it('accepts a builder, a ScenarioFile or a step list', async () => {
    const w = world();
    const t0 = w.clock.now();
    await w.play(createScenarioBuilder().wait('1s'));
    await w.play({ name: 'file', steps: [{ wait: '2s' }] });
    await w.play([{ wait: 3000 }]);
    await w.play({ name: 'no steps' });
    expect(w.clock.now() - t0).toBe(6000);
  });

  it('do steps are awaited and may pass time themselves', async () => {
    const w = world();
    const t0 = w.clock.now();
    const order: number[] = [];
    await w.play((s) =>
      s
        .do(async (world) => {
          await world.advance('3s');
          order.push(world.clock.now() - t0);
        })
        .wait('1s')
        .do((world) => void order.push(world.clock.now() - t0)),
    );
    expect(order).toEqual([3000, 4000]);
  });
});

describe('errors', () => {
  it('a step that throws rejects with ScenarioStepError (index, kind, cause) and stops the run', async () => {
    const w = world();
    w.companion({ id: 'a' });
    const ran: number[] = [];
    const err = await w
      .play((s) =>
        s
          .do(() => void ran.push(0))
          .reboot('a')
          .do(() => void ran.push(2)),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScenarioStepError);
    expect(err).toMatchObject({
      index: 1,
      kind: 'reboot',
      message: 'scenario step 2 (reboot): reboot target "a" must be a repeater (it is a companion)',
    });
    expect(ran).toEqual([0]);
  });

  it('unknown node ids reject at run time', async () => {
    const w = world();
    await expect(w.play([{ online: 'ghost' }])).rejects.toThrow('scenario step 1 (online): unknown node "ghost"');
    await expect(w.play([{ dm: { from: 'ghost', text: 'x' } }])).rejects.toThrow(/unknown node "ghost"/);
    w.companion({ id: 'a' });
    await expect(w.play([{ dm: { from: 'a', text: 'x' } }])).rejects.toThrow(/needs a radio/);
    await expect(
      w.play([{ channelPost: { from: 'a', channel: 'Public', text: 'x' } }, { unlink: ['a', 'zz'] }]),
    ).rejects.toMatchObject({
      index: 1,
    });
  });

  it('invalid steps reject with ScenarioValidationError before anything runs', async () => {
    const w = world();
    const ran: string[] = [];
    const err = await w
      .play((s) =>
        s
          .do(() => void ran.push('do'))
          .wait('soon')
          .log('x'),
      )
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScenarioValidationError);
    expect((err as ScenarioValidationError).issues).toEqual([
      { path: '/steps/1/wait', stepIndex: 1, message: expect.stringMatching(/non-negative duration/) },
    ]);
    expect(ran).toEqual([]);
    expect(() => runScenario(w, [{ bogus: 1 } as unknown as ScenarioStep])).toThrow(ScenarioValidationError);
    await expect(w.play([], { settle: -1 })).rejects.toThrow(RangeError);
  });

  it('strict-mode warnings raised during a wait surface as a step error with the original cause', async () => {
    const w = world({ strict: true });
    const a = w.companion({ id: 'a' });
    w.link(a, w.companion({ id: 'b' }), { snr: 1, rssi: -90 });
    w.timers.setTimeout(() => w.warn('test', 'boom'), 500);
    const err = await w.play([{ wait: '1s' }]).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScenarioStepError);
    expect((err as ScenarioStepError).cause).toMatchObject({ name: 'StrictModeError' });
  });
});

describe('runScenario: stop, signal, loop', () => {
  it('loop repeats until stop(); the result counts steps and iterations', async () => {
    const w = world();
    const t0 = w.clock.now();
    const run = runScenario(w, (s) => s.wait('1s').log('tick'), {
      loop: true,
      onStep: (e) => {
        if (e.iteration === 3 && e.index === 0) run.stop();
      },
    });
    expect(run.running).toBe(true);
    const r = await run.done;
    expect(r).toMatchObject({ steps: 6, iterations: 3, stopped: true });
    expect(w.clock.now() - t0).toBe(3000);
    expect(run.running).toBe(false);
  });

  it('a loop that passes no time is rejected up front (from the steps, not the clock); settle counts as time', async () => {
    const w = world();
    // Synchronous and deterministic: no iteration runs, whatever the clock resolution.
    expect(() => runScenario(w, [{ log: 'spin' }], { loop: true })).toThrow(RangeError);
    expect(() => runScenario(w, [{ log: 'spin' }, { wait: 0 }], { loop: true })).toThrow(/must pass time/);
    expect(() => runScenario(w, [], { loop: true })).toThrow(/must pass time/);
    // A `do` step may pass time itself: allowed, but an iteration that passed none still fails.
    await expect(runScenario(w, (s) => s.do(() => {}), { loop: true }).done).rejects.toThrow(/must pass time/);
    const run = runScenario(w, [{ log: 'x' }], { loop: true, settle: '1s', onStep: (e) => e.iteration === 2 && run.stop() });
    expect(await run.done).toMatchObject({ iterations: 2, steps: 2, stopped: true });
  });

  it('an aborted signal stops the run (before or during)', async () => {
    const w = world();
    const ac = new AbortController();
    ac.abort();
    expect(await runScenario(w, [{ wait: '1s' }], { signal: ac.signal }).done).toMatchObject({ steps: 0, stopped: true });
    const ac2 = new AbortController();
    const run = runScenario(
      w,
      (s) =>
        s
          .wait('1s')
          .do(() => ac2.abort())
          .wait('1s'),
      { signal: ac2.signal },
    );
    expect(await run.done).toMatchObject({ steps: 2, stopped: true });
    expect(run.index).toBe(2);
  });

  it('settle passes time after the last step', async () => {
    const w = world();
    const t0 = w.clock.now();
    const r = await runScenario(w, [{ wait: '1s' }], { settle: '2.5s' }).done;
    expect(r.endedAt - t0).toBe(3500);
  });
});

describe('real clock', () => {
  it("drive defaults to 'sleep': waits take real time and packets land", async () => {
    const w = world({ clock: 'real', hopLatency: '5ms' });
    const { bob } = pair(w);
    const t0 = w.clock.now();
    await w.play((s) => s.channelPost({ from: 'alice', channel: 'Public', text: 'real' }).wait('40ms'));
    expect(w.clock.now() - t0).toBeGreaterThanOrEqual(35);
    expect(bob.channelMessages.map((m) => m.message)).toEqual(['real']);
  });

  it('stop() and world.stop() end a sleeping run promptly', async () => {
    const w = world({ clock: 'real' });
    const run = runScenario(w, [{ wait: '10s' }, { log: 'never' }]);
    setTimeout(() => run.stop(), 10);
    const t0 = Date.now();
    expect(await run.done).toMatchObject({ steps: 0, stopped: true });
    expect(Date.now() - t0).toBeLessThan(2000);

    const run2 = runScenario(w, [{ wait: '10s' }]);
    setTimeout(() => void w.stop(), 10);
    expect(await run2.done).toMatchObject({ stopped: true });
  });
});

describe('vitest clock', () => {
  it("drive defaults to 'advance' through the vitest advancer (fake timers)", async () => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') });
    const w = world({ clock: 'vitest', clockOptions: { advance: (ms) => vi.advanceTimersByTimeAsync(ms) } });
    const { bob } = pair(w);
    const t0 = Date.now();
    const r = await w.play((s) => s.channelPost({ from: 'alice', channel: 'Public', text: 'faked' }).wait('2s'));
    expect(Date.now() - t0).toBe(2000);
    expect(r.endedAt - r.startedAt).toBe(2000);
    expect(bob.channelMessages.map((m) => m.message)).toEqual(['faked']);
  });
});

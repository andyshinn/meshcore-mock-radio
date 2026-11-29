/**
 * The typed builder (docs/M3-CONTRACTS.md §4.2): handles become ids, optional fields are omitted, serialisable
 * steps equal the file form, function overrides / `do` become FnSteps.
 */
import { describe, expect, it } from 'vitest';
import { buildScenario, compileScenario, createScenarioBuilder, validateScenario } from '../../src/scenario/index.js';
import type { FnStep, ScenarioStep } from '../../src/scenario/types.js';
import { createWorld } from '../../src/world/createWorld.js';

describe('createScenarioBuilder', () => {
  it('records every step kind as its file form, handles converted to ids', () => {
    const world = createWorld();
    const radio = world.radio({ name: 'Base' });
    const alice = world.companion({ name: 'Alice' });
    const rpt = world.repeater({ name: 'Hilltop' });
    const s = createScenarioBuilder()
      .channelPost({ from: alice, channel: 'Public', text: 'hi', sentAt: '-90s' })
      .dm({ from: alice, to: radio, text: 'psst', route: 'flood' })
      .dm({ from: 'alice', text: 'default target' })
      .advert({ from: rpt, flood: false })
      .wait('5s')
      .offline(alice)
      .offline(alice, { for: '10s' })
      .online(alice)
      .link(alice, radio)
      .link(alice, radio, { snr: 3, latency: '1s' })
      .unlink(alice, radio)
      .reboot(rpt)
      .reboot(rpt, { delay: '2s' })
      .cli(rpt, 'ver', 'v9')
      .cli(rpt, 'neighbors', null)
      .cli(rpt, 'get bootloader.ver', { reply: '> 0.9.1', delay: '45s' })
      .cli(rpt, 'clock', { reply: null })
      .log('done');
    const expected: ScenarioStep[] = [
      { channelPost: { from: 'alice', channel: 'Public', text: 'hi', sentAt: '-90s' } },
      { dm: { from: 'alice', to: 'radio', text: 'psst', route: 'flood' } },
      { dm: { from: 'alice', text: 'default target' } },
      { advert: { from: 'hilltop', flood: false } },
      { wait: '5s' },
      { offline: 'alice' },
      { offline: { node: 'alice', for: '10s' } },
      { online: 'alice' },
      { link: ['alice', 'radio'] },
      { link: ['alice', 'radio', { snr: 3, latency: '1s' }] },
      { unlink: ['alice', 'radio'] },
      { reboot: 'hilltop' },
      { reboot: { node: 'hilltop', delay: '2s' } },
      { cli: { node: 'hilltop', command: 'ver', reply: 'v9' } },
      { cli: { node: 'hilltop', command: 'neighbors', reply: null } },
      { cli: { node: 'hilltop', command: 'get bootloader.ver', reply: '> 0.9.1', delay: '45s' } },
      { cli: { node: 'hilltop', command: 'clock', reply: null } },
      { log: 'done' },
    ];
    expect(s.steps).toEqual(expected);
    // Serialisable: a JSON round trip is a valid file for the same nodes.
    const file = {
      nodes: [
        { id: 'alice', type: 'companion' },
        { id: 'hilltop', type: 'repeater' },
      ],
      steps: JSON.parse(JSON.stringify(s.steps)),
    };
    expect(validateScenario(file)).toEqual([]);
  });

  it('omits undefined optionals and exposes a copy of the step list', () => {
    const b = createScenarioBuilder().dm({ from: 'a', text: 'x', sentAt: undefined, to: undefined });
    expect(b.steps).toEqual([{ dm: { from: 'a', text: 'x' } }]);
    expect(Object.keys((b.steps[0] as { dm: object }).dm)).toEqual(['from', 'text']);
    (b.steps as unknown[]).length = 0;
    expect(b.steps).toHaveLength(1);
  });

  it('function CLI overrides and do() become FnSteps', async () => {
    const fn = () => 'dynamic';
    const work: string[] = [];
    const steps = buildScenario((s) => s.cli('hill', 'ver', fn).do(() => void work.push('ran')));
    expect(steps).toHaveLength(2);
    expect(typeof (steps[0] as FnStep).do).toBe('function');
    const world = createWorld();
    const rpt = world.repeater({ id: 'hill' });
    await (steps[0] as FnStep).do(world);
    expect(rpt.cliHandlers.get('ver')).toBe(fn);
    await (steps[1] as FnStep).do(world);
    expect(work).toEqual(['ran']);
    world.companion({ id: 'c' });
    expect(() => buildScenario((s) => s.cli('c', 'ver', fn)).map((st) => (st as FnStep).do(world))).toThrow(
      /not a repeater/,
    );
  });

  it('buildScenario ignores the script return value; compileScenario accepts every input form', () => {
    const script = (s: ReturnType<typeof createScenarioBuilder>) => {
      s.wait(1);
      return 42;
    };
    expect(buildScenario(script)).toEqual([{ wait: 1 }]);
    const builder = createScenarioBuilder().wait(2);
    expect(compileScenario(script)).toEqual([{ wait: 1 }]);
    expect(compileScenario(builder)).toEqual([{ wait: 2 }]);
    expect(compileScenario({ steps: [{ wait: 3 }] })).toEqual([{ wait: 3 }]);
    expect(compileScenario({ name: 'no steps' })).toEqual([]);
    expect(compileScenario([{ wait: 4 }])).toEqual([{ wait: 4 }]);
  });
});

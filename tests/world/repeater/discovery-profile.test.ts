/**
 * NODE_DISCOVER_REQ and hidden repeaters per profile: fw-1.18 skips the reply when both advert intervals are 0
 * (fw: simple_repeater-MyMesh.cpp:793 `!isHiddenNode()`); repeater-v1.17.1 had no such check (upstream
 * repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:791-793), modelled by `RepeaterProfile.discoverWhenHidden`.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { createWorld } from '../../../src/world/createWorld.js';
import type { World } from '../../../src/world/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.stop();
  world = undefined;
});

function run(profile: string, hidden: boolean) {
  world = createWorld({ seed: 3, profile });
  const a = world.repeater({ name: 'A' });
  const b = world.repeater({ name: 'B', prefs: hidden ? { advertInterval: 0, floodAdvertInterval: 0 } : {} });
  world.link(a, b, { snr: 6, rssi: -90 });
  return { world, a, b };
}

describe.each([
  ['fw-1.18', false],
  ['fw-1.17', true],
] as const)('%s', (profile, answersHidden) => {
  it(`a visible repeater answers discover.neighbors; a hidden one ${answersHidden ? 'too' : 'does not'}`, async () => {
    for (const hidden of [false, true]) {
      const { world: w, a, b } = run(profile, hidden);
      expect(a.cli('discover.neighbors')).toBeDefined();
      await w.advance('2s');
      const answered = w.onAir.some((o) => o.from === b.id && o.payloadType === 'CONTROL');
      expect(answered, `hidden=${hidden}`).toBe(!hidden || answersHidden);
      // the answer lands in A's neighbour table (fw: :817-843)
      expect(a.cli('neighbors') !== '-none-', `hidden=${hidden}`).toBe(!hidden || answersHidden);
      await w.stop();
    }
  });
});

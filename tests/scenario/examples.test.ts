/**
 * examples/scenarios/*.yaml load, validate and run to completion on the virtual clock, and a scenario run is a
 * pure function of (file, seed): same seed → same on-air bytes.
 */
import { readdirSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import { createWorldFromScenario, loadScenario } from '../../src/scenario/index.js';
import type { ScenarioWorld } from '../../src/scenario/types.js';
import { toHex } from '../../src/util/bytes.js';

const EXAMPLES = new URL('../../examples/scenarios/', import.meta.url);
const files = readdirSync(EXAMPLES).filter((f) => /\.ya?ml$/.test(f));

const worlds: ScenarioWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.world.stop();
});

async function run(name: string, seed?: number): Promise<ScenarioWorld> {
  const file = await loadScenario(new URL(name, EXAMPLES));
  const sw = createWorldFromScenario(file, seed === undefined ? {} : { seed });
  worlds.push(sw);
  const r = await sw.play({ settle: '5s' });
  expect(r).toMatchObject({ steps: file.steps?.length ?? 0, iterations: 1, stopped: false });
  return sw;
}

const onAirHex = (sw: ScenarioWorld) => sw.world.onAir.map((e) => `${e.at}:${e.from}:${toHex(e.raw)}`);

describe('example scenarios', () => {
  it.each(files)('%s loads, validates and runs to completion on the virtual clock', async (f) => {
    const sw = await run(f);
    expect(sw.world.clock.kind).toBe('virtual');
    expect(sw.world.onAir.length).toBeGreaterThan(0);
    expect(sw.world.warnings).toEqual([]);
  });

  it('busy-channel (DESIGN §9): posts are relayed by Hilltop and the radio answers the DM', async () => {
    const sw = await run('busy-channel.yaml');
    const t0 = sw.world.onAir[0]?.at ?? 0;
    expect(sw.world.onAir.slice(0, 6).map((e) => [e.at - t0, e.from, e.payloadType])).toEqual([
      [0, 'alice', 'GRP_TXT'],
      [300, 'hill', 'GRP_TXT'],
      [5000, 'alice', 'GRP_TXT'],
      [5300, 'hill', 'GRP_TXT'],
      [7000, 'alice', 'TXT_MSG'],
      [7300, 'hill', 'TXT_MSG'],
    ]);
    // The DM reached the radio (it knows alice): it returns the path with the ACK.
    expect(sw.world.onAir.some((e) => e.from === 'radio' && e.payloadType === 'PATH')).toBe(true);
  });

  it('sensor: the sensor and the companion advertise; the radio ACKs the DM', async () => {
    const sw = await run('sensor.yaml');
    expect(sw.nodes.temp?.kind).toBe('sensor');
    expect(sw.world.onAir.filter((e) => e.payloadType === 'ADVERT').map((e) => e.from)).toEqual(['temp', 'bob']);
    expect(sw.world.onAir.some((e) => e.from === 'radio' && e.payloadType === 'PATH')).toBe(true);
  });

  it('determinism: same scenario + seed → same on-air bytes; another seed differs', async () => {
    for (const f of files) {
      const a = onAirHex(await run(f));
      const b = onAirHex(await run(f));
      expect(b, f).toEqual(a);
      const c = onAirHex(await run(f, 1234));
      expect(c, f).not.toEqual(a);
    }
  });
});

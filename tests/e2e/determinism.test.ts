/**
 * Determinism (docs/M2-CONTRACTS.md §2.2): same seed + same script ⇒ byte-identical `radio.frames` and `world.onAir`.
 * Every random draw (identities, link jitter/drop, ACK random byte, path-return blob) comes from a labelled fork of
 * the world PRNG, and every delay from the world clock.
 */
import { describe, expect, it } from 'vitest';
import { runScenario, transcript } from './scenario.js';

describe('determinism', () => {
  it('same seed → identical frame log and on-air bytes (snapshot)', async () => {
    const a = await runScenario(7);
    const b = await runScenario(7);
    const ta = transcript(a);
    expect(transcript(b)).toEqual(ta);
    // the scenario actually exercised the mesh (guards against a vacuous snapshot)
    expect(ta.onAir.length).toBeGreaterThan(30);
    expect(new Set(a.world.onAir.map((o) => o.payloadType))).toEqual(
      new Set(['ADVERT', 'TXT_MSG', 'PATH', 'ACK', 'GRP_TXT']),
    );
    expect(a.received.filter((f) => f.type === 'SEND_CONFIRMED').length).toBeGreaterThan(0);
    expect(a.world.warnings).toEqual([]);
    expect(ta).toMatchSnapshot();
    await a.world.stop();
    await b.world.stop();
  });

  it('a different seed changes identities and timing', async () => {
    const a = await runScenario(7);
    const c = await runScenario(8);
    expect(c.radio.publicKey).not.toEqual(a.radio.publicKey);
    expect(transcript(c).onAir).not.toEqual(transcript(a).onAir);
    await a.world.stop();
    await c.world.stop();
  });
});

/**
 * The README's "without a test runner" snippet, inside a test (tests/integrations/readme.test.ts keeps the two in
 * sync). In your project, import from `@andyshinn/meshcore-mock-radio`.
 */
import { expect, test, vi } from 'vitest';
import { createWorld } from '../../src/index.js';

test('the README world snippet runs', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  // README:start
  const world = createWorld({ seed: 42 }); // virtual clock: time moves only when you move it
  const radio = world.radio({ name: 'Base', channels: [{ name: 'Public' }] });
  const alice = world.companion({ name: 'Alice' });
  const hill = world.repeater({ name: 'Hilltop', password: 'hunter2' });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  world.link(hill, alice, { snr: 4, rssi: -101 });
  radio.knows(alice, hill); // as if their adverts had been heard

  const transport = radio.connectInProcess(); // { send, onData, onStateChange, getState }: hand it to your client

  await world.play((s) =>
    s.channelPost({ from: alice, channel: 'Public', text: 'hi' }).wait('5s').dm({ from: alice, text: 'psst' }).wait('2s'),
  );
  console.log(radio.frameLog.format()); // every companion frame, decoded
  console.log(radio.frameLog.ofType('LOG_RX_DATA').map((e) => e.frame.snr)); // typed by frame name, no casts
  console.log(world.onAir.map((p) => `${p.from} ${p.payloadType} hops=${p.hops} relays=${p.relays}`)); // every packet on air
  console.log(world.delivered.map((d) => `${d.entry.from} → ${d.to} ${d.entry.payloadType} snr=${d.snr}`)); // every copy heard
  await world.stop();
  // README:end

  expect(log).toHaveBeenCalledTimes(4);
  log.mockRestore();
  expect(transport.getState()).not.toBe('connected');
  expect(world.onAir.some((p) => p.from === 'hilltop' && p.payloadType === 'GRP_TXT')).toBe(true);
  expect(world.delivered.some((d) => d.to === 'radio' && d.entry.payloadType === 'GRP_TXT')).toBe(true);
  expect(radio.frames.some((f) => f.type === 'MSG_WAITING')).toBe(true);
});

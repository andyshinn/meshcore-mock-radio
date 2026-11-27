/**
 * Vitest fixtures + a real meshcore-ts `MeshCoreSession` over the in-process transport.
 *
 * In your project, import from the package instead:
 *   import { createMockRadioTest, expect } from '@andyshinn/meshcore-mock-radio/vitest';
 *
 * `clock: 'vitest'` puts the mock on Vitest's fake timers, so meshcore-ts's own timers (handshake write gaps,
 * the drain back-off, request timeouts) and the mock's timers (hop latency, ACK delays) share one timeline:
 * advancing fake time moves both.
 */
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';
import { toHex } from '../../src/util/bytes.js';

const test = createMockRadioTest({
  seed: 42,
  clock: 'vitest',
  fakeTimers: { now: Date.UTC(2026, 0, 1), toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] },
});

/** Advance fake time in 10 ms steps until `cond()` holds (or give up after `maxMs`). */
async function until(cond: () => boolean, maxMs = 30_000): Promise<void> {
  for (let t = 0; t <= maxMs && !cond(); t += 10) await vi.advanceTimersByTimeAsync(10);
  if (!cond()) throw new Error(`condition not met within ${maxMs} ms of fake time`);
}

test('handshake, inbound DM and outbound DM', async ({ world, radio, transport }) => {
  // The mesh: radio (Base) —— Hilltop (repeater) —— Alice (companion).
  const hill = world.repeater({ name: 'Hilltop' });
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  world.link(hill, alice, { snr: 4, rssi: -101 });
  radio.knows(alice, hill); // as if their adverts had been heard

  // Handshake: DEVICE_QUERY → APP_START → GET_CONTACTS → channels → drain.
  const session = new MeshCoreSession({ transport });
  session.start();
  await until(() => session.getSyncProgress().phase === 'done');
  expect(radio).toHaveReceivedCommand('DEVICE_QUERY', { appTargetVer: 4 });
  expect(radio).toHaveReceivedCommand('APP_START', { appName: 'meshcore-ts' });
  expect(session.state.getContacts().map((c) => c.name)).toEqual(expect.arrayContaining(['Alice', 'Hilltop']));

  // Inbound: Alice DMs the radio; it floods through Hilltop, the radio pushes MSG_WAITING, meshcore-ts pulls it.
  const aliceKey = `c:${toHex(alice.publicKey)}`;
  alice.dm(radio, 'psst');
  await until(() => session.state.getMessagesForKey(aliceKey).length > 0);
  expect(radio).toHavePushed('MSG_WAITING');
  expect(session.state.getMessagesForKey(aliceKey)[0]).toMatchObject({ body: 'psst', state: 'received' });
  expect(radio).toHaveSentOnAir('PATH'); // the ACK rides back on a PATH return

  // Outbound: meshcore-ts sends a DM; Alice receives it and ACKs; the radio pushes SEND_CONFIRMED.
  const states: string[] = [];
  session.events.on('messageState', (id, s) => states.push(`${id}:${s}`));
  await session.sendDmText(aliceKey, 'hello', 'm1');
  await until(() => states.includes('m1:ack'));
  expect(radio).toHaveReceivedCommand('SEND_TXT_MSG', { text: 'hello' });
  expect(radio).toHavePushed('SEND_CONFIRMED');
  expect(alice.messages.map((m) => m.text)).toEqual(['hello']);
  expect(hill).toHaveSentOnAir('TXT_MSG', { routeType: 'FLOOD' }); // the repeater relayed it

  session.stop();
  expect(world.warnings).toEqual([]);
});

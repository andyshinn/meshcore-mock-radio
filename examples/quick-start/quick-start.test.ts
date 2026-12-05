/**
 * The README quick start, verbatim apart from the import path (tests/integrations/readme.test.ts keeps the two in
 * sync). In your project, import from `@andyshinn/meshcore-mock-radio/vitest`.
 */
// README:start
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';

// Fixtures `world`, `radio`, `transport`, fresh for every test. `clock: 'vitest'` puts the mock on Vitest's fake
// timers, so advancing fake time moves your client and the simulated mesh together. Fake time starts at 2026-01-01
// UTC, like the virtual clock, so timestamps repeat from run to run; `world: { clockOptions: { startTime } }` moves it.
const test = createMockRadioTest({ clock: 'vitest' });

test('my client receives a DM', async ({ world, radio, transport }) => {
  // The mesh behind the radio: Alice, one hop away, already in the radio's contacts.
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, { snr: 8, rssi: -80 });
  radio.knows(alice);

  // Your client talks to the radio over an in-process transport (TCP and WebSocket work too).
  const session = new MeshCoreSession({ transport });
  session.start();
  // Your client's handshake runs on fake time: step it until the handshake is done (5 s at most).
  await world.advanceUntil(() => session.getSyncProgress().phase === 'done');

  // Script the world: Alice sends a DM, two seconds pass.
  await world.play((s) => s.dm({ from: alice, text: 'psst' }).wait('2s'));

  expect(alice).toHaveSentOnAir('TXT_MSG');
  expect(radio).toHaveHeard('TXT_MSG', { from: alice.id });
  expect(radio).toHavePushed('MSG_WAITING');
  expect(radio).toHaveReceivedCommand('SYNC_NEXT_MESSAGE');
  session.stop();
});
// README:end

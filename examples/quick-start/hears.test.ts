/**
 * The README's "Contacts: knows vs hears" snippet, inside a test (tests/integrations/readme.test.ts keeps the two in
 * sync). In your project, import from `@andyshinn/meshcore-mock-radio/vitest`.
 */
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';

const test = createMockRadioTest({ clock: 'vitest' });

test('the README hears snippet runs', async ({ world, radio, transport }) => {
  expect(transport.getState()).toBe('connected'); // your client, connected over the in-process transport
  // README:start
  const alice = world.companion({ name: 'Alice' });
  const bob = world.companion({ name: 'Bob' });
  const carol = world.companion({ name: 'Carol' });
  const hill = world.repeater({ name: 'Hilltop' });
  radio.knows(alice); // silent: the client finds Alice in GET_CONTACTS

  radio.hears(bob); // the radio's auto-add settings decide (default auto-add: stored, PUSH_ADVERT)
  expect(radio).toHavePushed('ADVERT', { publicKey: bob.publicKey });

  radio.hears(carol, { as: 'new-advert' }); // manual-add mode: PUSH_NEW_ADVERT with the full record, not stored
  expect(radio).toHavePushed('NEW_ADVERT', { name: 'Carol' });

  radio.hears(carol, { as: 'auto-add', via: [hill], snr: 4, rssi: -101, timestamp: '1s' }); // flooded via Hilltop
  radio.hears(alice, { timestamp: '10s' }); // a newer advert from a known contact: updated, PUSH_ADVERT
  // README:end

  expect(radio.state.contacts.map((c) => c.name)).toEqual(['Alice', 'Bob', 'Carol']);
  expect(radio.frames.filter((f) => f.kind === 'push').map((f) => f.type)).toEqual([
    'LOG_RX_DATA',
    'ADVERT',
    'LOG_RX_DATA',
    'NEW_ADVERT',
    'LOG_RX_DATA',
    'ADVERT',
    'LOG_RX_DATA',
    'ADVERT',
  ]);
});

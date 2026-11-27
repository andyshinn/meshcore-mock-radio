/**
 * @liamcottle/meshcore.js's own `TCPConnection` against the mock's TCP listener (companion serial framing).
 *
 * In your project, import from the package instead:
 *   import { createMockRadioTest, expect } from '@andyshinn/meshcore-mock-radio/vitest';
 *
 * meshcore.js uses real timers and sockets, so this world runs on the real clock with a short hop latency.
 */
import { type MeshCoreJsContactMessage, TCPConnection } from '@liamcottle/meshcore.js';
import { vi } from 'vitest';
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';

const test = createMockRadioTest({ clock: 'real', world: { hopLatency: 20 } });

test('meshcore.js over TCP: self info, contacts, inbound and outbound DM', async ({ world, radio }) => {
  const alice = world.companion({ name: 'Alice' });
  world.link(radio, alice, { snr: 8, rssi: -80 });
  radio.knows(alice);

  // Listen on an ephemeral port (127.0.0.1); the world fixture closes it with the world.
  const { tcp } = await radio.listen({ tcp: 0 });
  const conn = new TCPConnection('127.0.0.1', tcp?.port as number);
  const connected = new Promise<void>((resolve) => conn.once('connected', () => resolve()));
  await conn.connect();
  await connected; // meshcore.js sends DEVICE_QUERY on connect
  try {
    const self = await conn.getSelfInfo();
    expect(self.name).toBe('Base');
    const contacts = await conn.getContacts();
    expect(contacts.map((c) => c.advName)).toEqual(['Alice']);

    // Inbound DM: MSG_WAITING push → SYNC_NEXT_MESSAGE.
    alice.dm(radio, 'hi from alice');
    await vi.waitFor(() => expect(radio).toHavePushed('MSG_WAITING'));
    const next = await conn.syncNextMessage();
    const msg = next?.contactMessage as MeshCoreJsContactMessage | undefined;
    expect(msg?.text).toBe('hi from alice');

    // Outbound DM: SENT, then SEND_CONFIRMED once Alice's ACK is back.
    const sent = await conn.sendTextMessage(alice.publicKey, 'hello alice');
    await radio.waitForPush('SEND_CONFIRMED', { ackCode: sent.expectedAckCrc });
    expect(alice.messages.map((m) => m.text)).toEqual(['hello alice']);
    expect(radio).toHaveSentOnAir('TXT_MSG');
  } finally {
    conn.close();
  }
});

/**
 * Oracle: a REAL @andyshinn/meshcore-ts `MeshCoreSession` against `serve` on the real clock, over meshcore-ts' own
 * TCP transport and over our WebSocket client (meshcore-ts ships no WebSocket transport; `connectWsClient` is a
 * `Ports.Transport`, so the session runs over it unchanged). Both sessions are connected at once: the inbound DM's
 * MSG_WAITING push reaches both, each pulls with SYNC_NEXT_MESSAGE (first one wins the queued message).
 */
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { afterEach, describe, expect, it } from 'vitest';
import { type ServeHandle, serve } from '../../src/serve/index.js';
import { connectWsClient } from '../../src/transports/ws.js';
import { toHex } from '../../src/util/bytes.js';
import { fixture, waitFor } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function session(transport: ConstructorParameters<typeof MeshCoreSession>[0]['transport']): Promise<MeshCoreSession> {
  const s = new MeshCoreSession({ transport });
  cleanups.push(() => s.stop());
  s.start();
  await waitFor(() => s.getSyncProgress().phase === 'done', 15_000, 'session handshake');
  return s;
}

describe('oracle: meshcore-ts MeshCoreSession against serve (real clock)', () => {
  it('handshakes over TCP and WebSocket at once; both see the scenario radio; a DM arrives', async () => {
    const h: ServeHandle = await serve({ scenario: fixture('basic.yaml'), tcp: 0, ws: 0 });
    cleanups.push(() => h.close());

    const tcpT = Transports.createTcp({ host: '127.0.0.1', port: h.ports.tcp as number });
    await tcpT.connect();
    cleanups.push(() => tcpT.close());
    const wsT = await connectWsClient(h.urls.ws as string);
    cleanups.push(() => wsT.close());
    // Handshakes interleave on the radio (one command at a time across connections, like firmware's single loop).
    const [tcpSession, wsSession] = await Promise.all([session(tcpT), session(wsT)]);

    for (const s of [tcpSession, wsSession]) {
      expect(s.state.getOwner()).toMatchObject({ name: 'Base', publicKeyHex: toHex(h.radio.publicKey) });
      expect(s.state.getDeviceInfo()).toMatchObject({ firmwareVerCode: 14, firmwareVersion: 'v1.19.0' });
      expect(
        s.state
          .getContacts()
          .map((c) => c.name)
          .sort(),
      ).toEqual(['Alice', 'Hilltop']);
      expect(s.state.getChannels()).toEqual([expect.objectContaining({ name: 'Public', idx: 0 })]);
    }
    expect(h.radio.connections.map((c) => c.kind).sort()).toEqual(['tcp', 'ws']);

    const alice = h.nodes.alice as { publicKey: Uint8Array };
    const key = `c:${toHex(alice.publicKey)}`;
    expect(await h.exec('dm alice "over the wire"')).toMatch(/^ok: dm alice -> radio/);
    // two hops at 300 ms each, then the session's pull
    await waitFor(
      () => [tcpSession, wsSession].some((s) => s.state.getMessagesForKey(key).some((m) => m.body === 'over the wire')),
      10_000,
      'DM in a session',
    );
    const waiting = h.radio.frames.filter((f) => f.type === 'MSG_WAITING');
    expect(waiting[0]?.conns.slice().sort()).toEqual(h.radio.connections.map((c) => c.id).sort());
    expect(h.world.warnings).toEqual([]);
  }, 30_000);
});

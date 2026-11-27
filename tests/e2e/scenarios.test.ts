/**
 * Every examples/scenarios/*.yaml served (`serve`, virtual clock) over TCP and WebSocket at once, each with a REAL
 * @andyshinn/meshcore-ts `MeshCoreSession` (meshcore-ts' own TCP transport; our `connectWsClient` for WS — meshcore-ts
 * ships no WebSocket transport). Both sessions handshake, see the scenario's radio, contacts and channels, and the
 * scenario's steps run to completion. repeater-admin.yaml is then administered from the two sessions.
 *
 * The world runs on the virtual clock: serve's scenario steps advance it instantly, and the test advances it while
 * waiting for a mesh reply. meshcore-ts' own timers are real.
 */
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { describe, expect, it, onTestFinished } from 'vitest';
import { type ServeHandle, serve } from '../../src/serve/index.js';
import { connectWsClient } from '../../src/transports/ws.js';
import { toHex } from '../../src/util/bytes.js';

const EXAMPLES = new URL('../../examples/scenarios/', import.meta.url);
const files = readdirSync(EXAMPLES).filter((f) => /\.ya?ml$/.test(f));

/** Per-test cleanup stack (the tests run concurrently: the handshakes are mostly meshcore-ts' real write gaps). */
function cleanupStack(): (fn: () => unknown) => void {
  const fns: (() => unknown)[] = [];
  onTestFinished(async () => {
    for (const c of fns.splice(0).reverse()) await c();
  });
  return (fn) => {
    fns.push(fn);
  };
}

/** Poll once per event-loop turn; optionally advance the (virtual) world clock between polls. */
async function waitFor(cond: () => boolean, what: string, h?: ServeHandle, timeoutMs = 15_000): Promise<void> {
  const start = performance.now();
  while (!cond()) {
    if (performance.now() - start > timeoutMs) throw new Error(`waitFor: ${what} not met within ${timeoutMs} ms`);
    await new Promise((r) => setImmediate(r));
    if (h) await h.world.advance(50);
  }
}

/** Settle a client promise while advancing the virtual world clock (mesh replies need world time to pass). */
async function settle<T>(h: ServeHandle, p: Promise<T>, what: string): Promise<T> {
  let done: { v?: T; e?: unknown } | undefined;
  p.then(
    (v) => {
      done = { v };
    },
    (e: unknown) => {
      done = { e };
    },
  );
  await waitFor(() => done !== undefined, what, h);
  if (done && 'e' in done) throw done.e;
  return done?.v as T;
}

type Transport = ConstructorParameters<typeof MeshCoreSession>[0]['transport'];

interface Sessions {
  tcp: MeshCoreSession;
  ws: MeshCoreSession;
  /** Stop the TCP session and close its socket. */
  closeTcp(): Promise<void>;
}

async function sessions(h: ServeHandle, cleanup: (fn: () => unknown) => void): Promise<Sessions> {
  const tcp = Transports.createTcp({ host: '127.0.0.1', port: h.ports.tcp as number });
  await tcp.connect();
  cleanup(() => tcp.close());
  const ws = await connectWsClient(h.urls.ws as string);
  cleanup(() => ws.close());
  const start = async (t: Transport) => {
    const s = new MeshCoreSession({ transport: t });
    cleanup(() => s.stop());
    s.start();
    await waitFor(() => s.getSyncProgress().phase === 'done', 'session handshake');
    return s;
  };
  const [tcpS, wsS] = await Promise.all([start(tcp), start(ws)]);
  return {
    tcp: tcpS,
    ws: wsS,
    closeTcp: async () => {
      tcpS.stop();
      await tcp.close();
      await waitFor(() => h.radio.connections.length === 1, 'tcp disconnect');
    },
  };
}

describe.concurrent('example scenarios served to meshcore-ts over TCP + WebSocket', () => {
  it.each(files)(
    '%s: both sessions handshake and see the radio; the steps run to completion',
    async (f) => {
      const cleanup = cleanupStack();
      const lines: string[] = [];
      const h = await serve({
        scenario: fileURLToPath(new URL(f, EXAMPLES)),
        tcp: 0,
        ws: 0,
        clock: 'virtual',
        out: (l) => lines.push(l),
      });
      cleanup(() => h.close());
      const result = await h.run.done;
      expect(result.stopped).toBe(false);

      const { tcp: tcpS, ws: wsS } = await sessions(h, cleanup);
      const contacts = h.radio.state.contacts.map((c) => c.name).sort();
      for (const s of [tcpS, wsS]) {
        expect(s.state.getOwner()).toMatchObject({ name: h.radio.name, publicKeyHex: toHex(h.radio.publicKey) });
        // the file's profile (busy-channel.yaml runs fw-1.17)
        expect(s.state.getDeviceInfo()).toMatchObject({
          firmwareVerCode: h.world.profile.fwVerCode,
          firmwareVersion: h.world.profile.fwVersion,
        });
        expect(
          s.state
            .getContacts()
            .map((c) => c.name)
            .sort(),
        ).toEqual(contacts);
        expect(s.state.getChannels().map((c) => c.name)).toEqual(
          h.radio.state.channels.filter((c) => c?.name).map((c) => c?.name),
        );
      }
      expect(h.radio.connections.map((c) => c.kind).sort()).toEqual(['tcp', 'ws']);
      expect(lines.some((l) => l.startsWith('client connected') || l.includes('connected'))).toBe(true);
      expect(h.world.warnings).toEqual([]);
    },
    30_000,
  );

  it('repeater-admin.yaml: admin login over TCP, CLI (file override) and status over WebSocket', async () => {
    const cleanup = cleanupStack();
    const h = await serve({
      scenario: fileURLToPath(new URL('repeater-admin.yaml', EXAMPLES)),
      tcp: 0,
      ws: 0,
      clock: 'virtual',
      out: () => {},
    });
    cleanup(() => h.close());
    await h.run.done;
    const { tcp: tcpS, ws: wsS, closeTcp } = await sessions(h, cleanup);
    const hill = h.nodes.hill as { publicKey: Uint8Array };
    const key = `c:${toHex(hill.publicKey)}`;

    // the radio is a seeded ACL admin, so a blank password keeps the admin role (simple_repeater-MyMesh.cpp:96-120)
    const login = await settle(h, tcpS.repeaterLogin(key, ''), 'login');
    expect(login).toMatchObject({ isAdmin: true, aclPermissions: 3, firmwareVerLevel: 2 });

    const regions = await settle(h, tcpS.repeaterRequestRegions(key), 'regions');
    expect(regions).toBe('*,us-west,sea');

    // A CLI reply is a queued message: MSG_WAITING goes to every client and the first SYNC_NEXT_MESSAGE takes it, so
    // only one session may wait for CLI replies. Drop the TCP one.
    await closeTcp();
    const cli = await settle(h, wsS.repeaterSendCli(key, 'get bootloader.ver'), 'cli');
    expect(cli).toBe('> 0.9.1'); // the file's `cli:` override
    expect(await settle(h, wsS.repeaterSendCli(key, 'get owner.info'), 'cli')).toBe('> Ops|ops@example.com');

    const statuses: { fields: { name: string; value: number | string }[] }[] = [];
    wsS.events.on('repeaterStatus', (s) => statuses.push(s));
    await settle(h, wsS.sendStatusReq(key), 'status sent');
    await waitFor(() => statuses.length > 0, 'status', h);
    expect(statuses[0]?.fields.find((f) => f.name === 'Battery')?.value).toBe(4.02);
    expect(h.world.warnings).toEqual([]);
  }, 30_000);
});

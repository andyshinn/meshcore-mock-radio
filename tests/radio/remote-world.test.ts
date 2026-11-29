/**
 * Radio Tier-2 remote flows end to end over a small World: MockRadio ⇄ a hand-rolled responder (`Server`, built from
 * src/mesh builders, answering like simple_repeater-MyMesh.cpp's login / request handlers) and a relay MockRadio
 * (client repeat on) for TRACE. Frames are decoded with src/codec.
 *
 * Firmware: companion_radio-MyMesh.cpp:690-808 (onContactResponse / onContactPathRecv), :1577-1752 (commands),
 * :855-881 (TRACE_DATA); helpers-BaseChatMesh.cpp:262-289 (remote CLI), :311-338, :603-715.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type Command, decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { CONTACT_FLAG, ERR_CODE } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, REQ_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { createDatagram, createPathReturn } from '../../src/mesh/index.js';
import type { InboundPacket, PeerMatch } from '../../src/mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../src/packet/packet.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import { BaseNode } from '../../src/world/node.js';
import type { NodeOptions, WorldPort } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';

const u32 = (b: Uint8Array, o = 0) =>
  ((b[o] as number) | ((b[o + 1] as number) << 8) | ((b[o + 2] as number) << 16) | ((b[o + 3] as number) << 24)) >>> 0;

interface Heard {
  kind: 'anon' | 'req';
  route: 'flood' | 'direct';
  data: Uint8Array;
}

/**
 * A remote server that knows one peer (the radio) and answers ANON_REQ logins and REQs after 300 ms, by PATH return
 * for flooded requests and by RESPONSE datagram otherwise (fw: simple_repeater-MyMesh.cpp:571-621, :672-701).
 */
class Server extends BaseNode {
  readonly heard: Heard[] = [];
  peerKey: Uint8Array | undefined;
  outPath: { len: number; path: Uint8Array } | undefined;
  keepAlive = 4;

  constructor(world: WorldPort, opts: NodeOptions = {}) {
    super(world, 'repeater', opts, { name: (_i, id) => id });
  }

  protected advertType(): number {
    return ADV_TYPE.REPEATER;
  }

  protected override searchPeersByHash(hash: number): readonly PeerMatch[] {
    const k = this.peerKey;
    if (!k || k[0] !== hash) return [];
    return [{ publicKey: k, secret: this.sharedSecretWith(k), ref: k }];
  }

  private reply(inbound: InboundPacket, peer: Uint8Array, secret: Uint8Array, body: Uint8Array): void {
    const p = inbound.packet;
    if (isRouteFlood(p.routeType)) {
      const rp = createPathReturn(
        this.identity,
        peer,
        secret,
        p.path,
        packetPathLen(p),
        PAYLOAD_TYPE.RESPONSE,
        body,
        this.prng,
      );
      if (rp) this.mesh.sendFlood(rp, { delayMs: 300 });
    } else {
      const d = createDatagram(PAYLOAD_TYPE.RESPONSE, this.identity, peer, secret, body);
      if (!d) return;
      if (this.outPath) this.mesh.sendDirect(d, this.outPath.path, this.outPath.len, { delayMs: 300 });
      else this.mesh.sendFlood(d, { delayMs: 300 });
    }
  }

  protected override onAnonDataRecv(inbound: InboundPacket, secret: Uint8Array, sender: Uint8Array, data: Uint8Array): void {
    const route = isRouteFlood(inbound.packet.routeType) ? 'flood' : 'direct';
    this.heard.push({ kind: 'anon', route, data: data.slice() });
    this.peerKey ??= sender.slice();
    if ((data[4] ?? 0) === 0x03) {
      // typed anon request (BASIC clock): tag, RTC, features
      this.reply(inbound, sender, secret, new ByteWriter(9).u32(u32(data)).u32(this.rtc.now()).u8(0).finish());
      return;
    }
    const body = new ByteWriter(13)
      .u32(this.rtc.nowUnique()) // server timestamp ("tag")
      .u8(0) // RESP_SERVER_LOGIN_OK
      .u8(this.keepAlive) // keep-alive / 16 s
      .u8(1) // is admin
      .u8(3) // ACL permissions (admin)
      .bytes(Uint8Array.of(1, 2, 3, 4))
      .u8(2) // FIRMWARE_VER_LEVEL
      .finish();
    this.reply(inbound, sender, secret, body);
  }

  protected override onPeerDataRecv(inbound: InboundPacket, type: number, peer: PeerMatch, data: Uint8Array): void {
    if (type !== PAYLOAD_TYPE.REQ) return;
    const route = isRouteFlood(inbound.packet.routeType) ? 'flood' : 'direct';
    this.heard.push({ kind: 'req', route, data: data.slice() });
    const tag = u32(data);
    const reqType = data[4];
    let body: Uint8Array;
    if (reqType === REQ_TYPE.GET_STATUS) body = new ByteWriter(8).u32(tag).u32(0x01020304).finish();
    else if (reqType === REQ_TYPE.GET_TELEMETRY_DATA)
      body = new ByteWriter(8)
        .u32(tag)
        .bytes(Uint8Array.of(1, 116, 1, 0x9a))
        .finish();
    else body = new ByteWriter(6).u32(tag).u16(0xbeef).finish();
    this.reply(inbound, peer.publicKey, peer.secret, body);
  }

  protected override onPeerPathRecv(): boolean {
    return false;
  }
}

interface Rig {
  world: World;
  radio: MockRadio;
  server: Server;
  frames: Frame[];
  send(cmd: Command): Promise<Frame[]>;
  advance(ms: number): Promise<void>;
  pushes(type: string): Frame[];
}

let current: World | undefined;
afterEach(async () => {
  await current?.stop();
  current = undefined;
});

function rig(opts: { knows?: boolean; profile?: 'fw-1.17' | 'fw-1.18' } = {}): Rig {
  const world = createWorld({ seed: 21, profile: opts.profile ?? 'fw-1.18' });
  current = world;
  const radio = world.radio({ name: 'Base' });
  const server = new Server(world, { id: 'srv', name: 'Srv' });
  world.link(radio, server, { snr: 8, rssi: -70 });
  if (opts.knows !== false) {
    radio.knows(server);
    server.peerKey = radio.publicKey.slice();
  }
  const transport = radio.connectInProcess();
  const frames: Frame[] = [];
  transport.onData((b) =>
    frames.push(decodeFrame(b, { fwVerCode: world.profile.fwVerCode, appTargetVer: 0, maxFrameSize: 176 })),
  );
  return {
    world,
    radio,
    server,
    frames,
    async send(cmd) {
      const before = frames.length;
      await transport.send(encodeCommand(cmd, { fwVerCode: world.profile.fwVerCode, appTargetVer: 0, maxFrameSize: 176 }));
      return frames.slice(before);
    },
    advance: (ms) => world.clock.advance(ms),
    pushes: (type) => frames.filter((f) => f.type === type),
  };
}

describe('login over the air (fw: companion_radio-MyMesh.cpp:1577-1597, :690-723, :779-808)', () => {
  it('flood login → PATH return with the login RESPONSE: PATH_UPDATED, LOGIN_SUCCESS, connection; next request goes direct', async () => {
    const r = rig();
    const [sent] = await r.send({ type: 'SEND_LOGIN', publicKey: r.server.publicKey, password: 'hunter2' });
    expect(sent).toMatchObject({ type: 'SENT', isFlood: true, expectedAck: u32(r.server.publicKey) });
    await r.advance(2000);
    expect(r.server.heard[0]).toMatchObject({ kind: 'anon', route: 'flood' });
    expect(new TextDecoder().decode(r.server.heard[0]?.data.subarray(4, 11))).toBe('hunter2');
    const types = r.frames.map((f) => f.type).filter((t) => t !== 'LOG_RX_DATA');
    expect(types.slice(1)).toEqual(['PATH_UPDATED', 'LOGIN_SUCCESS']);
    expect(r.pushes('LOGIN_SUCCESS')[0]).toMatchObject({
      permissions: 1,
      pubKeyPrefix: r.server.publicKey.slice(0, 6),
      aclPermissions: 3,
      fwVerLevel: 2,
    });
    const contact = r.radio.state.findContact(r.server.publicKey);
    expect(contact?.outPathLen).toBe(0); // learned: zero hops (direct neighbour)
    expect(await r.send({ type: 'HAS_CONNECTION', publicKey: r.server.publicKey })).toEqual([{ type: 'OK' }]);

    // Status: direct now; STATUS_RESPONSE matched by key prefix (legacy), status bytes after the tag.
    const [s] = await r.send({ type: 'SEND_STATUS_REQ', publicKey: r.server.publicKey });
    expect(s).toMatchObject({ type: 'SENT', isFlood: false });
    await r.advance(2000);
    expect(r.server.heard[1]).toMatchObject({ kind: 'req', route: 'direct' });
    const status = r.pushes('STATUS_RESPONSE')[0] as Extract<Frame, { type: 'STATUS_RESPONSE' }>;
    expect(u32(status.status)).toBe(0x01020304);

    // Logout frees the connection.
    expect(await r.send({ type: 'LOGOUT', publicKey: r.server.publicKey })).toEqual([{ type: 'OK' }]);
    expect(await r.send({ type: 'HAS_CONNECTION', publicKey: r.server.publicKey })).toEqual([
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
    ]);
  });

  it('a newer request replaces the pending one: the login answer then arrives unmatched (BINARY_RESPONSE)', async () => {
    const r = rig();
    await r.send({ type: 'SEND_LOGIN', publicKey: r.server.publicKey, password: 'x' });
    const [b] = await r.send({ type: 'SEND_BINARY_REQ', publicKey: r.server.publicKey, data: Uint8Array.of(0x42) });
    await r.advance(2000);
    expect(r.pushes('LOGIN_SUCCESS')).toEqual([]);
    const bins = r.pushes('BINARY_RESPONSE') as Extract<Frame, { type: 'BINARY_RESPONSE' }>[];
    // the unmatched login reply (whole data) and the matched binary reply (tag, 0xbeef)
    expect(bins).toHaveLength(2);
    const matched = bins.find((x) => x.tag === (b as Extract<Frame, { type: 'SENT' }>).expectedAck);
    expect(matched?.data.subarray(0, 2)).toEqual(Uint8Array.of(0xef, 0xbe));
  });
});

describe('telemetry / binary / anon requests over the air', () => {
  it('telemetry REQ → TELEMETRY_RESPONSE (tag match) after SENT', async () => {
    const r = rig();
    const [sent] = await r.send({ type: 'SEND_TELEMETRY_REQ', publicKey: r.server.publicKey });
    expect(sent?.type).toBe('SENT');
    await r.advance(2000);
    const tel = r.pushes('TELEMETRY_RESPONSE')[0] as Extract<Frame, { type: 'TELEMETRY_RESPONSE' }>;
    expect(tel.pubKeyPrefix).toEqual(r.server.publicKey.slice(0, 6));
    // flood request → PATH return; the extra runs to the end of the decrypted block, so the LPP is followed by the
    // cipher padding (fw: :747-748 copies len - 4; Mesh.cpp:166-170 extra_len = remaining plaintext)
    expect(tel.lpp).toEqual(Uint8Array.of(1, 116, 1, 0x9a, ...new Uint8Array(6)));
  });

  it('anon request to an unknown key: zero-hop direct from a transient slot; the reply is matched by tag', async () => {
    const r = rig({ knows: false });
    const [sent] = await r.send({ type: 'SEND_ANON_REQ', publicKey: r.server.publicKey, data: Uint8Array.of(3) });
    expect(sent).toMatchObject({ type: 'SENT', isFlood: false });
    expect(r.radio.state.anonContacts[0]?.publicKey).toEqual(r.server.publicKey);
    expect(r.radio.state.anonContacts[1]?.publicKey).toEqual(new Uint8Array(32)); // the other reserved slots stay free
    expect(r.radio.state.contacts).toHaveLength(0);
    await r.advance(2000);
    expect(r.server.heard[0]).toMatchObject({ kind: 'anon', route: 'direct' });
    const bin = r.pushes('BINARY_RESPONSE')[0] as Extract<Frame, { type: 'BINARY_RESPONSE' }>;
    expect(bin.tag).toBe((sent as Extract<Frame, { type: 'SENT' }>).expectedAck);
  });

  it('path discovery: flooded telemetry REQ; the PATH answer becomes PATH_DISCOVERY_RESPONSE (no out-path change)', async () => {
    const r = rig();
    await r.send({ type: 'SEND_PATH_DISCOVERY_REQ', publicKey: r.server.publicKey });
    await r.advance(2000);
    expect(r.server.heard[0]).toMatchObject({ kind: 'req', route: 'flood' });
    expect(r.pushes('PATH_DISCOVERY_RESPONSE')[0]).toMatchObject({
      pubKeyPrefix: r.server.publicKey.slice(0, 6),
      outPathLen: 0,
      inPathLen: 0,
    });
    expect(r.pushes('PATH_UPDATED')).toEqual([]);
    expect(r.radio.state.findContact(r.server.publicKey)?.outPathLen).toBe(OUT_PATH_UNKNOWN);
  });
});

describe('TRACE (fw: companion_radio-MyMesh.cpp:1813-1838, :855-881)', () => {
  it('a trace through a relay comes back as TRACE_DATA with the relay SNR and the final SNR', async () => {
    const world = createWorld({ seed: 3 });
    current = world;
    const radio = world.radio({ name: 'Base' });
    const relay = world.radio({ id: 'relay', name: 'Relay', prefs: { clientRepeat: true } });
    const far = world.radio({ id: 'far', name: 'Far', prefs: { clientRepeat: true } });
    world.link(radio, relay, { snr: 7.5, rssi: -70 });
    world.link(relay, far, { snr: -2.25, rssi: -100 });
    const t = radio.connectInProcess();
    const frames: Frame[] = [];
    const codec = { fwVerCode: 14, appTargetVer: 0, maxFrameSize: 176 };
    t.onData((b) => frames.push(decodeFrame(b, codec)));
    const path = Uint8Array.of(relay.publicKey[0] as number, far.publicKey[0] as number, relay.publicKey[0] as number);
    await t.send(encodeCommand({ type: 'SEND_TRACE_PATH', tag: 0x1234, authCode: 0, flags: 0, path }, codec));
    expect(frames[0]).toMatchObject({ type: 'SENT', isFlood: false, expectedAck: 0x1234 });
    await world.clock.advance(3000);
    const trace = frames.find((f) => f.type === 'TRACE_DATA');
    expect(trace).toEqual({
      type: 'TRACE_DATA',
      flags: 0,
      tag: 0x1234,
      authCode: 0,
      pathHashes: path,
      pathSnrs: [7.5, -2.25, -2.25],
      finalSnr: 7.5,
    });
  });
});

describe('remote CLI (fw: helpers-BaseChatMesh.cpp:262-289, companion_radio-MyMesh.cpp:538-548)', () => {
  it('REMOTE_CLI contact: the radio runs the command and DMs a CLI_DATA reply; otherwise the command is queued', async () => {
    const world = createWorld({ seed: 9 });
    current = world;
    const radio = world.radio({ name: 'Base' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 5, rssi: -90 });
    radio.knows(alice);
    const contact = radio.state.findContact(alice.publicKey);
    if (!contact) throw new Error('no contact');
    contact.flags |= CONTACT_FLAG.REMOTE_CLI;
    const got: { text: string; txtType: number }[] = [];
    alice.on('message', (m: { text: string; txtType: number }) => got.push({ text: m.text, txtType: m.txtType }));
    alice.dm(radio, 'ver', { txtType: TXT_TYPE.CLI_COMMAND });
    await world.clock.advance(3000);
    expect(got).toEqual([
      { text: `${world.profile.fwVersion} (Build: ${world.profile.buildDate})`, txtType: TXT_TYPE.CLI_DATA },
    ]);
    expect(radio.state.offlineQueue).toHaveLength(0);

    contact.flags &= ~CONTACT_FLAG.REMOTE_CLI;
    alice.dm(radio, 'ver', { txtType: TXT_TYPE.CLI_COMMAND });
    await world.clock.advance(3000);
    expect(got).toHaveLength(1);
    expect(radio.state.offlineQueue).toHaveLength(1);
  });

  it('fw-1.17: an inbound CLI_COMMAND is ignored (no CLI_COMMAND text type)', async () => {
    const world = createWorld({ seed: 9, profile: 'fw-1.17' });
    current = world;
    const radio = world.radio({ name: 'Base' });
    const alice = world.companion({ name: 'Alice' });
    world.link(radio, alice, { snr: 5, rssi: -90 });
    radio.knows(alice);
    const contact = radio.state.findContact(alice.publicKey);
    if (contact) contact.flags |= CONTACT_FLAG.REMOTE_CLI;
    const got: unknown[] = [];
    alice.on('message', (m: unknown) => got.push(m));
    alice.dm(radio, 'ver', { txtType: TXT_TYPE.CLI_COMMAND });
    await world.clock.advance(3000);
    expect(got).toEqual([]);
    expect(radio.state.offlineQueue).toHaveLength(0);
  });
});

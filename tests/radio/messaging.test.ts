/**
 * Messaging: SEND_TXT_MSG / SEND_CHANNEL_TXT_MSG / SYNC_NEXT_MESSAGE handlers and the TXT_MSG / ACK / PATH
 * receivers (fw: companion_radio-MyMesh.cpp:1132-1197, 1415-1423, 417-479, 527-556, 779-808;
 * helpers-BaseChatMesh.cpp:43-58, 222-310, 341-390, 451-537).
 */
import { describe, expect, it } from 'vitest';
import { CONTACT_FLAG, ERR_CODE } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { textMessageAckHash } from '../../src/crypto/ack.js';
import { channelHash, groupDecrypt, PUBLIC_CHANNEL } from '../../src/crypto/channel.js';
import { macThenDecrypt } from '../../src/crypto/cipher.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import { sha256Truncated } from '../../src/crypto/hash.js';
import { createIdentity } from '../../src/crypto/identity.js';
import type { InboundPacket, ResolvedChannel } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { decodeDatagram } from '../../src/packet/payloads/datagram.js';
import { decodeMultipart } from '../../src/packet/payloads/multipart.js';
import { decodePathPlain, encodePathPlain } from '../../src/packet/plain/path.js';
import { decodeTxtMsgPlain, encodeTxtMsgPlain } from '../../src/packet/plain/txtMsg.js';
import { handlers } from '../../src/radio/handlers/messaging.js';
import { receivers } from '../../src/radio/receive/index.js';
import { calcFloodTimeoutMillis } from '../../src/radio/receive/shared.js';
import { RadioState } from '../../src/radio/state.js';
import type { ContactEntry } from '../../src/radio/types.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const prng = createPrng(3);
const alice = createIdentity(prng.fork('alice'));
const PUBLIC: ResolvedChannel = { name: 'Public', secret: PUBLIC_CHANNEL.secret, hash: channelHash(PUBLIC_CHANNEL.secret) };

const u32 = (b: Uint8Array) =>
  ((b[0] as number) | ((b[1] as number) << 8) | ((b[2] as number) << 16) | ((b[3] as number) << 24)) >>> 0;

function withAlice(h: TestHarness, init: Partial<ContactEntry> = {}): ContactEntry {
  const c = RadioState.newContact(alice.publicKey, { name: 'Alice', type: ADV_TYPE.CHAT, ...init });
  h.state.contacts.push(c);
  return c;
}

function inbound(
  o: { routeType?: Packet['routeType']; payloadType?: number; path?: Uint8Array; snr?: number } = {},
): InboundPacket {
  const packet: Packet = {
    routeType: o.routeType ?? ROUTE_TYPE.FLOOD,
    payloadType: o.payloadType ?? PAYLOAD_TYPE.TXT_MSG,
    payloadVersion: 0,
    pathHashSize: 1,
    path: o.path ?? new Uint8Array(0),
    payload: new Uint8Array(20),
  };
  let dnr = false;
  return {
    packet,
    raw: encodePacket(packet),
    rx: { snr: o.snr ?? -3.5, rssi: -101, from: 'x', at: 0 },
    markDoNotRetransmit: () => {
      dnr = true;
    },
    get doNotRetransmit() {
      return dnr;
    },
  };
}

/** Block-padded plaintext like Utils::MACThenDecrypt returns. */
function padded(b: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil(b.length / 16) * 16);
  out.set(b);
  return out;
}

function decryptFromRadio(h: TestHarness, packet: Packet): Uint8Array {
  const secret = sharedSecret(alice, h.identity.publicKey);
  const d = decodeDatagram(packet.payload);
  expect(d.destHash).toBe(alice.publicKey[0]);
  expect(d.srcHash).toBe(h.identity.publicKey[0]);
  const plain = macThenDecrypt(secret, d.macAndData);
  if (!plain) throw new Error('MAC failed');
  return plain;
}

function sendTxt(
  h: TestHarness,
  o: {
    text?: string;
    textBytes?: Uint8Array;
    attempt?: number;
    txtType?: number;
    timestamp?: number;
    prefix?: Uint8Array;
  } = {},
) {
  handlers.SEND_TXT_MSG?.(
    {
      type: 'SEND_TXT_MSG',
      txtType: o.txtType ?? TXT_TYPE.PLAIN,
      attempt: o.attempt ?? 0,
      timestamp: o.timestamp ?? 1_700_000_100,
      pubKeyPrefix: o.prefix ?? alice.publicKey.slice(0, 6),
      text: o.text ?? 'hello',
      ...(o.textBytes ? { textBytes: o.textBytes } : {}),
    },
    h.ctx,
  );
}

describe('SEND_TXT_MSG (fw: companion_radio-MyMesh.cpp:1132-1177)', () => {
  it('flood when no out-path: SENT {flood, expected ack, est timeout 500 + 16 × airtime}', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    withAlice(h);
    sendTxt(h, { text: 'hello', timestamp: 1000 });
    const ack = u32(textMessageAckHash(1000, 0, 'hello', h.identity.publicKey));
    expect(h.replies).toEqual([{ type: 'SENT', isFlood: true, expectedAck: ack, estTimeoutMs: 2100 }]);
    expect(h.transmits).toHaveLength(1);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood' });
    const pkt = h.transmits[0]?.packet as Packet;
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.TXT_MSG);
    expect(decodeTxtMsgPlain(decryptFromRadio(h, pkt))).toMatchObject({
      timestamp: 1000,
      txtType: 0,
      attempt: 0,
      text: 'hello',
    });
    expect(h.state.expectedAcks[0]).toMatchObject({ ack, msgSent: h.clock.now() });
  });

  it('direct along a known out-path: est timeout 500 + (airtime × 6 + 250) × (hops + 1) (fw: :891-896)', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    withAlice(h, { outPathLen: 2, outPath: Uint8Array.of(0x11, 0x22) });
    sendTxt(h);
    expect(h.replies[0]).toMatchObject({ type: 'SENT', isFlood: false, estTimeoutMs: 500 + (600 + 250) * 3 });
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: Uint8Array.of(0x11, 0x22), outPathLen: 2 });
  });

  it('airtime is estimated for the builder raw length (payload + 2 + 4 transport bytes, fw: Packet.cpp:37-39)', () => {
    const h = makeTestContext();
    withAlice(h);
    const seen: number[] = [];
    h.ctx.airtimeMs = (n: number) => {
      seen.push(n);
      return 37;
    };
    sendTxt(h);
    const pkt = h.transmits[0]?.packet as Packet;
    expect(seen).toEqual([pkt.payload.length + 6]);
    expect(h.replies[0]).toMatchObject({ estTimeoutMs: calcFloodTimeoutMillis(37) });
  });

  it('attempt > 3 still hashes attempt & 3 and appends the extended attempt (fw: helpers-BaseChatMesh.cpp:458-468)', () => {
    const h = makeTestContext();
    withAlice(h);
    sendTxt(h, { attempt: 6, timestamp: 77 });
    const ack = u32(textMessageAckHash(77, 6 & 3, 'hello', h.identity.publicKey));
    expect(h.replies[0]).toMatchObject({ expectedAck: ack });
    expect(decodeTxtMsgPlain(decryptFromRadio(h, h.transmits[0]?.packet as Packet)).attempt).toBe(6);
  });

  it('unknown recipient → ERR NOT_FOUND; unsupported txt type → ERR UNSUPPORTED_CMD (fw: :1174-1176)', () => {
    const h = makeTestContext();
    withAlice(h);
    sendTxt(h, { prefix: Uint8Array.of(1, 2, 3, 4, 5, 6) });
    sendTxt(h, { txtType: TXT_TYPE.SIGNED_PLAIN });
    expect(h.replies).toEqual([
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
      { type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD },
    ]);
    expect(h.transmits).toEqual([]);
  });

  it('prefix 00×6 matches the free reserved anon slot 0 (out_path_len 0): SENT as a zero-hop direct message (fw: :1141, helpers-BaseChatMesh.h:97-100)', () => {
    const h = makeTestContext({ airtimeMs: 100 });
    sendTxt(h, { prefix: new Uint8Array(6), text: 'hi', timestamp: 9 });
    const ack = u32(textMessageAckHash(9, 0, 'hi', h.identity.publicKey));
    expect(h.replies).toEqual([{ type: 'SENT', isFlood: false, expectedAck: ack, estTimeoutMs: 500 + (600 + 250) * 1 }]);
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: new Uint8Array(0), outPathLen: 0 });
    expect(h.state.expectedAcks[0]).toMatchObject({ ack, contact: h.state.anonContacts[0] });
  });

  it('text over MAX_TEXT_LEN → ERR TABLE_FULL (MSG_SEND_FAILED, fw: helpers-BaseChatMesh.cpp:453, MyMesh.cpp:1157-1158)', () => {
    const h = makeTestContext();
    withAlice(h);
    sendTxt(h, { text: 'x'.repeat(161) });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.TABLE_FULL }]);
  });

  it('raw textBytes go on the air unchanged; MAX_TEXT_LEN is checked on their strlen (fw: MyMesh.cpp:1143-1146, helpers-BaseChatMesh.cpp:452-459)', () => {
    const h = makeTestContext();
    withAlice(h);
    // "hi" + a 3-byte character cut after 2 bytes: firmware memcpy's 4 bytes, not U+FFFD.
    sendTxt(h, { text: 'hi\ufffd', textBytes: Uint8Array.of(0x68, 0x69, 0xe2, 0x82), timestamp: 9 });
    const plain = decryptFromRadio(h, h.transmits[0]?.packet as Packet);
    expect(plain.subarray(5, 10)).toEqual(Uint8Array.of(0x68, 0x69, 0xe2, 0x82, 0));
    const ack = u32(sha256Truncated(4, plain.subarray(0, 9), h.identity.publicKey));
    expect(h.replies[0]).toMatchObject({ type: 'SENT', expectedAck: ack });
    // 159 'a' + a lone lead byte: strlen 160 ≤ MAX_TEXT_LEN, so firmware sends it (the U+FFFD re-encode would be 162).
    const long = new Uint8Array(160).fill(0x61);
    long[159] = 0xc3;
    sendTxt(h, { text: `${'a'.repeat(159)}\ufffd`, textBytes: long });
    expect(h.replies[1]).toMatchObject({ type: 'SENT' });
    expect(decryptFromRadio(h, h.transmits[1]?.packet as Packet).subarray(5, 165)).toEqual(long);
  });

  it('CLI_DATA uses the radio RTC (unique) and expects no ACK (fw: :1149-1152)', () => {
    const h = makeTestContext();
    withAlice(h);
    const before = h.rtc.now();
    sendTxt(h, { txtType: TXT_TYPE.CLI_DATA, timestamp: 5, text: 'get name' });
    expect(h.replies[0]).toMatchObject({ type: 'SENT', isFlood: true, expectedAck: 0 });
    const plain = decodeTxtMsgPlain(decryptFromRadio(h, h.transmits[0]?.packet as Packet));
    expect(plain.txtType).toBe(TXT_TYPE.CLI_DATA);
    expect(plain.timestamp).toBeGreaterThanOrEqual(before);
    expect(h.state.expectedAcks.every((e) => e.ack === 0)).toBe(true);
  });
});

describe('SEND_CHANNEL_TXT_MSG (fw: companion_radio-MyMesh.cpp:1178-1197, helpers-BaseChatMesh.cpp:518-537)', () => {
  it('floods "<node name>: <text>" encrypted with the channel and replies OK', () => {
    const h = makeTestContext({ channels: [PUBLIC], prefs: { nodeName: 'Base' } });
    handlers.SEND_CHANNEL_TXT_MSG?.(
      { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 0, timestamp: 42, text: 'hi all' },
      h.ctx,
    );
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood' });
    const pkt = h.transmits[0]?.packet as Packet;
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.GRP_TXT);
    expect(pkt.payload[0]).toBe(PUBLIC.hash);
    const plain = groupDecrypt(PUBLIC.secret, pkt.payload.slice(1)) as Uint8Array;
    expect(plain.slice(0, 5)).toEqual(new ByteWriter().u32(42).u8(0).finish());
    expect(new TextDecoder().decode(plain.slice(5, 5 + 'Base: hi all'.length))).toBe('Base: hi all');
  });

  it('truncates prefix + text to MAX_TEXT_LEN (fw: helpers-BaseChatMesh.cpp:527)', () => {
    const h = makeTestContext({ channels: [PUBLIC], prefs: { nodeName: 'Base' } });
    handlers.SEND_CHANNEL_TXT_MSG?.(
      { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 0, timestamp: 1, text: 'y'.repeat(300) },
      h.ctx,
    );
    const plain = groupDecrypt(
      PUBLIC.secret,
      (h.transmits[0] as TestHarness['transmits'][0]).packet.payload.slice(1),
    ) as Uint8Array;
    const text = plain.slice(5);
    const nul = text.indexOf(0);
    expect(nul < 0 ? text.length : nul).toBe(160);
  });

  it('raw textBytes are copied into the plaintext unchanged (fw: helpers-BaseChatMesh.cpp:527-528 memcpy)', () => {
    const h = makeTestContext({ channels: [PUBLIC], prefs: { nodeName: 'Base' } });
    handlers.SEND_CHANNEL_TXT_MSG?.(
      {
        type: 'SEND_CHANNEL_TXT_MSG',
        txtType: 0,
        channelIdx: 0,
        timestamp: 1,
        text: 'hi\ufffd',
        textBytes: Uint8Array.of(0x68, 0x69, 0xe2, 0x82),
      },
      h.ctx,
    );
    const plain = groupDecrypt(
      PUBLIC.secret,
      (h.transmits[0] as TestHarness['transmits'][0]).packet.payload.slice(1),
    ) as Uint8Array;
    const prefix = new TextEncoder().encode('Base: ');
    expect(plain.subarray(5, 5 + prefix.length + 5)).toEqual(Uint8Array.of(...prefix, 0x68, 0x69, 0xe2, 0x82, 0));
  });

  it('non-PLAIN → ERR UNSUPPORTED_CMD; bad index → ERR NOT_FOUND; an empty slot still sends (zero key, like getChannel)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    handlers.SEND_CHANNEL_TXT_MSG?.(
      { type: 'SEND_CHANNEL_TXT_MSG', txtType: 1, channelIdx: 0, timestamp: 1, text: 'a' },
      h.ctx,
    );
    handlers.SEND_CHANNEL_TXT_MSG?.(
      { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 250, timestamp: 1, text: 'a' },
      h.ctx,
    );
    handlers.SEND_CHANNEL_TXT_MSG?.(
      { type: 'SEND_CHANNEL_TXT_MSG', txtType: 0, channelIdx: 7, timestamp: 1, text: 'a' },
      h.ctx,
    );
    expect(h.replies).toEqual([
      { type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
      { type: 'OK' },
    ]);
    expect(h.transmits).toHaveLength(1);
  });
});

describe('SYNC_NEXT_MESSAGE (fw: companion_radio-MyMesh.cpp:1415-1423)', () => {
  it('returns queued frames in order, then NO_MORE_MESSAGES', () => {
    const h = makeTestContext();
    h.ctx.queueOffline({
      type: 'CONTACT_MSG_RECV',
      pubKeyPrefix: new Uint8Array(6),
      pathLen: 0xff,
      txtType: 0,
      senderTimestamp: 1,
      text: 'a',
    });
    h.ctx.queueOffline({
      type: 'CONTACT_MSG_RECV',
      pubKeyPrefix: new Uint8Array(6),
      pathLen: 0xff,
      txtType: 0,
      senderTimestamp: 2,
      text: 'b',
    });
    for (let i = 0; i < 3; i++) handlers.SYNC_NEXT_MESSAGE?.({ type: 'SYNC_NEXT_MESSAGE' }, h.ctx);
    expect(h.replies.map((r) => (r as { text?: string }).text ?? r.type)).toEqual(['a', 'b', 'NO_MORE_MESSAGES']);
  });
});

describe('inbound TXT_MSG (fw: helpers-BaseChatMesh.cpp:222-310)', () => {
  const txt = (o: { text?: string; ts?: number; txtType?: number; attempt?: number; prefix?: Uint8Array } = {}) =>
    padded(
      encodeTxtMsgPlain({
        timestamp: o.ts ?? 1_700_000_000,
        txtType: o.txtType ?? TXT_TYPE.PLAIN,
        attempt: o.attempt ?? 0,
        text: o.text ?? 'psst',
        ...(o.prefix ? { senderPubKeyPrefix: o.prefix } : {}),
      }),
    );

  it('flood DM: queues CONTACT_MSG_RECV_V3 + MSG_WAITING, ACKs with a flooded path return after 200 ms', () => {
    const h = makeTestContext();
    h.state.appTargetVer = 3;
    const c = withAlice(h);
    const secret = h.ctx.sharedSecret(c);
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound({ path: Uint8Array.of(0xaa, 0xbb), snr: -3.5 }),
      c,
      secret,
      txt({ text: 'psst', ts: 99 }),
    );
    expect(h.pushes).toEqual([{ type: 'MSG_WAITING' }]);
    expect(h.offlineFrames()).toEqual([
      {
        type: 'CONTACT_MSG_RECV_V3',
        snr: -3.5,
        pubKeyPrefix: alice.publicKey.slice(0, 6),
        pathLen: 2,
        txtType: 0,
        senderTimestamp: 99,
        text: 'psst',
      },
    ]);
    expect(c.lastmod).toBe(h.rtc.now());
    expect(h.transmits).toHaveLength(1);
    const t = h.transmits[0] as TestHarness['transmits'][0];
    expect(t.route).toEqual({ route: 'flood', delayMs: 200 });
    expect(t.packet.payloadType).toBe(PAYLOAD_TYPE.PATH);
    const path = decodePathPlain(decryptFromRadio(h, t.packet));
    expect(path.path).toEqual(Uint8Array.of(0xaa, 0xbb));
    expect(path.extraType).toBe(PAYLOAD_TYPE.ACK);
    expect(path.extra.slice(0, 4)).toEqual(textMessageAckHash(99, 0, 'psst', alice.publicKey));
    expect(path.extra[4]).toBe(0); // extended attempt byte (none)
  });

  it('V1 frame before app_target_ver 3; extended attempt is echoed in ack byte 4 (fw: :246-247)', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt({ attempt: 9 }));
    expect(h.offlineFrames()[0]?.type).toBe('CONTACT_MSG_RECV');
    const path = decodePathPlain(decryptFromRadio(h, h.transmits[0]?.packet as Packet));
    expect(path.extra[4]).toBe(9);
  });

  it('direct DM with a known out-path: direct ACK; multi_acks adds a MULTIPART ack 300 ms earlier (fw: :43-58)', () => {
    const h = makeTestContext({ prefs: { multiAcks: 1 } });
    const c = withAlice(h, { outPathLen: 1, outPath: Uint8Array.of(0x33) });
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound({ routeType: ROUTE_TYPE.DIRECT }),
      c,
      h.ctx.sharedSecret(c),
      txt({ ts: 5 }),
    );
    expect(h.offlineFrames()[0]).toMatchObject({ pathLen: 0xff });
    expect(h.transmits.map((t) => [t.packet.payloadType, t.route])).toEqual([
      [PAYLOAD_TYPE.MULTIPART, { route: 'direct', outPath: Uint8Array.of(0x33), outPathLen: 1, delayMs: 200 }],
      [PAYLOAD_TYPE.ACK, { route: 'direct', outPath: Uint8Array.of(0x33), outPathLen: 1, delayMs: 500 }],
    ]);
    const ack = h.transmits[1]?.packet.payload as Uint8Array;
    expect(ack).toHaveLength(6);
    expect(ack.slice(0, 4)).toEqual(textMessageAckHash(5, 0, 'psst', alice.publicKey));
    expect(decodeMultipart(h.transmits[0]?.packet.payload as Uint8Array)).toMatchObject({
      remaining: 1,
      innerType: PAYLOAD_TYPE.ACK,
    });
  });

  it('direct DM without an out-path: ACK flooded after 200 ms', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound({ routeType: ROUTE_TYPE.DIRECT }), c, h.ctx.sharedSecret(c), txt());
    expect(h.transmits.map((t) => [t.packet.payloadType, t.route])).toEqual([
      [PAYLOAD_TYPE.ACK, { route: 'flood', delayMs: 200 }],
    ]);
  });

  it('invalid UTF-8 text bytes reach CONTACT_MSG_RECV verbatim (fw: companion_radio-MyMesh.cpp:461-466 memcpy)', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    // "caf" + a lone 0xC3 (an 'é' cut by a sender's bytewise truncation), then AES zero padding
    const plain = padded(Uint8Array.of(1, 0, 0, 0, TXT_TYPE.PLAIN << 2, 0x63, 0x61, 0x66, 0xc3));
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), plain);
    const frame = h.state.offlineQueue[0] as Uint8Array;
    // code, prefix(6), path_len, txt_type, timestamp(4), then the raw text bytes
    expect(frame.subarray(13)).toEqual(Uint8Array.of(0x63, 0x61, 0x66, 0xc3));
  });

  it('CLI_DATA and CLI_COMMAND are queued without ACK; REMOTE_CLI contacts get the CLI run and a reply (fw: :258-289, MyMesh.cpp:538-548)', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    const s = h.ctx.sharedSecret(c);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, s, txt({ txtType: TXT_TYPE.CLI_DATA, text: 'reply' }));
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, s, txt({ txtType: TXT_TYPE.CLI_COMMAND, text: 'ver' }));
    expect(h.offlineFrames().map((f) => [(f as { txtType: number }).txtType, (f as { text: string }).text])).toEqual([
      [TXT_TYPE.CLI_DATA, 'reply'],
      [TXT_TYPE.CLI_COMMAND, 'ver'],
    ]);
    expect(h.transmits).toEqual([]);
    c.flags = CONTACT_FLAG.REMOTE_CLI;
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, s, txt({ txtType: TXT_TYPE.CLI_COMMAND, text: 'ver' }));
    // not queued: the companion CLI runs and answers with one CLI_DATA datagram (tests/radio/cli.test.ts has the details)
    expect(h.state.offlineQueue).toHaveLength(2);
    expect(h.transmits.map((t) => t.packet.payloadType)).toEqual([PAYLOAD_TYPE.TXT_MSG]);
    expect(h.warnings).toEqual([]);
  });

  it('SIGNED_PLAIN: sender prefix, sync_since, ACK over our own key (fw: :290-307)', () => {
    const h = makeTestContext();
    h.state.appTargetVer = 3;
    const c = withAlice(h);
    const prefix = Uint8Array.of(9, 8, 7, 6);
    const data = txt({ txtType: TXT_TYPE.SIGNED_PLAIN, prefix, text: 'room post', ts: 500 });
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), data);
    expect(h.offlineFrames()[0]).toMatchObject({
      txtType: TXT_TYPE.SIGNED_PLAIN,
      senderPrefix: prefix,
      text: 'room post',
      senderTimestamp: 500,
    });
    expect(c.syncSince).toBe(500);
    const path = decodePathPlain(decryptFromRadio(h, h.transmits[0]?.packet as Packet));
    const signedInput = data.slice(0, 9 + 'room post'.length);
    expect(path.extra.slice(0, 4)).toEqual(sha256Truncated(4, signedInput, h.identity.publicKey));
  });

  it('ignores payloads of ≤ 5 bytes and unknown text types', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), Uint8Array.of(1, 2, 3, 4, 0));
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound(),
      c,
      h.ctx.sharedSecret(c),
      padded(Uint8Array.of(1, 0, 0, 0, 9 << 2, 0x41)),
    );
    expect(h.state.offlineQueue).toEqual([]);
    expect(h.transmits).toEqual([]);
  });
});

describe('inbound ACK → SEND_CONFIRMED (fw: helpers-BaseChatMesh.cpp:372-383, MyMesh.cpp:417-438)', () => {
  it('pushes SEND_CONFIRMED with the round trip, marks do-not-retransmit, matches once', async () => {
    const h = makeTestContext();
    withAlice(h);
    sendTxt(h);
    const { expectedAck } = h.replies[0] as { expectedAck: number };
    await h.clock.advance(1234);
    const ib = inbound({ payloadType: PAYLOAD_TYPE.ACK, routeType: ROUTE_TYPE.DIRECT });
    receivers.ack?.(h.ctx, ib, expectedAck);
    expect(h.pushes).toEqual([{ type: 'SEND_CONFIRMED', ackCode: expectedAck, roundTripMs: 1234 }]);
    expect(ib.doNotRetransmit).toBe(true);
    receivers.ack?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.ACK }), expectedAck);
    expect(h.pushes).toHaveLength(1);
  });

  it('a flooded ACK while we hold a direct path → NO return-path retry (fw: :376-381, Packet.h:89 header=0xFF makes isRouteFlood() false)', async () => {
    const h = makeTestContext();
    withAlice(h, { outPathLen: 1, outPath: Uint8Array.of(0x44) });
    sendTxt(h);
    const { expectedAck } = h.replies[0] as { expectedAck: number };
    h.transmits.length = 0;
    const ib = inbound({ payloadType: PAYLOAD_TYPE.ACK, routeType: ROUTE_TYPE.FLOOD, path: Uint8Array.of(1, 2) });
    receivers.ack?.(h.ctx, ib, expectedAck);
    await h.clock.advance(10_000);
    expect(ib.doNotRetransmit).toBe(true);
    expect(h.pushes.map((p) => p.type)).toEqual(['SEND_CONFIRMED']);
    expect(h.transmits).toEqual([]);
  });

  it('unknown ACK: nothing', () => {
    const h = makeTestContext();
    const ib = inbound({ payloadType: PAYLOAD_TYPE.ACK });
    receivers.ack?.(h.ctx, ib, 0x12345678);
    expect(h.pushes).toEqual([]);
    expect(ib.doNotRetransmit).toBe(false);
  });
});

describe('inbound PATH (fw: companion_radio-MyMesh.cpp:779-808, helpers-BaseChatMesh.cpp:341-370)', () => {
  it('stores the out-path, pushes PATH_UPDATED, and confirms an embedded ACK; returns true (reciprocal path)', async () => {
    const h = makeTestContext();
    const c = withAlice(h);
    sendTxt(h);
    const { expectedAck } = h.replies[0] as { expectedAck: number };
    await h.clock.advance(800);
    const ackBytes = new ByteWriter().u32(expectedAck).u8(0).u8(0x5a).finish();
    const plain = decodePathPlain(
      padded(encodePathPlain({ pathHashSize: 1, path: Uint8Array.of(0x77), extraType: PAYLOAD_TYPE.ACK, extra: ackBytes })),
    );
    const send = receivers.peerPath?.(h.ctx, inbound({ payloadType: PAYLOAD_TYPE.PATH }), c, h.ctx.sharedSecret(c), {
      pathLen: 1,
      path: plain.path,
      extraType: plain.extraType,
      extra: plain.extra,
    });
    expect(send).toBe(true);
    expect(c.outPathLen).toBe(1);
    expect(c.outPath).toEqual(Uint8Array.of(0x77));
    expect(c.lastmod).toBe(h.rtc.now());
    expect(h.pushes).toEqual([
      { type: 'PATH_UPDATED', publicKey: alice.publicKey },
      { type: 'SEND_CONFIRMED', ackCode: expectedAck, roundTripMs: 800 },
    ]);
  });

  it('a RESPONSE extra matching the pending discovery tag → PATH_DISCOVERY_RESPONSE, no reciprocal path (fw: :780-805)', () => {
    const h = makeTestContext();
    const c = withAlice(h, { outPathLen: OUT_PATH_UNKNOWN });
    h.state.pending.discovery = 0xabcdef01;
    const extra = new ByteWriter()
      .u32(0xabcdef01)
      .bytes(Uint8Array.of(1, 2, 3))
      .finish();
    const send = receivers.peerPath?.(
      h.ctx,
      inbound({ payloadType: PAYLOAD_TYPE.PATH, path: Uint8Array.of(0x10, 0x20) }),
      c,
      h.ctx.sharedSecret(c),
      {
        pathLen: 1,
        path: Uint8Array.of(0x99),
        extraType: PAYLOAD_TYPE.RESPONSE,
        extra,
      },
    );
    expect(send).toBe(false);
    expect(h.state.pending.discovery).toBe(0);
    expect(c.outPathLen).toBe(OUT_PATH_UNKNOWN);
    expect(h.pushes).toEqual([
      {
        type: 'PATH_DISCOVERY_RESPONSE',
        pubKeyPrefix: alice.publicKey.slice(0, 6),
        outPathLen: 1,
        outPath: Uint8Array.of(0x99),
        inPathLen: 2,
        inPath: Uint8Array.of(0x10, 0x20),
      },
    ]);
  });
});

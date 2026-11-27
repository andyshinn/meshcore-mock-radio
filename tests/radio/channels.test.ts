/**
 * Channels command group: GET_CHANNEL / SET_CHANNEL (fw: companion_radio-MyMesh.cpp:1752-1780,
 * helpers-BaseChatMesh.cpp:926-946) and inbound channel posts (fw: helpers-BaseChatMesh.cpp:410-449,
 * companion_radio-MyMesh.cpp:558-637).
 */
import { describe, expect, it } from 'vitest';
import { ERR_CODE } from '../../src/constants/companion.js';
import { PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { channelHash, PUBLIC_CHANNEL } from '../../src/crypto/channel.js';
import { sha256Truncated } from '../../src/crypto/hash.js';
import type { InboundPacket, ResolvedChannel } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { handlers } from '../../src/radio/handlers/channels.js';
import { handlers as messaging } from '../../src/radio/handlers/messaging.js';
import { receivers } from '../../src/radio/receive/index.js';
import type { ChannelEntry } from '../../src/radio/types.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const PUBLIC: ResolvedChannel = { name: 'Public', secret: PUBLIC_CHANNEL.secret, hash: channelHash(PUBLIC_CHANNEL.secret) };

function inbound(o: { routeType?: Packet['routeType']; path?: Uint8Array; snr?: number } = {}): InboundPacket {
  const packet: Packet = {
    routeType: o.routeType ?? ROUTE_TYPE.FLOOD,
    payloadType: PAYLOAD_TYPE.GRP_TXT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: o.path ?? new Uint8Array(0),
    payload: new Uint8Array(20),
  };
  return {
    packet,
    raw: encodePacket(packet),
    rx: { snr: o.snr ?? 6.25, rssi: -90, from: 'x', at: 0 },
    markDoNotRetransmit: () => undefined,
    doNotRetransmit: false,
  };
}

function grpTxt(timestamp: number, text: string, flags = 0): Uint8Array {
  const t = new TextEncoder().encode(text);
  const w = new ByteWriter().u32(timestamp).u8(flags).bytes(t);
  const out = new Uint8Array(Math.ceil((5 + t.length) / 16) * 16); // AES zero padding
  out.set(w.finish());
  return out;
}

function sync(h: TestHarness): void {
  messaging.SYNC_NEXT_MESSAGE?.({ type: 'SYNC_NEXT_MESSAGE' }, h.ctx);
}

describe('GET_CHANNEL', () => {
  it('slot 0 is the pre-configured public channel (fw: companion_radio-MyMesh.cpp:1002)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    handlers.GET_CHANNEL?.({ type: 'GET_CHANNEL', channelIdx: 0 }, h.ctx);
    expect(h.replies).toEqual([{ type: 'CHANNEL_INFO', channelIdx: 0, name: 'Public', secret: PUBLIC_CHANNEL.secret }]);
  });

  it('an unconfigured slot answers with an empty name and zero secret; out of range → ERR NOT_FOUND', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    handlers.GET_CHANNEL?.({ type: 'GET_CHANNEL', channelIdx: 5 }, h.ctx);
    handlers.GET_CHANNEL?.({ type: 'GET_CHANNEL', channelIdx: h.state.channels.length }, h.ctx);
    expect(h.replies).toEqual([
      { type: 'CHANNEL_INFO', channelIdx: 5, name: '', secret: new Uint8Array(16) },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
    ]);
  });
});

describe('SET_CHANNEL', () => {
  it('stores name + 16-byte secret (zero-padded to 32) and the sha256[0] hash (fw: helpers-BaseChatMesh.cpp:933-946)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const secret = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    handlers.SET_CHANNEL?.({ type: 'SET_CHANNEL', channelIdx: 3, name: '#test', secret }, h.ctx);
    expect(h.replies).toEqual([{ type: 'OK' }]);
    const ch = h.state.channels[3] as ChannelEntry;
    expect(ch.name).toBe('#test');
    expect(ch.secret.slice(0, 16)).toEqual(secret);
    expect(ch.secret.slice(16)).toEqual(new Uint8Array(16));
    expect(ch.hash).toBe(sha256Truncated(1, secret)[0]);
    handlers.GET_CHANNEL?.({ type: 'GET_CHANNEL', channelIdx: 3 }, h.ctx);
    expect(h.replies[1]).toEqual({ type: 'CHANNEL_INFO', channelIdx: 3, name: '#test', secret });
  });

  it('bad index → ERR NOT_FOUND', () => {
    const h = makeTestContext();
    handlers.SET_CHANNEL?.({ type: 'SET_CHANNEL', channelIdx: 200, name: 'x', secret: new Uint8Array(16) }, h.ctx);
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
  });
});

describe('inbound channel posts', () => {
  it('queues CHANNEL_MSG_RECV_V3 (snr, path_len of the flood) and pushes MSG_WAITING; never the message itself', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    h.state.appTargetVer = 3;
    const ch = h.state.channels[0] as ChannelEntry;
    receivers.groupData?.GRP_TXT?.(
      h.ctx,
      inbound({ path: Uint8Array.of(1, 2, 3), snr: 6.25 }),
      ch,
      grpTxt(1234, 'Alice: hi'),
    );
    expect(h.pushes).toEqual([{ type: 'MSG_WAITING' }]);
    sync(h);
    sync(h);
    expect(h.replies).toEqual([
      { type: 'CHANNEL_MSG_RECV_V3', snr: 6.25, channelIdx: 0, pathLen: 3, txtType: 0, timestamp: 1234, text: 'Alice: hi' },
      { type: 'NO_MORE_MESSAGES' },
    ]);
  });

  it('invalid UTF-8 text bytes reach CHANNEL_MSG_RECV verbatim, not as U+FFFD (fw: companion_radio-MyMesh.cpp:577-582)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const ch = h.state.channels[0] as ChannelEntry;
    const data = new Uint8Array(16);
    data.set([7, 0, 0, 0, 0, 0x42, 0x3a, 0x20, 0xc3]); // "B: " + a cut 'é' (C3 without its continuation)
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound({ routeType: ROUTE_TYPE.DIRECT }), ch, data);
    const frame = h.state.offlineQueue[0] as Uint8Array;
    // code, channel_idx, path_len, txt_type, timestamp(4), then the raw text bytes
    expect(frame.subarray(8)).toEqual(Uint8Array.of(0x42, 0x3a, 0x20, 0xc3));
  });

  it('V1 frame before DEVICE_QUERY ≥ 3; direct posts report path_len 0xFF (fw: companion_radio-MyMesh.cpp:566-572)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const ch = h.state.channels[0] as ChannelEntry;
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound({ routeType: ROUTE_TYPE.DIRECT }), ch, grpTxt(1, 'Bob: yo'));
    expect(h.offlineFrames()).toEqual([
      { type: 'CHANNEL_MSG_RECV', channelIdx: 0, pathLen: 0xff, txtType: 0, timestamp: 1, text: 'Bob: yo' },
    ]);
  });

  it('uses findChannelIdx (first slot with the same secret) for the index', () => {
    const h = makeTestContext({ channels: [PUBLIC, PUBLIC] });
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound(), h.state.channels[1] as ChannelEntry, grpTxt(1, 'x: y'));
    expect(h.offlineFrames()[0]).toMatchObject({ channelIdx: 0 });
  });

  it('findChannelIdx compares every slot, nameless ones included (fw: helpers-BaseChatMesh.cpp:947-952)', () => {
    const h = makeTestContext({ channels: [PUBLIC, PUBLIC] });
    const slot0 = h.state.channels[0] as ChannelEntry;
    slot0.name = ''; // a client cleared only the name; the secret stays
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound(), h.state.channels[1] as ChannelEntry, grpTxt(1, 'x: y'));
    expect(h.offlineFrames()[0]).toMatchObject({ channelIdx: 0 });
  });

  it('drops short and non-PLAIN posts (fw: helpers-BaseChatMesh.cpp:412-421)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const ch = h.state.channels[0] as ChannelEntry;
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound(), ch, Uint8Array.of(1, 2, 3, 4));
    receivers.groupData?.GRP_TXT?.(h.ctx, inbound(), ch, grpTxt(1, 'x', 1 << 2));
    expect(h.state.offlineQueue).toEqual([]);
    expect(h.pushes).toEqual([]);
  });

  it('GRP_DATA → CHANNEL_DATA_RECV (fw: companion_radio-MyMesh.cpp:601-637)', () => {
    const h = makeTestContext({ channels: [PUBLIC] });
    const ch = h.state.channels[0] as ChannelEntry;
    const data = Uint8Array.of(0x34, 0x12, 3, 9, 8, 7, 0, 0);
    receivers.groupData?.GRP_DATA?.(h.ctx, inbound({ path: Uint8Array.of(5) }), ch, data);
    receivers.groupData?.GRP_DATA?.(h.ctx, inbound(), ch, Uint8Array.of(1, 0, 9, 1)); // data_len > available → drop
    expect(h.offlineFrames()).toEqual([
      { type: 'CHANNEL_DATA_RECV', snr: 6.25, channelIdx: 0, pathLen: 1, dataType: 0x1234, data: Uint8Array.of(9, 8, 7) },
    ]);
  });

  it('offline queue overflow evicts the oldest channel message (fw: companion_radio-MyMesh.cpp:224-246)', () => {
    const h = makeTestContext({ channels: [PUBLIC], limits: { offlineQueueSize: 2 } });
    const ch = h.state.channels[0] as ChannelEntry;
    for (const t of ['a: 1', 'a: 2', 'a: 3']) receivers.groupData?.GRP_TXT?.(h.ctx, inbound(), ch, grpTxt(1, t));
    expect(h.offlineFrames().map((f) => (f as { text: string }).text)).toEqual(['a: 2', 'a: 3']);
  });
});

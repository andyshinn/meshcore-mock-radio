/**
 * Tests for the parts of the M2 contracts the architect implemented (docs/M2-CONTRACTS.md): RadioState table
 * semantics, NodeRtc, profiles and the shared handler-test fixture.
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { encodeFrame } from '../../src/codec/index.js';
import { COMPANION_LIMITS, RESP } from '../../src/constants/companion.js';
import { OUT_PATH_UNKNOWN } from '../../src/constants/packet.js';
import { channelHash, PUBLIC_CHANNEL } from '../../src/crypto/channel.js';
import { createIdentity } from '../../src/crypto/identity.js';
import { FW_1_18_PROFILE, FW_1_19_PROFILE, resolveProfile } from '../../src/radio/profile.js';
import { defaultRadioPrefs, isChannelMsgFrame, RadioState } from '../../src/radio/state.js';
import { createPrng } from '../../src/util/prng.js';
import { NodeRtc } from '../../src/world/node.js';
import { makeTestContext } from '../radio/helpers/context.js';

const pub = createIdentity(createPrng(7)).publicKey;

function newState(offlineQueueSize = 3): RadioState {
  return new RadioState({
    profile: FW_1_18_PROFILE,
    prefs: defaultRadioPrefs(pub),
    limits: { offlineQueueSize },
    channels: [{ name: PUBLIC_CHANNEL.name, secret: PUBLIC_CHANNEL.secret, hash: channelHash(PUBLIC_CHANNEL.secret) }],
  });
}

const chanFrame = (n: number) =>
  encodeFrame({ type: 'CHANNEL_MSG_RECV_V3', snr: 0, channelIdx: 0, pathLen: 0, txtType: 0, timestamp: n, text: `c${n}` });
const dmFrame = (n: number) =>
  encodeFrame({
    type: 'CONTACT_MSG_RECV_V3',
    snr: 0,
    pubKeyPrefix: pub.subarray(0, 6),
    pathLen: 0,
    txtType: 0,
    senderTimestamp: n,
    text: `d${n}`,
  });

describe('RadioState', () => {
  it('uses firmware defaults (fw: companion_radio-MyMesh.cpp:913-935, :962-965)', () => {
    const s = newState();
    expect(s.prefs.nodeName).toMatch(/^[0-9A-F]{8}$/);
    expect(s.prefs.freqMhz).toBe(915);
    expect(s.prefs.clientRepeat).toBe(false);
    expect(s.channels).toHaveLength(FW_1_18_PROFILE.maxGroupChannels);
    expect(s.channels[0]?.name).toBe('Public');
    expect(s.channels[0]?.secret).toHaveLength(32);
    expect(s.channels[1]?.name).toBe('');
    expect(s.expectedAcks).toHaveLength(COMPANION_LIMITS.EXPECTED_ACK_TABLE_SIZE);
    expect(s.advertPaths).toHaveLength(COMPANION_LIMITS.ADVERT_PATH_TABLE_SIZE);
    expect(s.appTargetVer).toBe(0);
  });

  it('offline queue evicts the oldest channel message when full, else drops (fw: :224-246)', () => {
    const s = newState(3);
    expect(isChannelMsgFrame(chanFrame(1))).toBe(true);
    expect(s.addToOfflineQueue(dmFrame(1))).toBe(true);
    expect(s.addToOfflineQueue(chanFrame(2))).toBe(true);
    expect(s.addToOfflineQueue(dmFrame(3))).toBe(true);
    expect(s.addToOfflineQueue(dmFrame(4))).toBe(true); // evicts chan 2
    expect(s.offlineQueue.map((f) => f[0])).toEqual([
      RESP.CONTACT_MSG_RECV_V3,
      RESP.CONTACT_MSG_RECV_V3,
      RESP.CONTACT_MSG_RECV_V3,
    ]);
    expect(s.addToOfflineQueue(dmFrame(5))).toBe(false); // no channel msg to evict → dropped
    expect(s.offlineQueue).toHaveLength(3);
    expect(s.popOfflineQueue()).toEqual(dmFrame(1));
  });

  it('expected-ack table is circular and cleared on match (fw: :417-437)', () => {
    const s = newState();
    for (let i = 1; i <= 9; i++) s.addExpectedAck(i, i * 10, undefined);
    expect(s.expectedAcks[0]?.ack).toBe(9);
    expect(s.takeExpectedAck(1)).toBeUndefined();
    expect(s.takeExpectedAck(5)?.msgSent).toBe(50);
    expect(s.takeExpectedAck(5)).toBeUndefined();
  });

  it('advert path table updates by 7-byte prefix, else evicts the oldest (fw: :370-389)', () => {
    const s = newState();
    s.putAdvertPath(pub, 'A', 100, 1, Uint8Array.of(0xaa));
    s.putAdvertPath(pub, 'A2', 200, 0, new Uint8Array(0));
    expect(s.advertPaths.filter((p) => p.recvTimestamp !== 0)).toHaveLength(1);
    expect(s.findAdvertPath(pub)?.name).toBe('A2');
  });

  it('contacts lookup by prefix and removal', () => {
    const s = newState();
    const c = RadioState.newContact(pub, { name: 'x' });
    s.contacts.push(c);
    expect(c.outPathLen).toBe(OUT_PATH_UNKNOWN);
    expect(s.findContact(pub.subarray(0, 6), 6)).toBe(c);
    expect(s.removeContact(c)).toBe(true);
    expect(s.findContact(pub)).toBeUndefined();
  });
});

describe('NodeRtc', () => {
  it('tracks the clock with offset and skew, and set() re-anchors', async () => {
    const clock = new VirtualClock({ startTime: 1_000_000_000_000 });
    const rtc = new NodeRtc(clock, { offset: '-90s', skew: 0.5 });
    expect(rtc.now()).toBe(1_000_000_000 - 90);
    await clock.advance('10s');
    expect(rtc.now()).toBe(1_000_000_000 - 90 + 15);
    rtc.set(2_000_000_000);
    expect(rtc.now()).toBe(2_000_000_000);
    expect(rtc.nowUnique()).toBe(2_000_000_000);
    expect(rtc.nowUnique()).toBe(2_000_000_001); // fw: MeshCore.h:119-125
    expect(rtc.resolve('-60s')).toBe(2_000_000_000 - 60);
    expect(rtc.resolve(1_700_000_000)).toBe(1_700_000_000);
  });
});

describe('profiles', () => {
  it('resolves fw-1.19 by default and rejects unknown names', () => {
    expect(resolveProfile(undefined)).toBe(FW_1_19_PROFILE);
    expect(resolveProfile('fw-1.18').fwVerCode).toBe(14);
    expect(() => resolveProfile('fw-0.1')).toThrow(/unknown firmware profile/);
  });
});

describe('makeTestContext fixture', () => {
  it('records replies, pushes and offline frames', () => {
    const h = makeTestContext();
    h.ctx.ok();
    h.ctx.err(2);
    h.ctx.queueOffline({ type: 'NO_MORE_MESSAGES' });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'ERR', errCode: 2 }]);
    expect(h.pushes).toEqual([{ type: 'MSG_WAITING' }]);
    expect(h.offlineFrames()).toEqual([{ type: 'NO_MORE_MESSAGES' }]);
    h.setConnected(false);
    h.ctx.push({ type: 'MSG_WAITING' });
    expect(h.pushes).toHaveLength(1);
  });
});

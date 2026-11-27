/**
 * Builders / composers round-trip through the openers between two identities, with firmware layouts
 * checked byte-for-byte where they are fixed.
 */
import { describe, expect, it } from 'vitest';
import {
  ADV_TYPE,
  MAX_TEXT_LEN,
  PATH_EXTRA_TYPE_NONE,
  PAYLOAD_TYPE,
  REQ_TYPE,
  ROUTE_TYPE,
  TXT_TYPE,
} from '../../src/constants/packet.js';
import { ackHashU32 } from '../../src/crypto/ack.js';
import { PUBLIC_CHANNEL } from '../../src/crypto/channel.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import {
  ackCrc,
  composeAnonLogin,
  composeAnonRequest,
  composeGroupData,
  composeGroupText,
  composeRequest,
  composeResponse,
  composeTextMessage,
  composeTracePacket,
  createAck,
  createAdvert,
  createAnonDatagram,
  createControlData,
  createDatagram,
  createGroupDatagram,
  createMultiAck,
  createPathReturn,
  createRawData,
  createSelfAdvert,
  createTrace,
  openAck,
  openAdvert,
  openAnonRequest,
  openGroupDatagram,
  openPacket,
  openPeerDatagram,
  openTrace,
  plainTextAck,
  resolveChannel,
  searchPeers,
  signedTextAck,
} from '../../src/mesh/index.js';
import { encodePacket } from '../../src/packet/packet.js';
import { decodeLoginResponse, encodeLoginOkResponse } from '../../src/packet/plain/request.js';
import { fromHex, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { collidingPair, identities } from './helpers.js';

const [alice, bob, carol] = identities(3);
const ab = sharedSecret(alice, bob.publicKey);
const TS = 1_767_225_600;

describe('createAdvert / createSelfAdvert', () => {
  it('signs pub ‖ ts ‖ app_data and opens with the parsed app data (fw: Mesh.cpp:404-438)', () => {
    const p = createSelfAdvert(alice, {
      advType: ADV_TYPE.CHAT,
      name: 'Alice',
      location: { lat: 37.5, lon: -122.25 },
      timestamp: TS,
    });
    expect(p).toBeDefined();
    if (!p) return;
    expect(p.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(p.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(p.path.length).toBe(0);
    expect(p.payload.subarray(0, 32)).toEqual(alice.publicKey);
    const a = openAdvert(encodePacket(p));
    expect(a?.timestamp).toBe(TS);
    expect(a?.info).toMatchObject({
      type: ADV_TYPE.CHAT,
      name: 'Alice',
      location: { latE6: 37_500_000, lonE6: -122_250_000 },
    });
  });

  it('rejects app data > 32 bytes like firmware (fw: Mesh.cpp:405)', () => {
    expect(createAdvert(alice, new Uint8Array(33), TS)).toBeUndefined();
    expect(createAdvert(alice, new Uint8Array(32), TS)).toBeDefined();
  });

  it('openAdvert returns null for a forged signature', () => {
    const p = createSelfAdvert(alice, { advType: ADV_TYPE.REPEATER, name: 'R', timestamp: TS });
    if (!p) throw new Error('no advert');
    const bad = p.payload.slice();
    bad[40] ^= 1; // inside the signature
    expect(openAdvert({ ...p, payload: bad })).toBeNull();
  });
});

describe('TXT_MSG', () => {
  it('PLAIN: layout, expected ACK and receiver ACK agree (fw: helpers-BaseChatMesh.cpp:243-249, 451-470)', () => {
    const c = composeTextMessage({
      self: alice,
      recipientPublicKey: bob.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 2,
      text: 'hello',
    });
    expect(c).toBeDefined();
    if (!c) return;
    expect(c.packet.payload[0]).toBe(bob.publicKey[0]);
    expect(c.packet.payload[1]).toBe(alice.publicKey[0]);
    const o = openPeerDatagram(c.packet, bob, [{ publicKey: alice.publicKey }]);
    expect(o?.type).toBe('TXT_MSG');
    if (o?.type !== 'TXT_MSG') return;
    expect(o.message).toMatchObject({ timestamp: TS, txtType: TXT_TYPE.PLAIN, attempt: 2, text: 'hello' });
    expect(toHex(o.peer.publicKey)).toBe(toHex(alice.publicKey));
    const ack = plainTextAck(o.data, alice.publicKey, createPrng(1));
    expect(ack.length).toBe(6);
    expect(ackCrc(ack)).toBe(c.expectedAck);
    expect(ack[4]).toBe(0); // no extended attempt
    // expected ACK = sha256(ts ‖ flags ‖ text ‖ sender pub)[0..4]
    const msg = new Uint8Array([0x00, 0x2a, 0x55, 0x69, 2, ...new TextEncoder().encode('hello')]);
    new DataView(msg.buffer).setUint32(0, TS, true);
    expect(c.expectedAck).toBe(ackHashU32(msg, alice.publicKey));
  });

  it('PLAIN with attempt > 3 hides the attempt after the NUL; ACK carries it in byte 4 (fw: :465-467, :247)', () => {
    const c = composeTextMessage({
      self: alice,
      recipientPublicKey: bob.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 7,
      text: 'retry',
    });
    if (!c) throw new Error('compose failed');
    const o = openPeerDatagram(c.packet, bob, [{ publicKey: alice.publicKey }]);
    if (o?.type !== 'TXT_MSG') throw new Error('open failed');
    expect(o.message.attempt).toBe(7);
    expect(o.data[4]).toBe(7 & 3);
    const ack = plainTextAck(o.data, alice.publicKey, createPrng(1));
    expect(ack[4]).toBe(7);
    expect(ackCrc(ack)).toBe(c.expectedAck);
  });

  it('text length limits (fw: helpers-BaseChatMesh.cpp:453-454)', () => {
    const base = { self: alice, recipientPublicKey: bob.publicKey, secret: ab, timestamp: TS };
    expect(composeTextMessage({ ...base, attempt: 0, text: 'x'.repeat(MAX_TEXT_LEN) })).toBeDefined();
    expect(composeTextMessage({ ...base, attempt: 0, text: 'x'.repeat(MAX_TEXT_LEN + 1) })).toBeUndefined();
    expect(composeTextMessage({ ...base, attempt: 4, text: 'x'.repeat(MAX_TEXT_LEN - 1) })).toBeUndefined();
    expect(composeTextMessage({ ...base, attempt: 4, text: 'x'.repeat(MAX_TEXT_LEN - 2) })).toBeDefined();
  });

  it('CLI_DATA keeps attempt & 3 and expects no ACK (fw: helpers-BaseChatMesh.cpp:492-501)', () => {
    const c = composeTextMessage({
      self: bob,
      recipientPublicKey: alice.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 6,
      text: 'OK - clock set',
      txtType: TXT_TYPE.CLI_DATA,
    });
    if (!c) throw new Error('compose failed');
    expect(c.expectedAck).toBe(0);
    const o = openPeerDatagram(c.packet, alice, [{ publicKey: bob.publicKey }]);
    if (o?.type !== 'TXT_MSG') throw new Error('open failed');
    expect(o.message).toMatchObject({ txtType: TXT_TYPE.CLI_DATA, attempt: 2, text: 'OK - clock set' });
  });

  it('SIGNED_PLAIN embeds the author prefix; ACK hashed with the receiver key (fw: simple_room_server-MyMesh.cpp:69-87, helpers-BaseChatMesh.cpp:296-299)', () => {
    const c = composeTextMessage({
      self: bob,
      recipientPublicKey: alice.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 1,
      text: 'room post',
      txtType: TXT_TYPE.SIGNED_PLAIN,
      authorPublicKey: carol.publicKey,
    });
    if (!c) throw new Error('compose failed');
    const o = openPeerDatagram(c.packet, alice, [{ publicKey: bob.publicKey }]);
    if (o?.type !== 'TXT_MSG') throw new Error('open failed');
    expect(o.message.senderPubKeyPrefix).toEqual(carol.publicKey.subarray(0, 4));
    expect(o.message.text).toBe('room post');
    expect(ackCrc(signedTextAck(o.data, alice.publicKey))).toBe(c.expectedAck);
  });
});

describe('peer search like searchPeersByHash (fw: Mesh.cpp:148-185)', () => {
  it('tries every src-hash match until a MAC verifies', () => {
    const [x, y] = collidingPair();
    expect(x.publicKey[0]).toBe(y.publicKey[0]);
    const c = composeTextMessage({
      self: y,
      recipientPublicKey: bob.publicKey,
      secret: sharedSecret(y, bob.publicKey),
      timestamp: TS,
      attempt: 0,
      text: 'from y',
    });
    if (!c) throw new Error('compose failed');
    expect(
      searchPeers(bob, [{ publicKey: x.publicKey }, { publicKey: y.publicKey }], x.publicKey[0] as number),
    ).toHaveLength(2);
    const o = openPeerDatagram(c.packet, bob, [
      { publicKey: x.publicKey, ref: 'x' },
      { publicKey: y.publicKey, ref: 'y' },
    ]);
    expect(o?.peer.ref).toBe('y');
    expect(openPeerDatagram(c.packet, bob, [{ publicKey: x.publicKey }])).toBeNull();
  });

  it('is null when not addressed to self or the peer is unknown', () => {
    const c = composeTextMessage({
      self: alice,
      recipientPublicKey: bob.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 0,
      text: 'x',
    });
    if (!c) throw new Error('compose failed');
    expect(openPeerDatagram(c.packet, carol, [{ publicKey: alice.publicKey }])).toBeNull();
    expect(openPeerDatagram(c.packet, bob, [{ publicKey: carol.publicKey }])).toBeNull();
    // a function source works like the hook
    const o = openPeerDatagram(c.packet, bob, (h) =>
      h === alice.publicKey[0] ? [{ publicKey: alice.publicKey, secret: ab, ref: 'fn' }] : [],
    );
    expect(o?.peer.ref).toBe('fn');
  });
});

describe('createDatagram / createAnonDatagram / createGroupDatagram limits', () => {
  it('rejects wrong types and lengths where firmware returns NULL (fw: Mesh.cpp:489-494, 514, 541-542)', () => {
    expect(createDatagram(PAYLOAD_TYPE.PATH, alice, bob.publicKey, ab, new Uint8Array(4))).toBeUndefined();
    expect(createDatagram(PAYLOAD_TYPE.REQ, alice, bob.publicKey, ab, new Uint8Array(167))).toBeDefined();
    expect(createDatagram(PAYLOAD_TYPE.REQ, alice, bob.publicKey, ab, new Uint8Array(168))).toBeUndefined();
    expect(createAnonDatagram(alice, bob.publicKey, ab, new Uint8Array(136))).toBeDefined();
    expect(createAnonDatagram(alice, bob.publicKey, ab, new Uint8Array(137))).toBeUndefined();
    const ch = resolveChannel('Public');
    expect(createGroupDatagram(PAYLOAD_TYPE.TXT_MSG, ch, new Uint8Array(4))).toBeUndefined();
    expect(createGroupDatagram(PAYLOAD_TYPE.GRP_TXT, ch, new Uint8Array(168))).toBeDefined();
    expect(createGroupDatagram(PAYLOAD_TYPE.GRP_TXT, ch, new Uint8Array(169))).toBeUndefined();
  });
});

describe('REQ / RESPONSE', () => {
  it('short form: tag, type, 4 zero, 4 random (fw: helpers-BaseChatMesh.cpp:690-700)', () => {
    const p = composeRequest({
      self: alice,
      recipientPublicKey: bob.publicKey,
      tag: 1234,
      reqType: REQ_TYPE.GET_STATUS,
      prng: createPrng(3),
    });
    if (!p) throw new Error('compose failed');
    const o = openPeerDatagram(p, bob, [{ publicKey: alice.publicKey }]);
    if (o?.type !== 'REQ') throw new Error('open failed');
    expect(o.request.tag).toBe(1234);
    expect(o.request.reqType).toBe(REQ_TYPE.GET_STATUS);
    expect(o.data.subarray(5, 9)).toEqual(new Uint8Array(4));
    expect(o.data.subarray(9, 13)).toEqual(createPrng(3).bytes(4));
  });

  it('long form: tag ‖ caller bytes (fw: helpers-BaseChatMesh.cpp:663-673)', () => {
    const data = Uint8Array.of(REQ_TYPE.GET_NEIGHBOURS, 0, 10, 0, 0, 0, 4);
    const p = composeRequest({ self: alice, recipientPublicKey: bob.publicKey, secret: ab, tag: 99, data });
    if (!p) throw new Error('compose failed');
    const o = openPeerDatagram(p, bob, [{ publicKey: alice.publicKey }]);
    if (o?.type !== 'REQ') throw new Error('open failed');
    expect(o.request.reqType).toBe(REQ_TYPE.GET_NEIGHBOURS);
    expect(o.request.data.subarray(0, 6)).toEqual(data.subarray(1));
    expect(
      composeRequest({ self: alice, recipientPublicKey: bob.publicKey, tag: 1, data: new Uint8Array(169) }),
    ).toBeUndefined();
  });

  it('RESPONSE echoes the tag (fw: simple_repeater-MyMesh.cpp:134-144)', () => {
    const body = encodeLoginOkResponse({
      serverTime: TS,
      keepAlive: 0,
      isAdmin: 1,
      permissions: 3,
      random: Uint8Array.of(1, 2, 3, 4),
      firmwareVerLevel: 2,
    });
    const p = composeResponse({ self: bob, recipientPublicKey: alice.publicKey, data: body });
    if (!p) throw new Error('compose failed');
    const o = openPeerDatagram(p, alice, [{ publicKey: bob.publicKey }]);
    if (o?.type !== 'RESPONSE') throw new Error('open failed');
    expect(o.response.tag).toBe(TS);
    expect(decodeLoginResponse(o.data)).toMatchObject({ type: 'OK', isAdmin: 1, permissions: 3, firmwareVerLevel: 2 });
    const q = composeResponse({ self: bob, recipientPublicKey: alice.publicKey, tag: 77, data: Uint8Array.of(9) });
    const r = q && openPeerDatagram(q, alice, [{ publicKey: bob.publicKey }]);
    expect(r?.type === 'RESPONSE' && r.response.tag).toBe(77);
  });
});

describe('ANON_REQ', () => {
  it('login: timestamp ‖ password (≤ 15 bytes) (fw: helpers-BaseChatMesh.cpp:603-621)', () => {
    const p = composeAnonLogin({
      self: alice,
      recipientPublicKey: bob.publicKey,
      timestamp: TS,
      password: 'a-very-long-password',
    });
    if (!p) throw new Error('compose failed');
    expect(p.payload[0]).toBe(bob.publicKey[0]);
    expect(p.payload.subarray(1, 33)).toEqual(alice.publicKey);
    const o = openAnonRequest(p, bob);
    expect(o?.senderPublicKey).toEqual(alice.publicKey);
    expect(o?.secret).toEqual(ab);
    expect(o?.request).toEqual({ type: 'LOGIN', timestamp: TS, password: 'a-very-long-pas' });
    expect(openAnonRequest(p, carol)).toBeNull();
  });

  it('room login carries sync_since (fw: helpers-BaseChatMesh.cpp:610-614)', () => {
    const p = composeAnonLogin({
      self: alice,
      recipientPublicKey: bob.publicKey,
      timestamp: TS,
      password: 'pw',
      syncSince: 5,
    });
    if (!p) throw new Error('compose failed');
    expect(openAnonRequest(p, bob, { roomServer: true })?.request).toEqual({
      type: 'LOGIN',
      timestamp: TS,
      syncSince: 5,
      password: 'pw',
    });
  });

  it('regions / owner / basic with reply path (fw: helpers-BaseChatMesh.cpp:638-647, simple_repeater-MyMesh.cpp:584-589)', () => {
    for (const type of ['REGIONS', 'OWNER', 'BASIC'] as const) {
      const p = composeAnonRequest({
        self: alice,
        recipientPublicKey: bob.publicKey,
        tag: 4242,
        type,
        replyPath: fromHex('a1b2'),
        replyPathHashSize: 1,
      });
      if (!p) throw new Error('compose failed');
      expect(openAnonRequest(p, bob)?.request).toEqual({
        type,
        timestamp: 4242,
        replyPathHashSize: 1,
        replyPath: fromHex('a1b2'),
      });
    }
    const raw = composeAnonRequest({ self: alice, recipientPublicKey: bob.publicKey, tag: 1, data: Uint8Array.of(3, 0) });
    expect(raw && openAnonRequest(raw, bob)?.request).toMatchObject({ type: 'BASIC', timestamp: 1 });
  });
});

describe('GRP_TXT / GRP_DATA', () => {
  it('channel post "<name>: <text>" on Public and #hashtag (fw: helpers-BaseChatMesh.cpp:518-536)', () => {
    for (const ch of ['Public', '#test']) {
      const p = composeGroupText({ channel: ch, timestamp: TS, senderName: 'Alice', text: 'hi all' });
      if (!p) throw new Error('compose failed');
      expect(p.payload[0]).toBe(resolveChannel(ch).hash);
      const o = openGroupDatagram(p, ['#other', ch]);
      expect(o?.type).toBe('GRP_TXT');
      if (o?.type !== 'GRP_TXT') return;
      expect(o.channel.name).toBe(ch);
      expect(o.text).toMatchObject({ timestamp: TS, flags: 0, text: 'Alice: hi all', sender: 'Alice', message: 'hi all' });
      expect(openGroupDatagram(p, ['#other'])).toBeNull();
    }
  });

  it('truncates the message so prefix + text ≤ MAX_TEXT_LEN (fw: helpers-BaseChatMesh.cpp:527)', () => {
    const p = composeGroupText({ channel: 'Public', timestamp: TS, senderName: 'Al', text: 'y'.repeat(200) });
    const o = p && openGroupDatagram(p, ['Public']);
    expect(o?.type === 'GRP_TXT' && new TextEncoder().encode(o.text.text).length).toBe(MAX_TEXT_LEN);
  });

  it('GRP_DATA round-trips type and bytes (fw: helpers-BaseChatMesh.cpp:539-569)', () => {
    const secret = fromHex('00112233445566778899aabbccddeeff');
    const ch = { name: 'priv', secret };
    const p = composeGroupData({ channel: ch, dataType: 0xffff, data: Uint8Array.of(1, 2, 3) });
    const o = p && openGroupDatagram(p, [ch]);
    expect(o?.type === 'GRP_DATA' && o.groupData).toEqual({ dataType: 0xffff, data: Uint8Array.of(1, 2, 3) });
    expect(composeGroupData({ channel: ch, dataType: 1, data: new Uint8Array(166) })).toBeUndefined();
  });
});

describe('PATH return (fw: Mesh.cpp:442-486)', () => {
  it('carries the path and an ACK extra', () => {
    const ack = Uint8Array.of(1, 2, 3, 4, 0, 9);
    const p = createPathReturn(bob, alice.publicKey, ab, fromHex('1122'), 0x02, PAYLOAD_TYPE.ACK, ack, createPrng(1));
    if (!p) throw new Error('compose failed');
    const o = openPeerDatagram(p, alice, [{ publicKey: bob.publicKey }]);
    if (o?.type !== 'PATH') throw new Error('open failed');
    expect(o.path.pathLen).toBe(0x02);
    expect(o.path.path).toEqual(fromHex('1122'));
    expect(o.path.extraType).toBe(PAYLOAD_TYPE.ACK);
    expect(o.path.extra.subarray(0, 6)).toEqual(ack);
  });

  it('with no extra: 0xFF + 4 random bytes; 2-byte hashes keep their path_len', () => {
    const prng = createPrng(5);
    const p = createPathReturn(bob, alice.publicKey, ab, fromHex('aabbccdd'), 0x42, 0, new Uint8Array(0), prng);
    const o = p && openPeerDatagram(p, alice, [{ publicKey: bob.publicKey }]);
    if (o?.type !== 'PATH') throw new Error('open failed');
    expect(o.path.pathLen).toBe(0x42);
    expect(o.path.path).toEqual(fromHex('aabbccdd'));
    expect(o.data[5]).toBe(PATH_EXTRA_TYPE_NONE);
    expect(o.path.extraType).toBe(PATH_EXTRA_TYPE_NONE & 0x0f);
    expect(o.data.subarray(6, 10)).toEqual(createPrng(5).bytes(4));
  });

  it('too long → undefined (fw: Mesh.cpp:452)', () => {
    expect(
      createPathReturn(bob, alice.publicKey, ab, new Uint8Array(63), 63, 1, new Uint8Array(99), createPrng(1)),
    ).toBeUndefined();
    expect(
      createPathReturn(bob, alice.publicKey, ab, new Uint8Array(63), 63, 1, new Uint8Array(98), createPrng(1)),
    ).toBeDefined();
  });

  it('an invalid path_len inside the plaintext is rejected (fw: Mesh.cpp:163-166)', () => {
    const p = createPathReturn(bob, alice.publicKey, ab, new Uint8Array(4), 0xc1, 1, Uint8Array.of(1), createPrng(1));
    expect(p && openPeerDatagram(p, alice, [{ publicKey: bob.publicKey }])).toBeNull();
  });
});

describe('ACK / MULTIPART / TRACE / CONTROL / RAW', () => {
  it('ACK and multi-ACK (fw: Mesh.cpp:560-587)', () => {
    const ack = Uint8Array.of(0xde, 0xad, 0xbe, 0xef, 3, 7);
    expect(openAck(createAck(ack))).toEqual({ type: 'ACK', crc: 0xefbeadde, extra: Uint8Array.of(3, 7) });
    const m = createMultiAck(ack, 2);
    expect(m.payload[0]).toBe((2 << 4) | PAYLOAD_TYPE.ACK);
    expect(openAck(m)).toEqual({ type: 'ACK', crc: 0xefbeadde, extra: Uint8Array.of(3, 7), remaining: 2 });
  });

  it('TRACE header and on-air form (fw: Mesh.cpp:605-619, 698-704)', () => {
    expect(createTrace(1, 2, 0).payload).toEqual(fromHex('010000000200000000'));
    const p = composeTracePacket({ tag: 0x01020304, authCode: 5, flags: 1, pathHashes: fromHex('aabbccdd') });
    expect(p.routeType).toBe(ROUTE_TYPE.DIRECT);
    expect(openTrace(p)).toMatchObject({
      tag: 0x01020304,
      authCode: 5,
      flags: 1,
      pathHashes: fromHex('aabbccdd'),
      pathSnrs: new Uint8Array(0),
    });
  });

  it('CONTROL / RAW_CUSTOM limits (fw: Mesh.cpp:589-603, 621-635)', () => {
    expect(createControlData(new Uint8Array(185))).toBeUndefined();
    expect(createRawData(new Uint8Array(185))).toBeUndefined();
    const c = createControlData(Uint8Array.of(0x80, 0x02, 1, 0, 0, 0));
    expect(c && openPacket({ ...c, routeType: ROUTE_TYPE.DIRECT })).toMatchObject({
      type: 'CONTROL',
      control: { type: 'NODE_DISCOVER_REQ', typeFilter: 2, tag: 1 },
    });
    const r = createRawData(Uint8Array.of(1, 2));
    expect(r && openPacket(r)).toBeNull(); // flood RAW_CUSTOM is never delivered (fw: Mesh.cpp:293)
    expect(r && openPacket({ ...r, routeType: ROUTE_TYPE.DIRECT })).toEqual({
      type: 'RAW_CUSTOM',
      data: Uint8Array.of(1, 2),
    });
  });
});

describe('openPacket', () => {
  it('dispatches by type with the keys given', () => {
    const dm = composeTextMessage({
      self: alice,
      recipientPublicKey: bob.publicKey,
      secret: ab,
      timestamp: TS,
      attempt: 0,
      text: 'x',
    });
    const post = composeGroupText({ channel: 'Public', timestamp: TS, senderName: 'A', text: 'y' });
    const login = composeAnonLogin({ self: alice, recipientPublicKey: bob.publicKey, timestamp: TS, password: 'p' });
    if (!dm || !post || !login) throw new Error('compose failed');
    const keys = { self: bob, peers: [{ publicKey: alice.publicKey }], channels: ['Public'] };
    expect(openPacket(encodePacket(dm.packet), keys)?.type).toBe('TXT_MSG');
    expect(openPacket(post, keys)?.type).toBe('GRP_TXT');
    expect(openPacket(login, keys)?.type).toBe('ANON_REQ');
    expect(openPacket(dm.packet)).toBeNull();
    expect(openPacket(Uint8Array.of(0xff))).toBeNull();
  });
});

describe('resolveChannel', () => {
  it('Public, hashtag, hex, base64 and raw secrets (fw: helpers-BaseChatMesh.cpp:911-945)', () => {
    expect(resolveChannel('Public')).toEqual({ name: 'Public', secret: PUBLIC_CHANNEL.secret, hash: 0x11 });
    expect(resolveChannel('#test').secret.length).toBe(16);
    const hex = '00112233445566778899aabbccddeeff';
    expect(resolveChannel({ name: 'h', secret: hex }).secret).toEqual(fromHex(hex));
    expect(resolveChannel({ name: 'b', secret: 'izOH6cXN6mrJ5e26oRXNcg==' }).hash).toBe(0x11);
    expect(resolveChannel({ name: 'r', secret: new Uint8Array(32).fill(1) }).secret.length).toBe(32);
    expect(resolveChannel({ name: '#x' }).secret).toEqual(resolveChannel('#x').secret);
    expect(() => resolveChannel('general')).toThrow(TypeError);
    expect(() => resolveChannel({ name: 'bad', secret: 'nope' })).toThrow(TypeError);
    expect(() => resolveChannel({ name: 'bad', secret: new Uint8Array(8) })).toThrow(TypeError);
  });
});

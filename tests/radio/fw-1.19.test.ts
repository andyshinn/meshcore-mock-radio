/**
 * Companion radio behaviour that changed in firmware v1.19.0, per profile switch (src/profiles/types.ts
 * `CompanionFeatures`): each switch is checked on fw-1.19 and on fw-1.18 (fw-1.17 behaves like fw-1.18 for all of
 * them; see tests/profiles/profiles.test.ts). Cites: `fw-1.19:` = docs/firmware/v1.19.0/, `fw:` = the v1.18.0 copy.
 */
import { describe, expect, it } from 'vitest';
import { decodeFrame, encodeFrame, type Frame } from '../../src/codec/index.js';
import { CONTACT_FLAG, ERR_CODE } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { macThenDecrypt } from '../../src/crypto/cipher.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import { createIdentity } from '../../src/crypto/identity.js';
import type { InboundPacket } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { encodeAdvertData } from '../../src/packet/payloads/advertData.js';
import { decodeDatagram } from '../../src/packet/payloads/datagram.js';
import { decodePathPlain } from '../../src/packet/plain/path.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, FW_1_19_PROFILE, type RadioProfile } from '../../src/profiles/index.js';
import { cFixed, runCompanionCli } from '../../src/radio/cli.js';
import { handlers as contactHandlers } from '../../src/radio/handlers/contacts.js';
import { handlers as messagingHandlers } from '../../src/radio/handlers/messaging.js';
import { processAdvert } from '../../src/radio/receive/advert.js';
import { receivers } from '../../src/radio/receive/index.js';
import { RadioState } from '../../src/radio/state.js';
import type { ContactEntry } from '../../src/radio/types.js';
import { ByteWriter, concatBytes } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const enc = new TextEncoder();
const alice = createIdentity(createPrng(19).fork('alice'));
const ZERO_KEY = new Uint8Array(32);

const v119 = (o: Parameters<typeof makeTestContext>[0] = {}) => makeTestContext({ ...o, profile: FW_1_19_PROFILE });
const v118 = (o: Parameters<typeof makeTestContext>[0] = {}) => makeTestContext({ ...o, profile: FW_1_18_PROFILE });

function withAlice(h: TestHarness, init: Partial<ContactEntry> = {}): ContactEntry {
  const c = RadioState.newContact(alice.publicKey.slice(), { name: 'Alice', type: ADV_TYPE.CHAT, ...init });
  h.state.contacts.push(c);
  return c;
}

function inbound(o: { routeType?: Packet['routeType']; payloadType?: number; path?: Uint8Array } = {}): InboundPacket {
  const packet: Packet = {
    routeType: o.routeType ?? ROUTE_TYPE.DIRECT,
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
    rx: { snr: 2, rssi: -90, from: 'x', at: 0 },
    markDoNotRetransmit: () => {
      dnr = true;
    },
    get doNotRetransmit() {
      return dnr;
    },
  };
}

/** A decrypted TXT_MSG plaintext: ts, flags, body bytes, zero-padded to the AES block like MACThenDecrypt returns. */
function plain(ts: number, txtType: number, body: Uint8Array, attempt = 0): Uint8Array {
  const raw = new ByteWriter(5 + body.length)
    .u32(ts)
    .u8((txtType << 2) | (attempt & 3))
    .bytes(body)
    .finish();
  const out = new Uint8Array(Math.ceil((raw.length + 1) / 16) * 16); // at least one NUL after the text
  out.set(raw);
  return out;
}

// ---------------------------------------------------------------------------------------------
// txtMsgUtf8Validation (fw-1.19: helpers-BaseChatMesh.cpp:246-249)
// ---------------------------------------------------------------------------------------------

describe('inbound TXT_MSG text check (switch txtMsgUtf8Validation)', () => {
  function receive(h: TestHarness, c: ContactEntry, data: Uint8Array, ib = inbound()): void {
    receivers.peerData?.TXT_MSG?.(h.ctx, ib, c, h.ctx.sharedSecret(c), data);
  }
  const BAD_PLAIN = () => plain(100, TXT_TYPE.PLAIN, Uint8Array.of(0x68, 0x01, 0x69)); // "h\x01i"

  it('fw-1.19: a PLAIN text with a control character is dropped: no push, no ACK, lastmod unchanged', () => {
    const h = v119();
    const c = withAlice(h, { lastmod: 7 });
    receive(h, c, BAD_PLAIN());
    expect(h.state.offlineQueue).toEqual([]);
    expect(h.pushes).toEqual([]);
    expect(h.transmits).toEqual([]);
    expect(c.lastmod).toBe(7);
  });

  it('fw-1.18: the same message is queued and ACKed (fw: helpers-BaseChatMesh.cpp:236-257)', () => {
    const h = v118();
    const c = withAlice(h, { lastmod: 7 });
    receive(h, c, BAD_PLAIN());
    expect(h.offlineFrames()).toHaveLength(1);
    expect(h.transmits).toHaveLength(1); // the direct ACK (sendAckTo, out-path unknown → flood)
    expect(c.lastmod).not.toBe(7);
  });

  it('fw-1.19: non-zero bytes after the NUL drop it; the extended attempt byte does not', () => {
    const h = v119();
    const c = withAlice(h);
    receive(h, c, plain(100, TXT_TYPE.PLAIN, concatBytes(enc.encode('hi'), Uint8Array.of(0, 9))));
    expect(h.offlineFrames()).toHaveLength(1);
    expect(h.transmits).toHaveLength(1);
    receive(h, c, plain(101, TXT_TYPE.PLAIN, concatBytes(enc.encode('hi'), Uint8Array.of(0, 0, 9))));
    receive(h, c, plain(102, TXT_TYPE.PLAIN, concatBytes(enc.encode('hi'), Uint8Array.of(0, 3))));
    expect(h.offlineFrames()).toHaveLength(1);
    expect(h.transmits).toHaveLength(1);
  });

  it('fw-1.19: invalid UTF-8 (a cut character, a Latin-1 byte) is dropped; valid multi-byte text is accepted', () => {
    const h = v119();
    const c = withAlice(h);
    receive(h, c, plain(100, TXT_TYPE.PLAIN, Uint8Array.of(0x63, 0x61, 0x66, 0xe9))); // "caf\xe9"
    receive(h, c, plain(101, TXT_TYPE.PLAIN, Uint8Array.of(0x41, 0xe2, 0x82))); // "A" + cut "€"
    expect(h.offlineFrames()).toEqual([]);
    receive(h, c, plain(102, TXT_TYPE.PLAIN, enc.encode('café € 😀\tok\r\n')));
    expect(h.offlineFrames()).toEqual([expect.objectContaining({ text: 'café € 😀\tok\r\n' })]);
  });

  it('fw-1.19 SIGNED_PLAIN: the check starts at byte 9, so the 4-byte sender prefix may be anything', () => {
    const h = v119();
    const c = withAlice(h);
    receive(h, c, plain(100, TXT_TYPE.SIGNED_PLAIN, concatBytes(Uint8Array.of(0xff, 0x01, 0xc0, 0x00), enc.encode('post'))));
    expect(h.offlineFrames()).toEqual([expect.objectContaining({ txtType: TXT_TYPE.SIGNED_PLAIN, text: 'post' })]);
    expect(h.transmits).toHaveLength(1);
    receive(h, c, plain(101, TXT_TYPE.SIGNED_PLAIN, concatBytes(Uint8Array.of(1, 2, 3, 4), Uint8Array.of(0x70, 0x07))));
    expect(h.offlineFrames()).toHaveLength(1);
    expect(h.transmits).toHaveLength(1);
  });

  it('fw-1.19 CLI_COMMAND / CLI_DATA: an invalid text is neither run nor queued', () => {
    const h = v119();
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI });
    receive(h, c, plain(100, TXT_TYPE.CLI_COMMAND, Uint8Array.of(0x76, 0x65, 0x72, 0x1b))); // "ver\x1b"
    receive(h, c, plain(101, TXT_TYPE.CLI_DATA, Uint8Array.of(0x4f, 0x4b, 0xff)));
    expect(h.transmits).toEqual([]);
    expect(h.offlineFrames()).toEqual([]);
    receive(h, c, plain(102, TXT_TYPE.CLI_COMMAND, enc.encode('ver')));
    expect(h.transmits).toHaveLength(1); // the CLI_DATA reply
  });
});

// ---------------------------------------------------------------------------------------------
// cliReplyMaxBytes (fw-1.19: helpers-BaseChatMesh.cpp:272-274 temp[169]; fw: :263 temp[166])
// ---------------------------------------------------------------------------------------------

describe('remote CLI reply buffer (switch cliReplyMaxBytes)', () => {
  /** `board` answers the manufacturer verbatim (fw-1.19: companion_radio-MyMesh.cpp:2221-2223). */
  function boardReply(base: RadioProfile, manufacturerLen: number) {
    const profile: RadioProfile = { ...base, id: `${base.id}-long-board`, manufacturer: 'M'.repeat(manufacturerLen) };
    const h = makeTestContext({ profile });
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI });
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound(),
      c,
      h.ctx.sharedSecret(c),
      plain(100, TXT_TYPE.CLI_COMMAND, enc.encode('board')),
    );
    const tx = h.transmits[0];
    if (!tx) return { h, text: undefined };
    const d = decodeDatagram(tx.packet.payload);
    const p = macThenDecrypt(sharedSecret(alice, h.identity.publicKey), d.macAndData) as Uint8Array;
    const end = p.indexOf(0, 5);
    return { h, text: p.subarray(5, end < 0 ? p.length : end) };
  }

  it('fw-1.19: a 161- and a 162-byte reply are sent whole; 163 bytes do not fit a datagram, so nothing is sent (Mesh.cpp:488-490)', () => {
    expect(boardReply(FW_1_19_PROFILE, 161).text).toHaveLength(161);
    expect(boardReply(FW_1_19_PROFILE, 162).text).toHaveLength(162);
    const r = boardReply(FW_1_19_PROFILE, 163);
    expect(r.text).toBeUndefined();
    expect(r.h.warnings).toEqual([]); // 163 bytes fit temp[169]: no overflow
  });

  it('fw-1.18: the reply is cut to the 160 bytes temp[166] holds (firmware overflows; the mock cuts and warns)', () => {
    const r = boardReply(FW_1_18_PROFILE, 161);
    expect(r.text).toHaveLength(160);
    expect(r.h.warnings).toHaveLength(1);
    expect(boardReply(FW_1_18_PROFILE, 160).h.warnings).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// ackReturnPathRetry (fw-1.19: helpers-BaseChatMesh.cpp:383-395)
// ---------------------------------------------------------------------------------------------

describe('flooded ACK → return-path retry (switch ackReturnPathRetry)', () => {
  async function floodAck(h: TestHarness, c: ContactEntry, routeType: Packet['routeType'] = ROUTE_TYPE.FLOOD) {
    messagingHandlers.SEND_TXT_MSG?.(
      { type: 'SEND_TXT_MSG', txtType: 0, attempt: 0, timestamp: 1000, pubKeyPrefix: c.publicKey.slice(0, 6), text: 'hi' },
      h.ctx,
    );
    const { expectedAck } = h.replies[0] as { expectedAck: number };
    h.transmits.length = 0;
    const ib = inbound({ payloadType: PAYLOAD_TYPE.ACK, routeType, path: Uint8Array.of(0x21, 0x22) });
    receivers.ack?.(h.ctx, ib, expectedAck);
    return ib;
  }

  it('fw-1.19: a flooded ACK from a contact with a known out-path → reciprocal PATH, direct, after 3 s (:388-391, :397-401)', async () => {
    const h = v119();
    const c = withAlice(h, { outPathLen: 1, outPath: Uint8Array.of(0x44) });
    const ib = await floodAck(h, c);
    expect(h.pushes.map((p) => p.type)).toEqual(['SEND_CONFIRMED']);
    expect(ib.doNotRetransmit).toBe(true); // still marked, after the test (:393)
    expect(h.transmits).toHaveLength(1);
    const t = h.transmits[0] as (typeof h.transmits)[number];
    expect(t.route).toEqual({ route: 'direct', outPath: Uint8Array.of(0x44), outPathLen: 1, delayMs: 3000 });
    expect(t.packet.payloadType).toBe(PAYLOAD_TYPE.PATH);
    const d = decodeDatagram(t.packet.payload);
    const p = macThenDecrypt(sharedSecret(alice, h.identity.publicKey), d.macAndData) as Uint8Array;
    const path = decodePathPlain(p);
    expect(path.path).toEqual(Uint8Array.of(0x21, 0x22)); // the path the ACK came by
    expect(path.extraTypeRaw).toBe(0xff); // no extra: dummy type 0xFF + 4 random bytes (fw: Mesh.cpp:475-477)
  });

  it('fw-1.19: no retry for a direct ACK or when the out-path is unknown', async () => {
    const h1 = v119();
    await floodAck(h1, withAlice(h1, { outPathLen: 1, outPath: Uint8Array.of(0x44) }), ROUTE_TYPE.DIRECT);
    expect(h1.transmits).toEqual([]);
    const h2 = v119();
    await floodAck(h2, withAlice(h2, { outPathLen: OUT_PATH_UNKNOWN }));
    expect(h2.transmits).toEqual([]);
  });

  it('fw-1.18 / fw-1.17: never (mark first, the header then reads TRANSPORT_DIRECT; fw: :376-381)', async () => {
    for (const profile of [FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const h = makeTestContext({ profile });
      const ib = await floodAck(h, withAlice(h, { outPathLen: 1, outPath: Uint8Array.of(0x44) }));
      expect(ib.doNotRetransmit).toBe(true);
      expect(h.transmits, profile.id).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------------------------
// skipEmptyContactSlots (fw-1.19: helpers-BaseChatMesh.cpp:132, :212, :895, :913)
// ---------------------------------------------------------------------------------------------

describe('empty (all-zero key) contact slots (switch skipEmptyContactSlots)', () => {
  type KeyCmd = { type: 'GET_CONTACT_BY_KEY' | 'REMOVE_CONTACT' | 'SHARE_CONTACT'; publicKey: Uint8Array };
  const run = (h: TestHarness, cmd: KeyCmd) => contactHandlers[cmd.type]?.(cmd as never, h.ctx);
  const addZero = (h: TestHarness) =>
    contactHandlers.ADD_UPDATE_CONTACT?.(
      {
        type: 'ADD_UPDATE_CONTACT',
        publicKey: ZERO_KEY,
        advType: ADV_TYPE.CHAT,
        flags: 0,
        outPathLen: OUT_PATH_UNKNOWN,
        outPath: new Uint8Array(0),
        name: 'zero',
        lastAdvertTimestamp: 0,
      },
      h.ctx,
    );

  it('fw-1.19: GET_CONTACT_BY_KEY / REMOVE_CONTACT / SHARE_CONTACT of 32 zero bytes → ERR NOT_FOUND; slots untouched', () => {
    const h = v119();
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: ZERO_KEY });
    run(h, { type: 'REMOVE_CONTACT', publicKey: ZERO_KEY });
    run(h, { type: 'SHARE_CONTACT', publicKey: ZERO_KEY });
    expect(h.replies).toEqual(Array(3).fill({ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }));
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots());
  });

  it('fw-1.18: the same key finds reserved slot 0 (fw: helpers-BaseChatMesh.cpp:874-880)', () => {
    const h = v118();
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: ZERO_KEY });
    run(h, { type: 'REMOVE_CONTACT', publicKey: ZERO_KEY });
    expect(h.replies.map((r) => r.type)).toEqual(['CONTACT', 'OK']);
    expect(h.state.anonContacts).toHaveLength(7);
  });

  it('fw-1.19: SEND_TXT_MSG to a zero prefix → ERR NOT_FOUND (fw-1.18 sends it to slot 0)', () => {
    const send = (h: TestHarness) =>
      messagingHandlers.SEND_TXT_MSG?.(
        { type: 'SEND_TXT_MSG', txtType: 0, attempt: 0, timestamp: 1, pubKeyPrefix: new Uint8Array(6), text: 'x' },
        h.ctx,
      );
    const h = v119();
    send(h);
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    const o = v118();
    send(o);
    expect(o.replies[0]?.type).toBe('SENT');
  });

  it('fw-1.19: ADD_UPDATE_CONTACT with a zero key never finds the entry it added: each call appends another', () => {
    const h = v119();
    addZero(h);
    addZero(h);
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'OK' }]);
    expect(h.state.contacts.map((c) => c.name)).toEqual(['zero', 'zero']);
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots());
    h.replies.length = 0;
    run(h, { type: 'REMOVE_CONTACT', publicKey: ZERO_KEY }); // removeContact skips them too (:913)
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    expect(h.state.removeContact(h.state.contacts[0] as ContactEntry, true)).toBe(false);
  });

  it('fw-1.18: it updates reserved slot 0 in place (lookup finds the free slot first)', () => {
    const h = v118();
    addZero(h);
    addZero(h);
    expect(h.state.contacts).toEqual([]);
    expect(h.state.anonContacts[0]).toMatchObject({ name: 'zero', type: ADV_TYPE.CHAT });
  });

  it('onAdvertRecv: fw-1.19 does not match a zero-key entry (replay check skipped); fw-1.18 does (fw-1.19: :132)', () => {
    const appData = encodeAdvertData({ type: ADV_TYPE.CHAT, name: 'Z' });
    const pkt: Packet = {
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.ADVERT,
      payloadVersion: 0,
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload: new Uint8Array(101 + appData.length),
    };
    const outcome = (h: TestHarness) => {
      // a zero-key CHAT entry in reserved slot 0 (what fw-1.18's ADD_UPDATE_CONTACT leaves behind), newer than the advert
      Object.assign(h.state.anonContacts[0] as ContactEntry, { type: ADV_TYPE.CHAT, lastAdvertTimestamp: 500 });
      return processAdvert(h.ctx, pkt, { publicKey: ZERO_KEY, timestamp: 100, appData }, { autoAdd: true });
    };
    expect(outcome(v118())).toBe('replay');
    expect(outcome(v119())).toBe('added');
  });
});

// ---------------------------------------------------------------------------------------------
// contactNameTerminated (fw-1.19: companion_radio-MyMesh.cpp:204-205)
// ---------------------------------------------------------------------------------------------

describe('ADD_UPDATE_CONTACT name[31] = 0 (switch contactNameTerminated)', () => {
  function add(h: TestHarness, name: string, nameBytes?: Uint8Array) {
    contactHandlers.ADD_UPDATE_CONTACT?.(
      {
        type: 'ADD_UPDATE_CONTACT',
        publicKey: alice.publicKey,
        advType: ADV_TYPE.CHAT,
        flags: 0,
        outPathLen: OUT_PATH_UNKNOWN,
        outPath: new Uint8Array(0),
        name,
        ...(nameBytes ? { nameBytes } : {}),
        lastAdvertTimestamp: 0,
      },
      h.ctx,
    );
    contactHandlers.GET_CONTACT_BY_KEY?.({ type: 'GET_CONTACT_BY_KEY', publicKey: alice.publicKey }, h.ctx);
    // through the wire encoding, which is where strzcpy cuts the name
    return decodeFrame(encodeFrame(h.replies.at(-1) as Frame)) as { name: string };
  }
  const N32 = 'abcdefghijklmnopqrstuvwxyz012345'; // 32 bytes, no NUL in the field

  it('fw-1.19: a 32-byte name is stored as its first 31 bytes; fw-1.18 / fw-1.17 keep all 32', () => {
    const h = v119();
    add(h, N32);
    expect(h.state.contacts[0]?.name).toBe(N32.slice(0, 31));
    for (const profile of [FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const o = makeTestContext({ profile });
      add(o, N32);
      expect(o.state.contacts[0]?.name, profile.id).toBe(N32);
    }
  });

  it('the CONTACT record carries 31 bytes either way (strzcpy, fw: companion_radio-MyMesh.cpp:181)', () => {
    expect(add(v119(), N32).name).toBe(N32.slice(0, 31));
    expect(add(v118(), N32).name).toBe(N32.slice(0, 31));
  });

  it('fw-1.19: the cut is bytewise, so a 2-byte character at bytes 30-31 is split (raw bytes kept)', () => {
    const h = v119();
    const name = `${'x'.repeat(30)}é`; // 32 bytes
    add(h, name);
    const c = h.state.contacts[0] as ContactEntry;
    expect(c.nameBytes).toEqual(concatBytes(enc.encode('x'.repeat(30)), Uint8Array.of(0xc3)));
  });

  it('shorter names are unchanged on fw-1.19', () => {
    const h = v119();
    add(h, 'Alice');
    expect(h.state.contacts[0]?.name).toBe('Alice');
  });
});

// ---------------------------------------------------------------------------------------------
// channelTxtLengthGuard (fw-1.19: companion_radio-MyMesh.cpp:1167)
// ---------------------------------------------------------------------------------------------

describe('SEND_CHANNEL_TXT_MSG len >= 7 (switch channelTxtLengthGuard)', () => {
  const send = (h: TestHarness, shortFrame: boolean) =>
    messagingHandlers.SEND_CHANNEL_TXT_MSG?.(
      {
        type: 'SEND_CHANNEL_TXT_MSG',
        txtType: 0,
        channelIdx: 0,
        timestamp: 0,
        text: '',
        ...(shortFrame ? { shortFrame } : {}),
      },
      h.ctx,
    );
  const PUBLIC = { name: 'Public', secret: new Uint8Array(16).fill(1), hash: 1 };

  it('fw-1.19: a short frame → ERR UNSUPPORTED_CMD, nothing sent; a 7-byte frame (empty text) is sent', () => {
    const h = v119({ channels: [PUBLIC] });
    send(h, true);
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    expect(h.transmits).toEqual([]);
    send(h, false);
    expect(h.replies.at(-1)).toEqual({ type: 'OK' });
    expect(h.transmits).toHaveLength(1);
  });

  it('fw-1.18 / fw-1.17: no guard — the zero-filled header is sent with an empty text', () => {
    for (const profile of [FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const h = makeTestContext({ profile, channels: [PUBLIC] });
      send(h, true);
      expect(h.replies, profile.id).toEqual([{ type: 'OK' }]);
      expect(h.transmits).toHaveLength(1);
    }
  });

  it('a profile whose override is explicitly undefined keeps the fw-1.19 guard; explicit false turns it off', () => {
    const custom = (channelTxtLengthGuard: boolean | undefined): RadioProfile => ({
      ...FW_1_19_PROFILE,
      id: 'custom',
      features: { channelTxtLengthGuard } as Partial<import('../../src/profiles/index.js').CompanionFeatures>,
    });
    const h = makeTestContext({ profile: custom(undefined), channels: [PUBLIC] });
    send(h, true);
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    const off = makeTestContext({ profile: custom(false), channels: [PUBLIC] });
    send(off, true);
    expect(off.replies).toEqual([{ type: 'OK' }]);
  });
});

// ---------------------------------------------------------------------------------------------
// Companion CLI (fw-1.19: companion_radio-MyMesh.cpp:2070-2390)
// ---------------------------------------------------------------------------------------------

describe('companion CLI fw-1.19 commands', () => {
  const cli = (h: TestHarness, text: string) => runCompanionCli(h.ctx, text, 0);
  const reply = (h: TestHarness, text: string) => {
    const r = cli(h, text);
    expect(r.handled, text).toBe(true);
    return r.reply;
  };

  describe('tz.offset float (switch cliTzOffsetFloat; fw-1.19: :2258-2273)', () => {
    it('get: "%.2f" for an odd number of quarter hours, else "%.1f"; the default prints "> 0.0"', () => {
      const h = v119();
      expect(reply(h, 'get tz.offset')).toBe('> 0.0');
      const cases: [string, string][] = [
        ['5.5', '> 5.5'],
        ['5.75', '> 5.75'],
        ['-3.25', '> -3.25'],
        ['10', '> 10.0'],
        ['-12', '> -12.0'],
        ['14', '> 14.0'],
        ['1.3', '> 1.3'], // float 1.29999995 → "%.1f"
        ['0.125', '> 0.1'], // q = 0.5 is not an integer → "%.1f"
        ['-0', '> -0.0'],
        ['  +2.5e0x', '> 2.5'], // atof: leading space, sign, exponent; stops at "x"
      ];
      for (const [arg, out] of cases) {
        expect(reply(h, `set tz.offset ${arg}`), arg).toBe('OK');
        expect(reply(h, 'get tz.offset'), arg).toBe(out);
      }
    });

    it('set: out of -12..14 → error and unchanged; a NaN passes the range check and prints "nan"', () => {
      const h = v119();
      reply(h, 'set tz.offset 3');
      for (const arg of ['14.5', '-12.25', 'inf', '-inf']) {
        expect(reply(h, `set tz.offset ${arg}`), arg).toBe('Error, must be from -12 to +14');
      }
      expect(reply(h, 'get tz.offset')).toBe('> 3.0');
      expect(reply(h, 'set tz.offset nan')).toBe('OK');
      expect(reply(h, 'get tz.offset')).toBe('> nan');
      expect(reply(h, 'set tz.offset abc')).toBe('OK'); // atof → 0
      expect(reply(h, 'get tz.offset')).toBe('> 0.0');
    });

    it('fw-1.18: int8_t, truncated, "%d" (fw: :2194-2208)', () => {
      const h = v118();
      expect(reply(h, 'get tz.offset')).toBe('> 0');
      expect(reply(h, 'set tz.offset 5.75')).toBe('OK');
      expect(reply(h, 'get tz.offset')).toBe('> 5');
      expect(reply(h, 'set tz.offset 14.5')).toBe('OK'); // truncated to 14 before the range check
      expect(reply(h, 'get tz.offset')).toBe('> 14');
    });

    it('cFixed: printf "%.Nf" of a float', () => {
      expect(cFixed(Math.fround(1.3), 1)).toBe('1.3');
      expect(cFixed(-0, 1)).toBe('-0.0');
      expect(cFixed(-0.04, 1)).toBe('-0.0');
      expect(cFixed(Number.NaN, 2)).toBe('nan');
      expect(cFixed(Number.NEGATIVE_INFINITY, 1)).toBe('-inf');
    });
  });

  describe('ble.name (switch cliBleName; fw-1.19: :2144-2167)', () => {
    it('default "MeshCore-<node name>"; set / get / reset; raw bytes cut at 31', () => {
      const h = v119({ prefs: { nodeName: 'Base' } });
      expect(reply(h, 'get ble.name')).toBe('> MeshCore-Base');
      expect(reply(h, 'set ble.name My Radio')).toBe('> BLE name is now My Radio (reboot to apply)');
      expect(reply(h, 'get ble.name')).toBe('> My Radio');
      expect(reply(h, 'set ble.name bad,name')).toBe('Error, bad chars');
      expect(reply(h, 'get ble.name')).toBe('> My Radio');
      expect(reply(h, `set ble.name ${'n'.repeat(40)}`)).toBe(`> BLE name is now ${'n'.repeat(31)} (reboot to apply)`);
      expect(reply(h, 'set ble.name')).toBe('> BLE name reset to MeshCore-Base (reboot to apply)');
      expect(reply(h, 'get ble.name')).toBe('> MeshCore-Base');
      expect(reply(h, 'set ble.name ')).toBe('> BLE name is now  (reboot to apply)'); // empty → default again
      expect(reply(h, 'get ble.name')).toBe('> MeshCore-Base');
    });

    it('a cut multi-byte character is echoed as raw bytes', () => {
      const h = v119();
      const r = cli(h, `set ble.name ${'x'.repeat(30)}é`);
      expect(r.replyBytes).toEqual(
        concatBytes(
          enc.encode('> BLE name is now '),
          enc.encode('x'.repeat(30)),
          Uint8Array.of(0xc3),
          enc.encode(' (reboot to apply)'),
        ),
      );
    });

    it('fw-1.18: not a command', () => {
      const h = v118();
      for (const c of ['get ble.name', 'set ble.name X', 'set ble.name']) expect(cli(h, c).handled, c).toBe(false);
    });
  });

  describe('adc.multiplier (switch cliAdcMultiplier; fw-1.19: :2231-2256, MeshCore.h:49-50)', () => {
    it('the mock board has no adjustable ADC: in-range → "Error: unsupported", out of range → range error', () => {
      const h = v119();
      expect(reply(h, 'get adc.multiplier')).toBe('Error: unsupported');
      expect(reply(h, 'set adc.multiplier 1.5')).toBe('Error: unsupported');
      expect(reply(h, 'set adc.multiplier 0')).toBe('Error: unsupported');
      expect(reply(h, 'set adc.multiplier nan')).toBe('Error: unsupported'); // NaN passes the range test
      expect(reply(h, 'set adc.multiplier 10.5')).toBe('Error, must be from 0 to 10');
      expect(reply(h, 'set adc.multiplier -1')).toBe('Error, must be from 0 to 10');
    });

    it('fw-1.18: not a command', () => {
      const h = v118();
      expect(cli(h, 'get adc.multiplier').handled).toBe(false);
      expect(cli(h, 'set adc.multiplier 1').handled).toBe(false);
    });
  });

  describe('gps … (switch cliGpsCommands; fw-1.19: helpers-CommonGpsPrefs.cpp:81-319, no location provider)', () => {
    it('provider commands → "Error, gps provider not found"; on/off → "Error, gps toggle not found"', () => {
      const h = v119();
      const none = 'Error, gps provider not found';
      for (const c of [
        'gps',
        'gps fix',
        'gps once',
        'gps once -s',
        'gps firstfix',
        'gps firstfix 60',
        'gps sync',
        'gps fix_stats',
        'gps diag',
      ]) {
        expect(reply(h, c), c).toBe(none);
      }
      for (const c of ['gps on', 'gps off', 'gps onwards', 'gps offset'])
        expect(reply(h, c), c).toBe('Error, gps toggle not found');
    });

    it('gps period: reads the saved period (0); setting parses the duration before needing the provider', () => {
      const h = v119();
      expect(reply(h, 'gps period')).toBe('> 0 (continuous)');
      for (const v of ['0', '30', '5m', '2h', '1d', '10s', ' 7', '-5', 'm']) {
        expect(reply(h, `gps period ${v}`), v).toBe('Error, gps provider not found');
      }
      for (const v of ['', 'x', '5x', '5mm', '5 m', ' '])
        expect(reply(h, `gps period ${v}`), v).toBe('Error, invalid gps period');
      expect(reply(h, 'gps period')).toBe('> 0 (continuous)');
    });

    it('GPS_GUARD commands and other gps words are not handled; neither is anything on fw-1.18', () => {
      const h = v119();
      for (const c of ['gps guard', 'gps fence', 'gps ref', 'gps foo', 'gpsx']) expect(cli(h, c).handled, c).toBe(false);
      const o = v118();
      for (const c of ['gps', 'gps on', 'gps period']) expect(cli(o, c).handled, c).toBe(false);
    });
  });

  it('build-flag gated: buzzer (PIN_BUZZER, off by default) and ui.* (DISPLAY_CLASS) are not in the mock build', () => {
    const h = v119();
    for (const c of ['get buzzer', 'set buzzer off', 'get ui.show_clock', 'set ui.show_clock 1', 'get ui.gps_action']) {
      expect(cli(h, c).handled, c).toBe(false);
    }
  });

  it('the "XX|" prefix is reflected on the new commands too', () => {
    const h = v119();
    expect(reply(h, 'AB|get tz.offset')).toBe('AB|> 0.0');
    expect(reply(h, 'AB|gps')).toBe('AB|Error, gps provider not found');
  });
});

/** A hand-written profile may still mix behaviours: missing switches fall back to fw-1.19. */
it('a partial profile resolves the new switches to fw-1.19', () => {
  const custom: RadioProfile = { ...FW_1_18_PROFILE, id: 'custom', features: { cliTzOffsetFloat: true } };
  const h = makeTestContext({ profile: custom });
  expect(runCompanionCli(h.ctx, 'get tz.offset', 0).reply).toBe('> 0.0');
  expect(runCompanionCli(h.ctx, 'gps', 0).reply).toBe('Error, gps provider not found');
});

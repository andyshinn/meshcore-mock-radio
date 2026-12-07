/**
 * The companion radio's own CLI (`MyMesh::handleCommand`, fw: companion_radio-MyMesh.cpp:2079-2211) and the radio's
 * CLI text receive branches (helpers-BaseChatMesh.cpp:256-289; fw-1.17 reciprocal path on CLI_DATA, upstream
 * companion-v1.17.1 src/helpers/BaseChatMesh.cpp:258-263).
 */
import { describe, expect, it } from 'vitest';
import { CONTACT_FLAG } from '../../src/constants/companion.js';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { macThenDecrypt } from '../../src/crypto/cipher.js';
import { sharedSecret } from '../../src/crypto/ecdh.js';
import { createIdentity } from '../../src/crypto/identity.js';
import type { InboundPacket } from '../../src/mesh/types.js';
import { encodePacket, type Packet } from '../../src/packet/packet.js';
import { decodeDatagram } from '../../src/packet/payloads/datagram.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, FW_1_19_PROFILE } from '../../src/profiles/index.js';
import { atoi, companionCliPrefs, runCompanionCli } from '../../src/radio/cli.js';
import { receivers } from '../../src/radio/receive/index.js';
import { RadioState } from '../../src/radio/state.js';
import type { ContactEntry } from '../../src/radio/types.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const alice = createIdentity(createPrng(5).fork('alice'));

const cli = (h: TestHarness, text: string, ts = 0) => runCompanionCli(h.ctx, text, ts);

describe('runCompanionCli (fw: companion_radio-MyMesh.cpp:2079-2211)', () => {
  it('leading spaces skipped; "XX|" prefix reflected (only when strlen > 4), also on unknown commands', () => {
    const h = makeTestContext();
    expect(cli(h, '   ver').reply).toBe(`${h.ctx.profile.fwVersion} (Build: ${h.ctx.profile.buildDate})`);
    expect(cli(h, '01|board')).toEqual({ handled: true, reply: `01|${h.ctx.profile.manufacturer}` });
    expect(cli(h, '01|zzz')).toEqual({ handled: false, reply: '01|' });
    expect(cli(h, 'ab|x')).toEqual({ handled: false, reply: '' }); // strlen 4 → no prefix
  });

  it('set name / get name: bad chars rejected (AdvertDataParser::isValidName), 31-byte cap', () => {
    const h = makeTestContext();
    expect(cli(h, 'set name a:b').reply).toBe('Error, bad chars');
    expect(cli(h, 'set name Base Camp').reply).toBe('OK');
    expect(cli(h, 'get name').reply).toBe('> Base Camp');
    cli(h, `set name ${'x'.repeat(40)}`);
    expect(h.state.prefs.nodeName).toBe('x'.repeat(31));
    // StrHelper::strncpy cuts bytewise (fw: :2112): 30 'x' + "é" keeps the lead byte c3 (raw in nodeNameBytes)
    cli(h, `set name ${'x'.repeat(30)}é`);
    expect(h.state.prefs.nodeNameBytes).toEqual(new Uint8Array([...new Array(30).fill(0x78), 0xc3]));
    expect(cli(h, 'get name').replyBytes).toEqual(new Uint8Array([0x3e, 0x20, ...new Array(30).fill(0x78), 0xc3]));
  });

  it('set pin: atoi, no range check, "%06d"', () => {
    const h = makeTestContext();
    expect(cli(h, 'set pin 1234').reply).toBe('> pin is now 001234');
    expect(h.state.prefs.blePin).toBe(1234);
    expect(cli(h, 'set pin abc').reply).toBe('> pin is now 000000');
    expect(atoi('  -12x')).toBe(-12);
  });

  it('get/set tz.offset: int8 from atof, range -12..14', () => {
    const h = makeTestContext();
    expect(cli(h, 'get tz.offset').reply).toBe('> 0');
    expect(cli(h, 'set tz.offset -5.9').reply).toBe('OK');
    expect(companionCliPrefs(h.state).tzOffset).toBe(-5);
    expect(cli(h, 'get tz.offset').reply).toBe('> -5');
    expect(cli(h, 'set tz.offset 15').reply).toBe('Error, must be from -12 to +14');
  });

  it('radio prefs go through CommonRadioPrefs (shared with the repeater CLI) over the radio prefs', () => {
    const h = makeTestContext();
    const r = cli(h, 'set multi.acks 1');
    expect(r.handled).toBe(true);
    expect(h.state.prefs.multiAcks).toBe(1);
    expect(cli(h, 'get multi.acks').reply).toBe('> 1');
  });

  it('reboot → ctx.reboot(), no reply; poweroff → not implemented + warning', () => {
    const h = makeTestContext();
    expect(cli(h, 'reboot')).toEqual({ handled: true, reply: '', rebooted: true });
    expect(h.rebooted).toBe(1);
    expect(cli(h, 'poweroff').reply).toBe('mock: not implemented: poweroff');
    expect(h.warnings).toEqual(['mock: not implemented: poweroff']);
  });
});

// ---------------------------------------------------------------------------------------------
// Inbound CLI text (receive/txtMsg.ts CLI branches)
// ---------------------------------------------------------------------------------------------

function withAlice(h: TestHarness, init: Partial<ContactEntry> = {}): ContactEntry {
  const c = RadioState.newContact(alice.publicKey.slice(), { name: 'Alice', type: ADV_TYPE.CHAT, ...init });
  h.state.contacts.push(c);
  return c;
}

function inbound(routeType: Packet['routeType'] = ROUTE_TYPE.DIRECT, path = new Uint8Array(0)): InboundPacket {
  const packet: Packet = {
    routeType,
    payloadType: PAYLOAD_TYPE.TXT_MSG,
    payloadVersion: 0,
    pathHashSize: 1,
    path,
    payload: new Uint8Array(20),
  };
  return {
    packet,
    raw: encodePacket(packet),
    rx: { snr: 1, rssi: -90, from: 'a', at: 0 },
    markDoNotRetransmit() {},
    doNotRetransmit: false,
  };
}

function txt(ts: number, type: number, text: string | Uint8Array): Uint8Array {
  const t = typeof text === 'string' ? new TextEncoder().encode(text) : text;
  const out = new Uint8Array(Math.ceil((5 + t.length) / 16) * 16);
  out.set(
    new ByteWriter(5 + t.length)
      .u32(ts)
      .u8(type << 2)
      .bytes(t)
      .finish(),
  );
  return out;
}

describe('CLI_COMMAND / CLI_DATA receive (helpers-BaseChatMesh.cpp:256-289)', () => {
  it('REMOTE_CLI contact: reply TXT_MSG {nowUnique (+1 if equal), CLI_DATA << 2, text} direct after 600 ms', () => {
    const h = makeTestContext();
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI, outPathLen: 1, outPath: Uint8Array.of(0x31) });
    const now = h.rtc.now();
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(now, TXT_TYPE.CLI_COMMAND, 'XY|get name'));
    expect(h.transmits).toHaveLength(1);
    expect(h.transmits[0]?.route).toEqual({ route: 'direct', outPath: Uint8Array.of(0x31), outPathLen: 1, delayMs: 600 });
    const d = decodeDatagram(h.transmits[0]?.packet.payload as Uint8Array);
    const plain = macThenDecrypt(sharedSecret(alice, h.identity.publicKey), d.macAndData) as Uint8Array;
    const ts = new DataView(plain.buffer, plain.byteOffset).getUint32(0, true);
    expect(ts).toBe(now + 1); // nowUnique() == sender timestamp → +1 (fw: :274-277)
    expect(plain[4]).toBe(TXT_TYPE.CLI_DATA << 2);
    const text = new TextDecoder().decode(plain.subarray(5, plain.indexOf(0, 5)));
    expect(text).toBe(`XY|> ${h.state.prefs.nodeName}`);
    expect(h.state.offlineQueue).toHaveLength(0);
  });

  it('REMOTE_CLI `set name` keeps the raw char* bytes; `get name` replies with them (fw: companion_radio-MyMesh.cpp:2112, :2121)', () => {
    const h = makeTestContext();
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI });
    const enc = new TextEncoder();
    const latin1 = Uint8Array.of(0x43, 0x61, 0x66, 0xe9); // "Caf" + 0xE9
    const cmd = new Uint8Array([...enc.encode('set name '), ...latin1]);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(1, TXT_TYPE.CLI_COMMAND, cmd));
    expect(h.state.prefs.nodeNameBytes).toEqual(latin1);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(2, TXT_TYPE.CLI_COMMAND, 'get name'));
    const d = decodeDatagram(h.transmits[1]?.packet.payload as Uint8Array);
    const plain = macThenDecrypt(sharedSecret(alice, h.identity.publicKey), d.macAndData) as Uint8Array;
    expect(plain.subarray(5, plain.indexOf(0, 5))).toEqual(new Uint8Array([...enc.encode('> '), ...latin1]));
  });

  it('unknown remote command → "Unknown command", flooded when the out-path is unknown', () => {
    const h = makeTestContext();
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI });
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(1, TXT_TYPE.CLI_COMMAND, 'frob'));
    expect(h.transmits[0]?.route).toEqual({ route: 'flood', delayMs: 600 });
    const d = decodeDatagram(h.transmits[0]?.packet.payload as Uint8Array);
    const plain = macThenDecrypt(sharedSecret(alice, h.identity.publicKey), d.macAndData) as Uint8Array;
    expect(new TextDecoder().decode(plain.subarray(5, 5 + 15))).toBe('Unknown command');
  });

  it('without REMOTE_CLI the command is queued for the app and nothing is sent', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(1, TXT_TYPE.CLI_COMMAND, 'ver'));
    expect(h.transmits).toHaveLength(0);
    expect(h.offlineFrames()).toMatchObject([{ type: 'CONTACT_MSG_RECV', txtType: TXT_TYPE.CLI_COMMAND, text: 'ver' }]);
  });

  it('fw-1.17: CLI_COMMAND ignored; flooded CLI_DATA queued AND answered with a reciprocal PATH (no extra)', () => {
    const h = makeTestContext({ profile: FW_1_17_PROFILE });
    const c = withAlice(h, { flags: CONTACT_FLAG.REMOTE_CLI });
    receivers.peerData?.TXT_MSG?.(h.ctx, inbound(), c, h.ctx.sharedSecret(c), txt(1, TXT_TYPE.CLI_COMMAND, 'ver'));
    expect(h.transmits).toHaveLength(0);
    expect(h.state.offlineQueue).toHaveLength(0);
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound(ROUTE_TYPE.FLOOD, Uint8Array.of(0x44)),
      c,
      h.ctx.sharedSecret(c),
      txt(2, TXT_TYPE.CLI_DATA, 'ok'),
    );
    expect(h.offlineFrames()).toMatchObject([{ txtType: TXT_TYPE.CLI_DATA, text: 'ok' }]);
    expect(h.transmits).toHaveLength(1);
    expect(h.transmits[0]?.route).toEqual({ route: 'flood' });
    expect(h.transmits[0]?.packet.payloadType).toBe(PAYLOAD_TYPE.PATH);
  });

  it('fw-1.18: a flooded CLI_DATA gets no reciprocal path', () => {
    const h = makeTestContext();
    const c = withAlice(h);
    receivers.peerData?.TXT_MSG?.(
      h.ctx,
      inbound(ROUTE_TYPE.FLOOD),
      c,
      h.ctx.sharedSecret(c),
      txt(2, TXT_TYPE.CLI_DATA, 'ok'),
    );
    expect(h.transmits).toHaveLength(0);
  });
});

describe('companion CLI radio prefs (CommonRadioPrefs, fw: companion_radio-MyMesh.cpp:2089; fw-1.19: :2080)', () => {
  it('fw-1.19 (cliNumericRadioArgs): "nan" / "inf" fail looksLikeANumber (fw-1.19: helpers-CommonRadioPrefs.cpp:88, :106)', () => {
    const h = makeTestContext({ profile: FW_1_19_PROFILE });
    expect(cli(h, 'set af nan').reply).toBe('ERROR: af must be 0-9');
    expect(cli(h, 'set af -nan').reply).toBe('ERROR: af must be 0-9');
    expect(cli(h, 'set dutycycle nan').reply).toBe('ERROR: dutycycle must be 1-100');
    expect(cli(h, 'set dutycycle inf').reply).toBe('ERROR: dutycycle must be 1-100');
    expect(h.state.prefs.airtimeFactor).toBe(1);
    expect(cli(h, 'set af 2').reply).toBe('OK');
    expect(cli(h, 'set af .5').reply).toBe('OK'); // '.' counts as a number start (fw-1.19: :14-18)
  });

  it('fw-1.18: no guard — strtof / atof read "nan", which passes the range checks (upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:69-75, :88-90)', () => {
    const h = makeTestContext({ profile: FW_1_18_PROFILE });
    expect(cli(h, 'set af nan').reply).toBe('OK');
    expect(h.state.prefs.airtimeFactor).toBeNaN();
    expect(cli(h, 'set dutycycle nan').reply).toMatch(/^OK - /);
    // "inf" still fails the dutycycle range (atof → inf > 100)
    expect(cli(h, 'set dutycycle inf').reply).toBe('ERROR: dutycycle must be 1-100');
  });

  it('get tx: fw-1.19 (cliSignedTxPower) int8 "> -9"; fw-1.18 uint8_t getTxPower "> 247" (fw: companion_radio-NodePrefs.h:105)', () => {
    const v119 = makeTestContext({ profile: FW_1_19_PROFILE });
    const v118 = makeTestContext({ profile: FW_1_18_PROFILE });
    for (const h of [v119, v118]) h.state.prefs.txPowerDbm = -9;
    expect(cli(v119, 'get tx').reply).toBe('> -9'); // fw-1.19: helpers-CommonRadioPrefs.cpp:153-155
    expect(cli(v118, 'get tx').reply).toBe('> 247'); // upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:137-139
    expect(cli(v119, '01|get tx').reply).toBe('01|> -9');
  });

  it('fw-1.17 has no companion CLI; its switches match fw-1.18', () => {
    expect(FW_1_17_PROFILE.features).toMatchObject({ cliNumericRadioArgs: false, cliSignedTxPower: false });
  });
});

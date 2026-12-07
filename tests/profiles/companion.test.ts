/**
 * Firmware profiles end to end through `createWorld({ profile })` and a MockRadio on the in-process transport:
 * DEVICE_INFO bytes per profile, commands gated per profile, and the companion behaviour switches the profiles
 * implementer owns (SEND_TXT_MSG txt types, SET_PATH_HASH_MODE range, peer / channel hash search).
 */
import { afterEach, describe, expect, it } from 'vitest';
import { decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { CMD, ERR_CODE, RESP } from '../../src/constants/companion.js';
import { PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { createIdentity, createIdentityFromSeed, type Identity } from '../../src/crypto/identity.js';
import { createGroupDatagram } from '../../src/mesh/index.js';
import { encodePacket } from '../../src/packet/packet.js';
import { FW_1_18_PROFILE, FW_1_19_PROFILE, type RadioProfile } from '../../src/profiles/index.js';
import { groupMessagePlaintext } from '../../src/radio/handlers/messaging.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { RadioState } from '../../src/radio/state.js';
import { concatBytes, toHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { World } from '../../src/world/world.js';

const enc = new TextEncoder();

let world: World | undefined;
afterEach(async () => {
  await world?.stop();
  world = undefined;
});

interface Client {
  radio: MockRadio;
  /** Raw reply / push frames, in order. */
  raw: Uint8Array[];
  /** Send a command (bytes or typed), return the raw frames written meanwhile. */
  send(cmd: Parameters<typeof encodeCommand>[0] | Uint8Array): Promise<Uint8Array[]>;
  decoded(): Frame[];
}

function setup(profile: string | RadioProfile | undefined, opts: { name?: string } = {}): Client {
  world = createWorld({ seed: 7, ...(profile !== undefined ? { profile } : {}) });
  const radio = world.radio({ name: opts.name ?? 'Base' });
  const t = radio.connectInProcess();
  const raw: Uint8Array[] = [];
  t.onData((b) => raw.push(b));
  const fwVerCode = world.profile.fwVerCode;
  return {
    radio,
    raw,
    async send(cmd) {
      const before = raw.length;
      await t.send(cmd instanceof Uint8Array ? cmd : encodeCommand(cmd, { fwVerCode }));
      return raw.slice(before);
    },
    decoded: () => raw.map((b) => decodeFrame(b, { fwVerCode, appTargetVer: 3 })),
  };
}

/** RESP_CODE_ERR + code (fw: companion_radio-MyMesh.cpp:76, writeErrFrame). */
const errFrame = (code: number) => toHex(Uint8Array.of(RESP.ERR, code));

/** `memset(0, n)` + string bytes (fw: companion_radio-MyMesh.cpp:1066-1072 strcpy / strzcpy into fixed fields). */
function field(s: string, n: number): Uint8Array {
  const out = new Uint8Array(n);
  out.set(enc.encode(s).subarray(0, n));
  return out;
}

/**
 * DEVICE_INFO by hand (fw: companion_radio-MyMesh.cpp:1056-1075; same layout at upstream companion-v1.17.1
 * examples/companion_radio/MyMesh.cpp:1023-1042): code 13, FIRMWARE_VER_CODE, MAX_CONTACTS/2, MAX_GROUP_CHANNELS,
 * ble_pin u32 LE, build date [12], manufacturer [40], version [20], client repeat (v9+), path hash mode (v10+).
 */
function deviceInfoBytes(verCode: number, buildDate: string, version: string): string {
  return toHex(
    concatBytes(
      Uint8Array.of(RESP.DEVICE_INFO, verCode, 350 / 2, 40),
      Uint8Array.of(0, 0, 0, 0),
      field(buildDate, 12),
      field('Mock Radio', 40),
      field(version, 20),
      Uint8Array.of(0, 0),
    ),
  );
}

describe('DEVICE_INFO per profile', () => {
  it('fw-1.19 (default): ver code 14, "3 Dec 2026", "v1.19.0" (fw-1.19: companion_radio-MyMesh.h:7, :10, :14)', async () => {
    const c = setup(undefined);
    const [reply] = await c.send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    expect(reply).toHaveLength(82);
    expect(toHex(reply as Uint8Array)).toBe(deviceInfoBytes(14, '3 Dec 2026', 'v1.19.0'));
  });

  it('fw-1.18: ver code 14, "15 Oct 2026", "v1.18.0" (fw: companion_radio-MyMesh.h:7, :10, :14)', async () => {
    const c = setup('fw-1.18');
    const [reply] = await c.send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    expect(reply).toHaveLength(82);
    expect(toHex(reply as Uint8Array)).toBe(deviceInfoBytes(14, '15 Oct 2026', 'v1.18.0'));
  });

  it('fw-1.17: ver code 13, "14 Aug 2026", "v1.17.1" (upstream companion-v1.17.1 MyMesh.h:8, :11, :15)', async () => {
    const c = setup('fw-1.17');
    const [reply] = await c.send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    expect(reply).toHaveLength(82);
    expect(toHex(reply as Uint8Array)).toBe(deviceInfoBytes(13, '14 Aug 2026', 'v1.17.1'));
    expect(c.decoded()[0]).toMatchObject({
      type: 'DEVICE_INFO',
      fwVerCode: 13,
      fwVersion: 'v1.17.1',
      buildDate: '14 Aug 2026',
    });
  });
});

describe('command availability', () => {
  it('fw-1.17: RUN_CLI_COMMAND (66) → ERR UNSUPPORTED_CMD, no warning (final else, upstream companion-v1.17.1 MyMesh.cpp:2010-2011)', async () => {
    const c = setup('fw-1.17');
    const out = await c.send(concatBytes(Uint8Array.of(CMD.RUN_CLI_COMMAND), enc.encode('ver')));
    expect(out.map(toHex)).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
    expect(world?.warnings ?? []).toEqual([]);
    expect(c.radio.frames.at(0)).toMatchObject({ dir: 'in' });
  });

  it('fw-1.18: RUN_CLI_COMMAND is dispatched to its handler (fw: companion_radio-MyMesh.cpp:1118-1131)', async () => {
    const c = setup('fw-1.18');
    const out = await c.send({ type: 'RUN_CLI_COMMAND', command: 'ver' });
    expect(out.map(toHex)).not.toContain(errFrame(ERR_CODE.UNSUPPORTED_CMD));
  });

  it('a custom profile can drop commands: removed ones answer ERR UNSUPPORTED_CMD', async () => {
    const c = setup({ ...FW_1_18_PROFILE, id: 'no-time', commands: new Set(['DEVICE_QUERY'] as const) });
    expect((await c.send({ type: 'GET_DEVICE_TIME' })).map(toHex)).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
    expect((await c.send({ type: 'DEVICE_QUERY', appTargetVer: 3 }))[0]?.[0]).toBe(RESP.DEVICE_INFO);
  });
});

describe('SEND_TXT_MSG text types', () => {
  async function sendTxt(profile: string, txtType: number, known = true) {
    const c = setup(profile);
    const bob = world?.companion({ name: 'Bob' });
    if (!bob) throw new Error('no world');
    if (known) c.radio.knows(bob);
    const out = await c.send({
      type: 'SEND_TXT_MSG',
      txtType,
      attempt: 0,
      timestamp: 1_700_000_000,
      pubKeyPrefix: bob.publicKey,
      text: 'ver',
    });
    return out.map((b) => decodeFrame(b, { fwVerCode: world?.profile.fwVerCode ?? 14 }));
  }

  it('CLI_COMMAND (3): fw-1.18 sends it (fw: companion_radio-MyMesh.cpp:1142), fw-1.17 → ERR UNSUPPORTED_CMD (upstream companion-v1.17.1 MyMesh.cpp:1095, :1127-1129)', async () => {
    expect(await sendTxt('fw-1.18', TXT_TYPE.CLI_COMMAND)).toMatchObject([{ type: 'SENT', expectedAck: 0 }]);
    expect(await sendTxt('fw-1.17', TXT_TYPE.CLI_COMMAND)).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
  });

  it('PLAIN and CLI_DATA work in both; unknown recipient is NOT_FOUND first in both', async () => {
    for (const p of ['fw-1.18', 'fw-1.17']) {
      expect(await sendTxt(p, TXT_TYPE.PLAIN)).toMatchObject([{ type: 'SENT' }]);
      expect(await sendTxt(p, TXT_TYPE.CLI_DATA)).toMatchObject([{ type: 'SENT', expectedAck: 0 }]);
      expect(await sendTxt(p, TXT_TYPE.CLI_COMMAND, false)).toEqual([{ type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    }
  });
});

describe('SET_PATH_HASH_MODE range', () => {
  it('0..2 accepted in both releases (fw: companion_radio-MyMesh.cpp:1504-1510; upstream companion-v1.17.1 :1459-1466); 3 → ILLEGAL_ARG', async () => {
    for (const p of ['fw-1.18', 'fw-1.17']) {
      const c = setup(p);
      for (const mode of [0, 1, 2]) {
        expect((await c.send({ type: 'SET_PATH_HASH_MODE', mode })).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
        expect(c.radio.state.prefs.pathHashMode).toBe(mode);
      }
      expect((await c.send(Uint8Array.of(CMD.SET_PATH_HASH_MODE, 0, 3))).map(toHex)).toEqual([
        errFrame(ERR_CODE.ILLEGAL_ARG),
      ]);
      await world?.stop();
    }
  });

  it("a profile's `pathHashModes` narrows the range: others → ILLEGAL_ARG, prefs unchanged", async () => {
    const c = setup({ ...FW_1_18_PROFILE, id: 'one-byte', pathHashModes: [0] });
    expect((await c.send({ type: 'SET_PATH_HASH_MODE', mode: 1 })).map(toHex)).toEqual([errFrame(ERR_CODE.ILLEGAL_ARG)]);
    expect(c.radio.state.prefs.pathHashMode).toBe(0);
    expect((await c.send({ type: 'SET_PATH_HASH_MODE', mode: 0 })).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
  });
});

/** `count` real identities whose public key starts with `first` (decoy contacts for the search cap). */
function decoys(first: number, count: number): Identity[] {
  const out: Identity[] = [];
  const prng = createPrng(1234);
  for (let i = 0; out.length < count; i++) {
    const id = createIdentity(prng.fork(`decoy-${i}`));
    if (id.publicKey[0] === first) out.push(id);
  }
  return out;
}

/** An identity whose public key starts with 0x00 (`createIdentityFromSeed` does not re-roll reserved hashes). */
function hashZeroIdentity(): Identity {
  for (let i = 0; ; i++) {
    const seed = new Uint8Array(32);
    seed[0] = i & 0xff;
    seed[1] = i >> 8;
    const id = createIdentityFromSeed(seed);
    if (id.publicKey[0] === 0x00) return id;
  }
}

describe('peer search cap (MAX_SEARCH_RESULTS)', () => {
  /** Alice DMs the radio; the radio knows 9 decoys sharing Alice's hash byte, listed before her. */
  async function dmPastNineDecoys(profile: string): Promise<string[]> {
    const c = setup(profile);
    const w = world as World;
    const alice = w.companion({ name: 'Alice' });
    w.link(c.radio, alice, { snr: 8, rssi: -80 });
    for (const d of decoys(alice.publicKey[0] as number, 9)) {
      c.radio.state.contacts.push(
        RadioState.newContact(d.publicKey, { name: `decoy-${toHex(d.publicKey.subarray(0, 2))}` }),
      );
    }
    c.radio.knows(alice);
    alice.knows(c.radio);
    alice.dm(c.radio, 'psst');
    await w.clock.advance('5s');
    await c.send({ type: 'SYNC_NEXT_MESSAGE' });
    return c.decoded().flatMap((f) => (f.type === 'CONTACT_MSG_RECV_V3' || f.type === 'CONTACT_MSG_RECV' ? [f.text] : []));
  }

  it('fw-1.18 tries 24 candidates (fw: helpers-BaseChatMesh.h:12): the 10th match decrypts', async () => {
    expect(await dmPastNineDecoys('fw-1.18')).toEqual(['psst']);
  });

  it('fw-1.17 tries only 8 (upstream companion-v1.17.1 src/helpers/BaseChatMesh.h:12): the DM is never opened', async () => {
    expect(await dmPastNineDecoys('fw-1.17')).toEqual([]);
  });

  /**
   * Zed's key starts with 0x00, the hash of the 8 free all-zero reserved anon slots, which `searchPeersByHash` visits
   * first (fw: helpers-BaseChatMesh.h:97-100, helpers-BaseChatMesh.cpp:203-211). `createIdentity` re-rolls such keys
   * away (reserved hash), so Zed comes straight from a seed, like a node that kept one (e.g. after 10 failed re-rolls).
   */
  async function dmFromHashZero(profile: string): Promise<string[]> {
    const c = setup(profile);
    const w = world as World;
    const zed = w.companion({ name: 'Zed', identity: hashZeroIdentity() });
    w.link(c.radio, zed, { snr: 8, rssi: -80 });
    c.radio.knows(zed);
    zed.knows(c.radio);
    zed.dm(c.radio, 'zero');
    await w.clock.advance('5s');
    await c.send({ type: 'SYNC_NEXT_MESSAGE' });
    return c.decoded().flatMap((f) => (f.type === 'CONTACT_MSG_RECV_V3' || f.type === 'CONTACT_MSG_RECV' ? [f.text] : []));
  }

  it('fw-1.18: hash 0x00 tries the 8 empty anon slots, then the real contact (24 candidates)', async () => {
    expect(await dmFromHashZero('fw-1.18')).toEqual(['zero']);
  });

  it('fw-1.17: the 8 empty anon slots use up all 8 hash-0x00 candidates, so the DM is never opened', async () => {
    expect(await dmFromHashZero('fw-1.17')).toEqual([]);
  });
});

describe('reserved anon slots on the wire (fw: helpers-BaseChatMesh.h:97-100)', () => {
  it('a 1-byte GET_CONTACT_BY_KEY (key zero-filled) answers the all-zero CONTACT of slot 0 (fw: companion_radio-MyMesh.cpp:1371-1378)', async () => {
    const c = setup('fw-1.18');
    const frames = await c.send(Uint8Array.of(CMD.GET_CONTACT_BY_KEY));
    expect(frames).toHaveLength(1);
    const f = frames[0] as Uint8Array;
    expect(f[0]).toBe(RESP.CONTACT);
    expect(f.subarray(1).every((b) => b === 0)).toBe(true); // pub key, type, flags, out_path_len 0, path, name, …
  });

  it('a 1-byte REMOVE_CONTACT removes slot 0: the first real contact drops out of GET_CONTACTS (fw: :1349-1358, helpers-BaseChatMesh.cpp:892-906)', async () => {
    const c = setup('fw-1.18');
    const w = world as World;
    c.radio.knows(w.companion({ name: 'Alice' }));
    c.radio.knows(w.companion({ name: 'Bob' }));
    expect((await c.send(Uint8Array.of(CMD.REMOVE_CONTACT))).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
    const before = c.raw.length;
    await c.send({ type: 'GET_CONTACTS' });
    const frames = c.decoded().slice(before);
    expect(frames[0]).toEqual({ type: 'CONTACTS_START', totalCount: 1 });
    expect(frames.flatMap((f) => (f.type === 'CONTACT' ? [f.name] : []))).toEqual(['Bob']);
  });
});

describe('channel search and empty slots', () => {
  /**
   * Null-key group traffic: a sender with an unset slot (memset: hash byte 0, all-zero secret) posts GRP_TXT. fw-1.18
   * skips unnamed slots (fw: helpers-BaseChatMesh.cpp:396-401); fw-1.17 matched the radio's own empty slot
   * (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:368-376) and delivered it as a channel message.
   */
  async function nullKeyPost(profile: string): Promise<Frame[]> {
    const c = setup(profile);
    const w = world as World;
    const plain = groupMessagePlaintext(1_767_225_600, 'Stranger', enc.encode('hello'));
    const packet = createGroupDatagram(PAYLOAD_TYPE.GRP_TXT, { hash: 0, secret: new Uint8Array(16) }, plain);
    if (!packet) throw new Error('no packet');
    packet.routeType = ROUTE_TYPE.FLOOD;
    c.radio.receiveRaw(encodePacket(packet), { snr: 6, rssi: -90, from: 'stranger', at: w.clock.now() });
    await w.clock.advance('1s');
    await c.send({ type: 'SYNC_NEXT_MESSAGE' });
    return c.decoded();
  }

  it('fw-1.18 ignores null-key traffic', async () => {
    const frames = await nullKeyPost('fw-1.18');
    // only the RX log push; nothing queued (no MSG_WAITING, SYNC_NEXT_MESSAGE → NO_MORE_MESSAGES)
    expect(frames.map((f) => f.type)).toEqual(['LOG_RX_DATA', 'NO_MORE_MESSAGES']);
  });

  it('fw-1.17 delivers it on the first empty slot', async () => {
    const frames = await nullKeyPost('fw-1.17');
    const msg = frames.find((f) => f.type === 'CHANNEL_MSG_RECV_V3' || f.type === 'CHANNEL_MSG_RECV');
    expect(msg).toMatchObject({ text: 'Stranger: hello' });
    const firstEmpty = (world as World).nodes
      .flatMap((n) => ('state' in n && n.state instanceof RadioState ? [n.state] : []))[0]
      ?.channels.findIndex((ch) => ch.name === '');
    expect(firstEmpty).toBeGreaterThanOrEqual(0);
    expect(msg).toMatchObject({ channelIdx: firstEmpty });
  });
});

describe('createWorld({ profile: "fw-1.17" }) end to end', () => {
  it('one world switch changes what a client sees: version, commands and send rules', async () => {
    const results: Record<string, { info: Frame | undefined; cli: string[]; txt: string[] }> = {};
    for (const profile of ['fw-1.18', 'fw-1.17']) {
      const c = setup(profile);
      const w = world as World;
      const bob = w.companion({ name: 'Bob' });
      c.radio.knows(bob);
      const [info] = (await c.send({ type: 'DEVICE_QUERY', appTargetVer: 3 })).map((b) =>
        decodeFrame(b, { fwVerCode: w.profile.fwVerCode }),
      );
      const cli = (await c.send(concatBytes(Uint8Array.of(CMD.RUN_CLI_COMMAND), enc.encode('ver')))).map(toHex);
      const txt = (
        await c.send({
          type: 'SEND_TXT_MSG',
          txtType: TXT_TYPE.CLI_COMMAND,
          attempt: 0,
          timestamp: 0,
          pubKeyPrefix: bob.publicKey,
          text: 'ver',
        })
      ).map(toHex);
      results[profile] = { info, cli, txt };
      await w.stop();
    }
    expect(results['fw-1.18']?.info).toMatchObject({ fwVerCode: 14, fwVersion: 'v1.18.0' });
    expect(results['fw-1.17']?.info).toMatchObject({ fwVerCode: 13, fwVersion: 'v1.17.1' });
    expect(results['fw-1.18']?.cli).not.toContain(errFrame(ERR_CODE.UNSUPPORTED_CMD));
    expect(results['fw-1.17']?.cli).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
    expect(results['fw-1.18']?.txt[0]?.slice(0, 2)).toBe(toHex(Uint8Array.of(RESP.SENT)));
    expect(results['fw-1.17']?.txt).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
  });

  it('SEND_RAW_DATA path_len: raw byte count in fw-1.17 (upstream companion-v1.17.1 MyMesh.cpp:1512-1526), path-hash encoded in fw-1.18 (fw: :1557-1576)', async () => {
    // path_len 0x41 = one 2-byte hash in fw-1.18 (2 path bytes); 65 raw path bytes in fw-1.17 → too short → UNSUPPORTED
    const frame = Uint8Array.of(CMD.SEND_RAW_DATA, 0x41, 0xaa, 0xbb, 1, 2, 3, 4);
    const c17 = setup('fw-1.17');
    expect((await c17.send(frame)).map(toHex)).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
    await world?.stop();
    const c18 = setup('fw-1.18');
    expect((await c18.send(frame)).map(toHex)).not.toContain(errFrame(ERR_CODE.UNSUPPORTED_CMD));
  });

  it('SEND_CHANNEL_DATA 166 bytes: fw-1.18 → ILLEGAL_ARG (fw: companion_radio-MyMesh.cpp:1230-1232), fw-1.17 → TABLE_FULL (upstream companion-v1.17.1 MyMesh.cpp:1183-1189, BaseChatMesh.cpp:513-516)', async () => {
    // channel 0, flood, data type 0x1234, payload: code, idx, path_len, type LE, data
    const frame = (n: number) => concatBytes(Uint8Array.of(CMD.SEND_CHANNEL_DATA, 0, 0xff, 0x34, 0x12), new Uint8Array(n));
    const c17 = setup('fw-1.17');
    expect((await c17.send(frame(166))).map(toHex)).toEqual([errFrame(ERR_CODE.TABLE_FULL)]);
    expect((await c17.send(frame(168))).map(toHex)).toEqual([errFrame(ERR_CODE.ILLEGAL_ARG)]);
    expect((await c17.send(frame(165))).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
    await world?.stop();
    const c18 = setup('fw-1.18');
    expect((await c18.send(frame(166))).map(toHex)).toEqual([errFrame(ERR_CODE.ILLEGAL_ARG)]);
    expect((await c18.send(frame(165))).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
  });
});

describe('fw-1.19 companion changes on the wire (fw-1.18 keeps the old behaviour)', () => {
  it('SEND_CHANNEL_TXT_MSG shorter than 7 bytes: fw-1.19 → ERR UNSUPPORTED_CMD (fw-1.19: companion_radio-MyMesh.cpp:1167, :2052-2054); fw-1.18 sends it (fw: :1178)', async () => {
    const short = Uint8Array.of(CMD.SEND_CHANNEL_TXT_MSG, 0, 0);
    const full = Uint8Array.of(CMD.SEND_CHANNEL_TXT_MSG, 0, 0, 1, 0, 0, 0); // 7 bytes, empty text
    const c = setup(undefined);
    expect((await c.send(short)).map(toHex)).toEqual([errFrame(ERR_CODE.UNSUPPORTED_CMD)]);
    expect((await c.send(full)).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
    await world?.stop();
    const o = setup('fw-1.18');
    expect((await o.send(short)).map(toHex)).toEqual([toHex(Uint8Array.of(RESP.OK))]);
  });

  it('a 1-byte GET_CONTACT_BY_KEY / REMOVE_CONTACT (zero key) → ERR NOT_FOUND: empty slots are skipped (fw-1.19: helpers-BaseChatMesh.cpp:895, :913)', async () => {
    const c = setup(undefined);
    expect((await c.send(Uint8Array.of(CMD.GET_CONTACT_BY_KEY))).map(toHex)).toEqual([errFrame(ERR_CODE.NOT_FOUND)]);
    expect((await c.send(Uint8Array.of(CMD.REMOVE_CONTACT))).map(toHex)).toEqual([errFrame(ERR_CODE.NOT_FOUND)]);
  });

  it('hash 0x00: fw-1.19 skips the 8 empty anon slots, so even an 8-result cap reaches the real contact (fw-1.19: helpers-BaseChatMesh.cpp:212)', async () => {
    const capped = (p: RadioProfile): RadioProfile => ({
      ...p,
      id: `${p.id}-cap8`,
      features: { ...p.features, maxSearchResults: 8 },
    });
    async function dm(profile: RadioProfile): Promise<string[]> {
      const c = setup(profile);
      const w = world as World;
      const zed = w.companion({ name: 'Zed', identity: hashZeroIdentity() });
      w.link(c.radio, zed, { snr: 8, rssi: -80 });
      c.radio.knows(zed);
      zed.knows(c.radio);
      zed.dm(c.radio, 'zero');
      await w.clock.advance('5s');
      await c.send({ type: 'SYNC_NEXT_MESSAGE' });
      const out = c
        .decoded()
        .flatMap((f) => (f.type === 'CONTACT_MSG_RECV_V3' || f.type === 'CONTACT_MSG_RECV' ? [f.text] : []));
      await world?.stop();
      world = undefined;
      return out;
    }
    expect(await dm(capped(FW_1_19_PROFILE))).toEqual(['zero']);
    expect(await dm(capped(FW_1_18_PROFILE))).toEqual([]);
  });

  it('a flooded ACK for a direct DM → the radio re-sends its path, direct, 3 s later (fw-1.19: helpers-BaseChatMesh.cpp:388-393); fw-1.18 does not', async () => {
    async function run(profile: string | undefined): Promise<string[]> {
      const c = setup(profile);
      const w = world as World;
      const alice = w.companion({ name: 'Alice' });
      w.link(c.radio, alice, { snr: 8, rssi: -80 });
      c.radio.knows(alice);
      alice.knows(c.radio); // Alice has no path back: she floods her ACK (sendAckTo, fw: helpers-BaseChatMesh.cpp:44-46)
      const entry = c.radio.state.findContact(alice.publicKey) as ContactEntryLike;
      entry.outPathLen = 0; // the radio has a (zero-hop) direct path to Alice
      entry.outPath = new Uint8Array(0);
      await c.send({
        type: 'SEND_TXT_MSG',
        txtType: 0,
        attempt: 0,
        timestamp: 1,
        pubKeyPrefix: alice.publicKey.slice(0, 6),
        text: 'hi',
      });
      await w.clock.advance('10s');
      expect(c.decoded().map((f) => f.type)).toContain('SEND_CONFIRMED');
      const out = w.onAir.map((e) => `${e.from}:${e.payloadType}:${e.routeType}`);
      await world?.stop();
      world = undefined;
      return out;
    }
    expect(await run(undefined)).toEqual(['radio:TXT_MSG:DIRECT', 'alice:ACK:FLOOD', 'radio:PATH:DIRECT']);
    expect(await run('fw-1.18')).toEqual(['radio:TXT_MSG:DIRECT', 'alice:ACK:FLOOD']);
  });

  it('RUN_CLI_COMMAND "get tz.offset": fw-1.19 "> 0.0" (float, fw-1.19: companion_radio-MyMesh.cpp:2258-2262), fw-1.18 "> 0"', async () => {
    const c = setup(undefined);
    await c.send({ type: 'RUN_CLI_COMMAND', command: 'get tz.offset' });
    await c.send({ type: 'RUN_CLI_COMMAND', command: 'gps' });
    expect(c.decoded().flatMap((f) => (f.type === 'CLI_REPLY' ? [f.reply] : []))).toEqual([
      '> 0.0',
      'Error, gps provider not found',
    ]);
    await world?.stop();
    const o = setup('fw-1.18');
    await o.send({ type: 'RUN_CLI_COMMAND', command: 'get tz.offset' });
    await o.send({ type: 'RUN_CLI_COMMAND', command: 'gps' });
    expect(o.decoded().flatMap((f) => (f.type === 'CLI_REPLY' ? [f.reply] : []))).toEqual(['> 0', 'Unknown command']);
  });
});

type ContactEntryLike = { outPathLen: number; outPath: Uint8Array };

/**
 * Oracle: frames encoded by the dispatcher (`encodeFrame`) are parsed by @andyshinn/meshcore-ts
 * (devDependency only, DESIGN §3) — `Protocol.parseCompanionFrame`, its `Protocol.parse*` feature decoders,
 * and a `MeshCoreSession` fed our bytes over a fake transport — and the parsed fields must match ours.
 * Commands the session writes go back through `decodeCommand` and must re-encode byte-exactly.
 */
import { MeshCoreSession, Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import {
  type Command,
  commandCodecs,
  decodeCommand,
  decodeFrame,
  encodeCommand,
  encodeFrame,
  type Frame,
  type FrameOf,
  frameKind,
} from '../../src/codec/index.js';
import { CMD, RESP, STATS_TYPE } from '../../src/constants/companion.js';
import { fromHex, toHex } from '../../src/util/bytes.js';

// biome-ignore lint/suspicious/noExplicitAny: oracle results are loosely typed
type Any = any;

const buf = (b: Uint8Array) => Buffer.from(b);
const PK = Uint8Array.from({ length: 32 }, (_, i) => 0xa0 + i);
const PK_HEX = toHex(PK);
const PREFIX = PK.slice(0, 6);
const PREFIX_HEX = toHex(PREFIX);
const TS = 1_700_000_000;

// ---------------------------------------------------------------------------------------------
// Samples (all encoded through the dispatcher)
// ---------------------------------------------------------------------------------------------

const SELF_INFO: FrameOf<'SELF_INFO'> = {
  type: 'SELF_INFO',
  advType: 1,
  txPowerDbm: 20,
  maxTxPowerDbm: 22,
  publicKey: PK,
  lat: 37.5,
  lon: -122.25,
  multiAcks: 1,
  advertLocPolicy: 1,
  telemetryModes: { base: 2, loc: 1, env: 0 },
  manualAddContacts: 1,
  freqMhz: 915,
  bwKhz: 250,
  sf: 10,
  cr: 5,
  name: 'Mock Radio',
};

const DEVICE_INFO: FrameOf<'DEVICE_INFO'> = {
  type: 'DEVICE_INFO',
  fwVerCode: 14,
  maxContacts: 350,
  maxGroupChannels: 40,
  blePin: 123456,
  buildDate: '27 Nov 2026',
  manufacturer: 'Mock Manufacturer',
  fwVersion: 'v1.18.0',
  clientRepeat: true,
  pathHashMode: 1,
};

const CONTACT: FrameOf<'CONTACT'> = {
  type: 'CONTACT',
  publicKey: PK,
  advType: 2,
  flags: 1,
  outPathLen: 0x42,
  outPath: fromHex('aabbccdd'),
  name: 'Repeater 1',
  lastAdvertTimestamp: TS,
  lat: 37.7749,
  lon: -122.4194,
  lastmod: TS + 5,
};

const SAMPLES: Frame[] = [
  { type: 'OK' },
  { type: 'ERR', errCode: 2 },
  SELF_INFO,
  DEVICE_INFO,
  CONTACT,
  { type: 'CONTACTS_START', totalCount: 1 },
  { type: 'END_OF_CONTACTS', mostRecentLastmod: TS + 5 },
  { type: 'SENT', isFlood: false, expectedAck: 0x01020304, estTimeoutMs: 3000 },
  {
    type: 'CONTACT_MSG_RECV_V3',
    snr: 6.25,
    pubKeyPrefix: PREFIX,
    pathLen: 1,
    txtType: 0,
    senderTimestamp: TS,
    text: 'hello there',
  },
  { type: 'CHANNEL_MSG_RECV_V3', snr: -3.5, channelIdx: 1, pathLen: 0xff, txtType: 0, timestamp: TS, text: 'Bob: yo' },
  { type: 'CHANNEL_INFO', channelIdx: 1, name: '#test', secret: fromHex('00112233445566778899aabbccddeeff') },
  { type: 'CURR_TIME', epochSecs: TS },
  { type: 'BATT_AND_STORAGE', batteryMv: 4012, storageUsedKb: 12, storageTotalKb: 1024 },
  { type: 'TUNING_PARAMS', rxDelayBase: 2.5, airtimeFactor: 1.5 },
  { type: 'STATS', statsType: STATS_TYPE.CORE, batteryMv: 3900, uptimeSecs: 3600, errFlags: 0, queueLen: 2 },
  {
    type: 'STATS',
    statsType: STATS_TYPE.RADIO,
    noiseFloor: -110,
    lastRssi: -80,
    lastSnr: 7.25,
    txAirSecs: 12,
    rxAirSecs: 34,
  },
  {
    type: 'STATS',
    statsType: STATS_TYPE.PACKETS,
    recv: 1,
    sent: 2,
    sentFlood: 3,
    sentDirect: 4,
    recvFlood: 5,
    recvDirect: 6,
    recvErrors: 7,
  },
  { type: 'ADVERT', publicKey: PK },
  { type: 'PATH_UPDATED', publicKey: PK },
  { type: 'SEND_CONFIRMED', ackCode: 0x01020304, roundTripMs: 1234 },
  { type: 'MSG_WAITING' },
  { type: 'RAW_DATA', snr: -4, rssi: -59, payload: fromHex('deadbeef') },
  { type: 'LOGIN_SUCCESS', permissions: 1, pubKeyPrefix: PREFIX, serverTimestamp: TS, aclPermissions: 3, fwVerLevel: 2 },
  { type: 'LOGIN_FAIL', pubKeyPrefix: PREFIX },
  { type: 'STATUS_RESPONSE', pubKeyPrefix: PREFIX, status: fromHex('0102030405060708') },
  { type: 'LOG_RX_DATA', snr: 9.5, rssi: -70, raw: fromHex('1100aabbccdd') },
  {
    type: 'TRACE_DATA',
    flags: 0,
    tag: 0x01020304,
    authCode: 0x0a0b0c0d,
    pathHashes: fromHex('a1b2'),
    pathSnrs: [2.5, -1],
    finalSnr: 3.75,
  },
  { ...CONTACT, type: 'NEW_ADVERT' },
  { type: 'TELEMETRY_RESPONSE', pubKeyPrefix: PREFIX, lpp: fromHex('0174014d') },
  { type: 'BINARY_RESPONSE', tag: 0x12345678, data: fromHex('0102') },
  { type: 'CONTACT_DELETED', publicKey: PK },
  { type: 'CONTACTS_FULL' },
];

const bytesOf = (f: Frame) => buf(encodeFrame(f));

// ---------------------------------------------------------------------------------------------
// Protocol.parseCompanionFrame + Protocol.parse* feature decoders
// ---------------------------------------------------------------------------------------------

describe('oracle: Protocol.parseCompanionFrame', () => {
  it.each(SAMPLES.map((f) => [f.type, f] as const))('%s: code, code name and body agree', (type, f) => {
    const bytes = encodeFrame(f);
    expect(decodeFrame(bytes)).toEqual(f); // our own round trip, through the dispatcher
    const p = Protocol.parseCompanionFrame(buf(bytes)) as Any;
    if (type === 'RAW_DATA' || type === 'LOG_RX_DATA') {
      // meshcore-ts routes these to its mesh-packet path (snr/rssi header, then packet bytes)
      expect(p).toMatchObject({ kind: 'mesh', source: type === 'RAW_DATA' ? 'raw' : 'log_rx' });
      expect(p.snr).toBe((f as FrameOf<'RAW_DATA' | 'LOG_RX_DATA'>).snr);
      expect(p.rssi).toBe((f as FrameOf<'RAW_DATA' | 'LOG_RX_DATA'>).rssi);
      // RAW_DATA has a reserved 0xFF byte after rssi (fw: companion_radio-MyMesh.cpp:841); LOG_RX_DATA does not (:295-297)
      expect(p.meshHex).toBe(toHex(bytes.subarray(type === 'RAW_DATA' ? 4 : 3)));
      return;
    }
    const prefix = frameKind(bytes[0] as number) === 'push' ? 'PUSH_' : 'RESP_';
    expect(p).toMatchObject({
      kind: 'companion',
      code: bytes[0],
      codeName: prefix + type,
      payloadHex: toHex(bytes.subarray(1)),
    });
  });
});

describe('oracle: Protocol.parse* feature decoders', () => {
  it('LOGIN_SUCCESS / LOGIN_FAIL', () => {
    expect(
      Protocol.parseLoginSuccess(
        bytesOf({
          type: 'LOGIN_SUCCESS',
          permissions: 1,
          pubKeyPrefix: PREFIX,
          serverTimestamp: 0x65000000,
          aclPermissions: 3,
          fwVerLevel: 2,
        }),
      ),
    ).toEqual({
      permissions: 1,
      pubKeyPrefixHex: PREFIX_HEX,
      serverTagHex: '00000065',
      aclPermissions: 3,
      firmwareVerLevel: 2,
      isAdmin: true,
    });
    expect(
      Protocol.parseLoginSuccess(bytesOf({ type: 'LOGIN_SUCCESS', permissions: 0, pubKeyPrefix: PREFIX })),
    ).toMatchObject({
      permissions: 0,
      pubKeyPrefixHex: PREFIX_HEX,
      serverTagHex: null,
    });
    expect(Protocol.parseLoginFail(bytesOf({ type: 'LOGIN_FAIL', pubKeyPrefix: PREFIX }))).toEqual({
      pubKeyPrefixHex: PREFIX_HEX,
    });
  });

  it('STATUS_RESPONSE / TELEMETRY_RESPONSE / BINARY_RESPONSE', () => {
    const status = Uint8Array.from({ length: 52 }, (_, i) => i);
    expect(Protocol.parseStatusResponse(bytesOf({ type: 'STATUS_RESPONSE', pubKeyPrefix: PREFIX, status }))).toMatchObject({
      senderPubKeyPrefixHex: PREFIX_HEX,
      payloadHex: toHex(status),
    });
    // CayenneLPP: channel 1, temperature (0x67) 0x00fa = 25.0 °C
    const lpp = fromHex('016700fa');
    const t = Protocol.parseTelemetryResponse(bytesOf({ type: 'TELEMETRY_RESPONSE', pubKeyPrefix: PREFIX, lpp }));
    expect(t).toMatchObject({ senderPubKeyPrefixHex: PREFIX_HEX, payloadHex: toHex(lpp) });
    expect(t?.fields[0]).toMatchObject({ channel: 1, value: 25 });
    expect(
      Protocol.parseBinaryResponse(bytesOf({ type: 'BINARY_RESPONSE', tag: 0x12345678, data: fromHex('0102') })),
    ).toMatchObject({
      tagHex: '78563412',
      payloadHex: '0102',
    });
  });

  it('TRACE_DATA', () => {
    expect(
      Protocol.parseTraceData(
        bytesOf({
          type: 'TRACE_DATA',
          flags: 0,
          tag: 0x01020304,
          authCode: 0x0a0b0c0d,
          pathHashes: fromHex('a1b2'),
          pathSnrs: [2.5, -1],
          finalSnr: 3.75,
        }),
      ),
    ).toEqual({
      tagHex: '04030201',
      authHex: '0d0c0b0a',
      flags: 0,
      pathHashSize: 1,
      hops: [
        { hashHex: 'a1', snrDb: 2.5 },
        { hashHex: 'b2', snrDb: -1 },
      ],
      finalSnrDb: 3.75,
    });
  });

  it('RAW_DATA', () => {
    expect(Protocol.parseRawData(bytesOf({ type: 'RAW_DATA', snr: -4.25, rssi: -59, payload: fromHex('beef') }))).toEqual({
      snrDb: -4.25,
      rssi: -59,
      payloadHex: 'beef',
    });
  });

  it('STATS (core / radio / packets)', () => {
    const parsed = SAMPLES.filter((f): f is FrameOf<'STATS'> => f.type === 'STATS').map((f) =>
      Protocol.parseLocalStats(bytesOf(f)),
    );
    expect(parsed).toEqual([
      { kind: 'core', battMv: 3900, uptimeSecs: 3600, errFlags: 0, queueLen: 2 },
      { kind: 'radio', noiseFloor: -110, lastRssi: -80, lastSnrDb: 7.25, txAirSecs: 12, rxAirSecs: 34 },
      { kind: 'packets', recv: 1, sent: 2, nSentFlood: 3, nSentDirect: 4, nRecvFlood: 5, nRecvDirect: 6, nRecvErrors: 7 },
    ]);
  });
});

// ---------------------------------------------------------------------------------------------
// MeshCoreSession over a fake transport: replies by command code, plus unsolicited pushes
// ---------------------------------------------------------------------------------------------

type SessionTransport = ConstructorParameters<typeof MeshCoreSession>[0]['transport'];

function harness(replies: Partial<Record<number, Frame | Frame[]>> = {}) {
  const sent: Uint8Array[] = [];
  let deliver: ((chunk: Uint8Array) => void) | undefined;
  let state = 'idle';
  const transport = {
    async send(bytes: Uint8Array) {
      const copy = Uint8Array.from(bytes);
      sent.push(copy);
      const r = replies[copy[0] as number] ?? (copy[0] === CMD.FACTORY_RESET ? undefined : { type: 'OK' });
      for (const f of r === undefined ? [] : Array.isArray(r) ? r : [r]) {
        const bytesOut = encodeFrame(f);
        setImmediate(() => deliver?.(bytesOut));
      }
    },
    onData(cb: (chunk: Uint8Array) => void) {
      deliver = cb;
    },
    onStateChange() {},
    getState() {
      return state;
    },
  } as unknown as SessionTransport;
  const session = new MeshCoreSession({ transport, appName: 'oracle', appVersion: 3 });
  session.start(); // not connected yet → no handshake
  state = 'connected';
  return {
    session,
    sent,
    push: (f: Frame) => deliver?.(encodeFrame(f)),
    /** Every command the session wrote that we have a codec for must round-trip byte-exactly. */
    checkSent() {
      for (const raw of sent) {
        if (!commandCodecs.has(raw[0] as number)) continue;
        const cmd: Command = decodeCommand(raw);
        expect(toHex(encodeCommand(cmd))).toBe(toHex(raw));
      }
    },
  };
}

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

describe('oracle: MeshCoreSession parses dispatcher-encoded frames', () => {
  it('SELF_INFO (getSelfInfo)', async () => {
    const h = harness({ [CMD.APP_START]: SELF_INFO });
    expect(await h.session.getSelfInfo()).toEqual({
      name: SELF_INFO.name,
      publicKeyHex: PK_HEX,
      advType: SELF_INFO.advType,
      txPowerDbm: SELF_INFO.txPowerDbm,
      maxTxPowerDbm: SELF_INFO.maxTxPowerDbm,
      latDeg: SELF_INFO.lat,
      lonDeg: SELF_INFO.lon,
      multiAcks: SELF_INFO.multiAcks,
      advertLocPolicy: SELF_INFO.advertLocPolicy,
      telemetryModeEnv: SELF_INFO.telemetryModes.env,
      telemetryModeLoc: SELF_INFO.telemetryModes.loc,
      telemetryModeBase: SELF_INFO.telemetryModes.base,
      manualAddContacts: SELF_INFO.manualAddContacts,
      freqKhz: SELF_INFO.freqMhz * 1000,
      bwHz: SELF_INFO.bwKhz * 1000,
      sf: SELF_INFO.sf,
      cr: SELF_INFO.cr,
    });
    expect(decodeCommand(h.sent[0] as Uint8Array)).toMatchObject({ type: 'APP_START', appName: 'oracle' });
    h.checkSent();
    h.session.stop();
  });

  it('DEVICE_INFO (requestDeviceInfo) and BATT_AND_STORAGE (requestBattAndStorage)', async () => {
    const h = harness({ [CMD.DEVICE_QUERY]: DEVICE_INFO, [CMD.GET_BATT_AND_STORAGE]: SAMPLES[12] });
    await h.session.requestDeviceInfo();
    await h.session.requestBattAndStorage();
    await tick();
    expect(h.session.state.getDeviceInfo()).toMatchObject({
      firmwareVerCode: DEVICE_INFO.fwVerCode,
      maxContacts: DEVICE_INFO.maxContacts,
      maxChannels: DEVICE_INFO.maxGroupChannels,
      blePin: DEVICE_INFO.blePin,
      firmwareBuildDate: DEVICE_INFO.buildDate,
      deviceModel: DEVICE_INFO.manufacturer,
      firmwareVersion: DEVICE_INFO.fwVersion,
      batteryMv: 4012,
      storageUsedKb: 12,
      storageTotalKb: 1024,
    });
    expect(h.session.state.getDeviceCapabilities().repeatMode).toBe(true);
    expect(h.session.state.getRadioSettings().pathHashMode).toBe((DEVICE_INFO.pathHashMode ?? 0) + 1);
    h.checkSent();
    h.session.stop();
  });

  it('CURR_TIME (getDeviceTime) and TUNING_PARAMS (getTuningParams)', async () => {
    const h = harness({
      [CMD.GET_DEVICE_TIME]: { type: 'CURR_TIME', epochSecs: TS },
      [CMD.GET_TUNING_PARAMS]: { type: 'TUNING_PARAMS', rxDelayBase: 2.5, airtimeFactor: 1.5 },
    });
    expect(await h.session.getDeviceTime()).toBe(TS);
    expect(await h.session.getTuningParams()).toEqual({ rxDelayBase: 2.5, airtimeFactor: 1.5 });
    h.checkSent();
    h.session.stop();
  });

  it('CONTACT (getContactByKey) and CHANNEL_INFO (getChannel)', async () => {
    const h = harness({
      [CMD.GET_CONTACT_BY_KEY]: CONTACT,
      [CMD.GET_CHANNEL]: SAMPLES[10],
    });
    expect(await h.session.getContactByKey(PK_HEX)).toEqual({
      publicKeyHex: PK_HEX,
      type: CONTACT.advType,
      flags: CONTACT.flags,
      outPathLen: CONTACT.outPathLen,
      outPathHex: toHex(CONTACT.outPath),
      name: CONTACT.name,
      lastAdvertUnix: CONTACT.lastAdvertTimestamp,
      gpsLat: CONTACT.lat,
      gpsLon: CONTACT.lon,
      lastmod: CONTACT.lastmod,
    });
    expect(await h.session.getChannel(1)).toMatchObject({
      name: '#test',
      secretHex: '00112233445566778899aabbccddeeff',
      idx: 1,
    });
    h.checkSent();
    h.session.stop();
  });

  it('CONTACTS_START / CONTACT / END_OF_CONTACTS (getContacts)', async () => {
    const h = harness({
      [CMD.GET_CONTACTS]: [
        { type: 'CONTACTS_START', totalCount: 1 },
        CONTACT,
        { type: 'END_OF_CONTACTS', mostRecentLastmod: CONTACT.lastmod },
      ],
    });
    const contacts = await h.session.getContacts();
    expect(contacts.map((c) => [c.publicKeyHex, c.name])).toEqual([[PK_HEX, CONTACT.name]]);
    h.checkSent();
    h.session.stop();
  });

  it('SENT + SEND_CONFIRMED track a DM; CONTACT_MSG_RECV_V3 and CHANNEL_MSG_RECV_V3 become messages', async () => {
    const h = harness({
      [CMD.SEND_TXT_MSG]: { type: 'SENT', isFlood: false, expectedAck: 0x01020304, estTimeoutMs: 3000 },
    });
    const s = h.session;
    s.state.upsertContact({ key: `c:${PK_HEX}`, publicKeyHex: PK_HEX, name: 'Alice', kind: 'chat' } as Any);
    const channel = { key: 'ch:t', name: '#test', kind: 'private', secretHex: '00'.repeat(16), idx: 1 } as Any;
    s.state.upsertChannel(channel);
    s.markChannelPresent(channel);
    const states: string[] = [];
    const msgs: Any[] = [];
    s.events.on('messageState', (_id, st) => states.push(st));
    s.events.on('messageUpserted', (m) => msgs.push(m));

    s.sendDmText(`c:${PK_HEX}`, 'hi', 'm1').catch(() => {});
    await tick();
    h.push({ type: 'SEND_CONFIRMED', ackCode: 0x01020304, roundTripMs: 1234 });
    await tick();
    expect(states).toEqual(['sent', 'ack']);
    expect(decodeCommand(h.sent.find((b) => b[0] === CMD.SEND_TXT_MSG) as Uint8Array)).toMatchObject({
      type: 'SEND_TXT_MSG',
      pubKeyPrefix: PREFIX,
      text: 'hi',
    });

    msgs.length = 0;
    h.push(SAMPLES[8] as Frame); // CONTACT_MSG_RECV_V3
    h.push(SAMPLES[9] as Frame); // CHANNEL_MSG_RECV_V3
    await tick();
    expect(msgs.map((m) => [m.key, m.body, m.ts, m.meta?.snr])).toEqual([
      [`c:${PK_HEX}`, 'hello there', TS * 1000, 6.25],
      ['ch:t', 'yo', TS * 1000, -3.5],
    ]);
    h.checkSent();
    s.stop();
  });

  it('NEW_ADVERT → contactObserved; CONTACT_DELETED → contactRemoved; CONTACTS_FULL → contactsFull', async () => {
    const h = harness();
    const s = h.session;
    const seen: Any[] = [];
    const removed: string[] = [];
    let full = 0;
    s.events.on('contactObserved', (rec, source) => seen.push([rec, source]));
    s.events.on('contactRemoved', (k) => removed.push(k));
    s.events.on('contactsFull', () => full++);
    h.push({ ...CONTACT, type: 'NEW_ADVERT' });
    await tick();
    expect(seen).toEqual([
      [
        {
          publicKeyHex: PK_HEX,
          type: CONTACT.advType,
          flags: CONTACT.flags,
          outPathLen: CONTACT.outPathLen,
          outPathHex: toHex(CONTACT.outPath),
          name: CONTACT.name,
          lastAdvertUnix: CONTACT.lastAdvertTimestamp,
          gpsLat: CONTACT.lat,
          gpsLon: CONTACT.lon,
          lastmod: CONTACT.lastmod,
        },
        'advert',
      ],
    ]);
    s.state.upsertContact({ key: `c:${PK_HEX}`, publicKeyHex: PK_HEX, name: 'Alice', kind: 'chat' } as Any);
    h.push({ type: 'CONTACT_DELETED', publicKey: PK });
    h.push({ type: 'CONTACTS_FULL' });
    await tick();
    expect(removed).toEqual([`c:${PK_HEX}`]);
    expect(full).toBe(1);
    s.stop();
  });

  it('ADVERT / PATH_UPDATED → GET_CONTACT_BY_KEY re-fetch; MSG_WAITING → SYNC_NEXT_MESSAGE', async () => {
    const h = harness({ [CMD.GET_CONTACT_BY_KEY]: CONTACT, [CMD.SYNC_NEXT_MESSAGE]: { type: 'NO_MORE_MESSAGES' } });
    h.session.state.upsertContact({ key: `c:${PK_HEX}`, publicKeyHex: PK_HEX, name: 'Alice', kind: 'chat' } as Any);
    h.push({ type: 'ADVERT', publicKey: PK });
    h.push({ type: 'PATH_UPDATED', publicKey: PK });
    h.push({ type: 'MSG_WAITING' });
    const sentTypes = () => h.sent.map((b) => decodeCommand(b));
    await expect
      .poll(sentTypes, { timeout: 2000 })
      .toEqual(expect.arrayContaining([{ type: 'GET_CONTACT_BY_KEY', publicKey: PK }, { type: 'SYNC_NEXT_MESSAGE' }]));
    h.checkSent();
    h.session.stop();
  });

  it('every sample frame decodes back to itself through the dispatcher (sanity on SAMPLES)', () => {
    for (const f of SAMPLES) expect(decodeFrame(encodeFrame(f))).toEqual(f);
    expect(new Set(SAMPLES.map((f) => f.type)).size).toBe(SAMPLES.length - 2); // STATS ×3
    expect(RESP.SELF_INFO).toBe(encodeFrame(SELF_INFO)[0]);
  });
});

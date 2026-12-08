/**
 * MockRadio end to end on a real World + VirtualClock: dispatch rules (docs/M2-CONTRACTS.md §3.6), frame log,
 * connections/pushes, reboot, RX log, self advert scoping, knows(), forgets(), strict mode and stop().
 */
import net from 'node:net';
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { CodecError, type Command, decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { CMD, COMPANION_LIMITS, ERR_CODE, PUSH, RESP } from '../../src/constants/companion.js';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../src/crypto/hash.js';
import { createIdentity } from '../../src/crypto/identity.js';
import { createAdvert } from '../../src/mesh/index.js';
import { decodePacket, encodePacket } from '../../src/packet/packet.js';
import { decodeAdvert } from '../../src/packet/payloads/advert.js';
import { FW_1_18_PROFILE, withoutCommands } from '../../src/radio/profile.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { RadioState } from '../../src/radio/state.js';
import type { RadioOptions, RadioProfile } from '../../src/radio/types.js';
import { encodeClientSerialFrame } from '../../src/transports/tcp.js';
import type { ClientConnection } from '../../src/transports/types.js';
import { concatBytes, fromHex } from '../../src/util/bytes.js';
import { createPrng } from '../../src/util/prng.js';
import { gpsSensorSettings, sensorSettingsFromRecord } from '../../src/world/sensorSettings.js';
import { StrictModeError, World } from '../../src/world/world.js';

function makeWorld(opts: { strict?: boolean; profile?: RadioProfile } = {}): World {
  return new World({
    clock: new VirtualClock(),
    ownsClock: true,
    seed: 1,
    profile: opts.profile ?? FW_1_18_PROFILE,
    strict: opts.strict ?? false,
    hopLatencyMs: 300,
  });
}

/** A recording connection attached to the radio (no transport). */
function fakeConn(radio: MockRadio): ClientConnection & { frames: Frame[]; closed?: string } {
  const c = {
    id: radio.allocConnectionId('in-process'),
    kind: 'in-process' as const,
    open: true,
    frames: [] as Frame[],
    closed: undefined as string | undefined,
    write(frame: Uint8Array) {
      if (c.open) c.frames.push(decodeFrame(frame));
    },
    close(reason?: string) {
      if (!c.open) return;
      c.open = false;
      c.closed = reason;
      radio.detach(c, reason);
    },
  };
  radio.attach(c);
  return c;
}

function setup(opts: RadioOptions = {}, w: { strict?: boolean; profile?: RadioProfile } = {}) {
  const world = makeWorld(w);
  const radio = world.radio(opts);
  const conn = fakeConn(radio);
  const send = (cmd: Command | Uint8Array, c: ClientConnection = conn) =>
    radio.handleFrame(cmd instanceof Uint8Array ? cmd : encodeCommand(cmd), c);
  return { world, radio, conn, send };
}

describe('MockRadio construction', () => {
  it('defaults: id "radio", hex name, Public in slot 0, firmware prefs', () => {
    const { radio } = setup();
    expect(radio.id).toBe('radio');
    expect(radio.kind).toBe('radio');
    expect(radio.name).toMatch(/^[0-9A-F]{8}$/);
    expect(radio.state.prefs.nodeName).toBe(radio.name);
    expect(radio.state.channels[0]?.name).toBe('Public');
    expect(radio.state.channels[1]?.name).toBe('');
    expect(radio.state.appTargetVer).toBe(0);
  });

  it('a later radio without an id defaults like other nodes: name slug, else radio-<n> (#20)', () => {
    const world = makeWorld();
    expect(world.radio({ name: 'Base' }).id).toBe('radio');
    expect(world.radio({ name: 'Peer' }).id).toBe('peer');
    expect(world.radio().id).toBe('radio-3');
    expect(world.radio({ name: '!!!' }).id).toBe('radio-4');
    expect(world.radio({ name: 'X', id: 'explicit' }).id).toBe('explicit');
    expect(() => world.radio({ name: 'Peer' })).toThrow(/duplicate node id "peer"/);
  });

  it('a first radio with an explicit id does not leave the "radio" default to a later radio', () => {
    const world = makeWorld();
    world.radio({ id: 'base' });
    expect(world.radio().id).toBe('radio-2');
  });

  it('a later radio gets the identity its generated id seeds, like an explicit id (#20)', () => {
    const a = makeWorld();
    a.radio({ name: 'Base' });
    const b = makeWorld();
    b.radio({ name: 'Base' });
    expect(a.radio({ name: 'Peer' }).publicKey).toEqual(b.radio({ name: 'Peer', id: 'peer' }).publicKey);
  });

  it('a radio whose channels fail to resolve is not registered and leaves its id free', () => {
    const world = makeWorld();
    world.radio({ name: 'Base' });
    expect(() => world.radio({ name: 'Peer', channels: ['missing-secret'] })).toThrow();
    expect(world.node('peer')).toBeUndefined();
    expect(world.radio({ name: 'Peer' }).id).toBe('peer');
  });

  it('options: name, location, channels, prefs, limits, battery, custom vars', () => {
    const { radio } = setup({
      name: 'Base',
      location: { lat: 1.25, lon: -2.5 },
      channels: ['Public', '#test'],
      prefs: { txPowerDbm: 10 },
      limits: { maxContacts: 2 },
      battery: { mv: 3700 },
      customVars: { gps: '0' },
    });
    expect(radio.name).toBe('Base');
    expect(radio.state.prefs).toMatchObject({ nodeName: 'Base', nodeLat: 1.25, nodeLon: -2.5, txPowerDbm: 10 });
    expect(radio.state.channels[1]?.name).toBe('#test');
    expect(radio.state.limits.maxContacts).toBe(2);
    expect(radio.state.battery.mv).toBe(3700);
    expect(radio.sensors.get()).toEqual([{ name: 'gps', value: '0' }]);
  });

  it('sensors: a hook replaces customVars, is mutable as radio.sensors, and not both (issue #21)', async () => {
    const gps = gpsSensorSettings({ active: true });
    const { radio, conn, send } = setup({ sensors: gps });
    expect(radio.sensors).toBe(gps);
    await send({ type: 'GET_CUSTOM_VARS' });
    expect(conn.frames.at(-1)).toEqual({ type: 'CUSTOM_VARS', vars: [{ name: 'gps', value: '1' }] });
    // a swap reaches the already-connected client's next commands
    radio.sensors = sensorSettingsFromRecord({ mode: 'eco' });
    await send({ type: 'SET_CUSTOM_VAR', name: 'mode', value: 'max' });
    await send({ type: 'SET_CUSTOM_VAR', name: 'gps', value: '0' });
    await send({ type: 'GET_CUSTOM_VARS' });
    expect(conn.frames.slice(-3)).toEqual([
      { type: 'OK' },
      { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG },
      { type: 'CUSTOM_VARS', vars: [{ name: 'mode', value: 'max' }] },
    ]);
    expect(gps.active).toBe(true);
    const init = { profile: FW_1_18_PROFILE, prefs: radio.state.prefs };
    expect(new RadioState({ ...init, customVars: { mode: 'eco' } }).sensors.get()).toEqual([{ name: 'mode', value: 'eco' }]);
    expect(() => setup({ sensors: gps, customVars: { gps: '0' } })).toThrow(TypeError);
  });
});

describe('command path', () => {
  it('handshake replies go to the requester and are logged in/out with connection ids', async () => {
    const { radio, conn, send } = setup({ name: 'Base' });
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    await send({ type: 'APP_START', appName: 'test' });
    expect(conn.frames.map((f) => f.type)).toEqual(['DEVICE_INFO', 'SELF_INFO']);
    expect(conn.frames[1]).toMatchObject({ type: 'SELF_INFO', name: 'Base', publicKey: radio.publicKey });
    expect(radio.frames.map((e) => [e.seq, e.dir, e.kind, e.type, e.conns])).toEqual([
      [1, 'in', 'command', 'DEVICE_QUERY', ['in-process-1']],
      [2, 'out', 'response', 'DEVICE_INFO', ['in-process-1']],
      [3, 'in', 'command', 'APP_START', ['in-process-1']],
      [4, 'out', 'response', 'SELF_INFO', ['in-process-1']],
    ]);
    expect(radio.frames[0]?.at).toBe(radio.clock.now());
  });

  it('frameLog.ofType returns typed, decoded entries; a raw reply that does not decode is left out', async () => {
    const { radio, send } = setup({ name: 'Base' });
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: (_cmd, ctx) => ctx.reply(Uint8Array.of(RESP.CURR_TIME, 1)), // body too short to decode
    };
    // A connection that does not decode what it is sent, so the malformed reply reaches the log.
    const raw: ClientConnection = {
      id: radio.allocConnectionId('in-process'),
      kind: 'in-process',
      open: true,
      write() {},
      close() {},
    };
    radio.attach(raw);
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    await send({ type: 'GET_DEVICE_TIME' }, raw);
    expect(radio.frameLog.ofType('DEVICE_INFO').map((e) => [e.dir, e.frame.fwVerCode])).toEqual([
      ['out', FW_1_18_PROFILE.fwVerCode],
    ]);
    expect(radio.frameLog.ofType('DEVICE_QUERY', 'in').map((e) => e.frame.appTargetVer)).toEqual([3]);
    expect(radio.frames.at(-1)).toMatchObject({ dir: 'out', type: 'CURR_TIME', frame: undefined });
    expect(radio.frameLog.ofType('CURR_TIME')).toEqual([]);
  });

  it('undecodable frames are logged as UNKNOWN and get the codec ERR code (fw: :2059-2060)', async () => {
    const { radio, conn, send, world } = setup();
    await send(fromHex('01 00 00'));
    expect(conn.frames).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    expect(radio.frames[0]).toMatchObject({ dir: 'in', type: 'UNKNOWN', frame: undefined });
    expect(radio.frames[0]?.error).toMatch(/APP_START/);
    expect(world.warnings).toEqual([]);
  });

  it('commands the profile lacks → ERR UNSUPPORTED_CMD without a warning', async () => {
    const profile: RadioProfile = { ...FW_1_18_PROFILE, commands: new Set(['APP_START']) };
    const { conn, send, world } = setup({}, { profile });
    await send({ type: 'GET_DEVICE_TIME' });
    expect(conn.frames).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    expect(world.warnings).toEqual([]);
  });

  it("withoutCommands('fw-1.18', ['GET_STATS']): only GET_STATS is refused; RUN_CLI_COMMAND still answers", async () => {
    const { conn, send, world } = setup({}, { profile: withoutCommands('fw-1.18', ['GET_STATS']) });
    await send({ type: 'GET_STATS', statsType: 0 });
    await send({ type: 'RUN_CLI_COMMAND', command: 'get tx' });
    await send({ type: 'GET_DEVICE_TIME' });
    expect(conn.frames.map((f) => f.type)).toEqual(['ERR', 'CLI_REPLY', 'CURR_TIME']);
    expect(conn.frames[0]).toEqual({ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD });
    expect(world.warnings).toEqual([]);
  });

  // Every firmware command has a handler since M3, so these remove one from the radio's handler map.
  const withoutCli = (radio: MockRadio) => {
    const { RUN_CLI_COMMAND: _omit, ...rest } = radio.handlers;
    radio.handlers = rest;
  };

  it('a real command without a handler → ERR + "mock: not implemented" warning (radio + world events)', async () => {
    const { radio, conn, send, world } = setup();
    withoutCli(radio);
    const seen: string[] = [];
    radio.on('warning', (m) => seen.push(m));
    await send({ type: 'RUN_CLI_COMMAND', command: 'ver' });
    expect(conn.frames).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    expect(seen).toEqual(['mock: not implemented: RUN_CLI_COMMAND']);
    expect(world.warnings.map((w) => [w.source, w.message])).toEqual([['radio', 'mock: not implemented: RUN_CLI_COMMAND']]);
  });

  it('strict mode: the warning rejects handleFrame after the ERR went out', async () => {
    const { radio, conn, send } = setup({}, { strict: true });
    withoutCli(radio);
    await expect(send({ type: 'RUN_CLI_COMMAND', command: 'ver' })).rejects.toBeInstanceOf(StrictModeError);
    expect(conn.frames).toEqual([{ type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD }]);
    await send({ type: 'GET_DEVICE_TIME' }); // the queue keeps going
    expect(conn.frames.at(-1)?.type).toBe('CURR_TIME');
  });

  it('handler exceptions: CodecError(errCode) → ERR; others → warning, no reply; overridable handlers', async () => {
    const { radio, conn, send, world } = setup();
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: () => {
        throw new Error('boom');
      },
    };
    await send({ type: 'GET_DEVICE_TIME' });
    expect(conn.frames).toEqual([]);
    expect(world.warnings.at(-1)?.message).toBe('handler GET_DEVICE_TIME threw: boom');
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: () => {
        throw CodecError.illegalArg('nope');
      },
    };
    await send({ type: 'GET_DEVICE_TIME' });
    expect(conn.frames).toEqual([{ type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG }]);
    expect(world.warnings).toHaveLength(1);
  });

  it('frames are processed one at a time in arrival order across connections', async () => {
    const { radio, conn, send } = setup();
    const other = fakeConn(radio);
    const order: string[] = [];
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: async (_cmd, ctx) => {
        order.push(`start ${ctx.conn.id}`);
        await Promise.resolve();
        await Promise.resolve();
        order.push(`end ${ctx.conn.id}`);
        ctx.ok();
      },
    };
    await Promise.all([send({ type: 'GET_DEVICE_TIME' }), send({ type: 'GET_DEVICE_TIME' }, other)]);
    expect(order).toEqual(['start in-process-1', 'end in-process-1', 'start in-process-2', 'end in-process-2']);
    expect(conn.frames).toHaveLength(1);
    expect(other.frames).toHaveLength(1);
  });

  it('pushes go to every connection; frames over MAX_FRAME_SIZE are dropped with a warning', async () => {
    const { radio, conn, send, world } = setup();
    const other = fakeConn(radio);
    radio.handlers = {
      ...radio.handlers,
      GET_DEVICE_TIME: (_cmd, ctx) => {
        ctx.push({ type: 'MSG_WAITING' });
        ctx.push(concatBytes(Uint8Array.of(PUSH.RAW_DATA), new Uint8Array(176)));
      },
    };
    await send({ type: 'GET_DEVICE_TIME' });
    expect(conn.frames).toEqual([{ type: 'MSG_WAITING' }]);
    expect(other.frames).toEqual([{ type: 'MSG_WAITING' }]);
    expect(radio.frames.at(-1)).toMatchObject({
      kind: 'push',
      type: 'MSG_WAITING',
      conns: ['in-process-1', 'in-process-2'],
    });
    expect(world.warnings.at(-1)?.message).toMatch(/RAW_DATA dropped: 177 bytes > MAX_FRAME_SIZE 176/);
  });

  it('frames from detached connections are ignored', async () => {
    const { radio, conn, send } = setup();
    conn.close('bye');
    await send({ type: 'GET_DEVICE_TIME' });
    expect(radio.frames).toEqual([]);
    expect(radio.isConnected()).toBe(false);
  });

  it('a Buffer frame is copied into a plain Uint8Array: decoded bytes, frames and state compare with toEqual (#38)', async () => {
    const { radio, send } = setup();
    const key = hashtagKey('#portland');
    const setScope = Buffer.from(encodeCommand({ type: 'SET_FLOOD_SCOPE_KEY', op: 0, key }));
    const pending = send(setScope);
    setScope.fill(0); // the radio took its copy when handleFrame was called, not when the frame was processed
    await pending;
    await send(Buffer.from(encodeCommand({ type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'portland', key } })));
    expect(radio.state.sendScope).toEqual(key);
    expect(radio.state.prefs.defaultScope).toMatchObject({ name: 'portland', key });
    const ins = radio.frames.filter((e) => e.dir === 'in');
    expect(ins.map((e) => e.type)).toEqual(['SET_FLOOD_SCOPE_KEY', 'SET_DEFAULT_FLOOD_SCOPE']);
    expect(ins[0]?.frame).toEqual({ type: 'SET_FLOOD_SCOPE_KEY', op: 0, key });
    expect(ins[0]?.bytes).toEqual(encodeCommand({ type: 'SET_FLOOD_SCOPE_KEY', op: 0, key }));
    for (const e of ins) expect(Buffer.isBuffer(e.bytes)).toBe(false);
  });

  it('the same holds end to end over connectInProcess (meshcore-ts sends Buffers)', async () => {
    const world = makeWorld();
    const radio = world.radio();
    const t = radio.connectInProcess();
    const key = hashtagKey('#portland');
    await t.send(Buffer.from(encodeCommand({ type: 'SET_FLOOD_SCOPE_KEY', op: 0, key })));
    await t.send(Buffer.from(encodeCommand({ type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'portland', key } })));
    expect(radio.state.sendScope).toEqual(key);
    expect(radio.state.prefs.defaultScope).toMatchObject({ name: 'portland', key });
    expect(radio.frames.find((e) => e.dir === 'in')?.frame).toEqual({ type: 'SET_FLOOD_SCOPE_KEY', op: 0, key });
  });
});

describe('connections and reboot', () => {
  it('attach/detach emit connect/disconnect; ids count per kind', () => {
    const world = makeWorld();
    const radio = world.radio();
    const events: string[] = [];
    radio.on('connect', (c) => events.push(`+${c.id}`));
    radio.on('disconnect', (c, r) => events.push(`-${c.id}:${r}`));
    const a = fakeConn(radio);
    expect(radio.allocConnectionId('tcp')).toBe('tcp-1');
    const b = fakeConn(radio);
    a.close('x');
    a.close('x');
    expect(events).toEqual(['+in-process-1', '+in-process-2', '-in-process-1:x']);
    expect(radio.connections).toEqual([b]);
    expect(radio.isConnected()).toBe(true);
  });

  it('REBOOT drops clients without a reply and resets RAM state; prefs/contacts persist (fw: :1512-1516)', async () => {
    const { radio, conn, send } = setup({ name: 'Base' });
    const other = fakeConn(radio);
    const reasons: string[] = [];
    radio.on('reboot', (r) => reasons.push(r));
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    await send({ type: 'SET_FLOOD_SCOPE_KEY', op: 1 });
    radio.state.offlineQueue.push(Uint8Array.of(0x0a));
    await radio.world.clock.advance('30s');
    await send({ type: 'REBOOT' });
    expect(conn.frames.map((f) => f.type)).toEqual(['DEVICE_INFO', 'OK']);
    expect(conn.closed).toBe('reboot');
    expect(other.closed).toBe('reboot');
    expect(radio.isConnected()).toBe(false);
    expect(reasons).toEqual(['reboot']);
    expect(radio.state.appTargetVer).toBe(0);
    expect(radio.state.sendUnscoped).toBe(false);
    expect(radio.state.offlineQueue).toEqual([]);
    expect(radio.state.prefs.nodeName).toBe('Base');
    // comes back: a new client can connect and talk
    const again = fakeConn(radio);
    await radio.handleFrame(encodeCommand({ type: 'GET_STATS', statsType: 0 }), again);
    expect(again.frames[0]).toMatchObject({ type: 'STATS', uptimeSecs: 0 });
  });

  it('REBOOT loses the RAM-only router state: queued transmits never go on air, the seen ring is empty (fw: :1512-1516)', async () => {
    const { world, radio, send } = setup({ name: 'Base' });
    const alice = world.companion({ name: 'Alice' });
    world.link(alice, radio, { snr: 5, rssi: -80 });
    radio.knows(alice);
    alice.dm(radio, 'hello'); // flood → radio replies with a PATH(+ACK) after TXT_ACK_DELAY 200 ms
    await world.advance(300); // delivered at +300, PATH queued for +500
    expect(radio.state.offlineQueue).toHaveLength(1);
    const dm = world.onAir[0];
    if (!dm) throw new Error('no DM on air');
    await send({ type: 'REBOOT' });
    await world.advance('10s');
    // the queued PATH/ACK died with the packet pool; counters restarted
    expect(world.onAir.filter((e) => e.from === 'radio')).toEqual([]);
    expect(radio.meshStats.rawSent).toBe(0);
    expect(radio.state.offlineQueue).toEqual([]);
    // the same packet heard again is new to a freshly booted SimpleMeshTables
    world.transmit(alice, dm.raw);
    await world.advance(300);
    expect(radio.meshStats.floodDups).toBe(0);
    expect(radio.state.offlineQueue).toHaveLength(1);
  });

  it('FACTORY_RESET: no OK, the connection drops and the radio reboots with a new identity and name (fw: :1966-1974)', async () => {
    const { radio, conn, send } = setup({ name: 'Base' });
    const old = radio.publicKey;
    await send({ type: 'FACTORY_RESET' });
    expect(conn.frames).toEqual([]);
    expect(radio.frames.filter((e) => e.dir === 'out')).toEqual([]); // nothing in the frame log for a transport to flush
    expect(conn.closed).toBe('factory-reset');
    expect(radio.publicKey).not.toEqual(old);
    expect(radio.name).toBe(radio.state.prefs.nodeName);
    expect(radio.name).not.toBe('Base');
  });

  it('IMPORT_PRIVATE_KEY replaces the node identity', async () => {
    const { radio, conn, send } = setup();
    const next = createIdentity(createPrng(1234));
    await send({ type: 'IMPORT_PRIVATE_KEY', privateKey: next.privateKey });
    expect(conn.frames).toEqual([{ type: 'OK' }]);
    expect(radio.publicKey).toEqual(next.publicKey);
    await send({ type: 'APP_START', appName: 'x' });
    expect(conn.frames.at(-1)).toMatchObject({ type: 'SELF_INFO', publicKey: next.publicKey });
  });

  it('name/location commands update the node handle', async () => {
    const { radio, send } = setup();
    await send({ type: 'SET_ADVERT_NAME', name: 'Renamed' });
    await send({ type: 'SET_ADVERT_LATLON', lat: 10, lon: 20 });
    expect(radio.name).toBe('Renamed');
    expect(radio.location).toEqual({ lat: 10, lon: 20 });
  });
});

describe('on-air hooks', () => {
  it('every received copy → LOG_RX_DATA when connected and len + 3 <= 176 (fw: :291-302)', async () => {
    const { radio, conn } = setup();
    const raw = fromHex('1500aabbccdd'); // FLOOD, payload type 5 (GRP_TXT), no path, short payload
    radio.receiveRaw(raw, { snr: 7.25, rssi: -90, from: 'x', at: radio.clock.now() });
    expect(conn.frames).toEqual([{ type: 'LOG_RX_DATA', snr: 7.25, rssi: -90, raw }]);
    radio.receiveRaw(concatBytes(Uint8Array.of(0x11, 0), new Uint8Array(172)), { snr: 0, rssi: 0, from: 'x', at: 0 });
    expect(conn.frames).toHaveLength(1);
    conn.close();
    radio.receiveRaw(raw, { snr: 1, rssi: -1, from: 'x', at: 0 });
    expect(radio.frames.filter((e) => e.type === 'LOG_RX_DATA')).toHaveLength(1);
  });

  it('GET_STATS packets/radio follow the router counters and last RX', async () => {
    const { radio, conn, send } = setup();
    radio.receiveRaw(fromHex('1500aabbccdd'), { snr: 4, rssi: -100, from: 'x', at: 0 });
    await send({ type: 'GET_STATS', statsType: 2 });
    await send({ type: 'GET_STATS', statsType: 1 });
    expect(conn.frames.at(-2)).toMatchObject({ type: 'STATS', recv: 1, recvFlood: 1, sent: 0 });
    expect(conn.frames.at(-1)).toMatchObject({ type: 'STATS', lastRssi: -100, lastSnr: 4, noiseFloor: -120 });
    expect(radio.state.rxAirMs).toBeGreaterThan(0);
  });

  it('SEND_SELF_ADVERT zero-hop / flood with the default scope as transport code (fw: :1297-1316, :491-500)', async () => {
    const { world, radio, send } = setup({ name: 'Base' });
    await send({ type: 'SEND_SELF_ADVERT' });
    expect(world.onAir).toHaveLength(1);
    expect(world.onAir[0]).toMatchObject({ from: 'radio', payloadType: 'ADVERT', routeType: 'DIRECT' });
    await send({ type: 'SEND_SELF_ADVERT', flood: true });
    expect(world.onAir[1]?.routeType).toBe('FLOOD');
    const key = fromHex('0f0e0d0c0b0a09080706050403020100');
    await send({ type: 'SET_DEFAULT_FLOOD_SCOPE', scope: { name: 'bayarea', key } });
    await send({ type: 'SET_FLOOD_SCOPE_KEY', op: 1 }); // un-scoped does not affect the self advert
    await send({ type: 'SEND_SELF_ADVERT', flood: true });
    const p = decodePacket(world.onAir[2]?.raw as Uint8Array);
    expect(p.routeType).toBe(ROUTE_TYPE.TRANSPORT_FLOOD);
    expect(p.transportCodes).toEqual([calcTransportCode(key, PAYLOAD_TYPE.ADVERT, p.payload), 0]);
    expect(radio.meshStats.sentFlood).toBe(2);
    expect(radio.state.txAirMs).toBeGreaterThan(0);
  });

  it('path hash mode sets the flood path hash size of own floods (fw: :493)', async () => {
    const { world, send } = setup();
    await send({ type: 'SET_PATH_HASH_MODE', mode: 2 });
    await send({ type: 'SEND_SELF_ADVERT', flood: true });
    expect(decodePacket(world.onAir[0]?.raw as Uint8Array).pathHashSize).toBe(3);
  });
});

describe('boot-time state replayed on REBOOT (fw: companion_radio-MyMesh.cpp:945-1003 begin())', () => {
  /** REBOOT, then a fresh client (the old ones were dropped). */
  async function reboot(radio: MockRadio, send: (cmd: Command) => Promise<void>) {
    await send({ type: 'REBOOT' });
    const conn = fakeConn(radio);
    const ask = async (cmd: Command): Promise<Frame | undefined> => {
      const n = conn.frames.length;
      await radio.handleFrame(encodeCommand(cmd), conn);
      return conn.frames[n];
    };
    return { conn, ask };
  }

  it('SET_TUNING_PARAMS stores any u32; GET_TUNING_PARAMS reports it until REBOOT clamps it (fw: :985, :988)', async () => {
    const { radio, conn, send } = setup();
    await send({ type: 'SET_TUNING_PARAMS', rxDelayBase: 50, airtimeFactor: 12 }); // rx 50000, af 12000 on the wire
    await send({ type: 'GET_TUNING_PARAMS' });
    expect(conn.frames).toEqual([{ type: 'OK' }, { type: 'TUNING_PARAMS', rxDelayBase: 50, airtimeFactor: 12 }]);
    const { ask } = await reboot(radio, send);
    // constrain(rx_delay_base, 0, 20.0f), constrain(airtime_factor, 0, 9.0f)
    expect(await ask({ type: 'GET_TUNING_PARAMS' })).toEqual({ type: 'TUNING_PARAMS', rxDelayBase: 20, airtimeFactor: 9 });
  });

  it('SET_RADIO_PARAMS accepts bw 7.0 kHz (>= 7000 Hz); SELF_INFO shows 7.8 only after REBOOT (fw: :990, :1441-1442)', async () => {
    const { radio, conn, send } = setup();
    await send({ type: 'SET_RADIO_PARAMS', freqMhz: 915, bwKhz: 7, sf: 9, cr: 5 });
    await send({ type: 'APP_START', appName: 'x' });
    expect(conn.frames[0]).toEqual({ type: 'OK' });
    expect(conn.frames[1]).toMatchObject({ type: 'SELF_INFO', freqMhz: 915, bwKhz: 7, sf: 9, cr: 5 });
    const { ask } = await reboot(radio, send);
    expect(await ask({ type: 'APP_START', appName: 'x' })).toMatchObject({ type: 'SELF_INFO', bwKhz: 7.8, sf: 9, cr: 5 });
  });

  it('the CLI `set tx` stores any int8; REBOOT clamps it to -9..MAX_LORA_TX_POWER (fw: :993)', async () => {
    const { radio, conn, send } = setup();
    await send({ type: 'RUN_CLI_COMMAND', command: 'set tx 30' });
    await send({ type: 'RUN_CLI_COMMAND', command: 'get tx' });
    expect(conn.frames).toEqual([
      { type: 'CLI_REPLY', reply: 'OK' },
      { type: 'CLI_REPLY', reply: '> 30' },
    ]);
    const first = await reboot(radio, send);
    expect(await first.ask({ type: 'APP_START', appName: 'x' })).toMatchObject({
      type: 'SELF_INFO',
      txPowerDbm: FW_1_18_PROFILE.maxTxPowerDbm,
    });
    await first.ask({ type: 'RUN_CLI_COMMAND', command: 'set tx 200' }); // int8 -56
    const second = await reboot(radio, (cmd) => first.ask(cmd).then(() => undefined));
    expect(await second.ask({ type: 'APP_START', appName: 'x' })).toMatchObject({ type: 'SELF_INFO', txPowerDbm: -9 });
  });

  it('first boot sanitises the configured prefs too (begin() runs on every boot, fw: :984-995)', async () => {
    const { conn, send } = setup({ prefs: { rxDelayBase: -1, airtimeFactor: 9.5, txDelayFactor: 3, sf: 13, bwKhz: 600 } });
    await send({ type: 'GET_TUNING_PARAMS' });
    await send({ type: 'RUN_CLI_COMMAND', command: 'get txdelay' });
    await send({ type: 'APP_START', appName: 'x' });
    expect(conn.frames[0]).toEqual({ type: 'TUNING_PARAMS', rxDelayBase: 0, airtimeFactor: 9 });
    expect(conn.frames[1]).toEqual({ type: 'CLI_REPLY', reply: '> 2.0' });
    expect(conn.frames[2]).toMatchObject({ type: 'SELF_INFO', sf: 12, bwKhz: 500 });
  });

  it('REBOOT sets the RTC to the newest contact lastmod + 1, even backwards (fw: :1001, helpers-BaseChatMesh.cpp:60-70)', async () => {
    const { radio, conn, send } = setup();
    const t0 = radio.rtc.now();
    const contact = (seed: number, lastmod: number): Command => ({
      type: 'ADD_UPDATE_CONTACT',
      publicKey: createIdentity(createPrng(seed)).publicKey,
      advType: ADV_TYPE.CHAT,
      flags: 0,
      outPathLen: 0xff,
      outPath: new Uint8Array(0),
      name: `c${seed}`,
      lastAdvertTimestamp: 0,
      lat: 0,
      lon: 0,
      lastmod,
    });
    await send(contact(11, t0 - 7200));
    await send(contact(12, t0 - 3600)); // the newest
    await send(contact(13, 0));
    expect(conn.frames).toEqual([{ type: 'OK' }, { type: 'OK' }, { type: 'OK' }]);
    await radio.world.clock.advance('10m');
    const { ask } = await reboot(radio, send);
    expect(await ask({ type: 'GET_DEVICE_TIME' })).toEqual({ type: 'CURR_TIME', epochSecs: t0 - 3600 + 1 });
    // a client that wants the real time back must SET_DEVICE_TIME forward (fw: :1287-1296)
    expect(await ask({ type: 'SET_DEVICE_TIME', epochSecs: t0 + 600 })).toEqual({ type: 'OK' });
  });

  it('REBOOT with no contact lastmod leaves the RTC running; FACTORY_RESET (no contacts) too (fw: helpers-BaseChatMesh.cpp:67)', async () => {
    const { world, radio, send } = setup();
    const t0 = radio.rtc.now();
    await world.advance('10m');
    const first = await reboot(radio, send);
    expect(await first.ask({ type: 'GET_DEVICE_TIME' })).toEqual({ type: 'CURR_TIME', epochSecs: t0 + 600 });
    radio.knows(world.companion({ name: 'Alice' })); // lastmod = now; FACTORY_RESET wipes it
    await first.ask({ type: 'FACTORY_RESET' });
    await world.advance('10m');
    const conn = fakeConn(radio);
    await radio.handleFrame(encodeCommand({ type: 'GET_DEVICE_TIME' }), conn);
    expect(conn.frames).toEqual([{ type: 'CURR_TIME', epochSecs: t0 + 1200 }]);
  });

  it('getCurrentTimeUnique() restarts after REBOOT: a CLI DM after a backwards RTC bootstrap is stamped from the new RTC (fw: MeshCore.h:99-101, :119-125)', async () => {
    const { world, radio, send } = setup();
    const alice = world.companion({ name: 'Alice' });
    world.link(alice, radio, { snr: 5, rssi: -80 });
    radio.knows(alice); // lastmod = radio RTC now
    const lastmod = radio.state.contacts[0]?.lastmod ?? 0;
    await world.advance('1h');
    const dm: Command = {
      type: 'SEND_TXT_MSG',
      txtType: TXT_TYPE.CLI_DATA, // CLI types are stamped with getCurrentTimeUnique() (fw: :1150)
      attempt: 0,
      timestamp: 0,
      pubKeyPrefix: alice.publicKey.slice(0, 6),
      text: 'ver',
    };
    await send(dm);
    await world.advance('5s');
    expect(alice.messages.at(-1)?.timestamp).toBe(lastmod + 3600);
    const { ask } = await reboot(radio, send);
    await ask(dm);
    await world.advance('5s');
    // RTC = lastmod + 1 (bootstrapRTCfromContacts); last_unique is 0 again, so not lastmod + 3601
    expect(alice.messages.at(-1)?.timestamp).toBe(lastmod + 1);
  });
});

describe('knows()', () => {
  it('pre-seeds contacts from world nodes without frames; updates known ones; throws when full', async () => {
    const world = makeWorld();
    const radio = world.radio({ limits: { maxContacts: 2 } });
    const alice = world.companion({ name: 'Alice', location: { lat: 1.5, lon: 2.25 } });
    const rpt = world.repeater({ name: 'Hilltop' });
    const bob = world.companion({ name: 'Bob' });
    radio.knows(alice, 'hilltop');
    expect(radio.frames).toEqual([]);
    expect(radio.state.contacts.map((c) => [c.name, c.type])).toEqual([
      ['Alice', ADV_TYPE.CHAT],
      ['Hilltop', ADV_TYPE.REPEATER],
    ]);
    const a = radio.state.contacts[0];
    expect(a).toMatchObject({ gpsLatE6: 1_500_000, gpsLonE6: 2_250_000, outPathLen: 0xff, lastmod: radio.rtc.now() });
    const adv = decodePacket(a?.advertPacket as Uint8Array);
    expect(adv.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(adv.payload.subarray(0, 32)).toEqual(alice.publicKey);
    alice.name = 'Alice2';
    radio.knows(alice);
    expect(radio.state.contacts[0]?.name).toBe('Alice2');
    expect(() => radio.knows(bob)).toThrow(/contacts table full/);
    expect(() => radio.knows('nobody')).toThrow(/unknown node/);
    expect(rpt.id).toBe('hilltop');
  });
});

describe('forgets()', () => {
  it('removes contacts like REMOVE_CONTACT without frames; skips unstored nodes; chains; throws like knows()', async () => {
    const { world, radio, conn, send } = setup();
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const carol = world.companion({ name: 'Carol' });
    radio.knows(alice, bob);
    expect(radio.forgets(bob, 'carol').knows(carol)).toBe(radio);
    expect(radio.state.contacts.map((c) => c.name)).toEqual(['Alice', 'Carol']);
    expect(radio.frames).toEqual([]);
    expect(conn.frames).toEqual([]);
    radio.forgets(bob); // not stored: skipped
    await send({ type: 'REMOVE_CONTACT', publicKey: bob.publicKey });
    await send({ type: 'RESET_PATH', publicKey: bob.publicKey });
    expect(conn.frames).toEqual([
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
    ]);
    expect(() => radio.forgets('nobody')).toThrow(/MockRadio.forgets: unknown node nobody/);
    expect(() => radio.forgets(radio)).toThrow(/cannot forget itself/);
    expect(radio.state.contacts.map((c) => c.name)).toEqual(['Alice', 'Carol']);
  });

  it('finds a contact in a reserved slot and shifts the table like removeContact (fw: helpers-BaseChatMesh.cpp:892-906)', () => {
    const { world, radio } = setup();
    const alice = world.companion({ name: 'Alice' });
    const bob = world.companion({ name: 'Bob' });
    const carol = world.companion({ name: 'Carol' });
    radio.knows(alice, carol);
    radio.state.anonContacts[0] = RadioState.newContact(bob.publicKey.slice(), { type: ADV_TYPE.NONE });
    radio.forgets(bob);
    expect(radio.state.anonContacts).toHaveLength(COMPANION_LIMITS.MAX_ANON_CONTACTS);
    expect(radio.state.anonContacts.at(-1)?.name).toBe('Alice'); // pulled into slot 7
    expect(radio.state.contacts.map((c) => c.name)).toEqual(['Carol']);
  });
});

describe('expectations on the radio', () => {
  it('expectCommand / waitForPush / waitForFrame resolve from history and from the future', async () => {
    const { radio, send } = setup();
    await send({ type: 'DEVICE_QUERY', appTargetVer: 3 });
    await expect(radio.expectCommand('DEVICE_QUERY', { appTargetVer: 3 })).resolves.toMatchObject({ type: 'DEVICE_QUERY' });
    await expect(radio.waitForFrame('DEVICE_INFO')).resolves.toMatchObject({ fwVerCode: 14 });
    const p = radio.waitForPush('MSG_WAITING');
    radio.handlers = { ...radio.handlers, GET_DEVICE_TIME: (_c, ctx) => ctx.push({ type: 'MSG_WAITING' }) };
    await send({ type: 'GET_DEVICE_TIME' });
    await expect(p).resolves.toEqual({ type: 'MSG_WAITING' });
    const alias = radio.expectCommand('GET_AUTO_ADD_CONFIG');
    await send({ type: 'GET_AUTOADD_CONFIG' });
    await expect(alias).resolves.toEqual({ type: 'GET_AUTOADD_CONFIG' });
  });

  it('timeouts run on the world clock and list what was seen', async () => {
    const { radio, world, send } = setup();
    await send({ type: 'GET_DEVICE_TIME' });
    const p = radio.waitForFrame('SELF_INFO', undefined, { timeout: '2s' });
    const assertion = expect(p).rejects.toThrow(
      /waitForFrame\('SELF_INFO'\) timed out after 2000ms; SELF_INFO entries seen: none/,
    );
    await world.clock.advance('2s');
    await assertion;
  });

  it('stop() closes connections, rejects pending expectations and ignores later frames', async () => {
    const { radio, conn, send } = setup();
    const p = radio.waitForPush('MSG_WAITING');
    await radio.stop();
    await radio.stop();
    await expect(p).rejects.toThrow(/radio stopped/);
    expect(conn.closed).toBe('stop');
    expect(radio.stopped).toBe(true);
    await send({ type: 'GET_DEVICE_TIME' });
    expect(radio.frames).toEqual([]);
    await expect(radio.listen({ tcp: 0 })).rejects.toThrow(/stopped/);
  });

  it('listen({ ws }) starts a WebSocket listener; stop() closes it', async () => {
    const { radio } = setup();
    const h = await radio.listen({ ws: 0 });
    expect(h.ws?.kind).toBe('ws');
    expect(h.ws?.port).toBeGreaterThan(0);
    expect(h.ws?.url).toBe(`ws://127.0.0.1:${h.ws?.port}/`);
    await radio.stop();
    expect(h.ws?.connections).toEqual([]);
  });
});

describe('expectations after teardown', () => {
  it('expectCommand / waitForPush created after world.stop() reject at once instead of hanging', async () => {
    const { world, radio, send } = setup();
    await send({ type: 'GET_DEVICE_TIME' });
    await world.stop();
    await expect(radio.expectCommand('APP_START', undefined, { timeout: 10 })).rejects.toThrow('radio stopped');
    await expect(radio.waitForPush('MSG_WAITING')).rejects.toThrow('radio stopped');
    await expect(radio.expectCommand('GET_DEVICE_TIME')).resolves.toEqual({ type: 'GET_DEVICE_TIME' });
  });

  it('waitForPush never resolves on a response frame of the same type', async () => {
    const { radio, send } = setup();
    // biome-ignore lint/suspicious/noExplicitAny: a JS caller bypassing the PushType narrowing
    const p = (radio as any).waitForPush('CURR_TIME', undefined, { timeout: '1s' }) as Promise<unknown>;
    await send({ type: 'GET_DEVICE_TIME' });
    const settled = p.then(
      () => 'resolved',
      () => 'rejected',
    );
    await radio.world.clock.advance('2s');
    expect(await settled).toBe('rejected');
  });
});

describe('transports', () => {
  it('in-process: a client handshake gets its replies', async () => {
    const world = makeWorld();
    const radio = world.radio({ name: 'Base' });
    const t = radio.connectInProcess();
    const got: Frame[] = [];
    t.onData((b) => got.push(decodeFrame(b)));
    await t.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    await t.send(encodeCommand({ type: 'APP_START', appName: 'x' }));
    expect(got.map((f) => f.type)).toEqual(['DEVICE_INFO', 'SELF_INFO']);
    expect(radio.connections.map((c) => c.id)).toEqual(['in-process-1']);
    await t.send(encodeCommand({ type: 'REBOOT' }));
    expect(t.getState()).toBe('idle');
    expect(radio.isConnected()).toBe(false);
  });

  it('in-process: reconnect() after a REBOOT talks to the radio again on a new connection', async () => {
    const world = makeWorld();
    const radio = world.radio({ name: 'Base' });
    const events: string[] = [];
    radio.on('connect', (c) => events.push(`+${c.id}`));
    radio.on('disconnect', (c, r) => events.push(`-${c.id}:${r}`));
    const t = radio.connectInProcess();
    const got: Frame[] = [];
    t.onData((b) => got.push(decodeFrame(b)));
    await t.send(encodeCommand({ type: 'REBOOT' }));
    t.reconnect();
    expect(radio.connections).toEqual([t.connection]);
    await t.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(got.map((f) => f.type)).toEqual(['DEVICE_INFO']); // REBOOT's OK was still pending when the link dropped
    expect(events).toEqual(['+in-process-1', '-in-process-1:reboot', '+in-process-2']);
  });

  it('in-process: reconnect() to a stopped radio stays idle', async () => {
    const world = makeWorld();
    const radio = world.radio();
    const t = radio.connectInProcess();
    await radio.stop();
    expect(t.getState()).toBe('idle');
    t.reconnect();
    expect(t.getState()).toBe('idle');
    expect(radio.connections).toEqual([]);
  });

  it('in-process: empty frames are ignored and oversize frames dropped with a warning — no reply, no state change (BLE onWrite; fw: :2388-2391)', async () => {
    const world = makeWorld();
    const radio = world.radio({ name: 'Base' });
    const t = radio.connectInProcess();
    const got: Frame[] = [];
    t.onData((b) => got.push(decodeFrame(b)));
    await t.send(new Uint8Array(0));
    await t.send(concatBytes(Uint8Array.of(0x08), new Uint8Array(199).fill(0x41))); // 200-byte SET_ADVERT_NAME
    expect(got).toEqual([]);
    expect(radio.frames).toEqual([]);
    expect(radio.state.prefs.nodeName).toBe('Base');
    expect(world.warnings.map((w) => w.message)).toEqual([
      'in-process: client frame dropped: 200 bytes > MAX_FRAME_SIZE 176 (BLE drops oversize writes)',
    ]);
  });

  it('stop() is memoised: a concurrent second call and world.stop() wait for the listeners to close', async () => {
    const world = makeWorld();
    const radio = world.radio();
    const h = await radio.listen({ tcp: 0 });
    const sock = net.connect(h.tcp?.port as number, '127.0.0.1');
    sock.on('error', () => {});
    await new Promise((r) => sock.once('connect', r));
    let firstDone = false;
    const first = radio.stop().then(() => {
      firstDone = true;
    });
    const second = radio.stop();
    expect(radio.stop()).toBe(second);
    await world.stop();
    expect(firstDone).toBe(true); // closing a TCP listener needs I/O turns; an early return would beat it
    await Promise.all([first, second]);
    sock.destroy();
  });

  it('tcp: FACTORY_RESET closes the socket with nothing on the wire; disconnect fires before reboot (fw: :1966-1974)', async () => {
    const world = makeWorld();
    const radio = world.radio();
    const events: string[] = [];
    radio.on('disconnect', (_c, reason) => events.push(`disconnect:${reason}`));
    radio.on('reboot', (reason) => events.push(`reboot:${reason}`));
    const h = await radio.listen({ tcp: 0 });
    const sock = net.connect(h.tcp?.port as number, '127.0.0.1');
    const got: number[] = [];
    sock.on('data', (d: Uint8Array) => got.push(...d));
    sock.on('error', () => {});
    await new Promise((r) => sock.once('connect', r));
    const closed = new Promise((r) => sock.once('close', r));
    sock.write(encodeClientSerialFrame(encodeCommand({ type: 'FACTORY_RESET' })));
    await closed;
    expect(got).toEqual([]);
    expect(events).toEqual(['disconnect:factory-reset', 'reboot:factory-reset']);
    await radio.stop();
  });

  it('tcp: listen and close through the handle', async () => {
    const world = makeWorld();
    const radio = world.radio();
    const h = await radio.listen({ tcp: 0 });
    expect(h.tcp?.port).toBeGreaterThan(0);
    await radio.stop();
    expect(h.tcp?.connections).toEqual([]);
  });
});

describe('raw client text bytes (fw: companion_radio-MyMesh.cpp:1143-1146, :1185-1192)', () => {
  it('SEND_TXT_MSG / SEND_CHANNEL_TXT_MSG that are not valid UTF-8 reach the peer radio byte for byte', async () => {
    const world = makeWorld();
    const base = world.radio({ name: 'Base' });
    const bob = world.radio({ id: 'bob', name: 'Bob' });
    world.link(base, bob, { snr: 5, rssi: -80 });
    base.knows(bob);
    bob.knows(base);
    const conn = fakeConn(base);
    const cut = Uint8Array.of(0x68, 0x69, 0xe2, 0x82); // "hi" + a 3-byte character cut after 2 bytes
    const ts = Uint8Array.of(0, 0, 0, 0x69);
    // SEND_TXT_MSG: code, txt_type, attempt, timestamp, pubkey prefix[6], text (fw: :1134-1146)
    await base.handleFrame(concatBytes(Uint8Array.of(2, 0, 0), ts, bob.publicKey.subarray(0, 6), cut), conn);
    // SEND_CHANNEL_TXT_MSG on the default Public channel 0 (fw: :1180-1192)
    await base.handleFrame(concatBytes(Uint8Array.of(3, 0, 0), ts, cut), conn);
    expect(conn.frames.map((f) => f.type)).toEqual(['SENT', 'OK']);
    await world.advance('5s');
    // queued frames are stored encoded: CONTACT_MSG_RECV (7) and CHANNEL_MSG_RECV (8), text last (fw: :461-466, :577-582)
    const [dm, ch] = bob.state.offlineQueue;
    expect(dm?.[0]).toBe(RESP.CONTACT_MSG_RECV);
    expect(dm?.subarray(dm.length - cut.length)).toEqual(cut);
    const chText = concatBytes(new TextEncoder().encode('Base: '), cut);
    expect(ch?.[0]).toBe(RESP.CHANNEL_MSG_RECV);
    expect(ch?.subarray(ch.length - chText.length)).toEqual(chText);
  });
});

describe('raw name bytes (firmware copies names as bytes: memcpy / StrHelper::strncpy, never decoded)', () => {
  const enc = new TextEncoder();
  const a = (n: number, ch = 'a') => enc.encode(ch.repeat(n));

  /** A connection that records the raw frames the radio writes. */
  function rawConn(radio: MockRadio): ClientConnection & { raw: Uint8Array[] } {
    const c = {
      id: radio.allocConnectionId('in-process'),
      kind: 'in-process' as const,
      open: true,
      raw: [] as Uint8Array[],
      write(frame: Uint8Array) {
        if (c.open) c.raw.push(frame.slice());
      },
      close(reason?: string) {
        c.open = false;
        radio.detach(c, reason);
      },
    };
    radio.attach(c);
    return c;
  }

  function rawSetup(opts: RadioOptions = {}) {
    const world = makeWorld();
    const radio = world.radio(opts);
    const conn = rawConn(radio);
    const send = async (...parts: Uint8Array[]) => {
      const before = conn.raw.length;
      await radio.handleFrame(concatBytes(...parts), conn);
      return conn.raw.slice(before);
    };
    return { world, radio, conn, send };
  }

  const rx = { snr: 1, rssi: -1, from: 'x', at: 0 };
  const APP_START = Uint8Array.of(CMD.APP_START, 3, 0, 0, 0, 0, 0, 0); // fw: companion_radio-MyMesh.cpp:1076 (len >= 8)
  const SELF_INFO_NAME_AT = 1 + 57; // name follows 57 fixed body bytes (fw: companion_radio-MyMesh.cpp:1085-1116)
  const CONTACT_NAME_AT = 1 + 32 + 3 + 64; // fw: companion_radio-MyMesh.cpp:172-182 (char name[32], strzcpy)
  const NAME_FLAG = 0x80; // ADV_NAME_MASK

  /** char[32] field: `bytes` then NUL padding. */
  const field32 = (bytes: Uint8Array) => {
    const f = new Uint8Array(32);
    f.set(bytes);
    return f;
  };

  function advertFrom(seed: string, appData: Uint8Array): Uint8Array {
    const id = createIdentity(createPrng(7).fork(seed));
    return encodePacket(createAdvert(id, appData, 1_700_000_000) as NonNullable<ReturnType<typeof createAdvert>>);
  }

  it('inbound advert name → NEW_ADVERT / CONTACT records echo the exact bytes (fw: helpers-AdvertDataHelpers.cpp:58-66, helpers-BaseChatMesh.cpp:112, :191, companion_radio-MyMesh.cpp:181)', async () => {
    // auto-add off for CHAT → NEW_ADVERT carries the would-be record (fw: helpers-BaseChatMesh.cpp:158-163)
    const { radio, conn, send } = rawSetup({ prefs: { manualAddContacts: 1, autoaddConfig: 0 } });
    // a sender that cut a 3-byte character at app_data's 31-byte name limit, and a Latin-1 name
    const cut = concatBytes(a(29), Uint8Array.of(0xe2, 0x82));
    const latin1 = Uint8Array.of(0x43, 0x61, 0x66, 0xe9); // "Caf" + 0xE9
    radio.receiveRaw(advertFrom('cut', concatBytes(Uint8Array.of(ADV_TYPE.CHAT | NAME_FLAG), cut)), rx);
    let push = conn.raw.find((f) => f[0] === PUSH.NEW_ADVERT) as Uint8Array;
    expect(push.subarray(CONTACT_NAME_AT, CONTACT_NAME_AT + 32)).toEqual(field32(cut));
    // the advert-path cache keeps the same bytes (strcpy, fw: companion_radio-MyMesh.cpp:384)
    expect(radio.state.advertPaths.find((p) => p.name !== '')?.nameBytes).toEqual(cut);

    // auto-add on → stored contact; GET_CONTACTS echoes the bytes
    radio.state.prefs.manualAddContacts = 0;
    radio.receiveRaw(advertFrom('latin1', concatBytes(Uint8Array.of(ADV_TYPE.CHAT | NAME_FLAG), latin1)), rx);
    expect(radio.state.contacts.map((c) => c.nameBytes)).toEqual([latin1]);
    push = (await send(Uint8Array.of(CMD.GET_CONTACTS))).find((f) => f[0] === RESP.CONTACT) as Uint8Array;
    expect(push.subarray(CONTACT_NAME_AT, CONTACT_NAME_AT + 32)).toEqual(field32(latin1)); // no U+FFFD (EF BF BD)
  });

  it('an advert whose name is a lone BOM still has a name (`_name[0] != 0`, fw: helpers-AdvertDataHelpers.h:60)', async () => {
    const { radio, send } = rawSetup();
    const bom = Uint8Array.of(0xef, 0xbb, 0xbf);
    radio.receiveRaw(advertFrom('bom', concatBytes(Uint8Array.of(ADV_TYPE.CHAT | NAME_FLAG), bom)), rx);
    expect(radio.state.contacts).toHaveLength(1);
    const contact = (await send(Uint8Array.of(CMD.GET_CONTACTS))).find((f) => f[0] === RESP.CONTACT) as Uint8Array;
    expect(contact.subarray(CONTACT_NAME_AT, CONTACT_NAME_AT + 32)).toEqual(field32(bom));
  });

  it('SET_ADVERT_NAME → SELF_INFO echoes the stored bytes, cut at 31 mid-character (fw: companion_radio-MyMesh.cpp:1259-1263, :1114-1116)', async () => {
    const { send } = rawSetup();
    // 30 'a' + "é" (C3 A9): firmware keeps 31 bytes → the lead byte C3 alone
    expect(await send(Uint8Array.of(CMD.SET_ADVERT_NAME), a(30), Uint8Array.of(0xc3, 0xa9))).toEqual([
      Uint8Array.of(RESP.OK),
    ]);
    expect((await send(APP_START))[0]?.subarray(SELF_INFO_NAME_AT)).toEqual(concatBytes(a(30), Uint8Array.of(0xc3)));

    const latin1 = Uint8Array.of(0x43, 0x61, 0x66, 0xe9);
    await send(Uint8Array.of(CMD.SET_ADVERT_NAME), latin1);
    expect((await send(APP_START))[0]?.subarray(SELF_INFO_NAME_AT)).toEqual(latin1);
  });

  it('the raw node name feeds the self advert (valid-UTF-8 prefix, fw: helpers-AdvertDataHelpers.cpp:21) and the channel sender prefix (fw: helpers-BaseChatMesh.cpp:523)', async () => {
    const world = makeWorld();
    const base = world.radio({ name: 'Base' });
    const bob = world.radio({ id: 'bob', name: 'Bob' });
    world.link(base, bob, { snr: 5, rssi: -80 });
    const conn = rawConn(base);
    const name = concatBytes(Uint8Array.of(0x42, 0xe9), a(3)); // "B" + 0xE9 + "aaa"
    await base.handleFrame(concatBytes(Uint8Array.of(CMD.SET_ADVERT_NAME), name), conn);
    await base.handleFrame(Uint8Array.of(CMD.SEND_SELF_ADVERT, 1), conn);
    const advert = decodeAdvert(decodePacket(world.onAir.at(-1)?.raw as Uint8Array).payload);
    expect(advert.appData).toEqual(Uint8Array.of(ADV_TYPE.CHAT | NAME_FLAG, 0x42)); // cut before the invalid byte
    // SEND_CHANNEL_TXT_MSG on Public: "<node_name>: <text>" with the raw node_name bytes
    await base.handleFrame(
      concatBytes(Uint8Array.of(CMD.SEND_CHANNEL_TXT_MSG, 0, 0, 0, 0, 0, 0x69), enc.encode('hi')),
      conn,
    );
    await world.advance('5s');
    const ch = bob.state.offlineQueue.find((f) => f[0] === RESP.CHANNEL_MSG_RECV) as Uint8Array;
    const text = concatBytes(name, enc.encode(': hi'));
    expect(ch.subarray(ch.length - text.length)).toEqual(text);
  });

  it('SET_CHANNEL → GET_CHANNEL echoes the strncpy bytes, cut at 31 mid-character (fw: companion_radio-MyMesh.cpp:1772, :1759)', async () => {
    const { send } = rawSetup();
    const name = concatBytes(a(30, 'b'), Uint8Array.of(0xe2, 0x82)); // 30 'b' + 2 bytes of "€" → 30 'b' + E2
    const secret = Uint8Array.from({ length: 16 }, (_, i) => i + 1);
    expect(await send(Uint8Array.of(CMD.SET_CHANNEL, 1), name, secret)).toEqual([Uint8Array.of(RESP.OK)]);
    const [info] = await send(Uint8Array.of(CMD.GET_CHANNEL, 1));
    expect(info?.subarray(0, 2)).toEqual(Uint8Array.of(RESP.CHANNEL_INFO, 1));
    expect(info?.subarray(2, 34)).toEqual(field32(concatBytes(a(30, 'b'), Uint8Array.of(0xe2))));
    expect(info?.subarray(34)).toEqual(secret);
  });

  it('ADD_UPDATE_CONTACT → GET_CONTACTS echoes the memcpy bytes (fw: companion_radio-MyMesh.cpp:204, :181)', async () => {
    const { send } = rawSetup();
    const peer = createIdentity(createPrng(8)).publicKey;
    const name = Uint8Array.of(0x43, 0x61, 0x66, 0xe9, 0xc3); // "Caf" + 0xE9 + a dangling lead byte
    const frame = concatBytes(
      Uint8Array.of(CMD.ADD_UPDATE_CONTACT),
      peer,
      Uint8Array.of(ADV_TYPE.CHAT, 0, 0xff),
      new Uint8Array(64),
      field32(name),
      Uint8Array.of(1, 0, 0, 0),
    );
    expect(await send(frame)).toEqual([Uint8Array.of(RESP.OK)]);
    const contact = (await send(Uint8Array.of(CMD.GET_CONTACTS))).find((f) => f[0] === RESP.CONTACT) as Uint8Array;
    expect(contact.subarray(CONTACT_NAME_AT, CONTACT_NAME_AT + 32)).toEqual(field32(name));
  });

  it('CLI `set name` stores the bytes cut bytewise at 31 → SELF_INFO and `get name` echo them (fw: companion_radio-MyMesh.cpp:2110-2123)', async () => {
    const { send } = rawSetup();
    const emoji = Uint8Array.of(0xf0, 0x9f, 0x98, 0x80); // a 4-byte character straddling byte 31
    const cli = (...p: Uint8Array[]) => send(Uint8Array.of(CMD.RUN_CLI_COMMAND), ...p);
    const reply = (...p: Uint8Array[]) => [concatBytes(Uint8Array.of(RESP.CLI_REPLY), ...p)];
    expect(await cli(enc.encode('set name '), a(29, 'c'), emoji)).toEqual(reply(enc.encode('OK')));
    const stored = concatBytes(a(29, 'c'), emoji.subarray(0, 2)); // StrHelper::strncpy: a plain byte cut
    expect((await send(APP_START))[0]?.subarray(SELF_INFO_NAME_AT)).toEqual(stored);
    expect(await cli(enc.encode('get name'))).toEqual(reply(enc.encode('> '), stored));
    // Latin-1 through the reflected "XX|" prefix form too
    const latin1 = Uint8Array.of(0x43, 0x61, 0x66, 0xe9);
    expect(await cli(enc.encode('01|set name '), latin1)).toEqual(reply(enc.encode('01|OK')));
    expect((await send(APP_START))[0]?.subarray(SELF_INFO_NAME_AT)).toEqual(latin1);
  });

  it('SET_DEFAULT_FLOOD_SCOPE → GET_DEFAULT_FLOOD_SCOPE echoes the strcpy bytes (fw: companion_radio-MyMesh.cpp:1993, :2009)', async () => {
    const { send } = rawSetup();
    const nameField = new Uint8Array(31);
    nameField.set([0x72, 0xe9, 0x67]); // "r" + 0xE9 + "g"
    const key = Uint8Array.from({ length: 16 }, (_, i) => 0xa0 + i);
    expect(await send(Uint8Array.of(CMD.SET_DEFAULT_FLOOD_SCOPE), nameField, key)).toEqual([Uint8Array.of(RESP.OK)]);
    expect(await send(Uint8Array.of(CMD.GET_DEFAULT_FLOOD_SCOPE))).toEqual([
      concatBytes(Uint8Array.of(RESP.DEFAULT_FLOOD_SCOPE), nameField, key),
    ]);
  });

  it('assigning a new string name wins over stale raw bytes', async () => {
    const { radio, send } = rawSetup();
    await send(Uint8Array.of(CMD.SET_ADVERT_NAME, 0x43, 0xe9));
    expect(radio.state.prefs.nodeNameBytes).toEqual(Uint8Array.of(0x43, 0xe9));
    radio.state.prefs.nodeName = 'Plain';
    expect((await send(APP_START))[0]?.subarray(SELF_INFO_NAME_AT)).toEqual(enc.encode('Plain'));
  });
});

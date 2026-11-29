/**
 * Repeater REQ handling (fw: simple_repeater-MyMesh.cpp:211-377 `handleRequest`, :672-701 REQ transport;
 * DESIGN §5.2 rows STATUS / TELEMETRY / BINARY_REQ).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.5). `RepeaterNode.requestHandlers` is pre-populated from
 * `DEFAULT_REQUEST_HANDLERS`; tests replace entries.
 */
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, PERM_ACL, REQ_TYPE, TELEM_PERM } from '../../constants/packet.js';
import { createDatagram, createPathReturn } from '../../mesh/builders.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { utf8 } from '../../packet/text.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { LPP, LppBuilder, type LppReading, TELEM_CHANNEL_SELF } from '../lpp.js';
import type { RepeaterNode, RepeaterRequestHandlerSync } from '../nodes/repeater.js';
import { isAdmin } from './acl.js';
import { REPLY_DATA_SIZE } from './anon.js';
import { isPromiseLike, type ReplyValue, unwrapReply } from './deferred.js';
import { encodeNeighboursReply, parseNeighboursQuery } from './neighbours.js';
import { SERVER_RESPONSE_DELAY_MS } from './text.js';
import type { ClientInfo, RepeaterContext } from './types.js';

/** `struct RepeaterStats` (fw: simple_repeater-MyMesh.h:44-60), packed little-endian, 56 bytes. */
export interface RepeaterStats {
  battMilliVolts: number;
  currTxQueueLen: number;
  /** int16 dBm. */
  noiseFloor: number;
  /** int16 dBm. */
  lastRssi: number;
  nPacketsRecv: number;
  nPacketsSent: number;
  totalAirTimeSecs: number;
  totalUpTimeSecs: number;
  nSentFlood: number;
  nSentDirect: number;
  nRecvFlood: number;
  nRecvDirect: number;
  errEvents: number;
  /** int16, SNR × 4. */
  lastSnrX4: number;
  nDirectDups: number;
  nFloodDups: number;
  totalRxAirTimeSecs: number;
  nRecvErrors: number;
}

/** sizeof(RepeaterStats). */
export const REPEATER_STATS_SIZE = 56;

const u16 = (v: number) => Math.trunc(v) & 0xffff;
const i16 = (v: number) => (Math.max(-32768, Math.min(32767, Math.trunc(v))) << 16) >> 16;
const u32 = (v: number) => Math.trunc(v) >>> 0;

/** Pack `RepeaterStats` in firmware field order (fw: simple_repeater-MyMesh.h:44-60). */
export function encodeRepeaterStats(s: RepeaterStats): Uint8Array {
  return new ByteWriter(REPEATER_STATS_SIZE)
    .u16(u16(s.battMilliVolts)) // uint16_t batt_milli_volts
    .u16(u16(s.currTxQueueLen)) // uint16_t curr_tx_queue_len
    .i16(i16(s.noiseFloor)) // int16_t noise_floor
    .i16(i16(s.lastRssi)) // int16_t last_rssi
    .u32(u32(s.nPacketsRecv)) // uint32_t n_packets_recv
    .u32(u32(s.nPacketsSent)) // uint32_t n_packets_sent
    .u32(u32(s.totalAirTimeSecs)) // uint32_t total_air_time_secs
    .u32(u32(s.totalUpTimeSecs)) // uint32_t total_up_time_secs
    .u32(u32(s.nSentFlood)) // uint32_t n_sent_flood
    .u32(u32(s.nSentDirect)) // uint32_t n_sent_direct
    .u32(u32(s.nRecvFlood)) // uint32_t n_recv_flood
    .u32(u32(s.nRecvDirect)) // uint32_t n_recv_direct
    .u16(u16(s.errEvents)) // uint16_t err_events
    .i16(i16(s.lastSnrX4)) // int16_t last_snr (x 4)
    .u16(u16(s.nDirectDups)) // uint16_t n_direct_dups
    .u16(u16(s.nFloodDups)) // uint16_t n_flood_dups
    .u32(u32(s.totalRxAirTimeSecs)) // uint32_t total_rx_air_time_secs
    .u32(u32(s.nRecvErrors)) // uint32_t n_recv_errors
    .finish();
}

/** Inverse of `encodeRepeaterStats` (STATUS_RESPONSE `status` bytes; tests and clients). */
export function decodeRepeaterStats(bytes: Uint8Array): RepeaterStats {
  if (bytes.length < REPEATER_STATS_SIZE) {
    throw new RangeError(`RepeaterStats needs ${REPEATER_STATS_SIZE} bytes, got ${bytes.length}`);
  }
  const r = new ByteReader(bytes);
  return {
    battMilliVolts: r.u16(),
    currTxQueueLen: r.u16(),
    noiseFloor: r.i16(),
    lastRssi: r.i16(),
    nPacketsRecv: r.u32(),
    nPacketsSent: r.u32(),
    totalAirTimeSecs: r.u32(),
    totalUpTimeSecs: r.u32(),
    nSentFlood: r.u32(),
    nSentDirect: r.u32(),
    nRecvFlood: r.u32(),
    nRecvDirect: r.u32(),
    errEvents: r.u16(),
    lastSnrX4: r.i16(),
    nDirectDups: r.u16(),
    nFloodDups: r.u16(),
    totalRxAirTimeSecs: r.u32(),
    nRecvErrors: r.u32(),
  };
}

/**
 * Snapshot for GET_STATUS (fw: simple_repeater-MyMesh.cpp:216-238): battery `state.battMv`, queue 0 (the mock sends
 * synchronously or on timers — no outbound pool), `state.noiseFloor`, last RSSI/SNR and counters from `ctx.stats`,
 * air times from `state.txAirMs/rxAirMs`, uptime from `state.bootedAt`, `state.errFlags`.
 */
export function collectRepeaterStats(ctx: RepeaterContext): RepeaterStats {
  const { state, stats } = ctx;
  return {
    battMilliVolts: state.battMv, // fw: :218
    currTxQueueLen: 0, // fw: :219 _mgr->getOutboundTotal()
    noiseFloor: state.noiseFloor, // fw: :220
    lastRssi: stats.lastRssi, // fw: :221
    nPacketsRecv: stats.rawRecv, // fw: :222
    nPacketsSent: stats.rawSent, // fw: :223
    totalAirTimeSecs: Math.floor(state.txAirMs / 1000), // fw: :224
    totalUpTimeSecs: Math.floor(Math.max(0, ctx.clock.now() - state.bootedAt) / 1000), // fw: :225
    nSentFlood: stats.sentFlood, // fw: :226
    nSentDirect: stats.sentDirect, // fw: :227
    nRecvFlood: stats.recvFlood, // fw: :228
    nRecvDirect: stats.recvDirect, // fw: :229
    errEvents: state.errFlags, // fw: :230
    lastSnrX4: Math.trunc(stats.lastSnr * 4), // fw: :231
    nDirectDups: stats.directDups, // fw: :232
    nFloodDups: stats.floodDups, // fw: :233
    totalRxAirTimeSecs: Math.floor(state.rxAirMs / 1000), // fw: :234
    nRecvErrors: stats.recvErrors, // fw: :235
  };
}

/** REQ_TYPE_GET_STATUS — any client incl. guests (fw: :216-238). Reply = encoded stats. */
export const handleStatusReq: RepeaterRequestHandlerSync = (_req, node) =>
  encodeRepeaterStats(collectRepeaterStats(node.context));

/**
 * Which `state.telemetry` readings a requester may see — the mock's `sensors.querySensors(perm_mask, telemetry)`
 * (fw: :250; the base SensorManager adds nothing, fw: helpers-SensorManager.h:19). Mirrors the upstream
 * EnvironmentSensorManager gating: GPS needs TELEM_PERM_LOCATION, everything else TELEM_PERM_ENVIRONMENT
 * (upstream src/helpers/sensors/EnvironmentSensorManager.cpp:684-691 @ repeater-v1.18.0).
 */
export function permittedTelemetry(readings: readonly LppReading[], permMask: number): LppReading[] {
  return readings.filter((r) => {
    const isGps = r.type === 'GPS' || r.type === LPP.GPS;
    return (permMask & (isGps ? TELEM_PERM.LOCATION : TELEM_PERM.ENVIRONMENT)) !== 0;
  });
}

/** The repeater's telemetry LPP for a permission mask (fw: :241-259). */
export function buildRepeaterTelemetry(ctx: RepeaterContext, permMask: number): Uint8Array {
  const { state } = ctx;
  const lpp = new LppBuilder(); // fw: :867 telemetry(MAX_PACKET_PAYLOAD - 4); :243 reset()
  lpp.addVoltage(TELEM_CHANNEL_SELF, Math.fround(Math.fround(state.battMv) / 1000)); // fw: :244 (float)mV / 1000.0f
  lpp.addAll(permittedTelemetry(state.telemetry, permMask)); // fw: :250
  const t = state.mcuTemperature;
  if (t !== undefined && !Number.isNaN(t)) lpp.addTemperature(TELEM_CHANNEL_SELF, t); // fw: :253-256
  return lpp.toBytes(); // fw: :258-260
}

/**
 * REQ_TYPE_GET_TELEMETRY_DATA (fw: :240-260): `perm_mask = ~payload[1]`, guests → base only; LPP: voltage on
 * TELEM_CHANNEL_SELF, then `state.telemetry` readings when permitted, then MCU temperature when defined.
 */
export const handleTelemetryReq: RepeaterRequestHandlerSync = (req, node) => {
  let permMask = ~(req.payload[1] ?? 0) & 0xff; // fw: :241
  if ((req.client.permissions & PERM_ACL.ROLE_MASK) === PERM_ACL.GUEST) permMask = 0; // fw: :247-249
  return buildRepeaterTelemetry(node.context, permMask);
};

/** REQ_TYPE_GET_ACCESS_LIST — admin only, reserved bytes must be 0 (fw: :262-275): 6-byte prefix + perms each. */
export const handleAccessListReq: RepeaterRequestHandlerSync = (req, node) => {
  if (!isAdmin(req.client)) return undefined; // fw: :262 (falls through to `return 0`, fw: :376)
  if ((req.payload[1] ?? 0) !== 0 || (req.payload[2] ?? 0) !== 0) return undefined; // fw: :263-265
  const out = new ByteWriter(REPLY_DATA_SIZE);
  let ofs = 4; // fw: :266 (after the tag)
  const clients = node.state.acl.clients;
  for (let i = 0; i < clients.length && ofs + 7 <= REPLY_DATA_SIZE - 4; i++) {
    const c = clients[i] as ClientInfo; // fw: :267-268
    if (c.permissions === 0) continue; // fw: :269 skip deleted (guest) entries
    out.bytes(c.publicKey.subarray(0, 6)).u8(c.permissions); // fw: :270-271
    ofs += 7;
  }
  return out.finish(); // fw: :273
};

/** REQ_TYPE_GET_NEIGHBOURS version 0 (fw: :276-371): see `encodeNeighboursReply` (./neighbours.ts). */
export const handleNeighboursReq: RepeaterRequestHandlerSync = (req, node) => {
  const q = parseNeighboursQuery(req.payload);
  if (q.version !== 0) return undefined; // fw: :278 (other versions fall through to `return 0`)
  return encodeNeighboursReply(node.state, q, node.rtc.now());
};

/**
 * REQ_TYPE_GET_OWNER_INFO (fw: :372-375): "<fwVersion>\n<node name>\n<owner info>". The request type exists from
 * FIRMWARE_VER_LEVEL 2 (fw: :51); a node configured with `fwLevel < 2` models an older build without the handler
 * (no reply).
 */
export const handleOwnerInfoReq: RepeaterRequestHandlerSync = (_req, node) => {
  const { profile, prefs } = node.state;
  if (profile.fwLevel < 2) return undefined;
  return utf8(`${profile.fwVersion}\n${prefs.nodeName}\n${prefs.ownerInfo}`).subarray(0, REPLY_DATA_SIZE - 4); // fw: :373-374
};

/** REQ_TYPE → firmware handler. KEEP_ALIVE (0x02) is deliberately absent: firmware returns 0 → no reply (fw: :376). */
export const DEFAULT_REQUEST_HANDLERS: ReadonlyMap<number, RepeaterRequestHandlerSync> = new Map<
  number,
  RepeaterRequestHandlerSync
>([
  [REQ_TYPE.GET_STATUS, handleStatusReq],
  [REQ_TYPE.GET_TELEMETRY_DATA, handleTelemetryReq],
  [REQ_TYPE.GET_ACCESS_LIST, handleAccessListReq],
  [REQ_TYPE.GET_NEIGHBOURS, handleNeighboursReq],
  [REQ_TYPE.GET_OWNER_INFO, handleOwnerInfoReq],
]);

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/**
 * `onPeerDataRecv` REQ branch (fw: simple_repeater-MyMesh.cpp:672-701): `timestamp > client.lastTimestamp` else
 * drop (replay); look up `node.requestHandlers.get(data[4])`; no handler / undefined reply → no reply; else update
 * lastTimestamp/lastActivity and send `tag(=timestamp) + reply` via `sendServerReply`. Emits `'request'` once the
 * decision is known. Mock extension (issue #2): a handler's `{ reply, delay }` holds the reply back `delay` before
 * SERVER_RESPONSE_DELAY, and a promise holds the decision until it settles (`ctx.deferred`; a reboot drops both).
 */
export function onRequest(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  client: ClientInfo,
  secret: Uint8Array,
  data: Uint8Array,
): void {
  const node: RepeaterNode = ctx.node;
  const timestamp = readU32(data, 0); // fw: :673-674
  const reqType = data[4] ?? 0;
  if (!(timestamp > client.lastTimestamp)) {
    node.emit('request', { client, reqType, replied: false }); // fw: :699-701 possible replay attack
    return;
  }
  const handler = node.requestHandlers.get(reqType);
  const decide = (value: ReplyValue<Uint8Array>): void => {
    const { reply: body, delayMs } = unwrapReply(value, isBytes, `repeater request handler 0x${hex2(reqType)}`);
    if (body === undefined) {
      node.emit('request', { client, reqType, replied: false }); // fw: :678 invalid command
      return;
    }
    // fw: :680 (never backwards: an async handler can settle after a newer request was answered)
    if (timestamp > client.lastTimestamp) client.lastTimestamp = timestamp;
    client.lastActivity = ctx.rtc.now(); // fw: :681
    // fw: :214 reflect sender_timestamp back in the response (kind of like a 'tag')
    const reply = new ByteWriter(4 + body.length).u32(timestamp).bytes(body).finish();
    ctx.deferred.after(delayMs, () => sendServerReply(ctx, inbound, client, secret, reply));
    node.emit('request', { client, reqType, replied: true, ...(delayMs > 0 ? { delayMs } : {}) });
  };
  if (!handler) {
    decide(undefined); // fw: :678 unknown request type
    return;
  }
  const result = handler({ client, senderTimestamp: timestamp, payload: data.subarray(4), inbound }, node); // fw: :677
  if (isPromiseLike(result)) {
    ctx.deferred.settle(result, decide, (err) => {
      ctx.warn('request handler failed: no reply sent', { reqType, error: err });
      node.emit('request', { client, reqType, replied: false });
    });
  } else {
    decide(result);
  }
}

const isBytes = (v: unknown): v is Uint8Array => v instanceof Uint8Array;
const hex2 = (n: number): string => n.toString(16).padStart(2, '0');

/**
 * Route a RESPONSE to a known client like firmware (fw: :683-698): request by flood → PATH return carrying the
 * RESPONSE, `sendFloodReply` after SERVER_RESPONSE_DELAY (300 ms); direct → RESPONSE datagram, direct along the
 * client's out-path when known else `sendFloodReply`.
 */
export function sendServerReply(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  client: ClientInfo,
  secret: Uint8Array,
  reply: Uint8Array,
): void {
  const packet = inbound.packet;
  if (isRouteFlood(packet.routeType)) {
    // fw: :684-687 let this sender know the path TO here, and ALSO encode the response
    const path = createPathReturn(
      ctx.identity,
      client.publicKey,
      secret,
      packet.path,
      packetPathLen(packet),
      PAYLOAD_TYPE.RESPONSE,
      reply,
      ctx.prng,
    );
    if (path) ctx.sendFloodReply(path, SERVER_RESPONSE_DELAY_MS, packet.pathHashSize, inbound);
    return;
  }
  const datagram = createDatagram(PAYLOAD_TYPE.RESPONSE, ctx.identity, client.publicKey, secret, reply); // fw: :689-690
  if (!datagram) return;
  if (client.outPathLen !== OUT_PATH_UNKNOWN) {
    ctx.sendDirect(datagram, client.outPath, client.outPathLen, SERVER_RESPONSE_DELAY_MS); // fw: :692-693
  } else {
    ctx.sendFloodReply(datagram, SERVER_RESPONSE_DELAY_MS, packet.pathHashSize, inbound); // fw: :694-695
  }
}

/**
 * Repeater telemetry subscriptions (fw-1.19, #3892): REQ_TYPE_SUBSCRIBE / REQ_TYPE_UNSUBSCRIBE
 * (fw-1.19: simple_repeater-MyMesh.cpp:461-503) and the periodic push in `loop()` (fw-1.19: :1458-1499) with
 * `telemHasChanged` (fw-1.19: :233-290). Profile switch `RepeaterProfile.subscribeRequests` (fw-1.18: none).
 *
 * The pure parts (`findTelemValue`, `telemHasChanged`, `emptySubscription`) are shared with the sensor model, whose
 * firmware has the same code (fw-1.19: simple_sensor-SensorMesh.cpp).
 *
 * Mock timing: firmware reads the sensors every SENSOR_READ_INTERVAL_SECS of RTC time from boot whether or not anyone
 * is subscribed. The read has no observable effect without a subscriber, so the mock only runs the 60 s timer while
 * an active subscription exists (keeping the boot-aligned grid of `last_read_time`), which keeps worlds without
 * subscribers free of periodic timers. The read and the expiry are RTC times: the timer waits the world time the RTC
 * needs to get there (`NodeRtc.worldDelayUntil`, so a skewed RTC reads early or late), is not armed when a frozen RTC
 * never gets there, and is re-evaluated when the RTC is set (`onTelemetryRtcSet`).
 */
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, PERM_ACL, TELEM_PERM } from '../../constants/packet.js';
import { createDatagram } from '../../mesh/builders.js';
import type { PathHashSize } from '../../packet/path.js';
import { ByteWriter } from '../../util/bytes.js';
import {
  LPP,
  LppBuilder,
  type LppReading,
  lppDataSize,
  lppGetFloatFw,
  lppIsSigned,
  lppMultiplier,
  lppPutFloatFw,
  TELEM_CHANNEL_SELF,
} from '../lpp.js';
import type { RepeaterNode, RepeaterRequestHandlerSync } from '../nodes/repeater.js';
import { isAdmin } from './acl.js';
import type { ClientInfo, RegionEntry, RepeaterContext, SensorSubscription } from './types.js';

/** fw-1.19: simple_repeater-MyMesh.cpp:46-48. */
export const SENSOR_READ_INTERVAL_SECS = 60;
/** fw-1.19: simple_repeater-MyMesh.cpp:50-52 — longest subscription granted. */
export const TELEM_SUBSCRIBE_MAX_SECS = 3600;
/** `uint8_t min_deltas[14]` / `prev_telem[14]` (fw-1.19: helpers-ClientACL.h:35-36). */
export const MAX_MIN_DELTAS = 14;

/** Own floods use `path_hash_mode + 1` byte hashes (fw-1.19: simple_repeater-MyMesh.cpp:1491). */
function floodHashSize(mode: number): PathHashSize {
  const size = mode + 1;
  return (size >= 1 && size <= 3 ? size : 1) as PathHashSize;
}

/**
 * Which `state.telemetry` readings a requester may see — the mock's `sensors.querySensors(perm_mask, telemetry)`
 * (fw: simple_repeater-MyMesh.cpp:250; the base SensorManager adds nothing, fw: helpers-SensorManager.h:19). Mirrors the
 * upstream EnvironmentSensorManager gating: GPS needs TELEM_PERM_LOCATION, everything else TELEM_PERM_ENVIRONMENT
 * (upstream src/helpers/sensors/EnvironmentSensorManager.cpp:684-691 @ repeater-v1.18.0).
 */
export function permittedTelemetry(readings: readonly LppReading[], permMask: number): LppReading[] {
  return readings.filter((r) => {
    const isGps = r.type === 'GPS' || r.type === LPP.GPS;
    return (permMask & (isGps ? TELEM_PERM.LOCATION : TELEM_PERM.ENVIRONMENT)) !== 0;
  });
}

/**
 * The repeater's telemetry LPP for a permission mask (fw: simple_repeater-MyMesh.cpp:241-259; the subscription loop
 * reads with 0xFF, fw-1.19: :1460-1468): voltage, permitted readings, MCU temperature when defined.
 */
export function buildRepeaterTelemetry(ctx: RepeaterContext, permMask: number): Uint8Array {
  const { state } = ctx;
  const lpp = new LppBuilder(); // fw: :867 telemetry(MAX_PACKET_PAYLOAD - 4); :243 reset()
  lpp.addVoltage(TELEM_CHANNEL_SELF, Math.fround(Math.fround(state.battMv) / 1000)); // fw: :244 (float)mV / 1000.0f
  lpp.addAll(permittedTelemetry(state.telemetry, permMask)); // fw: :250
  const t = state.mcuTemperature;
  if (t !== undefined && !Number.isNaN(t)) lpp.addTemperature(TELEM_CHANNEL_SELF, t); // fw: :253-256
  return lpp.toBytes(); // fw: :258-260
}

/** A cleared `extra.sensor` (memset 0 by `putClient`, fw-1.19: helpers-ClientACL.cpp:121). */
export function emptySubscription(): SensorSubscription {
  return {
    expiryTimestamp: 0,
    pushTag: 0,
    scopeRegionId: 0,
    minDeltas: new Uint8Array(MAX_MIN_DELTAS),
    minDeltasLen: 0,
    prevTelem: new Uint8Array(MAX_MIN_DELTAS),
  };
}

const f32 = Math.fround;

/** `LPPData::getFloat` as firmware computes it: uint32 accumulator, float32 result (`lppGetFloatFw`). */
function getFloat32(bytes: Uint8Array, type: number): number {
  return lppGetFloatFw(bytes, lppDataSize(type), lppMultiplier(type), lppIsSigned(type));
}

/**
 * `findTelemValue(buf, size, channel, type, def)` (fw-1.19: simple_repeater-MyMesh.cpp:233-249): the value of the first
 * (channel, type) entry of an LPP buffer, `def` when absent. Entries are stepped with `LPPData::getDataSize`.
 */
export function findTelemValue(buf: Uint8Array, channel: number, type: number, def: number): number {
  let i = 0;
  while (i + 2 < buf.length) {
    const ch = buf[i++] as number; // :238
    const t = buf[i++] as number; // :240
    const sz = lppDataSize(t); // :241
    if (ch === channel && t === type) return getFloat32(buf.subarray(i, i + sz), t); // :243-245
    i += sz; // :246
  }
  return def; // :248
}

/**
 * `findTelemValueRaw(buf, size, channel, type)` (fw-1.19: simple_sensor-SensorMesh.cpp:86-97): the data bytes of the
 * first (channel, type) entry (`getDataSize(type)` bytes, zero-filled past the buffer end), undefined when absent.
 */
export function findTelemValueRaw(buf: Uint8Array, channel: number, type: number): Uint8Array | undefined {
  let i = 0;
  while (i + 2 < buf.length) {
    const ch = buf[i++] as number;
    const t = buf[i++] as number;
    const sz = lppDataSize(t);
    if (ch === channel && t === type) {
      const out = new Uint8Array(sz);
      out.set(buf.subarray(i, i + sz));
      return out;
    }
    i += sz;
  }
  return undefined;
}

/** `LPPData::readGPS` (fw-1.19: helpers-sensors-LPPDataHelpers.h:165-170): float32 lat / lon (× 10000, signed). */
function readGps(b: Uint8Array): { lat: number; lon: number } {
  return {
    lat: lppGetFloatFw(b.subarray(0, 3), 3, 10000, true),
    lon: lppGetFloatFw(b.subarray(3, 6), 3, 10000, true),
  };
}

/** `GPSLocHelper::calcGreatArcMeters` (fw-1.19: helpers-GPSLocHelper.h:11-24): haversine on float32 inputs → float32. */
export function calcGreatArcMeters(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const toRadians = (deg: number) => (deg * Math.PI) / 180; // :7-9 (float promoted to double)
  const diffLati = toRadians(f32(lat1 - lat2)); // :12 float subtraction
  const diffLong = toRadians(f32(lon1 - lon2)); // :13
  const sinLati = Math.sin(diffLati / 2);
  const sinLong = Math.sin(diffLong / 2);
  const a = sinLati * sinLati + sinLong * sinLong * Math.cos(toRadians(lat2)) * Math.cos(toRadians(lat1)); // :20
  return f32(6371e3 * 2 * Math.asin(Math.sqrt(a))); // :21-23
}

/** Options for `telemHasChanged`. */
export interface TelemHasChangedOptions {
  /**
   * fw-1.19 simple_sensor GPS movement detection (#3936; `SensorProfile.gpsMovementDeltas`): an LPP_GPS entry's min
   * delta is an LPP_DISTANCE (4 bytes unsigned, ÷1000 → metres) compared with the great-arc distance between the
   * previous and current fix, and the snapshot copies the raw 9 GPS bytes (fw-1.19: simple_sensor-SensorMesh.cpp:152-167,
   * :188-194). The entry still advances by the GPS size (2 + 9). The repeater's `telemHasChanged` has no such case.
   */
  readonly gpsMovement?: boolean;
}

/**
 * `telemHasChanged(c)` (fw-1.19: simple_repeater-MyMesh.cpp:253-290): true when any monitored (channel, type) of
 * `sub.minDeltas` moved by more than its min delta from `sub.prevTelem` (float32 `abs(v - pv) > min_delta`; a value
 * missing from `telemetry` reads 0). On a change every monitored value is snapshotted into `prevTelem` (mutated).
 * Values are read and written with firmware's 32-bit `LPPData` arithmetic (`lppGetFloatFw` / `lppPutFloatFw`), so a
 * field over 4 bytes (GPS, accelerometer, gyrometer) keeps only its last 4 bytes, as on the device — unless
 * `opts.gpsMovement` (the fw-1.19 sensor) handles GPS entries as movement thresholds.
 */
export function telemHasChanged(sub: SensorSubscription, telemetry: Uint8Array, opts: TelemHasChangedOptions = {}): boolean {
  // `min_deltas[14]` is followed by `prev_telem[14]` in the struct (fw-1.19: helpers-ClientACL.h:35-36): a delta read
  // past byte 14 (a long last entry) runs into the snapshot, as in firmware.
  const deltas = new Uint8Array(2 * MAX_MIN_DELTAS);
  deltas.set(sub.minDeltas.subarray(0, MAX_MIN_DELTAS));
  deltas.set(sub.prevTelem.subarray(0, MAX_MIN_DELTAS), MAX_MIN_DELTAS);
  const len = sub.minDeltasLen;
  const gps = opts.gpsMovement === true;
  const at = (b: Uint8Array, from: number, size: number) => {
    const out = new Uint8Array(size);
    out.set(b.subarray(from, from + size));
    return out;
  };
  let changed = false;
  let i = 0;
  while (i + 2 < len) {
    const ch = deltas[i] as number; // :260
    const t = deltas[i + 1] as number; // :261
    const sz = lppDataSize(t); // :262
    if (gps && t === LPP.GPS) {
      // fw-1.19: simple_sensor-SensorMesh.cpp:152-167 movement: min delta is an LPP_DISTANCE value
      const minDistance = lppGetFloatFw(at(deltas, i + 2, 4), lppDataSize(LPP.DISTANCE), lppMultiplier(LPP.DISTANCE), false);
      const prev = readGps(at(sub.prevTelem, i + 2, 9)); // :156
      const raw = findTelemValueRaw(telemetry, ch, t); // :159
      const curr = raw ? readGps(raw) : { lat: 0, lon: 0 }; // :160-164
      const dist = calcGreatArcMeters(prev.lat, prev.lon, curr.lat, curr.lon); // :166
      if (dist > minDistance) changed = true; // :167
    } else {
      const minDelta = getFloat32(at(deltas, i + 2, sz), t); // :264
      const pv = getFloat32(at(sub.prevTelem, i + 2, sz), t); // :265
      const v = findTelemValue(telemetry, ch, t, 0); // :267
      if (Math.abs(f32(v - pv)) > minDelta) changed = true; // :268 (float abs)
    }
    i += 2 + sz; // :270
  }
  if (changed) {
    // :272-287 snapshot all monitored values for the next cycle
    const prev = new Uint8Array(Math.max(MAX_MIN_DELTAS, sub.prevTelem.length));
    prev.set(sub.prevTelem);
    const put = (bytes: Uint8Array, from: number) => prev.set(bytes.subarray(0, Math.max(0, prev.length - from)), from);
    i = 0;
    while (i + 2 < len) {
      const ch = deltas[i] as number;
      const t = deltas[i + 1] as number;
      const sz = lppDataSize(t);
      prev[i] = ch; // :280
      prev[i + 1] = t; // :281
      if (gps && t === LPP.GPS) {
        // fw-1.19: simple_sensor-SensorMesh.cpp:188-194 raw 9-byte copy (zeros when absent)
        put(findTelemValueRaw(telemetry, ch, t) ?? new Uint8Array(9), i + 2);
      } else {
        const v = findTelemValue(telemetry, ch, t, 0); // :283
        // :284 (a write past prev_telem[14] is cut here; firmware would run into the next field)
        put(lppPutFloatFw(v, sz, lppMultiplier(t), lppIsSigned(t)), i + 2);
      }
      i += 2 + sz;
    }
    sub.prevTelem = prev.subarray(0, MAX_MIN_DELTAS);
  }
  return changed;
}

/** `perms = isAdmin ? 0xFF : permissions` role ≥ READ_ONLY (fw-1.19: simple_repeater-MyMesh.cpp:462, :464, :494). */
function mayMonitor(c: ClientInfo): boolean {
  const perms = isAdmin(c) ? 0xff : c.permissions;
  return (perms & PERM_ACL.ROLE_MASK) >= PERM_ACL.READ_ONLY;
}

function u32le(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/**
 * REQ_TYPE_SUBSCRIBE (fw-1.19: simple_repeater-MyMesh.cpp:464-493), role ≥ READ_ONLY and ≥ 8 bytes after the type:
 * push_tag u32 (stored even when refused), timeout_secs u16, reserved u8, min_deltas_len u8, min_deltas. Scope: the
 * request's region when it is a real region, else the default region (:469-474). Accepted (a scope and
 * 3 ≤ min_deltas_len ≤ 14) → timeout clamped to TELEM_SUBSCRIBE_MAX_SECS, expiry = RTC + timeout; reply timeout u16,
 * 0 u16, the scope's name (:476-487). Else reply 4 zero bytes (expiry 0 = error, :488-490). Undefined = no reply.
 */
export const handleSubscribeReq: RepeaterRequestHandlerSync = (req, node) => {
  const ctx = node.context;
  if (ctx.state.profile.subscribeRequests === false) return undefined; // fw-1.18: unknown request type
  const payload = req.payload.subarray(1);
  if (payload.length < 8 || !mayMonitor(req.client)) return undefined; // :464 → `return 0` (:504)
  const from = req.client;
  if (!from.sensor) from.sensor = emptySubscription();
  const sub = from.sensor;
  sub.pushTag = u32le(payload, 0); // :465
  let timeoutSecs = (payload[4] ?? 0) | ((payload[5] ?? 0) << 8); // :466-467
  const minDeltasLen = payload[7] ?? 0; // :469 (payload[6] reserved, :468)
  const recv = node.receivedRegion(req.inbound.packet);
  const r: RegionEntry | undefined = recv !== undefined && recv.id !== 0 ? recv : ctx.state.regions.getDefaultRegion(); // :470-475
  if (r !== undefined && minDeltasLen >= 3 && minDeltasLen <= MAX_MIN_DELTAS) {
    if (timeoutSecs > TELEM_SUBSCRIBE_MAX_SECS) timeoutSecs = TELEM_SUBSCRIBE_MAX_SECS; // :478 impose max
    sub.scopeRegionId = r.id; // :479
    sub.expiryTimestamp = (ctx.rtc.now() + timeoutSecs) >>> 0; // :480
    // :481-482 memcpy over the fixed buffer: only the first min_deltas_len bytes change (firmware copies them even
    // past a shorter request; the mock copies what arrived and leaves the rest)
    sub.minDeltasLen = minDeltasLen;
    sub.minDeltas.set(payload.subarray(8, 8 + minDeltasLen));
    scheduleTelemetryLoop(node);
    return new ByteWriter(4 + r.name.length * 4)
      .u16(timeoutSecs) // :484
      .u16(0) // :485 reserved
      .bytes(new TextEncoder().encode(r.name)) // :486-487 name of the scope that will be used
      .finish();
  }
  return new Uint8Array(4); // :489-490 expiry secs 0 = error
};

/**
 * REQ_TYPE_UNSUBSCRIBE (fw-1.19: simple_repeater-MyMesh.cpp:494-503), role ≥ READ_ONLY: clears scope, tag, expiry and
 * `min_deltas_len` (`prev_telem` and the delta bytes stay); reply 8 zero bytes + 2 random bytes.
 */
export const handleUnsubscribeReq: RepeaterRequestHandlerSync = (req, node) => {
  const ctx = node.context;
  if (ctx.state.profile.subscribeRequests === false) return undefined;
  if (!mayMonitor(req.client)) return undefined;
  const sub = req.client.sensor ?? emptySubscription();
  req.client.sensor = { ...sub, scopeRegionId: 0, pushTag: 0, expiryTimestamp: 0, minDeltasLen: 0 }; // :495-498
  return new ByteWriter(10).bytes(new Uint8Array(8)).bytes(ctx.prng.bytes(2)).finish(); // :500-502
};

/** A subscription the push loop would look at now (fw-1.19: simple_repeater-MyMesh.cpp:1473-1476). */
function isActive(c: ClientInfo, nowSecs: number): boolean {
  const s = c.sensor;
  return (
    c.permissions !== 0 && s !== undefined && s.scopeRegionId !== 0 && s.minDeltasLen > 0 && nowSecs <= s.expiryTimestamp
  );
}

/** Live loop timers per node (one at most). */
const loops = new WeakMap<RepeaterNode, { cancel(): void }>();

/** Cancel the node's push timer (reboot). */
export function cancelTelemetryLoop(node: RepeaterNode): void {
  loops.get(node)?.cancel();
  loops.delete(node);
}

/**
 * `last_read_time` after the reads firmware made while nobody was subscribed (no observable effect): the last point of
 * the 60 s grid at or before RTC `nowSecs` (shared with the sensor model).
 */
export function idleReadTime(lastReadTime: number, nowSecs: number, interval = SENSOR_READ_INTERVAL_SECS): number {
  return nowSecs >= lastReadTime + interval
    ? lastReadTime + Math.floor((nowSecs - lastReadTime) / interval) * interval
    : lastReadTime;
}

/**
 * Make sure the 60 s read timer runs while a subscription is active (see the module note). The next read is due at
 * RTC `lastReadTime + SENSOR_READ_INTERVAL_SECS` on the boot-aligned grid; `catchUp: false` (after an RTC set) keeps a
 * read that is already due instead of treating it as an idle one.
 */
export function scheduleTelemetryLoop(node: RepeaterNode, opts: { catchUp?: boolean } = {}): void {
  if (loops.has(node)) return;
  const ctx = node.context;
  const { state } = ctx;
  if (state.profile.subscribeRequests === false) return;
  const now = ctx.rtc.now();
  if (!state.acl.clients.some((c) => isActive(c, now))) return;
  // reads with nobody subscribed had no effect: keep the grid they would have left
  if (opts.catchUp !== false) state.lastReadTime = idleReadTime(state.lastReadTime, now);
  const delay = ctx.rtc.worldDelayUntil((state.lastReadTime + SENSOR_READ_INTERVAL_SECS) * 1000);
  if (delay === undefined) return; // a frozen RTC never gets there; `onTelemetryRtcSet` re-evaluates
  const handle = ctx.timers.setTimeout(() => {
    loops.delete(node);
    telemetryLoopTick(ctx);
    scheduleTelemetryLoop(node);
  }, delay);
  loops.set(node, handle);
}

/**
 * The RTC was set (`time`, `clock sync`, `clkreboot`, `rtc.set`): the reads before it moved the grid as usual; after it,
 * firmware's next `loop()` reads at once when `curr >= last_read_time + 60` (fw-1.19: simple_repeater-MyMesh.cpp:1458-1459)
 * — pushing to live subscribers, or with nobody subscribed just restarting the grid at `curr` (:1498). A backwards set
 * waits for the RTC to catch up with `last_read_time + 60`.
 */
export function onTelemetryRtcSet(node: RepeaterNode, prevSecs: number): void {
  const ctx = node.context;
  const { state } = ctx;
  if (state.profile.subscribeRequests === false) return;
  cancelTelemetryLoop(node);
  if (!loopsActive(ctx, prevSecs)) state.lastReadTime = idleReadTime(state.lastReadTime, prevSecs);
  const now = ctx.rtc.now();
  if (!loopsActive(ctx, now) && now >= state.lastReadTime + SENSOR_READ_INTERVAL_SECS) state.lastReadTime = now;
  scheduleTelemetryLoop(node, { catchUp: false });
}

function loopsActive(ctx: RepeaterContext, nowSecs: number): boolean {
  return ctx.state.acl.clients.some((c) => isActive(c, nowSecs));
}

/**
 * One pass of the `loop()` block (fw-1.19: simple_repeater-MyMesh.cpp:1458-1499) when the read is due: telemetry with
 * all permissions (voltage, sensors, MCU temperature), then for every client in table order with a live subscription
 * whose region still exists and whose values changed (`telemHasChanged`): when the region has a transport key, a
 * RESPONSE datagram push_tag u32 + `getCurrentTimeUnique()` u32 + LPP, direct along the out-path when known, else
 * `sendFloodScoped(region key, …, path_hash_mode + 1)`, no delay.
 */
export function telemetryLoopTick(ctx: RepeaterContext): void {
  const { state } = ctx;
  const curr = ctx.rtc.now(); // :1458
  if (curr < state.lastReadTime + SENSOR_READ_INTERVAL_SECS) return; // :1459
  if (!ctx.node.isOnline) return; // powered off: no loop()
  const telemetry = buildRepeaterTelemetry(ctx, 0xff); // :1460-1468 querySensors(0xFF, …)
  for (const c of state.acl.clients) {
    const sub = c.sensor;
    if (c.permissions === 0 || !sub || sub.scopeRegionId === 0 || sub.minDeltasLen === 0) continue; // :1473
    const r = state.regions.findById(sub.scopeRegionId); // :1474
    if (!r) continue; // :1475 unknown region scope
    if (curr > sub.expiryTimestamp) continue; // :1476 subscription expired
    if (!telemHasChanged(sub, telemetry)) continue; // :1477
    const scope = state.regions.transportKeyFor(r); // :1478-1479
    if (!scope) continue;
    const data = new ByteWriter(8 + telemetry.length)
      .u32(sub.pushTag) // :1481
      .u32(ctx.rtc.nowUnique()) // :1482-1483
      .bytes(telemetry) // :1484
      .finish();
    const reply = createDatagram(PAYLOAD_TYPE.RESPONSE, ctx.identity, c.publicKey, c.sharedSecret, data); // :1486
    if (!reply) continue;
    if (c.outPathLen !== OUT_PATH_UNKNOWN) {
      ctx.sendDirect(reply, c.outPath, c.outPathLen, 0); // :1488-1489
    } else {
      ctx.sendFloodScoped(scope, reply, 0, floodHashSize(state.prefs.pathHashMode)); // :1490-1491
    }
  }
  state.lastReadTime = curr; // :1498
}

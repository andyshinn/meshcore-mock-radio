/**
 * On-air receivers: remote group (docs/M3-CONTRACTS.md §5.3) — `peerData.REQ` (`onContactRequest`, telemetry
 * replies), `peerData.RESPONSE` (`onContactResponse` + return-path retry; also reached from PATH extras via
 * ./path.ts), `trace` (TRACE_DATA), `control` (CONTROL_DATA), `rawData` (RAW_DATA).
 * Firmware: helpers-BaseChatMesh.cpp:311-338, companion_radio-MyMesh.cpp:639-777, :810-881.
 */
import { PUSH, TELEM_MODE } from '../../constants/companion.js';
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, REQ_TYPE, RESP_SERVER_LOGIN_OK, TELEM_PERM } from '../../constants/packet.js';
import { createDatagram, createPathReturn } from '../../mesh/index.js';
import type { InboundPacket, TraceRecv } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { companionFeatures } from '../../profiles/index.js';
import { LppBuilder, TELEM_CHANNEL_SELF } from '../../world/lpp.js';
import type { RadioCoreContext } from '../context.js';
import type { ContactEntry, RadioReceivers } from '../types.js';
import { handleReturnPathRetry, readU32 } from './shared.js';

/** fw: helpers-BaseChatMesh.cpp:4-6 SERVER_RESPONSE_DELAY. */
export const SERVER_RESPONSE_DELAY = 300;

/** `sizeof(out_frame)` = MAX_FRAME_SIZE + 1 (fw: companion_radio-MyMesh.h:268). */
const OUT_FRAME_SIZE = 177;

/**
 * The radio's own CayenneLPP telemetry (`CayenneLPP telemetry(MAX_PACKET_PAYLOAD - 4)`, fw: companion_radio-MyMesh.cpp:897):
 * battery voltage on TELEM_CHANNEL_SELF (`board.getBattMilliVolts() / 1000.0f`), then — in firmware order — the
 * board's MCU temperature and `sensors.querySensors(permissions, …)`. The mock board has no MCU temperature sensor
 * (`getMCUTemperature()` = NAN, skipped) and no extra sensors, so only the voltage is written.
 * `order` only documents the two firmware call orders (self: voltage, MCU temp, sensors — fw: :1701-1710; contact
 * request: voltage, sensors, MCU temp — fw: :666-674); both produce the same bytes here.
 */
export function selfTelemetry(ctx: RadioCoreContext, permissions: number, order: 'self' | 'request'): Uint8Array {
  void permissions;
  void order;
  const lpp = new LppBuilder();
  lpp.addVoltage(TELEM_CHANNEL_SELF, Math.fround(ctx.state.battery.mv / 1000)); // fw: :1702, :667
  return lpp.toBytes();
}

/**
 * The TELEM_PERM bits `MyMesh::onContactRequest` grants a requester (fw: companion_radio-MyMesh.cpp:642-664): per
 * mode ALLOW_ALL grants the bit, ALLOW_FLAGS takes it from `contactFlags >> 1` (LSB = favourite), DENY none; then
 * `&= ~inverseMask` (the request's first reserved byte). Only BASE gates a reply; LOCATION/ENVIRONMENT go to the
 * sensor query.
 */
export function telemetryPermissions(
  modes: { base: number; loc: number; env: number },
  contactFlags: number,
  inverseMask: number,
): number {
  const cp = (contactFlags >> 1) & 0xff; // fw: :643
  let permissions = 0;
  if (modes.base === TELEM_MODE.ALLOW_ALL)
    permissions = TELEM_PERM.BASE; // fw: :645-646
  else if (modes.base === TELEM_MODE.ALLOW_FLAGS) permissions = cp & TELEM_PERM.BASE; // fw: :647-648
  if (modes.loc === TELEM_MODE.ALLOW_ALL)
    permissions |= TELEM_PERM.LOCATION; // fw: :651-652
  else if (modes.loc === TELEM_MODE.ALLOW_FLAGS) permissions |= cp & TELEM_PERM.LOCATION; // fw: :653-654
  if (modes.env === TELEM_MODE.ALLOW_ALL)
    permissions |= TELEM_PERM.ENVIRONMENT; // fw: :657-658
  else if (modes.env === TELEM_MODE.ALLOW_FLAGS) permissions |= cp & TELEM_PERM.ENVIRONMENT; // fw: :659-660
  return permissions & ~inverseMask & 0xff; // fw: :663-664
}

/**
 * `MyMesh::onContactRequest` (fw: companion_radio-MyMesh.cpp:639-688). Only GET_TELEMETRY_DATA is answered (the
 * listener hook `onUnhandledRequest` does not exist in the mock → 0 = no reply). Permissions come from
 * `telemetryPermissions` (`data[1]` is the inverse mask). Without BASE nothing is sent. Reply = `sender_timestamp` ‖ LPP.
 * `data` starts at the request type (plaintext byte 4).
 */
export function onContactRequest(
  ctx: RadioCoreContext,
  contact: ContactEntry,
  senderTimestamp: number,
  data: Uint8Array,
): Uint8Array | undefined {
  if (data[0] !== REQ_TYPE.GET_TELEMETRY_DATA) return undefined; // fw: :641, :684-687
  const permissions = telemetryPermissions(ctx.state.prefs.telemetryModes, contact.flags, data[1] ?? 0);
  if ((permissions & TELEM_PERM.BASE) === 0) return undefined; // fw: :666 only respond with BASE permission
  const lpp = selfTelemetry(ctx, permissions, 'request'); // fw: :667-676
  const reply = new Uint8Array(4 + lpp.length);
  new DataView(reply.buffer).setUint32(0, senderTimestamp >>> 0, true); // fw: :678-679 reflect the tag
  reply.set(lpp, 4); // fw: :681-682
  return reply;
}

/**
 * `BaseChatMesh::onPeerDataRecv` REQ branch (fw: helpers-BaseChatMesh.cpp:311-330): `len > 4`; a non-empty
 * `onContactRequest` reply goes back as a PATH return carrying the RESPONSE (flood request, `sendFloodScoped`), or
 * as a RESPONSE datagram direct along the known out-path / scoped flood — after SERVER_RESPONSE_DELAY.
 */
function onReq(
  ctx: RadioCoreContext,
  inbound: InboundPacket,
  from: ContactEntry,
  secret: Uint8Array,
  data: Uint8Array,
): void {
  if (data.length <= 4) return; // fw: :311
  const senderTimestamp = readU32(data); // fw: :312-313
  const reply = onContactRequest(ctx, from, senderTimestamp, data.subarray(4));
  if (!reply || reply.length === 0) return; // fw: :315
  const packet = inbound.packet;
  if (isRouteFlood(packet.routeType)) {
    const path = createPathReturn(
      ctx.identity,
      from.publicKey,
      secret,
      packet.path,
      packetPathLen(packet),
      PAYLOAD_TYPE.RESPONSE,
      reply,
      ctx.prng,
    ); // fw: :318-319
    if (path) ctx.transmit(path, { route: 'flood', delayMs: SERVER_RESPONSE_DELAY }); // fw: :320
  } else {
    const pkt = createDatagram(PAYLOAD_TYPE.RESPONSE, ctx.identity, from.publicKey, secret, reply); // fw: :322
    if (!pkt) return;
    if (from.outPathLen !== OUT_PATH_UNKNOWN) {
      ctx.transmit(pkt, {
        route: 'direct',
        outPath: from.outPath,
        outPathLen: from.outPathLen,
        delayMs: SERVER_RESPONSE_DELAY,
      }); // fw: :324-325
    } else {
      ctx.transmit(pkt, { route: 'flood', delayMs: SERVER_RESPONSE_DELAY }); // fw: :326-327
    }
  }
}

/** A pre-encoded push frame (code, then body) — for layouts the typed codec cannot express byte-for-byte. */
function rawFrame(code: number, ...parts: Uint8Array[]): Uint8Array {
  const len = parts.reduce((n, p) => n + p.length, 1);
  const out = new Uint8Array(len);
  out[0] = code;
  let i = 1;
  for (const p of parts) {
    out.set(p, i);
    i += p.length;
  }
  return out;
}

/**
 * `MyMesh::onContactResponse` (fw: companion_radio-MyMesh.cpp:690-777), first match wins:
 *
 * 1. `pending_login` equal to the responder's first 4 key bytes → cleared; plaintext byte 4.. = `"OK"` → legacy
 *    LOGIN_SUCCESS (permissions 0, 6-byte prefix); byte 4 = RESP_SERVER_LOGIN_OK → `startConnection` when
 *    `data[5] * 16` keep-alive seconds > 0, LOGIN_SUCCESS {data[6], prefix, tag, data[7], data[12]}; else LOGIN_FAIL.
 * 2. `len > 4` and `pending_status` equal to the first 4 key bytes (legacy scheme) → STATUS_RESPONSE with data[4..].
 * 3. `len > 4` and tag == `pending_telemetry` → TELEMETRY_RESPONSE with data[4..].
 * 4. `len > 4` and tag == `pending_req` → BINARY_RESPONSE {tag, data[4..]}.
 * 5. Otherwise (fw-1.18, `unhandledResponsePush`) BINARY_RESPONSE with the WHOLE data (tag included); fw-1.17 drops it.
 *
 * Like firmware, (3)/(4) have no "pending is set" guard, so a response tagged 0 matches an idle slot. Every frame is
 * written unconditionally (dropped by the serial layer when no app is connected). `data` is the padded plaintext
 * for a RESPONSE datagram (`len` = its padded length, as firmware passes it), or the exact extra of a PATH.
 * Bytes past the end of `data` (data[12] of a short legacy reply) read as 0 where firmware reads stale buffer bytes.
 */
export function onContactResponse(ctx: RadioCoreContext, contact: ContactEntry, data: Uint8Array): void {
  const state = ctx.state;
  const len = data.length;
  const tag = readU32(data); // fw: :691-692
  const keyPrefix = readU32(contact.publicKey);
  const prefix6 = contact.publicKey.slice(0, 6);

  if (state.pending.login !== 0 && state.pending.login >>> 0 === keyPrefix) {
    // fw: :694-723
    state.pending.login = 0; // fw: :696
    if (data[4] === 0x4f && data[5] === 0x4b) {
      // fw: :699-703 memcmp(&data[4], "OK", 2) — legacy repeater login OK
      ctx.push({ type: 'LOGIN_SUCCESS', permissions: 0, pubKeyPrefix: prefix6 });
    } else if ((data[4] ?? 0) === RESP_SERVER_LOGIN_OK) {
      const keepAliveSecs = ((data[5] ?? 0) * 16) & 0xffff; // fw: :705
      if (keepAliveSecs > 0) state.startConnection(contact.publicKey, keepAliveSecs, ctx.clock.now(), ctx.rtc.now()); // fw: :706-708
      ctx.push({
        type: 'LOGIN_SUCCESS',
        permissions: data[6] ?? 0, // fw: :710 (eg. is_admin)
        pubKeyPrefix: prefix6, // fw: :711-712
        serverTimestamp: tag, // fw: :713-714
        aclPermissions: data[7] ?? 0, // fw: :715
        fwVerLevel: data[12] ?? 0, // fw: :716
      });
    } else {
      ctx.push({ type: 'LOGIN_FAIL', pubKeyPrefix: prefix6 }); // fw: :717-721
    }
    return;
  }
  if (len > 4 && state.pending.status !== 0 && state.pending.status >>> 0 === keyPrefix) {
    // fw: :724-739
    state.pending.status = 0; // fw: :729
    ctx.push({ type: 'STATUS_RESPONSE', pubKeyPrefix: prefix6, status: data.slice(4) }); // fw: :731-738
    return;
  }
  if (len > 4 && tag === state.pending.telemetry >>> 0) {
    // fw: :740-750
    state.pending.telemetry = 0; // fw: :741
    ctx.push({ type: 'TELEMETRY_RESPONSE', pubKeyPrefix: prefix6, lpp: data.slice(4) }); // fw: :743-749
    return;
  }
  if (len > 4 && tag === state.pending.req >>> 0) {
    // fw: :751-761
    state.pending.req = 0; // fw: :752
    ctx.push({ type: 'BINARY_RESPONSE', tag, data: data.slice(4) }); // fw: :754-760
    return;
  }
  // fw: :762-776 — no listener in the mock, so never "handled": tell the app about the unknown response.
  if (!companionFeatures(ctx.profile).unhandledResponsePush) return; // upstream companion-v1.17.1 MyMesh.cpp:747 (no else)
  ctx.push(rawFrame(PUSH.BINARY_RESPONSE, Uint8Array.of(0), data)); // fw: :769-774 (reserved, whole data)
}

/**
 * `BaseChatMesh::onPeerDataRecv` RESPONSE branch (fw: helpers-BaseChatMesh.cpp:331-337): `len > 0` →
 * `onContactResponse`; then, for a FLOODED response from a contact whose out-path is already known, re-send the
 * reciprocal path after 3 s (`handleReturnPathRetry`). PATH-embedded responses (./path.ts calls this receiver for
 * them, fw: :366-368) only run `onContactResponse` — the retry belongs to the RESPONSE datagram branch.
 */
function onResponse(
  ctx: RadioCoreContext,
  inbound: InboundPacket,
  from: ContactEntry,
  _secret: Uint8Array,
  data: Uint8Array,
): void {
  if (data.length === 0) return; // fw: :331
  onContactResponse(ctx, from, data); // fw: :332
  const packet = inbound.packet;
  if (packet.payloadType !== PAYLOAD_TYPE.RESPONSE) return; // reached from a PATH extra (fw: :366-368)
  if (isRouteFlood(packet.routeType) && from.outPathLen !== OUT_PATH_UNKNOWN) {
    handleReturnPathRetry(ctx, from, packet.path, packetPathLen(packet)); // fw: :333-336
  }
}

/**
 * `MyMesh::onTraceRecv` (fw: companion_radio-MyMesh.cpp:855-881): a direct TRACE whose path ended here. Dropped when
 * the frame would overflow `out_frame`; otherwise TRACE_DATA {path_len = hash bytes, flags, tag, auth, hashes,
 * `path_len >> path_sz` per-hop SNRs from the packet path, final SNR} — only while an app is connected. Any trace
 * is reported (no pending-tag check).
 */
function onTrace(ctx: RadioCoreContext, inbound: InboundPacket, trace: TraceRecv): void {
  const pathSz = trace.flags & 0x03; // fw: :856
  const pathLen = trace.pathHashes.length & 0xff;
  const n = pathLen >> pathSz;
  if (12 + pathLen + n + 1 > OUT_FRAME_SIZE) return; // fw: :857-860
  if (!ctx.isConnected()) return; // fw: :878-880
  const pathSnrs: number[] = [];
  for (let k = 0; k < n; k++) {
    // fw: :874-875 — memcpy(path_snrs, path_len >> path_sz): stale bytes past the collected SNRs read as 0 here.
    const b = trace.pathSnrs[k] ?? 0;
    pathSnrs.push(((b << 24) >> 24) / 4);
  }
  ctx.push({
    type: 'TRACE_DATA',
    flags: trace.flags,
    tag: trace.tag >>> 0,
    authCode: trace.authCode >>> 0,
    pathHashes: trace.pathHashes.slice(0, pathLen),
    pathSnrs,
    finalSnr: inbound.rx.snr, // fw: :876 (int8)(packet->getSNR() * 4)
  }); // fw: :862-877
}

/**
 * `MyMesh::onControlDataRecv` (fw: companion_radio-MyMesh.cpp:810-830): zero-hop CONTROL → CONTROL_DATA {snr, rssi,
 * path_len, payload} while connected; payload too long for `out_frame` → dropped.
 */
function onControl(ctx: RadioCoreContext, inbound: InboundPacket): void {
  const p = inbound.packet;
  if (p.payload.length + 4 > OUT_FRAME_SIZE) return; // fw: :811-814
  if (!ctx.isConnected()) return; // fw: :823-827
  ctx.push({
    type: 'CONTROL_DATA',
    snr: inbound.rx.snr, // fw: :817 _radio->getLastSNR()
    rssi: inbound.rx.rssi, // fw: :818 _radio->getLastRSSI()
    pathLen: packetPathLen(p), // fw: :819
    payload: p.payload.slice(), // fw: :820-821
  });
}

/**
 * `MyMesh::onRawDataRecv` (fw: companion_radio-MyMesh.cpp:832-853): direct RAW_CUSTOM → RAW_DATA {snr, rssi, 0xFF,
 * payload} while connected; too long → dropped.
 */
function onRawData(ctx: RadioCoreContext, inbound: InboundPacket): void {
  const p = inbound.packet;
  if (p.payload.length + 4 > OUT_FRAME_SIZE) return; // fw: :833-836
  if (!ctx.isConnected()) return; // fw: :845-849
  ctx.push({ type: 'RAW_DATA', snr: inbound.rx.snr, rssi: inbound.rx.rssi, payload: p.payload.slice() }); // fw: :838-844
}

export const receivers: RadioReceivers = {
  peerData: { REQ: onReq, RESPONSE: onResponse },
  trace: onTrace,
  control: onControl,
  rawData: onRawData,
};

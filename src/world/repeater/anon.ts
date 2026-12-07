/**
 * Repeater ANON_REQ handling (fw: simple_repeater-MyMesh.cpp:571-621 `onAnonDataRecv`, :147-209 typed anon
 * requests; DESIGN §5.2 rows SEND_LOGIN / SEND_ANON_REQ).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.4).
 */
import { ANON_REQ_TYPE, MAX_PACKET_PAYLOAD, OUT_PATH_UNKNOWN, PAYLOAD_TYPE } from '../../constants/packet.js';
import { createDatagram, createPathReturn } from '../../mesh/builders.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteDirect, isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { decodePathLen, isValidPathLen } from '../../packet/path.js';
import { cStringBytes, decodeRaw, utf8 } from '../../packet/text.js';
import { ByteWriter } from '../../util/bytes.js';
import { handleLoginReq } from './login.js';
import { REGION_DENY_FLOOD } from './regions.js';
import { chooseReplyRoute } from './routing.js';
import { SERVER_RESPONSE_DELAY_MS } from './text.js';
import type { RepeaterAnonRequestEvent, RepeaterContext } from './types.js';

/** Reply data of a typed anon request plus the reply path it supplied. */
export interface AnonReply {
  data: Uint8Array;
  /** `reply_path_len` / `reply_path` from the request (fw: :151-156); the path is `pathByteLength(pathLen)` bytes. */
  replyPathLen: number;
  replyPath: Uint8Array;
}

/** `uint8_t reply_data[MAX_PACKET_PAYLOAD]` (fw: simple_repeater-MyMesh.h:90). */
export const REPLY_DATA_SIZE = MAX_PACKET_PAYLOAD;

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/**
 * The common head of the three typed requests (fw: :148-158 / :166-176 / :185-195): rate limit (consumed first),
 * `{reply-path-len}{reply-path}`, then the tag + our RTC. Undefined when rate-limited or the path_len is invalid.
 */
function anonHead(
  ctx: RepeaterContext,
  senderTimestamp: number,
  data: Uint8Array,
): { head: ByteWriter; replyPathLen: number; replyPath: Uint8Array } | undefined {
  if (!ctx.state.anonLimiter.allow(ctx.rtc.now())) return undefined; // fw: :148
  const replyPathLen = data[0] ?? 0; // fw: :150
  if (!isValidPathLen(replyPathLen)) return undefined; // fw: :151 reject - bad encoding
  // fw: :153 writePath copies the encoded byte length (zero padding beyond the plaintext reads as 0).
  const replyPath = new Uint8Array(decodePathLen(replyPathLen).byteLength);
  replyPath.set(data.subarray(1, 1 + replyPath.length));
  const head = new ByteWriter(REPLY_DATA_SIZE)
    .u32(senderTimestamp >>> 0) // fw: :156 prefix with sender_timestamp, like a tag
    .u32(ctx.rtc.now()); // fw: :157-158 our clock
  return { head, replyPathLen, replyPath };
}

/**
 * ANON_REQ_TYPE_REGIONS (fw: :147-163): rate-limited by `state.anonLimiter`; `data` = bytes after the type byte
 * (`reply_path_len`, path); reply = sender timestamp (tag), our RTC, `regions.exportNamesTo(…, REGION_DENY_FLOOD)`.
 * Undefined when rate-limited or the path length is invalid.
 */
export function handleAnonRegionsReq(
  ctx: RepeaterContext,
  senderTimestamp: number,
  data: Uint8Array,
): AnonReply | undefined {
  const h = anonHead(ctx, senderTimestamp, data);
  if (!h) return undefined;
  // fw: :160 exportNamesTo(&reply_data[8], sizeof(reply_data) - 12, REGION_DENY_FLOOD)
  const names = ctx.state.regions.exportNamesTo(REPLY_DATA_SIZE - 12, REGION_DENY_FLOOD);
  return { data: h.head.bytes(utf8(names)).finish(), replyPathLen: h.replyPathLen, replyPath: h.replyPath };
}

/** ANON_REQ_TYPE_OWNER (fw: :165-182): tag, RTC, "<node name>\n<owner info>". */
export function handleAnonOwnerReq(ctx: RepeaterContext, senderTimestamp: number, data: Uint8Array): AnonReply | undefined {
  const h = anonHead(ctx, senderTimestamp, data);
  if (!h) return undefined;
  const p = ctx.state.prefs;
  const text = utf8(`${p.nodeName}\n${p.ownerInfo}`).subarray(0, REPLY_DATA_SIZE - 8); // fw: :177 sprintf
  return { data: h.head.bytes(text).finish(), replyPathLen: h.replyPathLen, replyPath: h.replyPath };
}

/** ANON_REQ_TYPE_BASIC (fw: :184-209): tag, RTC, features byte (0x80 when `prefs.disableFwd`; no bridge). */
export function handleAnonClockReq(ctx: RepeaterContext, senderTimestamp: number, data: Uint8Array): AnonReply | undefined {
  const h = anonHead(ctx, senderTimestamp, data);
  if (!h) return undefined;
  let features = 0; // fw: :196 (no WITH_*_BRIDGE build in the mock, fw: :197-201)
  if (ctx.state.prefs.disableFwd) features |= 0x80; // fw: :202-204 is disabled
  return { data: h.head.u8(features).finish(), replyPathLen: h.replyPathLen, replyPath: h.replyPath };
}

/**
 * `onAnonDataRecv` (fw: :571-621): byte 4 == 0 or ≥ ' ' → login (`handleLoginReq`); ANON_REQ_TYPE REGIONS / OWNER /
 * BASIC only when the packet is DIRECT; anything else → no reply. Reply routing via `chooseReplyRoute(isFlood,
 * replyPathSupplied, clientHasOutPath)`: path-return (PATH + RESPONSE, `sendFloodReply`, 300 ms) / direct along the
 * supplied path / direct along the client's out-path / `sendFloodReply`. Emits `'anonRequest'` for typed requests.
 * A late login reply (`loginHook` `{ delay }` / promise) is routed when it is due, with the client's out-path then.
 */
export function onAnonData(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  secret: Uint8Array,
  senderPublicKey: Uint8Array,
  data: Uint8Array,
): void {
  const packet = inbound.packet;
  if (packet.payloadType !== PAYLOAD_TYPE.ANON_REQ) return; // fw: :573
  const timestamp = readU32(data, 0); // fw: :575-576
  const isFlood = isRouteFlood(packet.routeType);
  const direct = isRouteDirect(packet.routeType);
  const kind = data[4] ?? 0; // fw: :578 data[len] = 0 (a 4-byte plaintext reads as a blank password)

  if (kind === 0 || kind >= 0x20) {
    // fw: :582-583 a password, i.e. a login request; a late `loginHook` decision sends its reply later
    const req = {
      senderPublicKey,
      secret,
      senderTimestamp: timestamp,
      password: decodeRaw(cStringBytes(data.subarray(4))),
      isFlood,
    }; // raw bytes, strcmp'd as such
    handleLoginReq(ctx, req, (reply) => {
      if (reply.length > 0) sendAnonReply(ctx, inbound, secret, senderPublicKey, reply, OUT_PATH_UNKNOWN, new Uint8Array(0));
    });
    return;
  }

  let typed: AnonReply | undefined;
  let name: RepeaterAnonRequestEvent['kind'] = 'unknown';
  if (kind === ANON_REQ_TYPE.REGIONS) {
    name = 'regions';
    if (direct) typed = handleAnonRegionsReq(ctx, timestamp, data.subarray(5)); // fw: :584-585
  } else if (kind === ANON_REQ_TYPE.OWNER) {
    name = 'owner';
    if (direct) typed = handleAnonOwnerReq(ctx, timestamp, data.subarray(5)); // fw: :586-587
  } else if (kind === ANON_REQ_TYPE.BASIC) {
    name = 'basic';
    if (direct) typed = handleAnonClockReq(ctx, timestamp, data.subarray(5)); // fw: :588-589
  } // fw: :590-592 unknown/invalid request type
  const anonEvent: RepeaterAnonRequestEvent = { publicKey: senderPublicKey, kind: name, replied: false };
  if (!typed || typed.data.length === 0) {
    ctx.node.emit('anonRequest', anonEvent);
    return; // fw: :594 invalid request
  }
  sendAnonReply(ctx, inbound, secret, senderPublicKey, typed.data, typed.replyPathLen, typed.replyPath);
  ctx.node.emit('anonRequest', { ...anonEvent, replied: true });
}

/** Route an ANON_REQ reply (fw: :596-619); the client's out-path is read now (a late login reply uses the latest). */
function sendAnonReply(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  secret: Uint8Array,
  senderPublicKey: Uint8Array,
  reply: Uint8Array,
  replyPathLen: number,
  replyPath: Uint8Array,
): void {
  const packet = inbound.packet;
  const isFlood = isRouteFlood(packet.routeType);
  // fw: :596-598 a DIRECT login can reply via the stored out_path, as onPeerDataRecv() does for REQ
  const client = ctx.state.acl.getClient(senderPublicKey);
  const haveOutPath = client !== undefined && client.outPathLen !== OUT_PATH_UNKNOWN;
  const route = chooseReplyRoute(isFlood, replyPathLen !== OUT_PATH_UNKNOWN, haveOutPath); // fw: :600
  const self = ctx.identity;

  if (route === 'path-return') {
    // fw: :602-607 let this sender know the path TO here, and ALSO encode the response
    const path = createPathReturn(
      self,
      senderPublicKey,
      secret,
      packet.path,
      packetPathLen(packet),
      PAYLOAD_TYPE.RESPONSE,
      reply,
      ctx.prng,
    );
    if (path) ctx.sendFloodReply(path, SERVER_RESPONSE_DELAY_MS, packet.pathHashSize, inbound);
  } else {
    const datagram = createDatagram(PAYLOAD_TYPE.RESPONSE, self, senderPublicKey, secret, reply); // fw: :610
    if (datagram) {
      if (route === 'direct-supplied') {
        ctx.sendDirect(datagram, replyPath, replyPathLen, SERVER_RESPONSE_DELAY_MS); // fw: :613-614
      } else if (route === 'direct-out-path' && client) {
        ctx.sendDirect(datagram, client.outPath, client.outPathLen, SERVER_RESPONSE_DELAY_MS); // fw: :615-616
      } else {
        ctx.sendFloodReply(datagram, SERVER_RESPONSE_DELAY_MS, packet.pathHashSize, inbound); // fw: :617-618
      }
    }
  }
}

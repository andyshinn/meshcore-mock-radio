/**
 * Chat helpers: the parts of `BaseChatMesh` (and the server firmwares) that turn application intent into
 * on-air packets — self adverts, DMs with their expected ACK, receiver ACK hashes, channel posts, requests,
 * responses and anonymous requests. Shared by the radio's handlers/receivers and the node models.
 * Every composer returns a packet with the FLOOD placeholder route (see ./builders.ts); the caller picks
 * `sendFlood` / `sendDirect` like firmware does.
 */
import {
  ANON_REQ_TYPE,
  type AnonReqTypeName,
  MAX_GROUP_DATA_LENGTH,
  MAX_PACKET_PAYLOAD,
  MAX_TEXT_LEN,
  PAYLOAD_TYPE,
  ROUTE_TYPE,
  TXT_TYPE,
} from '../constants/packet.js';
import { ackHash, ackHashU32 } from '../crypto/ack.js';
import { sharedSecret } from '../crypto/ecdh.js';
import type { Identity } from '../crypto/identity.js';
import type { Packet } from '../packet/packet.js';
import type { PathHashSize } from '../packet/path.js';
import { advertLocation, encodeAdvertData } from '../packet/payloads/advertData.js';
import { encodeTrace } from '../packet/payloads/trace.js';
import { encodeAnonReqPlain } from '../packet/plain/anonReq.js';
import { encodeGrpDataPlain, encodeGrpTxtPlain } from '../packet/plain/group.js';
import { encodeRequestPlain, encodeResponsePlain } from '../packet/plain/request.js';
import { encodeTxtMsgPlain, SIGNED_PREFIX_SIZE } from '../packet/plain/txtMsg.js';
import { cStrLen, utf8 } from '../packet/text.js';
import { ByteWriter } from '../util/bytes.js';
import type { Prng } from '../util/prng.js';
import { createAdvert, createAnonDatagram, createDatagram, createGroupDatagram, newPacket } from './builders.js';
import { resolveChannel } from './channels.js';
import type { ChannelInput, ComposedText, ComposeTextInput, ResolvedChannel } from './types.js';

/** C-string view of a JS string: firmware `strlen`/`strcpy` stop at the first NUL. */
function cText(s: string): string {
  const i = s.indexOf('\0');
  return i >= 0 ? s.slice(0, i) : s;
}

// =============================================================================================
// Adverts
// =============================================================================================

/**
 * Self advert app_data + packet for a node (fw: helpers-BaseChatMesh.cpp:21-41 createSelfAdvert, and
 * per-firmware variants: simple_repeater-MyMesh.cpp:379). `location` in degrees, included when given.
 * `nameBytes`, when set, are the raw `node_name` bytes used instead of `utf8(name)` (still cut to their longest
 * valid UTF-8 prefix by AdvertDataBuilder, fw: helpers-AdvertDataHelpers.cpp:21).
 */
export function createSelfAdvert(
  self: Identity,
  opts: {
    advType: number;
    name: string;
    nameBytes?: Uint8Array;
    location?: { lat: number; lon: number };
    timestamp: number;
  },
): Packet | undefined {
  // fw: helpers-BaseChatMesh.cpp:25-26, 36-37 — AdvertDataBuilder(type, name[, lat, lon]).encodeTo(app_data)
  const appData = encodeAdvertData({
    type: opts.advType,
    name: opts.name,
    ...(opts.nameBytes ? { nameBytes: opts.nameBytes } : {}),
    ...(opts.location ? { location: advertLocation(opts.location.lat, opts.location.lon) } : {}),
  });
  return createAdvert(self, appData, opts.timestamp); // fw: helpers-BaseChatMesh.cpp:29, 40
}

// =============================================================================================
// Direct text messages and their ACKs
// =============================================================================================

/**
 * TXT_MSG with the sender's expected ACK (fw: helpers-BaseChatMesh.cpp:451-470 composeMsgPacket for PLAIN;
 * :492-501 sendCommandData for CLI types, which carries `attempt & 3` and no ACK).
 * SIGNED_PLAIN follows the room server push (fw: simple_room_server-MyMesh.cpp:69-87): author prefix,
 * expected ACK hashed with the *recipient's* key. Undefined when the text is too long (fw: :453-454).
 */
export function composeTextMessage(input: ComposeTextInput): ComposedText | undefined {
  const txtType = input.txtType ?? TXT_TYPE.PLAIN;
  const text = cText(input.text);
  const textBytes = input.textBytes
    ? input.textBytes.subarray(0, cStrLen(input.textBytes, 0)) // C string, fw: companion_radio-MyMesh.cpp:1146
    : utf8(text);
  const textLen = textBytes.length; // fw: helpers-BaseChatMesh.cpp:452 strlen
  const timestamp = input.timestamp >>> 0;
  if (textLen > MAX_TEXT_LEN) return undefined; // fw: helpers-BaseChatMesh.cpp:453, 494
  let plain: Uint8Array;
  let expectedAck = 0;
  if (txtType === TXT_TYPE.PLAIN) {
    if (input.attempt > 3 && textLen > MAX_TEXT_LEN - 2) return undefined; // fw: helpers-BaseChatMesh.cpp:454
    // fw: helpers-BaseChatMesh.cpp:457-468 — flags = attempt & 3, extended attempt tail when > 3.
    plain = encodeTxtMsgPlain({ timestamp, txtType, attempt: input.attempt, text, textBytes });
    // fw: helpers-BaseChatMesh.cpp:462 — sha256(temp[0 .. 5+text_len] ‖ self pub)[0..4]
    expectedAck = ackHashU32(plain.subarray(0, 5 + textLen), input.self.publicKey);
  } else if (txtType === TXT_TYPE.SIGNED_PLAIN) {
    const author = input.authorPublicKey ?? input.self.publicKey;
    plain = encodeTxtMsgPlain({
      timestamp,
      txtType,
      attempt: input.attempt & 3, // fw: simple_room_server-MyMesh.cpp:75
      senderPubKeyPrefix: author.subarray(0, SIGNED_PREFIX_SIZE), // fw: simple_room_server-MyMesh.cpp:78-79
      text,
      textBytes,
    });
    // fw: simple_room_server-MyMesh.cpp:86 — sha256(reply_data ‖ client pub)[0..4]
    expectedAck = ackHashU32(plain, input.recipientPublicKey);
  } else {
    // fw: helpers-BaseChatMesh.cpp:497-499 — CLI_DATA / CLI_COMMAND: attempt & 3, no ACK expected.
    plain = encodeTxtMsgPlain({ timestamp, txtType, attempt: input.attempt & 3, text, textBytes });
  }
  const packet = createDatagram(PAYLOAD_TYPE.TXT_MSG, input.self, input.recipientPublicKey, input.secret, plain); // fw: helpers-BaseChatMesh.cpp:470, 501
  return packet ? { packet, expectedAck } : undefined;
}

/**
 * The 6-byte ACK a receiver sends for a PLAIN TXT_MSG (fw: helpers-BaseChatMesh.cpp:243-249):
 * sha256(data[0..5+textLen] ‖ senderPub)[0..4], then data[5+textLen+1] (extended attempt byte, 0 when
 * absent), then one random byte from `prng`. `data` is the decrypted (padded) plaintext.
 */
export function plainTextAck(data: Uint8Array, senderPublicKey: Uint8Array, prng: Prng): Uint8Array {
  const textLen = cStrLen(data, 5); // fw: helpers-BaseChatMesh.cpp:243
  const out = new Uint8Array(6);
  out.set(ackHash(data.subarray(0, 5 + textLen), senderPublicKey), 0); // fw: helpers-BaseChatMesh.cpp:245
  out[4] = data[5 + textLen + 1] ?? 0; // fw: helpers-BaseChatMesh.cpp:247
  out[5] = prng.bytes(1)[0] as number; // fw: helpers-BaseChatMesh.cpp:248
  return out;
}

/**
 * The 4-byte ACK for SIGNED_PLAIN (fw: helpers-BaseChatMesh.cpp:296-299): sha256(data[0..9+strlen] ‖
 * receiverPub)[0..4].
 */
export function signedTextAck(data: Uint8Array, receiverPublicKey: Uint8Array): Uint8Array {
  const textLen = cStrLen(data, 9); // fw: helpers-BaseChatMesh.cpp:298 strlen(&data[9])
  return ackHash(data.subarray(0, 9 + textLen), receiverPublicKey);
}

/** The uint32 (LE) form of an ACK hash, as `processAck`/`expected_ack` compare it (fw: helpers-BaseChatMesh.cpp:374). */
export function ackCrc(ack: Uint8Array): number {
  return ((ack[0] ?? 0) | ((ack[1] ?? 0) << 8) | ((ack[2] ?? 0) << 16) | ((ack[3] ?? 0) << 24)) >>> 0;
}

// =============================================================================================
// Channels
// =============================================================================================

/** A channel to send on: anything `resolveChannel` accepts, or an already-resolved `{ hash, secret }`. */
export type ChannelRef = ChannelInput | Pick<ResolvedChannel, 'hash' | 'secret'>;

function toChannel(ch: ChannelRef): Pick<ResolvedChannel, 'hash' | 'secret'> {
  if (typeof ch === 'object' && 'hash' in ch && ch.secret instanceof Uint8Array) return ch;
  return resolveChannel(ch as ChannelInput);
}

export interface ComposeGroupTextInput {
  channel: ChannelRef;
  /** Sender RTC, unix seconds. */
  timestamp: number;
  /** Advert name of the sender; the body is `"<senderName>: <text>"`. */
  senderName: string;
  text: string;
}

/**
 * GRP_TXT channel post (fw: helpers-BaseChatMesh.cpp:518-536 sendGroupMessage): timestamp, flags 0
 * (TXT_TYPE_PLAIN), `"<name>: <text>"` with the text cut so prefix + text ≤ MAX_TEXT_LEN (fw: :527).
 */
export function composeGroupText(input: ComposeGroupTextInput): Packet | undefined {
  const plain = encodeGrpTxtPlain({
    timestamp: input.timestamp >>> 0,
    sender: cText(input.senderName),
    message: cText(input.text),
  });
  return createGroupDatagram(PAYLOAD_TYPE.GRP_TXT, toChannel(input.channel), plain); // fw: helpers-BaseChatMesh.cpp:531
}

/** GRP_DATA (fw: helpers-BaseChatMesh.cpp:539-569 sendGroupData). Undefined when data > MAX_GROUP_DATA_LENGTH (fw: :544). */
export function composeGroupData(input: { channel: ChannelRef; dataType: number; data: Uint8Array }): Packet | undefined {
  if (input.data.length > MAX_GROUP_DATA_LENGTH) return undefined; // fw: helpers-BaseChatMesh.cpp:544-547
  const plain = encodeGrpDataPlain({ dataType: input.dataType, data: input.data });
  return createGroupDatagram(PAYLOAD_TYPE.GRP_DATA, toChannel(input.channel), plain); // fw: helpers-BaseChatMesh.cpp:555
}

// =============================================================================================
// Requests, responses, anonymous requests
// =============================================================================================

/** Who sends to whom. `secret` defaults to the ECDH secret of `self` and the recipient (fw: Identity.cpp:155-157). */
export interface PeerAddress {
  self: Identity;
  recipientPublicKey: Uint8Array;
  secret?: Uint8Array;
}

function secretOf(a: PeerAddress): Uint8Array {
  return a.secret ?? sharedSecret(a.self, a.recipientPublicKey);
}

export type ComposeRequestInput = PeerAddress & {
  /** `getCurrentTimeUnique()` of the sender (fw: helpers-BaseChatMesh.cpp:669, 694); matched against the RESPONSE tag. */
  tag: number;
} & (
    | {
        /** Short form `sendRequest(req_type)`: type, 4 reserved zero bytes, 4 random bytes (fw: helpers-BaseChatMesh.cpp:690-700). */
        reqType: number;
        prng: Prng;
      }
    | {
        /** Long form `sendRequest(req_data)`: caller bytes (req type first), e.g. SEND_BINARY_REQ (fw: helpers-BaseChatMesh.cpp:663-673). */
        data: Uint8Array;
      }
  );

/** REQ datagram (fw: helpers-BaseChatMesh.cpp:663-715). Undefined where firmware fails (data too long). */
export function composeRequest(input: ComposeRequestInput): Packet | undefined {
  let plain: Uint8Array;
  if ('data' in input) {
    if (input.data.length > MAX_PACKET_PAYLOAD - 16) return undefined; // fw: helpers-BaseChatMesh.cpp:664
    plain = new ByteWriter(4 + input.data.length)
      .u32(input.tag >>> 0)
      .bytes(input.data)
      .finish(); // fw: :670-671
  } else {
    const body = new Uint8Array(8); // fw: helpers-BaseChatMesh.cpp:697 reserved zeros
    body.set(input.prng.bytes(4), 4); // fw: helpers-BaseChatMesh.cpp:698 random blob
    plain = encodeRequestPlain({ tag: input.tag >>> 0, reqType: input.reqType, data: body }); // fw: :695-696
  }
  return createDatagram(PAYLOAD_TYPE.REQ, input.self, input.recipientPublicKey, secretOf(input), plain);
}

/**
 * RESPONSE datagram. Server replies always start with the 4-byte tag of the request they answer
 * (fw: simple_repeater-MyMesh.cpp:134 "response packets always prefixed with timestamp"). With `tag`,
 * `data` is the body after it; without, `data` is the whole plaintext.
 */
export function composeResponse(input: PeerAddress & { tag?: number; data: Uint8Array }): Packet | undefined {
  const plain = input.tag === undefined ? input.data : encodeResponsePlain({ tag: input.tag >>> 0, data: input.data });
  return createDatagram(PAYLOAD_TYPE.RESPONSE, input.self, input.recipientPublicKey, secretOf(input), plain);
}

/**
 * ANON_REQ login (fw: helpers-BaseChatMesh.cpp:603-621 sendLogin): timestamp, `[sync_since]` for a room
 * server, then at most 15 password bytes.
 */
export function composeAnonLogin(
  input: PeerAddress & { timestamp: number; password: string; syncSince?: number },
): Packet | undefined {
  const plain = encodeAnonReqPlain({
    type: 'LOGIN',
    timestamp: input.timestamp >>> 0, // fw: helpers-BaseChatMesh.cpp:608-609
    password: cText(input.password), // fw: helpers-BaseChatMesh.cpp:612, 616 strlen, max 15
    ...(input.syncSince !== undefined ? { syncSince: input.syncSince >>> 0 } : {}), // fw: :610-611
  });
  return createAnonDatagram(input.self, input.recipientPublicKey, secretOf(input), plain); // fw: :621
}

export type ComposeAnonRequestInput = PeerAddress & {
  /** fw: helpers-BaseChatMesh.cpp:642 — `getCurrentTimeUnique()`, echoed as the RESPONSE tag. */
  tag: number;
} & (
    | {
        /** Typed repeater request (fw: simple_repeater-MyMesh.cpp:584-589): type, reply path_len, reply path. */
        type: AnonReqTypeName;
        replyPath?: Uint8Array;
        replyPathHashSize?: PathHashSize;
      }
    | {
        /** Raw bytes after the tag, as the app passes them in SEND_ANON_REQ (fw: companion_radio-MyMesh.cpp:1599-1615). */
        data: Uint8Array;
      }
  );

/** ANON_REQ request (fw: helpers-BaseChatMesh.cpp:638-661 sendAnonReq): tag ‖ data. */
export function composeAnonRequest(input: ComposeAnonRequestInput): Packet | undefined {
  let plain: Uint8Array;
  if ('data' in input) {
    plain = new ByteWriter(4 + input.data.length)
      .u32(input.tag >>> 0)
      .bytes(input.data)
      .finish(); // fw: :643-644
  } else {
    if (!(input.type in ANON_REQ_TYPE)) return undefined;
    plain = encodeAnonReqPlain({
      type: input.type,
      timestamp: input.tag >>> 0,
      replyPathHashSize: input.replyPathHashSize ?? 1,
      replyPath: input.replyPath ?? new Uint8Array(0),
    });
  }
  return createAnonDatagram(input.self, input.recipientPublicKey, secretOf(input), plain); // fw: :646
}

// =============================================================================================
// TRACE
// =============================================================================================

/**
 * A TRACE exactly as it goes on air from its originator: `createTrace` + `sendDirect`, which appends the
 * route hashes to the payload and sends with an empty path (fw: Mesh.cpp:605-619, 698-704). For tests
 * and inspectors; nodes use `createTrace` + `Mesh.sendDirect`.
 */
export function composeTracePacket(input: { tag: number; authCode: number; flags: number; pathHashes: Uint8Array }): Packet {
  const payload = encodeTrace({
    tag: input.tag >>> 0,
    authCode: input.authCode >>> 0,
    flags: input.flags,
    pathHashes: input.pathHashes,
  });
  return { ...newPacket(PAYLOAD_TYPE.TRACE, payload), routeType: ROUTE_TYPE.DIRECT }; // fw: Mesh.cpp:694-695, 703
}

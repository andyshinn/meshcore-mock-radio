/**
 * Openers: the receive-side mirror of ./chat.ts for code that is not a `Mesh` hook — tests, inspectors and
 * node models that hold a packet and want its typed content. Each applies the same checks as
 * `Mesh::onRecvPacket` (dest hash, src-hash candidate search, MAC, signature — fw: Mesh.cpp:130-291) and
 * returns `null` where the firmware would not deliver the packet to a handler. No dedup, no routing.
 */
import {
  CIPHER_MAC_SIZE,
  MAX_ADVERT_DATA_SIZE,
  PATH_HASH_SIZE,
  PAYLOAD_TYPE,
  PUB_KEY_SIZE,
  SIGNATURE_SIZE,
} from '../constants/packet.js';
import { verifyAdvert } from '../crypto/advert.js';
import { macThenDecrypt } from '../crypto/cipher.js';
import { sharedSecret } from '../crypto/ecdh.js';
import type { Identity } from '../crypto/identity.js';
import { isRouteDirect, type Packet, tryDecodePacket } from '../packet/packet.js';
import { type DecodedAdvertData, decodeAdvertData } from '../packet/payloads/advertData.js';
import { type ControlPayload, decodeControl } from '../packet/payloads/control.js';
import { decodeMultipart, multipartAckInner } from '../packet/payloads/multipart.js';
import { decodeTrace, TRACE_HEADER_SIZE } from '../packet/payloads/trace.js';
import { type AnonReqPlain, decodeAnonReqPlain } from '../packet/plain/anonReq.js';
import { decodeGrpDataPlain, decodeGrpTxtPlain, type GrpDataPlain, type GrpTxtPlain } from '../packet/plain/group.js';
import { decodeRequestPlain, decodeResponsePlain, type RequestPlain, type ResponsePlain } from '../packet/plain/request.js';
import { decodeTxtMsgPlain, type TxtMsgPlain } from '../packet/plain/txtMsg.js';
import { resolveChannel } from './channels.js';
import { parsePathRecv } from './router.js';
import type { ChannelInput, PathRecv, PeerMatch, ResolvedChannel, TraceRecv } from './types.js';

/** fw: helpers-BaseChatMesh.h:12 MAX_SEARCH_RESULTS — at most this many src-hash candidates are tried. */
export const MAX_SEARCH_RESULTS = 24;

/** A known peer (contact). `secret` defaults to ECDH with the opener's identity. */
export interface PeerCandidate<P = unknown> {
  publicKey: Uint8Array;
  secret?: Uint8Array;
  /** Caller's own record, returned as `PeerMatch.ref` (default: the candidate itself). */
  ref?: P;
}

/** Peers as a list (searched by public-key hash, in order) or a `searchPeersByHash`-style function. */
export type PeerSource<P = unknown> = readonly PeerCandidate<P>[] | ((srcHash: number) => readonly PeerMatch<P>[]);

/** `searchPeersByHash` over a peer list (fw: helpers-BaseChatMesh.cpp:203-220): hash = pub[0], ≤ 24 hits. */
export function searchPeers<P>(self: Identity, peers: PeerSource<P>, srcHash: number): PeerMatch<P>[] {
  if (typeof peers === 'function') return peers(srcHash).slice(0, MAX_SEARCH_RESULTS);
  const out: PeerMatch<P>[] = [];
  for (const c of peers) {
    if (out.length >= MAX_SEARCH_RESULTS) break;
    if (c.publicKey[0] !== srcHash) continue;
    out.push({
      publicKey: c.publicKey,
      secret: c.secret ?? sharedSecret(self, c.publicKey),
      ref: (c.ref ?? c) as P,
    });
  }
  return out;
}

function packetOf(input: Packet | Uint8Array): Packet | undefined {
  return input instanceof Uint8Array ? tryDecodePacket(input) : input;
}

// =============================================================================================
// Peer datagrams: TXT_MSG / REQ / RESPONSE / PATH
// =============================================================================================

interface OpenedPeerBase<P> {
  /** The candidate whose secret verified the MAC (first match wins, fw: Mesh.cpp:152-185). */
  peer: PeerMatch<P>;
  /** Decrypted, block-padded plaintext as the firmware handlers get it. */
  data: Uint8Array;
}

export type OpenedPeerDatagram<P = unknown> =
  | (OpenedPeerBase<P> & { type: 'TXT_MSG'; message: TxtMsgPlain })
  | (OpenedPeerBase<P> & { type: 'REQ'; request: RequestPlain })
  | (OpenedPeerBase<P> & { type: 'RESPONSE'; response: ResponsePlain })
  | (OpenedPeerBase<P> & { type: 'PATH'; path: PathRecv });

/**
 * Decrypt a TXT_MSG / REQ / RESPONSE / PATH addressed to `self`, trying every peer whose key hash matches
 * the src hash (fw: Mesh.cpp:130-196). Null when not for `self`, malformed, no peer's MAC verifies, or the
 * PATH plaintext has a bad path_len (fw: Mesh.cpp:163-166).
 */
export function openPeerDatagram<P = PeerCandidate>(
  input: Packet | Uint8Array,
  self: Identity,
  peers: PeerSource<P>,
): OpenedPeerDatagram<P> | null {
  const p = packetOf(input);
  if (!p) return null;
  const t = p.payloadType;
  if (t !== PAYLOAD_TYPE.TXT_MSG && t !== PAYLOAD_TYPE.REQ && t !== PAYLOAD_TYPE.RESPONSE && t !== PAYLOAD_TYPE.PATH) {
    return null;
  }
  if (2 * PATH_HASH_SIZE + CIPHER_MAC_SIZE >= p.payload.length) return null; // fw: Mesh.cpp:139
  if (p.payload[0] !== self.publicKey[0]) return null; // fw: Mesh.cpp:147
  const macAndData = p.payload.subarray(2);
  for (const peer of searchPeers(self, peers, p.payload[1] as number)) {
    const data = macThenDecrypt(peer.secret, macAndData); // fw: Mesh.cpp:158
    if (!data || data.length === 0) continue;
    switch (t) {
      case PAYLOAD_TYPE.TXT_MSG:
        return { type: 'TXT_MSG', peer, data, message: decodeTxtMsgPlain(data) };
      case PAYLOAD_TYPE.REQ:
        return { type: 'REQ', peer, data, request: decodeRequestPlain(data) };
      case PAYLOAD_TYPE.RESPONSE:
        return { type: 'RESPONSE', peer, data, response: decodeResponsePlain(data) };
      default: {
        const path = parsePathRecv(data);
        return path ? { type: 'PATH', peer, data, path } : null; // fw: Mesh.cpp:165 break
      }
    }
  }
  return null;
}

// =============================================================================================
// ANON_REQ
// =============================================================================================

export interface OpenedAnonRequest {
  type: 'ANON_REQ';
  senderPublicKey: Uint8Array;
  /** ECDH secret (self ↔ sender), used for the reply (fw: Mesh.cpp:210-211). */
  secret: Uint8Array;
  data: Uint8Array;
  /** Parsed as a repeater/sensor does, or as a room server with `{ roomServer: true }`. */
  request: AnonReqPlain;
}

/** Decrypt an ANON_REQ addressed to `self` (fw: Mesh.cpp:197-224). */
export function openAnonRequest(
  input: Packet | Uint8Array,
  self: Identity,
  opts: { roomServer?: boolean } = {},
): OpenedAnonRequest | null {
  const p = packetOf(input);
  if (!p || p.payloadType !== PAYLOAD_TYPE.ANON_REQ) return null;
  const i = PATH_HASH_SIZE + PUB_KEY_SIZE;
  if (i + 2 >= p.payload.length) return null; // fw: Mesh.cpp:203
  if (p.payload[0] !== self.publicKey[0]) return null; // fw: Mesh.cpp:207
  const senderPublicKey = p.payload.slice(PATH_HASH_SIZE, i);
  const secret = sharedSecret(self, senderPublicKey); // fw: Mesh.cpp:211
  const data = macThenDecrypt(secret, p.payload.subarray(i)); // fw: Mesh.cpp:215
  if (!data || data.length === 0) return null;
  let request: AnonReqPlain;
  try {
    request = decodeAnonReqPlain(data, opts);
  } catch {
    request = { type: 'UNKNOWN', timestamp: 0, data: data.slice() };
  }
  return { type: 'ANON_REQ', senderPublicKey, secret, data, request };
}

// =============================================================================================
// GRP_TXT / GRP_DATA
// =============================================================================================

export type OpenedGroup =
  | { type: 'GRP_TXT'; channel: ResolvedChannel; data: Uint8Array; text: GrpTxtPlain }
  /** `groupData` is absent when data_len overruns the block (firmware drops it, fw: helpers-BaseChatMesh.cpp:441-445). */
  | { type: 'GRP_DATA'; channel: ResolvedChannel; data: Uint8Array; groupData?: GrpDataPlain };

/**
 * Decrypt a channel post with the first of `channels` whose hash byte matches and MAC verifies — at most
 * 4 candidates, skipping unnamed slots (fw: Mesh.cpp:225-251, helpers-BaseChatMesh.cpp:393-406).
 */
export function openGroupDatagram(input: Packet | Uint8Array, channels: readonly ChannelInput[]): OpenedGroup | null {
  const p = packetOf(input);
  if (!p || (p.payloadType !== PAYLOAD_TYPE.GRP_TXT && p.payloadType !== PAYLOAD_TYPE.GRP_DATA)) return null;
  if (PATH_HASH_SIZE + 2 >= p.payload.length) return null; // fw: Mesh.cpp:231
  const hash = p.payload[0] as number;
  const macAndData = p.payload.subarray(PATH_HASH_SIZE);
  let tried = 0;
  for (const input of channels) {
    if (tried >= 4) break; // fw: Mesh.cpp:236-237
    const ch = resolveChannel(input);
    if (ch.name.length === 0 || ch.hash !== hash) continue; // fw: helpers-BaseChatMesh.cpp:401-402
    tried++;
    const data = macThenDecrypt(ch.secret, macAndData); // fw: Mesh.cpp:242
    if (!data || data.length === 0) continue;
    if (p.payloadType === PAYLOAD_TYPE.GRP_TXT) return { type: 'GRP_TXT', channel: ch, data, text: decodeGrpTxtPlain(data) };
    try {
      return { type: 'GRP_DATA', channel: ch, data, groupData: decodeGrpDataPlain(data) };
    } catch {
      return { type: 'GRP_DATA', channel: ch, data };
    }
  }
  return null;
}

// =============================================================================================
// ADVERT / ACK / TRACE / CONTROL
// =============================================================================================

export interface OpenedAdvert {
  type: 'ADVERT';
  publicKey: Uint8Array;
  timestamp: number;
  signature: Uint8Array;
  /** app_data clamped to MAX_ADVERT_DATA_SIZE, as signed and handed to `onAdvertRecv` (fw: Mesh.cpp:269). */
  appData: Uint8Array;
  /** Parsed app_data (AdvertDataParser). */
  info: DecodedAdvertData;
}

/** Verify and parse an ADVERT (fw: Mesh.cpp:252-291). Null when short or the signature is forged. */
export function openAdvert(input: Packet | Uint8Array): OpenedAdvert | null {
  const p = packetOf(input);
  if (!p || p.payloadType !== PAYLOAD_TYPE.ADVERT) return null;
  const head = PUB_KEY_SIZE + 4 + SIGNATURE_SIZE;
  if (head > p.payload.length) return null; // fw: Mesh.cpp:261
  const publicKey = p.payload.slice(0, PUB_KEY_SIZE);
  const timestamp = new DataView(p.payload.buffer, p.payload.byteOffset + PUB_KEY_SIZE, 4).getUint32(0, true);
  const signature = p.payload.slice(PUB_KEY_SIZE + 4, head);
  const appData = p.payload.slice(head, head + MAX_ADVERT_DATA_SIZE); // fw: Mesh.cpp:269
  if (!verifyAdvert(publicKey, timestamp, signature, appData)) return null; // fw: Mesh.cpp:280-288
  return { type: 'ADVERT', publicKey, timestamp, signature, appData, info: decodeAdvertData(appData) };
}

export interface OpenedAck {
  type: 'ACK';
  /** uint32 LE of the first 4 bytes (fw: Mesh.cpp:120). */
  crc: number;
  /** Bytes after the crc (6-byte text ACKs: extended attempt + random). */
  extra: Uint8Array;
  /** Set for a MULTIPART-wrapped ACK: packets of the sequence still to come (fw: Mesh.cpp:302). */
  remaining?: number;
}

/** A plain ACK (≥ 4 bytes, fw: Mesh.cpp:121) or a multipart ACK (fw: Mesh.cpp:300-317). */
export function openAck(input: Packet | Uint8Array): OpenedAck | null {
  const p = packetOf(input);
  if (!p) return null;
  let body: Uint8Array;
  let remaining: number | undefined;
  if (p.payloadType === PAYLOAD_TYPE.ACK) {
    if (p.payload.length < 4) return null;
    body = p.payload;
  } else if (p.payloadType === PAYLOAD_TYPE.MULTIPART) {
    const inner = multipartAckInner(p);
    if (!inner) return null;
    remaining = decodeMultipart(p.payload).remaining;
    body = inner.payload;
  } else {
    return null;
  }
  const crc =
    ((body[0] as number) | ((body[1] as number) << 8) | ((body[2] as number) << 16) | ((body[3] as number) << 24)) >>> 0;
  const out: OpenedAck = { type: 'ACK', crc, extra: body.slice(4) };
  if (remaining !== undefined) out.remaining = remaining;
  return out;
}

/** A TRACE: its header, route hashes and the SNR bytes collected so far (fw: Mesh.cpp:42-57). */
export function openTrace(input: Packet | Uint8Array): ({ type: 'TRACE' } & TraceRecv) | null {
  const p = packetOf(input);
  if (!p || p.payloadType !== PAYLOAD_TYPE.TRACE || p.payload.length < TRACE_HEADER_SIZE) return null;
  return { type: 'TRACE', ...decodeTrace(p.payload), pathSnrs: p.path.slice() };
}

// =============================================================================================
// Any packet
// =============================================================================================

export interface OpenKeys<P = PeerCandidate> {
  /** Needed for TXT_MSG / REQ / RESPONSE / PATH / ANON_REQ. */
  self?: Identity;
  /** Known peers, for the peer datagrams. */
  peers?: PeerSource<P>;
  /** Known channels, for GRP_TXT / GRP_DATA. */
  channels?: readonly ChannelInput[];
  /** Parse ANON_REQ as a room server does. */
  roomServer?: boolean;
}

export type OpenedPacket<P = PeerCandidate> =
  | OpenedPeerDatagram<P>
  | OpenedAnonRequest
  | OpenedGroup
  | OpenedAdvert
  | OpenedAck
  | ({ type: 'TRACE' } & TraceRecv)
  | { type: 'CONTROL'; control: ControlPayload }
  | { type: 'RAW_CUSTOM'; data: Uint8Array };

/**
 * Open any on-air packet with the keys given: decrypt/verify what can be, null otherwise (unknown type,
 * malformed bytes, not addressed to `self`, no key fits, forged advert).
 */
export function openPacket<P = PeerCandidate>(input: Packet | Uint8Array, keys: OpenKeys<P> = {}): OpenedPacket<P> | null {
  const p = packetOf(input);
  if (!p) return null;
  switch (p.payloadType) {
    case PAYLOAD_TYPE.TXT_MSG:
    case PAYLOAD_TYPE.REQ:
    case PAYLOAD_TYPE.RESPONSE:
    case PAYLOAD_TYPE.PATH:
      return keys.self && keys.peers ? openPeerDatagram(p, keys.self, keys.peers) : null;
    case PAYLOAD_TYPE.ANON_REQ:
      return keys.self ? openAnonRequest(p, keys.self, { roomServer: keys.roomServer ?? false }) : null;
    case PAYLOAD_TYPE.GRP_TXT:
    case PAYLOAD_TYPE.GRP_DATA:
      return keys.channels ? openGroupDatagram(p, keys.channels) : null;
    case PAYLOAD_TYPE.ADVERT:
      return openAdvert(p);
    case PAYLOAD_TYPE.ACK:
    case PAYLOAD_TYPE.MULTIPART:
      return openAck(p);
    case PAYLOAD_TYPE.TRACE:
      return openTrace(p);
    case PAYLOAD_TYPE.CONTROL:
      return p.payload.length > 0 ? { type: 'CONTROL', control: decodeControl(p.payload) } : null;
    case PAYLOAD_TYPE.RAW_CUSTOM:
      return isRouteDirect(p.routeType) ? { type: 'RAW_CUSTOM', data: p.payload.slice() } : null; // fw: Mesh.cpp:293
    default:
      return null;
  }
}

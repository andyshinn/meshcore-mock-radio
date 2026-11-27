/**
 * Repeater neighbours table (fw: simple_repeater-MyMesh.cpp:63-88 `putNeighbour`, :643-661 advert hook,
 * :276-371 GET_NEIGHBOURS, :1092-1145 CLI `neighbors` / `neighbor.remove`).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.7); the CLI calls `formatNeighborsReply` / `removeNeighbours`.
 */
import { ADV_TYPE, PUB_KEY_SIZE } from '../../constants/packet.js';
import type { AdvertRecv, InboundPacket } from '../../mesh/types.js';
import { hasTransportCodes, type Packet, pathHashCount } from '../../packet/packet.js';
import { decodeAdvertData } from '../../packet/payloads/advertData.js';
import { ByteWriter, bytesEqual, hasPrefix, toHex } from '../../util/bytes.js';
import { emptyNeighbour } from './state.js';
import type { NeighbourInfo, RepeaterContext, RepeaterState } from './types.js';

/** GET_NEIGHBOURS request parameters (fw: simple_repeater-MyMesh.cpp:277-288). */
export interface NeighboursQuery {
  /** payload[1]; only 0 is answered. */
  version: number;
  /** payload[2] (0-255). */
  count: number;
  /** payload[3..4] u16 LE. */
  offset: number;
  /** payload[5]: 0 newest, 1 oldest, 2 strongest, 3 weakest (other values: table order). */
  orderBy: number;
  /** payload[6], clamped to 32. */
  prefixLen: number;
}

/** `uint8_t results_buffer[130]` (fw: simple_repeater-MyMesh.cpp:342). */
export const NEIGHBOURS_RESULTS_BUFFER = 130;
/** `dp - reply < 134` (fw: simple_repeater-MyMesh.cpp:1112). */
export const NEIGHBORS_REPLY_LIMIT = 134;

/** `(int8_t)(snr * 4)` (fw: simple_repeater-MyMesh.cpp:86): truncation toward zero; clamped (C++ overflow is UB). */
export function snrToX4(snr: number): number {
  const v = Math.trunc(snr * 4);
  return Math.max(-128, Math.min(127, Number.isFinite(v) ? v : 0));
}

/** Parse the GET_NEIGHBOURS request bytes (`payload` starts at the request type, fw: :277-288). */
export function parseNeighboursQuery(payload: Uint8Array): NeighboursQuery {
  return {
    version: payload[1] ?? 0, // fw: :277
    count: payload[2] ?? 0, // fw: :284
    offset: ((payload[3] ?? 0) | ((payload[4] ?? 0) << 8)) >>> 0, // fw: :285-286
    orderBy: payload[5] ?? 0, // fw: :287
    prefixLen: payload[6] ?? 0, // fw: :288
  };
}

/** `putNeighbour` (fw: :63-88): same key → update, else the slot with the oldest `heardAt`; snr stored ×4 as int8. */
export function putNeighbour(
  state: RepeaterState,
  publicKey: Uint8Array,
  advertTimestamp: number,
  snr: number,
  nowSecs: number,
): void {
  const table = state.neighbours;
  if (table.length === 0) return; // fw: :64 `#if MAX_NEIGHBOURS`
  const key = publicKey.subarray(0, PUB_KEY_SIZE);
  let idx = 0; // fw: :67
  let oldest = 0xffffffff; // fw: :66
  for (let i = 0; i < table.length; i++) {
    const n = table[i] as NeighbourInfo;
    if (bytesEqual(n.publicKey, key)) {
      idx = i; // fw: :70-73 already known
      break;
    }
    if (n.heardAt < oldest) {
      idx = i; // fw: :76-79 least recently updated
      oldest = n.heardAt;
    }
  }
  table[idx] = {
    publicKey: key.slice(), // fw: :83
    advertTimestamp: advertTimestamp >>> 0, // fw: :84
    heardAt: nowSecs >>> 0, // fw: :85
    snrX4: snrToX4(snr), // fw: :86
  };
}

/** `removeNeighbor(pubkey, key_len)` (fw: :1136-1145): clears every slot whose key starts with `prefix`. */
export function removeNeighbours(state: RepeaterState, prefix: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < state.neighbours.length; i++) {
    const slot = state.neighbours[i] as NeighbourInfo;
    // fw: :1140 memcmp over key_len — also matches EMPTY slots when the prefix is all zeroes (harmless: they stay empty)
    if (hasPrefix(slot.publicKey, prefix)) {
      if (slot.heardAt !== 0) n++;
      state.neighbours[i] = emptyNeighbour(); // fw: :1141
    }
  }
  return n;
}

/**
 * Non-empty slots (`heard_timestamp > 0`, fw: :299-309) sorted like firmware (fw: :312-336). Firmware uses
 * `std::sort` (unstable — equal keys come out in no particular order); the mock sorts stably (table order for ties).
 */
export function sortedNeighbours(state: RepeaterState, orderBy: number): NeighbourInfo[] {
  const list = state.neighbours.filter((n) => n.heardAt > 0);
  switch (orderBy) {
    case 0:
      return list.sort((a, b) => b.heardAt - a.heardAt); // fw: :312-317 newest → oldest
    case 1:
      return list.sort((a, b) => a.heardAt - b.heardAt); // fw: :318-323 oldest → newest
    case 2:
      return list.sort((a, b) => b.snrX4 - a.snrX4); // fw: :324-329 strongest → weakest
    case 3:
      return list.sort((a, b) => a.snrX4 - b.snrX4); // fw: :330-335 weakest → strongest
    default:
      return list; // fw: no sort — table order
  }
}

/**
 * GET_NEIGHBOURS reply body after the 4-byte tag (fw: :289-370): u16 total, u16 returned, then per entry
 * `prefixLen` key bytes + u32 heard-seconds-ago + int8 snr×4, limited to a 130-byte results buffer.
 * `q.version` is not checked here (the request handler answers version 0 only).
 */
export function encodeNeighboursReply(state: RepeaterState, q: NeighboursQuery, nowSecs: number): Uint8Array {
  const prefixLen = Math.min(q.prefixLen, PUB_KEY_SIZE); // fw: :294-297 clamp
  const sorted = sortedNeighbours(state, q.orderBy);
  const total = sorted.length; // fw: :300 int16 neighbours_count
  const results = new ByteWriter(NEIGHBOURS_RESULTS_BUFFER);
  let returned = 0;
  const entrySize = prefixLen + 4 + 1; // fw: :346
  for (let index = 0; index < q.count && index + q.offset < total; index++) {
    if (results.length + entrySize > NEIGHBOURS_RESULTS_BUFFER) break; // fw: :347-350
    const n = sorted[index + q.offset] as NeighbourInfo; // fw: :354
    results
      .bytes(n.publicKey.subarray(0, prefixLen)) // fw: :356
      .u32((nowSecs - n.heardAt) >>> 0) // fw: :355, :357 (uint32 wrap if the RTC went backwards)
      .i8(n.snrX4); // fw: :358
    returned++;
  }
  const body = results.finish();
  return new ByteWriter(4 + body.length)
    .u16(total & 0xffff) // fw: :366
    .u16(returned & 0xffff) // fw: :367
    .bytes(body) // fw: :368
    .finish();
}

/**
 * CLI `neighbors` text (fw: :1092-1134): newest first, `"<8 HEX>:<secs ago>:<snr×4>"` lines joined by '\n' while the
 * text is shorter than 134 chars, or "-none-". `secs ago` prints as a signed int (`%d` of a uint32).
 */
export function formatNeighborsReply(state: RepeaterState, nowSecs: number): string {
  const sorted = sortedNeighbours(state, 0); // fw: :1107-1110
  let out = '';
  for (let i = 0; i < sorted.length && out.length < NEIGHBORS_REPLY_LIMIT; i++) {
    const n = sorted[i] as NeighbourInfo;
    if (i > 0) out += '\n'; // fw: :1116
    const hex = toHex(n.publicKey.subarray(0, 4)).toUpperCase(); // fw: :1120 (Utils.cpp:177 upper-case hex)
    const secsAgo = (nowSecs - n.heardAt) | 0; // fw: :1123-1124 uint32 printed with %d
    out += `${hex}:${secsAgo}:${n.snrX4}`; // fw: :1124
  }
  return out === '' ? '-none-' : out; // fw: :1129-1132
}

/** `isShare` (fw: :643-648): transport codes {0, 0}. */
export function isShareAdvert(packet: Packet): boolean {
  if (!hasTransportCodes(packet.routeType)) return false; // fw: :644, :647
  return (packet.transportCodes?.[0] ?? 0) === 0 && (packet.transportCodes?.[1] ?? 0) === 0; // fw: :645
}

/** Advert hook (fw: :650-661): zero-hop, not a Share, valid app data of ADV_TYPE_REPEATER → `putNeighbour`. */
export function onNeighbourAdvert(ctx: RepeaterContext, inbound: InboundPacket, advert: AdvertRecv): void {
  const p = inbound.packet;
  if (pathHashCount(p) !== 0 || isShareAdvert(p)) return; // fw: :655
  const parsed = decodeAdvertData(advert.appData); // fw: :656
  if (!parsed.valid || parsed.type !== ADV_TYPE.REPEATER) return; // fw: :657
  putNeighbour(ctx.state, advert.publicKey, advert.timestamp, inbound.rx.snr, ctx.rtc.now()); // fw: :658, :85
}

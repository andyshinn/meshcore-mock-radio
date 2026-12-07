/**
 * Shared companion/BaseChatMesh helpers used by the radio-messaging receivers (src/radio/receive/**) and the
 * contacts/channels/messaging command handlers (src/radio/handlers/**). Each mirrors one firmware routine of
 * `BaseChatMesh` (fw: helpers-BaseChatMesh.cpp) or companion `MyMesh` (fw: companion_radio-MyMesh.cpp).
 */
import type { ContactRecord } from '../../codec/contacts.js';
import { AUTO_ADD, MANUAL_ADD_CONTACTS_BIT } from '../../constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PUB_KEY_SIZE } from '../../constants/packet.js';
import { createAck, createMultiAck, createPathReturn } from '../../mesh/index.js';
import type { Packet } from '../../packet/packet.js';
import { packetPathLen } from '../../packet/packet.js';
import { currentBytes } from '../../packet/text.js';
import { companionFeatures } from '../../profiles/index.js';
import { bytesEqual, hasPrefix } from '../../util/bytes.js';
import type { RadioCoreContext } from '../context.js';
import { RadioState } from '../state.js';
import type { ContactEntry, RadioPrefs } from '../types.js';

/** fw: helpers-BaseChatMesh.cpp:8-10 TXT_ACK_DELAY. */
export const TXT_ACK_DELAY = 200;
/** fw: helpers-BaseChatMesh.cpp:12 CLI_REPLY_DELAY_MILLIS — delay of a remote-CLI reply DM. */
export const CLI_REPLY_DELAY_MILLIS = 600;
/** fw: helpers-BaseChatMesh.cpp:389 — handleReturnPathRetry sends after 3 s. */
export const RETURN_PATH_RETRY_DELAY = 3000;
/** fw: helpers-BaseChatMesh.cpp:52 — spacing between the multi-ACK and the plain ACK. */
export const MULTI_ACK_SPACING = 300;

/** fw: companion_radio-MyMesh.cpp:108-111. */
export const SEND_TIMEOUT_BASE_MILLIS = 500;
export const FLOOD_SEND_TIMEOUT_FACTOR = 16.0;
export const DIRECT_SEND_PERHOP_FACTOR = 6.0;
export const DIRECT_SEND_PERHOP_EXTRA_MILLIS = 250;

/** `{ nameBytes }` for SELF_INFO / the self advert when the raw `node_name` bytes are current, else `{}`. */
export function nodeNameBytes(p: Pick<RadioPrefs, 'nodeName' | 'nodeNameBytes'>): { nameBytes?: Uint8Array } {
  const b = currentBytes(p.nodeName, p.nodeNameBytes);
  return b ? { nameBytes: b.slice() } : {};
}

/** Degrees → firmware int32 micro-degrees as the codec rounds them. */
export function toE6(deg: number): number {
  return Math.round(deg * 1e6) | 0;
}

/** `ContactEntry` → the codec's CONTACT / NEW_ADVERT record (fw: companion_radio-MyMesh.cpp:171-191). */
export function contactRecord(c: ContactEntry): ContactRecord {
  const nameBytes = currentBytes(c.name, c.nameBytes); // strzcpy of the raw name bytes (fw: :181)
  return {
    publicKey: c.publicKey,
    advType: c.type,
    flags: c.flags,
    outPathLen: c.outPathLen,
    outPath: c.outPath,
    name: c.name,
    ...(nameBytes ? { nameBytes: nameBytes.slice() } : {}),
    lastAdvertTimestamp: c.lastAdvertTimestamp,
    lat: c.gpsLatE6 / 1e6,
    lon: c.gpsLonE6 / 1e6,
    lastmod: c.lastmod,
  };
}

/** u32 LE from the first 4 bytes. */
export function readU32(b: Uint8Array, offset = 0): number {
  return (
    ((b[offset] ?? 0) | ((b[offset + 1] ?? 0) << 8) | ((b[offset + 2] ?? 0) << 16) | ((b[offset + 3] ?? 0) << 24)) >>> 0
  );
}

/** The `path_len` byte firmware puts in message frames: packet path_len for floods, 0xFF for direct (fw: :453, :572). */
export function framePathLen(packet: Packet, isFlood: boolean): number {
  return isFlood ? packetPathLen(packet) : 0xff;
}

// ---------------------------------------------------------------------------------------------
// Contacts table (BaseChatMesh)
// ---------------------------------------------------------------------------------------------

/** `ContactInfo::isEmptySlot` (fw-1.19: helpers-ContactInfo.h:34-39): the pub_key is all zero. */
export function isEmptyContactSlot(c: ContactEntry): boolean {
  return c.publicKey.every((b) => b === 0);
}

/**
 * Whether BaseChatMesh's contact scans skip empty slots: profile switch `skipEmptyContactSlots` (fw-1.19:
 * helpers-BaseChatMesh.cpp:132, :212, :895, :913; fw-1.18 has no such test).
 */
export function skipsEmptyContactSlots(state: RadioState): boolean {
  return companionFeatures(state.profile).skipEmptyContactSlots;
}

/**
 * `lookupContactByPubKey(key, prefixLen)` (fw: helpers-BaseChatMesh.cpp:874-880). Firmware scans the whole
 * `contacts[]` table, whose first MAX_ANON_CONTACTS slots are the reserved anon slots (fw: helpers-BaseChatMesh.h:97-100),
 * so on fw-1.18 an all-zero key or prefix matches the first free (all-zero) slot. fw-1.19 skips every all-zero-key
 * entry (`skipEmptyContactSlots`, fw-1.19: helpers-BaseChatMesh.cpp:895), so such a key or prefix is never found.
 */
export function lookupContact(
  state: RadioState,
  key: Uint8Array,
  prefixLen: number = PUB_KEY_SIZE,
): ContactEntry | undefined {
  const prefix = key.subarray(0, prefixLen);
  const skipEmpty = skipsEmptyContactSlots(state);
  return state.contactTable.find((c) => !(skipEmpty && isEmptyContactSlot(c)) && hasPrefix(c.publicKey, prefix));
}

/**
 * `removeContact` (fw: helpers-BaseChatMesh.cpp:892-906): match by full key, anon slots included; see
 * `RadioState.removeContact`. fw-1.19 skips all-zero-key entries (fw-1.19: helpers-BaseChatMesh.cpp:913).
 */
export function removeContactEntry(state: RadioState, entry: ContactEntry): boolean {
  return state.removeContact(entry, skipsEmptyContactSlots(state));
}

/**
 * `MyMesh::onContactOverwrite` (fw: companion_radio-MyMesh.cpp:342-349): the overwritten contact's stored advert
 * blob is deleted and, when connected, `CONTACT_DELETED` is pushed.
 */
function onContactOverwrite(ctx: RadioCoreContext, victim: ContactEntry): void {
  if (ctx.isConnected()) ctx.push({ type: 'CONTACT_DELETED', publicKey: victim.publicKey.slice() });
}

/**
 * `allocateContactSlot(transient_only)` (fw: helpers-BaseChatMesh.cpp:72-106) followed by storing `entry`
 * in the slot. Returns the stored entry (the same object), or undefined when there is no room.
 *
 * - transient: `RadioState.allocateTransientSlot` (oldest-`lastmod` anon slot of type NONE; none → undefined).
 * - otherwise: append while not full (`RadioState.appendContact`); when full and `AUTO_ADD_OVERWRITE_OLDEST` is set
 *   (fw: companion_radio-MyMesh.cpp:334-336), overwrite IN PLACE the non-favourite contact with the smallest
 *   lastmod (first wins on ties), pushing CONTACT_DELETED (fw: :90-101); all favourites → undefined.
 */
export function allocateContactSlot(
  ctx: RadioCoreContext,
  entry: ContactEntry,
  transientOnly = false,
): ContactEntry | undefined {
  const state = ctx.state;
  if (transientOnly) return state.allocateTransientSlot(entry);
  if (!state.contactsFull) return state.appendContact(entry);
  if ((state.prefs.autoaddConfig & AUTO_ADD.OVERWRITE_OLDEST) !== 0) {
    let oldestIdx = -1;
    let oldest = 0xffffffff;
    for (const [i, c] of state.contacts.entries()) {
      if ((c.flags & 0x01) === 0 && c.lastmod < oldest) {
        oldest = c.lastmod;
        oldestIdx = i;
      }
    }
    if (oldestIdx >= 0) {
      onContactOverwrite(ctx, state.contacts[oldestIdx] as ContactEntry);
      state.contacts[oldestIdx] = entry;
      return entry;
    }
  }
  return undefined;
}

/** `MyMesh::shouldAutoAddContactType` (fw: companion_radio-MyMesh.cpp:308-332). */
export function shouldAutoAddContactType(ctx: RadioCoreContext, type: number): boolean {
  const prefs = ctx.state.prefs;
  if ((prefs.manualAddContacts & MANUAL_ADD_CONTACTS_BIT) === 0) return true;
  let bit = 0;
  switch (type) {
    case ADV_TYPE.CHAT:
      bit = AUTO_ADD.CHAT;
      break;
    case ADV_TYPE.REPEATER:
      bit = AUTO_ADD.REPEATER;
      break;
    case ADV_TYPE.ROOM:
      bit = AUTO_ADD.ROOM_SERVER;
      break;
    case ADV_TYPE.SENSOR:
      bit = AUTO_ADD.SENSOR;
      break;
    default:
      return false;
  }
  return (prefs.autoaddConfig & bit) !== 0;
}

/** A fresh contact with firmware zero defaults (memset 0, out path unknown). */
export function blankContact(publicKey: Uint8Array): ContactEntry {
  return RadioState.newContact(publicKey.slice(), { outPathLen: OUT_PATH_UNKNOWN, outPath: new Uint8Array(0) });
}

// ---------------------------------------------------------------------------------------------
// ACKs
// ---------------------------------------------------------------------------------------------

/**
 * `MyMesh::processAck` (fw: companion_radio-MyMesh.cpp:417-438): the first expected-ACK slot whose 4 bytes equal
 * the ACK gets `SEND_CONFIRMED {ack, now - msg_sent}` written (unconditionally — dropped when no client) and is
 * cleared. Returns `{ contact }` for a match (`contact` undefined for a never-used slot, like firmware's NULL),
 * falling back to `checkConnectionsAck`; undefined when nothing matched.
 */
export function processAck(ctx: RadioCoreContext, ack: number): { contact: ContactEntry | undefined } | undefined {
  const e = ctx.state.takeExpectedAck(ack);
  if (!e) return checkConnectionsAck(ctx, ack); // fw: companion_radio-MyMesh.cpp:437
  const tripTime = (ctx.clock.now() - e.msgSent) >>> 0; // fw: companion_radio-MyMesh.cpp:428
  ctx.push({ type: 'SEND_CONFIRMED', ackCode: ack >>> 0, roundTripMs: tripTime }); // fw: :426-430
  return { contact: e.contact };
}

/**
 * `BaseChatMesh::checkConnectionsAck` (fw: helpers-BaseChatMesh.cpp:769-784): an ACK for a keep-alive of an active
 * server connection refreshes it and resolves to that server's contact (no frame is written).
 */
function checkConnectionsAck(ctx: RadioCoreContext, ack: number): { contact: ContactEntry | undefined } | undefined {
  for (const c of ctx.state.connections) {
    if (c.keepAliveMs > 0 && c.expectedAck >>> 0 === ack >>> 0) {
      c.expectedAck = 0; // fw: :773
      c.lastActivity = ctx.rtc.now(); // fw: :774
      c.nextPing = ctx.clock.now() + c.keepAliveMs; // fw: :777
      return { contact: lookupContact(ctx.state, c.publicKey) }; // fw: :779-780
    }
  }
  return undefined;
}

/**
 * `BaseChatMesh::markConnectionActive` (fw: helpers-BaseChatMesh.cpp:757-767), called by the companion's message
 * callbacks (fw: companion_radio-MyMesh.cpp:529, 534, 540, 552).
 */
export function markConnectionActive(ctx: RadioCoreContext, contact: ContactEntry): void {
  for (const c of ctx.state.connections) {
    if (c.keepAliveMs > 0 && bytesEqual(c.publicKey, contact.publicKey)) {
      c.lastActivity = ctx.rtc.now();
      c.nextPing = ctx.clock.now() + c.keepAliveMs;
      break;
    }
  }
}

/**
 * `BaseChatMesh::sendAckTo` (fw: helpers-BaseChatMesh.cpp:43-58): flood (scoped) after TXT_ACK_DELAY when the
 * out-path is unknown; else direct, preceded by a MULTIPART ack when `getExtraAckTransmitCount() > 0`
 * (`prefs.multi_acks`, fw: companion_radio-MyMesh.cpp:287-289) with the plain ACK 300 ms later.
 */
export function sendAckTo(ctx: RadioCoreContext, dest: ContactEntry, ack: Uint8Array): void {
  if (dest.outPathLen === OUT_PATH_UNKNOWN) {
    ctx.transmit(createAck(ack), { route: 'flood', delayMs: TXT_ACK_DELAY }); // fw: :44-46
    return;
  }
  let d = TXT_ACK_DELAY;
  if (ctx.state.prefs.multiAcks > 0) {
    const a1 = createMultiAck(ack, 1); // fw: :50
    ctx.transmit(a1, { route: 'direct', outPath: dest.outPath, outPathLen: dest.outPathLen, delayMs: d });
    d += MULTI_ACK_SPACING; // fw: :52
  }
  ctx.transmit(createAck(ack), { route: 'direct', outPath: dest.outPath, outPathLen: dest.outPathLen, delayMs: d }); // fw: :55-56
}

/**
 * `BaseChatMesh::handleReturnPathRetry` (fw: helpers-BaseChatMesh.cpp:385-390): re-send a reciprocal path
 * (no extra → 0xFF + 4 random bytes) DIRECT along the contact's out-path after 3 s.
 */
export function handleReturnPathRetry(
  ctx: RadioCoreContext,
  contact: ContactEntry,
  path: Uint8Array,
  pathLen: number,
): void {
  const rpath = createPathReturn(
    ctx.identity,
    contact.publicKey,
    ctx.sharedSecret(contact),
    path,
    pathLen,
    0,
    new Uint8Array(0),
    ctx.prng,
  );
  if (rpath) {
    ctx.transmit(rpath, {
      route: 'direct',
      outPath: contact.outPath,
      outPathLen: contact.outPathLen,
      delayMs: RETURN_PATH_RETRY_DELAY,
    });
  }
}

// ---------------------------------------------------------------------------------------------
// Timeouts (fw: companion_radio-MyMesh.cpp:888-896) — float arithmetic, truncated to uint32
// ---------------------------------------------------------------------------------------------

/** `calcFloodTimeoutMillisFor` = 500 + 16.0f × airtime. */
export function calcFloodTimeoutMillis(airtimeMs: number): number {
  const t = Math.fround(Math.fround(FLOOD_SEND_TIMEOUT_FACTOR * (airtimeMs >>> 0)) + SEND_TIMEOUT_BASE_MILLIS);
  return Math.trunc(t) >>> 0;
}

/** `calcDirectTimeoutMillisFor` = 500 + (airtime × 6.0f + 250) × (hops + 1), hops = path_len & 63. */
export function calcDirectTimeoutMillis(airtimeMs: number, pathLen: number): number {
  const hops = pathLen & 63; // fw: companion_radio-MyMesh.cpp:892
  const perHop = Math.fround(Math.fround((airtimeMs >>> 0) * DIRECT_SEND_PERHOP_FACTOR) + DIRECT_SEND_PERHOP_EXTRA_MILLIS);
  const t = Math.fround(SEND_TIMEOUT_BASE_MILLIS + Math.fround(perHop * (hops + 1)));
  return Math.trunc(t) >>> 0;
}

/**
 * `pkt->getRawLength()` of a packet straight out of a `Mesh::create*` builder, before `send*` sets the route:
 * the header's route bits are still 0 = ROUTE_TYPE_TRANSPORT_FLOOD, so `hasTransportCodes()` is true and the
 * length counts 4 transport-code bytes, and path_len is 0 (fw: Packet.cpp:37-39, Mesh.cpp:500, Dispatcher.cpp:360).
 * This firmware quirk feeds `getEstAirtimeFor` in sendMessage (fw: helpers-BaseChatMesh.cpp:477, 504).
 */
export function builderRawLength(packet: Packet): number {
  return 2 + packet.payload.length + 4;
}

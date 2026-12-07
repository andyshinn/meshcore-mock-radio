/**
 * Command handlers: contacts group (docs/M2-CONTRACTS.md §3.8) — GET_CONTACTS, GET_CONTACT_BY_KEY,
 * ADD_UPDATE_CONTACT, REMOVE_CONTACT, RESET_PATH, SHARE_CONTACT, EXPORT_CONTACT, IMPORT_CONTACT, GET_ADVERT_PATH.
 * Firmware: companion_radio-MyMesh.cpp (handleCmdFrame) + helpers-BaseChatMesh.cpp.
 */
import { ADVERT_LOC, COMPANION_LIMITS, ERR_CODE } from '../../constants/companion.js';
import { ADV_TYPE, MAX_ADVERT_DATA_SIZE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE } from '../../constants/packet.js';
import { verifyAdvert } from '../../crypto/advert.js';
import { createSelfAdvert } from '../../mesh/index.js';
import { decodePacket, encodePacket, hasTransportCodes, type Packet } from '../../packet/packet.js';
import { decodeAdvert } from '../../packet/payloads/advert.js';
import { lossyBytes, nameBytesOf, strncpyBytes } from '../../packet/text.js';
import { companionFeatures } from '../../profiles/index.js';
import { bytesEqual } from '../../util/bytes.js';
import type { RadioContext } from '../context.js';
import { processAdvert } from '../receive/advert.js';
import {
  allocateContactSlot,
  blankContact,
  contactRecord,
  lookupContact,
  nodeNameBytes,
  removeContactEntry,
  toE6,
} from '../receive/shared.js';
import type { ContactEntry, HandlerMap } from '../types.js';

/** `char name[32]` of ContactInfo (fw: helpers-ContactInfo.h:10). */
const NAME_SIZE = COMPANION_LIMITS.CONTACT_NAME_SIZE;

/** Copy the client-supplied out-path, normalising "unknown" to an empty path (ContactEntry convention). */
function outPathFrom(outPathLen: number, outPath: Uint8Array): Uint8Array {
  return outPathLen === OUT_PATH_UNKNOWN ? new Uint8Array(0) : outPath.slice();
}

/**
 * Self advert as firmware builds it for EXPORT_CONTACT / SEND_SELF_ADVERT (fw: companion_radio-MyMesh.cpp:1298-1303,
 * :1382-1387): location only when `advert_loc_policy != ADVERT_LOC_NONE`; timestamp = RTC now (fw: Mesh.cpp:418).
 */
export function buildSelfAdvert(ctx: RadioContext): Packet | undefined {
  const prefs = ctx.state.prefs;
  return createSelfAdvert(ctx.identity, {
    advType: ADV_TYPE.CHAT,
    name: prefs.nodeName,
    ...nodeNameBytes(prefs), // raw node_name bytes (fw: helpers-BaseChatMesh.cpp:25)
    ...(prefs.advertLocPolicy === ADVERT_LOC.NONE ? {} : { location: { lat: prefs.nodeLat, lon: prefs.nodeLon } }),
    timestamp: ctx.rtc.now(),
  });
}

/**
 * IMPORT_CONTACT loop-back (fw: helpers-BaseChatMesh.cpp:588-600, 995-999, Mesh.cpp:252-291): the packet is
 * processed "as if received over radio" with the route forced to flood (`header |= ROUTE_TYPE_FLOOD`, an OR — a
 * DIRECT header becomes TRANSPORT_DIRECT, like firmware). Short payload, own advert or bad signature → ignored.
 *
 * Deviation: the router's seen-table mark and flood relay (client-repeat) of the looped-back packet are not
 * modelled — `RadioContext.mesh` only exposes the send side.
 */
function loopBackAdvert(ctx: RadioContext, packet: Packet): void {
  const routeType = (packet.routeType | ROUTE_TYPE.FLOOD) as Packet['routeType'];
  // readFrom zeroed the codes of a non-transport header (fw: Packet.cpp:68-73).
  const transportCodes = hasTransportCodes(routeType) ? (packet.transportCodes ?? ([0, 0] as [number, number])) : undefined;
  const looped: Packet = { ...packet, routeType, transportCodes };
  let adv: ReturnType<typeof decodeAdvert>;
  try {
    adv = decodeAdvert(looped.payload); // fw: Mesh.cpp:261 incomplete advert
  } catch {
    return;
  }
  if (bytesEqual(adv.publicKey, ctx.identity.publicKey)) return; // fw: Mesh.cpp:263 self advert
  const appData = adv.appData.subarray(0, MAX_ADVERT_DATA_SIZE); // fw: Mesh.cpp:269
  if (!verifyAdvert(adv.publicKey, adv.timestamp, adv.signature, appData)) return; // fw: Mesh.cpp:271-288
  processAdvert(ctx, looped, { publicKey: adv.publicKey, timestamp: adv.timestamp, appData });
}

export const handlers: HandlerMap = {
  /**
   * fw: companion_radio-MyMesh.cpp:1238-1258 + loop iterator :2392-2409. CONTACTS_START carries the total count;
   * CONTACT frames only for `lastmod > since`; END_OF_CONTACTS carries the largest lastmod sent. Firmware streams
   * the CONTACT frames from its main loop; the mock writes them all before the handler returns, so the
   * "iterator busy" ERR BAD_STATE (fw: :1239-1240) cannot occur.
   */
  GET_CONTACTS: (cmd, ctx) => {
    const since = (cmd.since ?? 0) >>> 0; // fw: :1242-1246
    // ContactsIterator starts at MAX_ANON_CONTACTS, skipping the reserved slots, and does not filter by type
    // (fw: helpers-BaseChatMesh.cpp:975-983). The count is `num_contacts - MAX_ANON_CONTACTS` as a uint32
    // (fw: helpers-BaseChatMesh.h:177), which wraps (7 slots → 0xFFFFFFFF) once table shifts leave fewer than 8.
    const contacts = [...ctx.state.contacts];
    ctx.reply({ type: 'CONTACTS_START', totalCount: ctx.state.numContacts >>> 0 }); // fw: :1248-1252 (total, NOT filtered)
    let mostRecent = 0;
    for (const c of contacts) {
      if (c.lastmod > since) {
        ctx.reply({ type: 'CONTACT', ...contactRecord(c) }); // fw: :2397-2398
        if (c.lastmod > mostRecent) mostRecent = c.lastmod; // fw: :2399-2401
      }
    }
    ctx.reply({ type: 'END_OF_CONTACTS', mostRecentLastmod: mostRecent }); // fw: :2404-2408
  },

  /** fw: companion_radio-MyMesh.cpp:1371-1378. */
  GET_CONTACT_BY_KEY: (cmd, ctx) => {
    const c = lookupContact(ctx.state, cmd.publicKey);
    if (c) ctx.reply({ type: 'CONTACT', ...contactRecord(c) });
    else ctx.err(ERR_CODE.NOT_FOUND);
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1328-1348 + updateContactFromFrame :194-217. Existing contact: overwrite type,
   * flags, out-path, name, last_advert, gps when sent; lastmod = frame value or RTC now. New contact: `addContact`
   * (fw: helpers-BaseChatMesh.cpp:882-890) — type NONE goes to a transient anon slot; a full table overwrites the
   * oldest non-favourite when AUTO_ADD_OVERWRITE_OLDEST is set (CONTACT_DELETED), else ERR TABLE_FULL.
   */
  ADD_UPDATE_CONTACT: (cmd, ctx) => {
    const nameTerminated = companionFeatures(ctx.profile).contactNameTerminated;
    const lastMod = (cmd.lastmod ?? ctx.rtc.now()) >>> 0; // fw: :1331, :213-215
    const apply = (c: ContactEntry) => {
      c.type = cmd.advType; // fw: :199
      c.flags = cmd.flags; // fw: :200
      c.outPathLen = cmd.outPathLen; // fw: :201
      c.outPath = outPathFrom(cmd.outPathLen, cmd.outPath); // fw: :202-203
      // fw: :204 — memcpy: the raw bytes are kept (and echoed by CONTACT). fw-1.19 (`contactNameTerminated`) then sets
      // name[31] = 0, so a 32-byte un-terminated name keeps only its first 31 bytes, a plain byte cut
      // (fw-1.19: companion_radio-MyMesh.cpp:204-205).
      let name = cmd.name;
      let nameBytes = cmd.nameBytes;
      if (nameTerminated) {
        const raw = nameBytesOf(cmd.name, cmd.nameBytes);
        if (raw.length >= NAME_SIZE) {
          const cut = strncpyBytes(raw, NAME_SIZE);
          name = new TextDecoder().decode(cut);
          nameBytes = lossyBytes(cut);
        }
      }
      c.name = name;
      if (nameBytes) c.nameBytes = nameBytes.slice();
      else delete c.nameBytes;
      c.lastAdvertTimestamp = cmd.lastAdvertTimestamp >>> 0; // fw: :206-207
      if (cmd.lat !== undefined && cmd.lon !== undefined) {
        c.gpsLatE6 = toE6(cmd.lat); // fw: :208-212
        c.gpsLonE6 = toE6(cmd.lon);
      }
      c.lastmod = lastMod; // fw: :1334, :1340
    };
    const existing = lookupContact(ctx.state, cmd.publicKey);
    if (existing) {
      apply(existing);
      ctx.ok(); // fw: :1336
      return;
    }
    const fresh = blankContact(cmd.publicKey);
    apply(fresh);
    fresh.syncSince = 0; // fw: :1341
    if (allocateContactSlot(ctx, fresh, fresh.type === ADV_TYPE.NONE))
      ctx.ok(); // fw: :1342-1344
    else ctx.err(ERR_CODE.TABLE_FULL); // fw: :1345-1346
  },

  /** fw: companion_radio-MyMesh.cpp:1349-1358 (the stored advert blob goes with the contact). */
  REMOVE_CONTACT: (cmd, ctx) => {
    const c = lookupContact(ctx.state, cmd.publicKey);
    if (c && removeContactEntry(ctx.state, c)) ctx.ok();
    else ctx.err(ERR_CODE.NOT_FOUND);
  },

  /** fw: companion_radio-MyMesh.cpp:1317-1327 — out_path_len = OUT_PATH_UNKNOWN; lastmod unchanged. */
  RESET_PATH: (cmd, ctx) => {
    const c = lookupContact(ctx.state, cmd.publicKey);
    if (!c) {
      ctx.err(ERR_CODE.NOT_FOUND);
      return;
    }
    c.outPathLen = OUT_PATH_UNKNOWN;
    c.outPath = new Uint8Array(0);
    ctx.ok();
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1359-1370 + shareContactZeroHop (fw: helpers-BaseChatMesh.cpp:570-582): the stored
   * raw advert is re-sent zero-hop with transport codes {0, 0} ("send this nowhere") → TRANSPORT_DIRECT.
   * No stored advert → ERR TABLE_FULL.
   */
  SHARE_CONTACT: (cmd, ctx) => {
    const c = lookupContact(ctx.state, cmd.publicKey);
    if (!c) {
      ctx.err(ERR_CODE.NOT_FOUND);
      return;
    }
    let packet: Packet | undefined;
    if (c.advertPacket && c.advertPacket.length > 0) {
      try {
        packet = decodePacket(c.advertPacket, { allowFutureVersions: true });
      } catch {
        packet = undefined;
      }
    }
    if (!packet) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1366
      return;
    }
    ctx.mesh.sendZeroHop(packet, { transportCodes: [0, 0] }); // fw: helpers-BaseChatMesh.cpp:578-580
    ctx.ok();
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1379-1408. No key → a fresh self advert with ROUTE_TYPE_FLOOD forced
   * (fw: :1389). Key → the contact's stored raw advert (exportContact, fw: helpers-BaseChatMesh.cpp:584-586);
   * unknown contact or no stored advert → ERR NOT_FOUND.
   */
  EXPORT_CONTACT: (cmd, ctx) => {
    if (cmd.publicKey === undefined) {
      const pkt = buildSelfAdvert(ctx);
      if (!pkt) {
        ctx.err(ERR_CODE.TABLE_FULL); // fw: :1396
        return;
      }
      const raw = encodePacket({
        ...pkt,
        routeType: ROUTE_TYPE.FLOOD,
        transportCodes: undefined,
        pathHashSize: 1,
        path: new Uint8Array(0),
      }); // fw: :1389-1392 (path_len 0 from obtainNewPacket, Dispatcher.cpp:360)
      ctx.reply({ type: 'EXPORT_CONTACT', advertPacket: raw });
      return;
    }
    const c = lookupContact(ctx.state, cmd.publicKey);
    if (c?.advertPacket && c.advertPacket.length > 0)
      ctx.reply({ type: 'EXPORT_CONTACT', advertPacket: c.advertPacket.slice() });
    else ctx.err(ERR_CODE.NOT_FOUND); // fw: :1406
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1409-1414 + importContact (fw: helpers-BaseChatMesh.cpp:588-600): `Packet::readFrom`
   * must succeed (valid path_len, non-empty payload ≤ 184) and the payload type must be ADVERT, else ERR ILLEGAL_ARG.
   * OK is written first; the advert is then processed as if received (loop-back on the next `loop()`), which pushes
   * NEW_ADVERT / ADVERT per the usual rules.
   */
  IMPORT_CONTACT: (cmd, ctx) => {
    let packet: Packet;
    try {
      // readFrom does not check the payload version (fw: Packet.cpp:66-85).
      packet = decodePacket(cmd.advertPacket, { allowFutureVersions: true, requirePayload: true });
    } catch {
      ctx.err(ERR_CODE.ILLEGAL_ARG);
      return;
    }
    if (packet.payloadType !== PAYLOAD_TYPE.ADVERT) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: helpers-BaseChatMesh.cpp:591
      return;
    }
    ctx.ok(); // fw: :1411
    loopBackAdvert(ctx, packet);
  },

  /** fw: companion_radio-MyMesh.cpp:1893-1913 — first table slot whose 7-byte prefix matches. */
  GET_ADVERT_PATH: (cmd, ctx) => {
    const p = ctx.state.findAdvertPath(cmd.publicKey);
    if (p) ctx.reply({ type: 'ADVERT_PATH', recvTimestamp: p.recvTimestamp, pathLen: p.pathLen, path: p.path.slice() });
    else ctx.err(ERR_CODE.NOT_FOUND);
  },
};

/**
 * ADVERT receiver: `BaseChatMesh::onAdvertRecv` (fw: helpers-BaseChatMesh.cpp:122-201) + companion
 * `MyMesh::onDiscoveredContact` (fw: companion_radio-MyMesh.cpp:358-393).
 */

import { COMPANION_LIMITS } from '../../constants/companion.js';
import { ADV_TYPE, PUB_KEY_SIZE, ROUTE_TYPE } from '../../constants/packet.js';
import type { AdvertRecv, InboundPacket } from '../../mesh/types.js';
import { encodePacket, type Packet, packetPathLen, pathHashCount } from '../../packet/packet.js';
import { isValidPathLen } from '../../packet/path.js';
import { decodeAdvertData } from '../../packet/payloads/advertData.js';
import { lossyBytes, strncpyBytes, utf8 } from '../../packet/text.js';
import { bytesEqual } from '../../util/bytes.js';
import type { RadioCoreContext } from '../context.js';
import { RadioState } from '../state.js';
import type { AdvertOutcome, AdvertRecvOptions, ContactEntry, RadioReceivers } from '../types.js';
import { allocateContactSlot, blankContact, contactRecord, shouldAutoAddContactType } from './shared.js';

interface ParsedAdvert {
  type: number;
  name: string;
  /** Raw name bytes when they do not survive a UTF-8 round trip (see `ContactEntry.nameBytes`). */
  nameBytes?: Uint8Array;
  latE6?: number;
  lonE6?: number;
}

/**
 * `populateContactFromAdvert` (fw: helpers-BaseChatMesh.cpp:108-120): memset 0, id, OUT_PATH_UNKNOWN, name, type,
 * gps when present, last_advert_timestamp, lastmod = our RTC.
 */
function populateContactFromAdvert(
  ctx: RadioCoreContext,
  publicKey: Uint8Array,
  parsed: ParsedAdvert,
  timestamp: number,
): ContactEntry {
  const ci = blankContact(publicKey);
  ci.name = parsed.name;
  if (parsed.nameBytes) ci.nameBytes = parsed.nameBytes;
  ci.type = parsed.type;
  if (parsed.latE6 !== undefined && parsed.lonE6 !== undefined) {
    ci.gpsLatE6 = parsed.latE6;
    ci.gpsLonE6 = parsed.lonE6;
  }
  ci.lastAdvertTimestamp = timestamp >>> 0;
  ci.lastmod = ctx.rtc.now();
  return ci;
}

/**
 * `MyMesh::onDiscoveredContact` (fw: companion_radio-MyMesh.cpp:358-393): when connected, NEW_ADVERT (full record)
 * if `isNew` else ADVERT (pubkey only); then the advert-path cache is updated for any valid path_len — zero-hop
 * included (fw: :369-388).
 */
function onDiscoveredContact(ctx: RadioCoreContext, contact: ContactEntry, isNew: boolean, packet: Packet): void {
  if (ctx.isConnected()) {
    if (isNew) {
      ctx.push({ type: 'NEW_ADVERT', ...contactRecord(contact) }); // fw: :360-361
    } else {
      ctx.push({ type: 'ADVERT', publicKey: contact.publicKey.slice() }); // fw: :362-366
    }
  }
  const pathLen = packetPathLen(packet);
  if (isValidPathLen(pathLen)) {
    // fw: :370-388 — strcpy(p->name, contact.name): the raw bytes
    ctx.state.putAdvertPath(contact.publicKey, contact.name, ctx.rtc.now(), pathLen, packet.path, contact.nameBytes);
  }
}

/**
 * Process a verified advert exactly like `BaseChatMesh::onAdvertRecv`. Also used by IMPORT_CONTACT's loop-back
 * (fw: helpers-BaseChatMesh.cpp:588-600, 995-999). `MockRadio.hears()` injects its advert through the radio's
 * on-air receive path and reaches this with `opts.autoAdd`, which stands in for `shouldAutoAddContactType`.
 *
 * `is_new` quirk (fw: helpers-BaseChatMesh.cpp:156, 161, 170, 178, 200): `true` only when the node was NOT
 * stored (auto-add off for its type, too many hops, or table full) → NEW_ADVERT with the would-be record; an
 * existing contact *and* a freshly auto-added one both report `false` → ADVERT (pubkey only).
 */
export function processAdvert(
  ctx: RadioCoreContext,
  packet: Packet,
  advert: AdvertRecv,
  opts: AdvertRecvOptions = {},
): AdvertOutcome {
  const state = ctx.state;
  const data = decodeAdvertData(advert.appData);
  // fw: helpers-BaseChatMesh.cpp:123-127 — invalid app_data or no name (`_name[0] == 0`, a byte test) → ignored.
  const advName = data.name === undefined ? undefined : (data.nameBytes ?? utf8(data.name));
  if (!(data.valid && advName !== undefined && advName.length > 0)) return 'invalid';
  // fw: helpers-BaseChatMesh.cpp:112, :191 — StrHelper::strncpy(name, parser.getName(), 32): raw bytes, a plain
  // byte cut at 31 (never decoded), so the CONTACT / NEW_ADVERT records echo the advert's exact name bytes.
  const rawName = strncpyBytes(advName, COMPANION_LIMITS.CONTACT_NAME_SIZE);
  const parsed: ParsedAdvert = { type: data.type, name: new TextDecoder().decode(rawName) };
  const lossy = lossyBytes(rawName);
  if (lossy) parsed.nameBytes = lossy;
  if (data.location) {
    parsed.latE6 = data.location.latE6;
    parsed.lonE6 = data.location.lonE6;
  }
  const timestamp = advert.timestamp >>> 0;

  // fw: helpers-BaseChatMesh.cpp:129-139 — find in contacts[] (anon slots first), replay check.
  let anonIdx = state.anonContacts.findIndex((c) => bytesEqual(c.publicKey, advert.publicKey));
  let from: ContactEntry | undefined = anonIdx >= 0 ? state.anonContacts[anonIdx] : undefined;
  if (!from) {
    anonIdx = -1;
    from = state.contacts.find((c) => bytesEqual(c.publicKey, advert.publicKey));
  }
  if (from && timestamp <= from.lastAdvertTimestamp) return 'replay'; // fw: :133-136 replay protection

  // fw: helpers-BaseChatMesh.cpp:141-149 — raw copy with ROUTE_TYPE_FLOOD (transport codes not saved).
  const advertPacket = encodePacket({ ...packet, routeType: ROUTE_TYPE.FLOOD, transportCodes: undefined });

  // fw: helpers-BaseChatMesh.cpp:151-154 — a type-NONE entry (normally a temporary anon slot) is memset to
  // zero in place and the normal add flow runs. A freed anon slot leaves the mock's list; a real contact
  // whose type is NONE (advertised with type 0) stays as an all-zero slot, exactly like firmware.
  if (from && from.type === ADV_TYPE.NONE) {
    if (anonIdx >= 0) state.anonContacts.splice(anonIdx, 1);
    else
      Object.assign(from, RadioState.newContact(new Uint8Array(PUB_KEY_SIZE), { outPathLen: 0 }), {
        sharedSecret: undefined,
        advertPacket: undefined,
      });
    from = undefined;
  }

  const isNew = false; // fw: :156
  const existing = from !== undefined;
  if (!from) {
    if (!(opts.autoAdd ?? shouldAutoAddContactType(ctx, parsed.type))) {
      onDiscoveredContact(ctx, populateContactFromAdvert(ctx, advert.publicKey, parsed, timestamp), true, packet); // fw: :158-163
      return 'not-stored';
    }
    const maxHops = state.prefs.autoaddMaxHops; // fw: :166-172 (0 = no limit)
    if (maxHops > 0 && pathHashCount(packet) >= maxHops) {
      onDiscoveredContact(ctx, populateContactFromAdvert(ctx, advert.publicKey, parsed, timestamp), true, packet);
      return 'not-stored';
    }
    const fresh = populateContactFromAdvert(ctx, advert.publicKey, parsed, timestamp); // fw: :184-186
    from = allocateContactSlot(ctx, fresh); // fw: :174
    if (!from) {
      // fw: :175-182 — no room: NEW_ADVERT, then CONTACTS_FULL (fw: companion_radio-MyMesh.cpp:351-356).
      onDiscoveredContact(ctx, fresh, true, packet);
      if (ctx.isConnected()) ctx.push({ type: 'CONTACTS_FULL' });
      return 'contacts-full';
    }
  }

  // fw: helpers-BaseChatMesh.cpp:189-198 — update.
  from.advertPacket = advertPacket; // putBlobByKey
  from.name = parsed.name;
  if (parsed.nameBytes) from.nameBytes = parsed.nameBytes;
  else delete from.nameBytes;
  from.type = parsed.type;
  if (parsed.latE6 !== undefined && parsed.lonE6 !== undefined) {
    from.gpsLatE6 = parsed.latE6;
    from.gpsLonE6 = parsed.lonE6;
  }
  from.lastAdvertTimestamp = timestamp;
  from.lastmod = ctx.rtc.now();

  onDiscoveredContact(ctx, from, isNew, packet); // fw: :200
  return existing ? 'updated' : 'added';
}

export const receivers: RadioReceivers = {
  advert: (ctx: RadioCoreContext, inbound: InboundPacket, advert: AdvertRecv, opts?: AdvertRecvOptions) =>
    processAdvert(ctx, inbound.packet, advert, opts),
};

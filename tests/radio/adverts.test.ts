/**
 * Inbound ADVERT handling: BaseChatMesh::onAdvertRecv (fw: helpers-BaseChatMesh.cpp:122-201) +
 * companion onDiscoveredContact (fw: companion_radio-MyMesh.cpp:358-393).
 */
import { describe, expect, it } from 'vitest';
import { AUTO_ADD } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { signAdvert } from '../../src/crypto/advert.js';
import { createIdentity, type Identity } from '../../src/crypto/identity.js';
import type { AdvertRecv, InboundPacket } from '../../src/mesh/types.js';
import { decodePacket, encodePacket, type Packet } from '../../src/packet/packet.js';
import { encodeAdvert } from '../../src/packet/payloads/advert.js';
import { encodeAdvertData } from '../../src/packet/payloads/advertData.js';
import { handlers as contactHandlers } from '../../src/radio/handlers/contacts.js';
import { receivers } from '../../src/radio/receive/index.js';
import { RadioState } from '../../src/radio/state.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const prng = createPrng(99);
const alice = createIdentity(prng.fork('alice'));
const bob = createIdentity(prng.fork('bob'));
const rpt = createIdentity(prng.fork('rpt'));

interface AdvertOpts {
  type?: number;
  name?: string;
  location?: { latE6: number; lonE6: number };
  timestamp?: number;
  routeType?: Packet['routeType'];
  path?: Uint8Array;
  transportCodes?: [number, number];
  appData?: Uint8Array;
}

function advertPacket(id: Identity, o: AdvertOpts = {}): { packet: Packet; advert: AdvertRecv } {
  const timestamp = o.timestamp ?? 1_700_000_000;
  const appData =
    o.appData ?? encodeAdvertData({ type: o.type ?? ADV_TYPE.CHAT, name: o.name ?? 'Alice', location: o.location });
  const payload = encodeAdvert({
    publicKey: id.publicKey,
    timestamp,
    signature: signAdvert(id, timestamp, appData),
    appData,
  });
  const packet: Packet = {
    routeType: o.routeType ?? ROUTE_TYPE.FLOOD,
    payloadType: PAYLOAD_TYPE.ADVERT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: o.path ?? new Uint8Array(0),
    payload,
    ...(o.transportCodes ? { transportCodes: o.transportCodes } : {}),
  };
  return { packet, advert: { publicKey: id.publicKey, timestamp, appData } };
}

function inbound(packet: Packet): InboundPacket {
  let dnr = false;
  return {
    packet,
    raw: encodePacket(packet),
    rx: { snr: 5, rssi: -80, from: 'x', at: 0 },
    markDoNotRetransmit: () => {
      dnr = true;
    },
    get doNotRetransmit() {
      return dnr;
    },
  };
}

function hear(h: TestHarness, id: Identity, o: AdvertOpts = {}): void {
  const { packet, advert } = advertPacket(id, o);
  receivers.advert?.(h.ctx, inbound(packet), advert);
}

describe('advert receiver (auto-add on, default prefs)', () => {
  it('adds a new contact and pushes ADVERT (pubkey only) — the is_new=false quirk (fw: helpers-BaseChatMesh.cpp:156, 200)', () => {
    const h = makeTestContext();
    hear(h, alice, { name: 'Alice', location: { latE6: 51_500_000, lonE6: -120_000 }, path: Uint8Array.of(0xaa, 0xbb) });
    expect(h.pushes).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
    expect(h.state.contacts).toHaveLength(1);
    const c = h.state.contacts[0];
    expect(c?.name).toBe('Alice');
    expect(c?.type).toBe(ADV_TYPE.CHAT);
    expect(c?.gpsLatE6).toBe(51_500_000);
    expect(c?.gpsLonE6).toBe(-120_000);
    expect(c?.outPathLen).toBe(OUT_PATH_UNKNOWN);
    expect(c?.lastAdvertTimestamp).toBe(1_700_000_000);
    expect(c?.lastmod).toBe(h.rtc.now());
    // raw advert copy re-encoded as ROUTE_TYPE_FLOOD (fw: :141-149)
    const saved = decodePacket(c?.advertPacket as Uint8Array);
    expect(saved.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(saved.path).toEqual(Uint8Array.of(0xaa, 0xbb));
    // advert path cache (fw: companion_radio-MyMesh.cpp:369-388)
    const p = h.state.findAdvertPath(alice.publicKey);
    expect(p?.pathLen).toBe(2);
    expect(p?.path).toEqual(Uint8Array.of(0xaa, 0xbb));
    expect(p?.recvTimestamp).toBe(h.rtc.now());
    expect(p?.name).toBe('Alice');
  });

  it('strips transport codes from the saved advert (fw: helpers-BaseChatMesh.cpp:145-146)', () => {
    const h = makeTestContext();
    hear(h, alice, { routeType: ROUTE_TYPE.TRANSPORT_FLOOD, transportCodes: [0x1234, 0] });
    const saved = decodePacket(h.state.contacts[0]?.advertPacket as Uint8Array);
    expect(saved.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(saved.transportCodes).toBeUndefined();
  });

  it('updates an existing contact with a newer advert and ignores replays (fw: :133-136)', async () => {
    const h = makeTestContext();
    hear(h, alice, { name: 'Alice', timestamp: 1000 });
    await h.clock.advance(5000);
    hear(h, alice, { name: 'Alice2', timestamp: 2000 });
    expect(h.pushes.map((p) => p.type)).toEqual(['ADVERT', 'ADVERT']);
    expect(h.state.contacts[0]?.name).toBe('Alice2');
    expect(h.state.contacts[0]?.lastAdvertTimestamp).toBe(2000);
    // equal / older timestamp: silently dropped
    hear(h, alice, { name: 'Replay', timestamp: 2000 });
    hear(h, alice, { name: 'Old', timestamp: 1500 });
    expect(h.pushes).toHaveLength(2);
    expect(h.state.contacts[0]?.name).toBe('Alice2');
  });

  it('keeps existing out-path and flags on update', () => {
    const h = makeTestContext();
    hear(h, alice, { timestamp: 10 });
    const c = h.state.contacts[0] as NonNullable<(typeof h.state.contacts)[0]>;
    c.outPathLen = 1;
    c.outPath = Uint8Array.of(7);
    c.flags = 1;
    hear(h, alice, { timestamp: 11 });
    expect(c.outPathLen).toBe(1);
    expect(c.flags).toBe(1);
  });

  it('ignores invalid app data or a missing name (fw: :123-127)', () => {
    const h = makeTestContext();
    hear(h, alice, { appData: Uint8Array.of(ADV_TYPE.CHAT) }); // no name flag
    hear(h, bob, { appData: Uint8Array.of(0x11) }); // promises lat/lon that is not there → invalid
    expect(h.pushes).toEqual([]);
    expect(h.state.contacts).toEqual([]);
  });

  it('stores silently when no client is connected (pushes gated on isConnected, fw: :359)', () => {
    const h = makeTestContext({ connected: false });
    hear(h, alice);
    expect(h.pushes).toEqual([]);
    expect(h.state.contacts).toHaveLength(1);
  });

  it('a zero-hop advert still records an advert path of length 0', () => {
    const h = makeTestContext();
    hear(h, alice, { routeType: ROUTE_TYPE.DIRECT });
    expect(h.state.findAdvertPath(alice.publicKey)?.pathLen).toBe(0);
  });
});

describe('advert receiver (manual add / limits)', () => {
  it('manual mode without a type bit: NEW_ADVERT with the would-be record, not stored (fw: :158-163)', () => {
    const h = makeTestContext({ prefs: { manualAddContacts: 1, autoaddConfig: 0 } });
    hear(h, alice, { name: 'Alice', location: { latE6: 1_000_000, lonE6: 2_000_000 } });
    expect(h.state.contacts).toEqual([]);
    expect(h.pushes).toHaveLength(1);
    expect(h.pushes[0]).toMatchObject({
      type: 'NEW_ADVERT',
      publicKey: alice.publicKey,
      advType: ADV_TYPE.CHAT,
      flags: 0,
      outPathLen: OUT_PATH_UNKNOWN,
      name: 'Alice',
      lastAdvertTimestamp: 1_700_000_000,
      lat: 1,
      lon: 2,
      lastmod: h.rtc.now(),
    });
    // the advert path is cached even for not-added nodes
    expect(h.state.findAdvertPath(alice.publicKey)).toBeDefined();
  });

  it('manual mode honours the per-type AUTO_ADD bits (fw: companion_radio-MyMesh.cpp:308-332)', () => {
    const h = makeTestContext({ prefs: { manualAddContacts: 1, autoaddConfig: AUTO_ADD.REPEATER } });
    hear(h, rpt, { type: ADV_TYPE.REPEATER, name: 'Hill' });
    hear(h, alice, { type: ADV_TYPE.CHAT, name: 'Alice' });
    expect(h.state.contacts.map((c) => c.name)).toEqual(['Hill']);
    expect(h.pushes.map((p) => p.type)).toEqual(['ADVERT', 'NEW_ADVERT']);
  });

  it('auto-add max hops: N = up to N-1 hops (fw: :165-172)', () => {
    const h = makeTestContext({ prefs: { autoaddMaxHops: 2 } });
    hear(h, alice, { path: Uint8Array.of(1, 2) }); // 2 hops ≥ 2 → not added
    hear(h, bob, { name: 'Bob', path: Uint8Array.of(1) }); // 1 hop → added
    expect(h.pushes.map((p) => p.type)).toEqual(['NEW_ADVERT', 'ADVERT']);
    expect(h.state.contacts.map((c) => c.name)).toEqual(['Bob']);
  });

  it('table full: NEW_ADVERT then CONTACTS_FULL (fw: :174-182, companion_radio-MyMesh.cpp:351-356)', () => {
    const h = makeTestContext({ limits: { maxContacts: 1 } });
    hear(h, alice);
    hear(h, bob, { name: 'Bob' });
    expect(h.pushes.map((p) => p.type)).toEqual(['ADVERT', 'NEW_ADVERT', 'CONTACTS_FULL']);
    expect(h.state.contacts.map((c) => c.name)).toEqual(['Alice']);
  });

  it('overwrite-oldest: replaces the oldest non-favourite in place and pushes CONTACT_DELETED first (fw: :90-101)', async () => {
    const h = makeTestContext({ limits: { maxContacts: 2 }, prefs: { autoaddConfig: AUTO_ADD.OVERWRITE_OLDEST } });
    h.state.contacts.push(RadioState.newContact(rpt.publicKey, { name: 'Fav', flags: 1, lastmod: 1 }));
    h.state.contacts.push(RadioState.newContact(bob.publicKey, { name: 'Bob', lastmod: 2 }));
    hear(h, alice, { name: 'Alice' });
    expect(h.pushes).toEqual([
      { type: 'CONTACT_DELETED', publicKey: bob.publicKey },
      { type: 'ADVERT', publicKey: alice.publicKey },
    ]);
    expect(h.state.contacts.map((c) => c.name)).toEqual(['Fav', 'Alice']);
  });

  it('overwrite-oldest with only favourites: CONTACTS_FULL', () => {
    const h = makeTestContext({ limits: { maxContacts: 1 }, prefs: { autoaddConfig: AUTO_ADD.OVERWRITE_OLDEST } });
    h.state.contacts.push(RadioState.newContact(rpt.publicKey, { name: 'Fav', flags: 1 }));
    hear(h, alice);
    expect(h.pushes.map((p) => p.type)).toEqual(['NEW_ADVERT', 'CONTACTS_FULL']);
  });

  it('a contact known only via a transient anon slot is re-added normally (fw: :151-154)', () => {
    const h = makeTestContext();
    h.state.anonContacts[0] = RadioState.newContact(alice.publicKey, { type: ADV_TYPE.NONE });
    hear(h, alice);
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots()); // memset back to a free reserved slot
    expect(h.state.contacts).toHaveLength(1);
    expect(h.pushes.map((p) => p.type)).toEqual(['ADVERT']);
  });

  it('GET_ADVERT_PATH answers from the cache filled by adverts (fw: companion_radio-MyMesh.cpp:1893-1912)', () => {
    const h = makeTestContext();
    hear(h, alice, { path: Uint8Array.of(0x42) });
    contactHandlers.GET_ADVERT_PATH?.({ type: 'GET_ADVERT_PATH', publicKey: alice.publicKey }, h.ctx);
    contactHandlers.GET_ADVERT_PATH?.({ type: 'GET_ADVERT_PATH', publicKey: bob.publicKey }, h.ctx);
    expect(h.replies).toEqual([
      { type: 'ADVERT_PATH', recvTimestamp: h.rtc.now(), pathLen: 1, path: Uint8Array.of(0x42) },
      { type: 'ERR', errCode: 2 },
    ]);
  });
});

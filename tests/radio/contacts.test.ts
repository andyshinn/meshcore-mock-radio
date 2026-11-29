/**
 * Contacts command group (fw: companion_radio-MyMesh.cpp handleCmdFrame; helpers-BaseChatMesh.cpp table ops).
 */
import { describe, expect, it } from 'vitest';
import type { CommandOf, CommandType } from '../../src/codec/index.js';
import { ADVERT_LOC, AUTO_ADD, COMPANION_LIMITS, ERR_CODE } from '../../src/constants/companion.js';
import { ADV_TYPE, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { signAdvert, verifyAdvert } from '../../src/crypto/advert.js';
import { createIdentity, type Identity } from '../../src/crypto/identity.js';
import { decodePacket, encodePacket, type Packet } from '../../src/packet/packet.js';
import { decodeAdvert, encodeAdvert } from '../../src/packet/payloads/advert.js';
import { decodeAdvertData, encodeAdvertData } from '../../src/packet/payloads/advertData.js';
import { handlers } from '../../src/radio/handlers/contacts.js';
import { allocateContactSlot } from '../../src/radio/receive/shared.js';
import { RadioState } from '../../src/radio/state.js';
import type { ContactEntry } from '../../src/radio/types.js';
import { createPrng } from '../../src/util/prng.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const prng = createPrng(7);
const alice = createIdentity(prng.fork('alice'));
const bob = createIdentity(prng.fork('bob'));
const carol = createIdentity(prng.fork('carol'));

function run<K extends CommandType>(h: TestHarness, cmd: CommandOf<K>): void {
  const fn = handlers[cmd.type as K] as ((c: CommandOf<K>, ctx: TestHarness['ctx']) => void) | undefined;
  if (!fn) throw new Error(`no handler ${cmd.type}`);
  fn(cmd, h.ctx);
}

function contact(id: Identity, init: Partial<ContactEntry> = {}): ContactEntry {
  return RadioState.newContact(id.publicKey, { name: 'x', type: ADV_TYPE.CHAT, ...init });
}

function rawAdvert(
  id: Identity,
  name: string,
  timestamp = 1_700_000_000,
  routeType: Packet['routeType'] = ROUTE_TYPE.FLOOD,
): Uint8Array {
  const appData = encodeAdvertData({ type: ADV_TYPE.CHAT, name });
  const payload = encodeAdvert({
    publicKey: id.publicKey,
    timestamp,
    signature: signAdvert(id, timestamp, appData),
    appData,
  });
  return encodePacket({
    routeType,
    payloadType: PAYLOAD_TYPE.ADVERT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload,
  });
}

describe('GET_CONTACTS (fw: companion_radio-MyMesh.cpp:1238-1258, :2392-2409)', () => {
  it('streams CONTACTS_START (total), the contacts with lastmod > since, then END_OF_CONTACTS (max lastmod)', () => {
    const h = makeTestContext();
    h.state.contacts.push(
      contact(alice, { name: 'A', lastmod: 100 }),
      contact(bob, { name: 'B', lastmod: 300 }),
      contact(carol, { name: 'C', lastmod: 200 }),
    );
    h.state.anonContacts[0] = contact(createIdentity(prng.fork('anon')), { type: ADV_TYPE.NONE, lastmod: 999 });
    run(h, { type: 'GET_CONTACTS', since: 150 });
    expect(h.replies.map((r) => r.type)).toEqual(['CONTACTS_START', 'CONTACT', 'CONTACT', 'END_OF_CONTACTS']);
    expect(h.replies[0]).toEqual({ type: 'CONTACTS_START', totalCount: 3 });
    expect(h.replies.slice(1, 3).map((r) => (r as { name: string }).name)).toEqual(['B', 'C']);
    expect(h.replies[3]).toEqual({ type: 'END_OF_CONTACTS', mostRecentLastmod: 300 });
  });

  it('without since sends everything; empty table → lastmod 0', () => {
    const h = makeTestContext();
    run(h, { type: 'GET_CONTACTS' });
    expect(h.replies).toEqual([
      { type: 'CONTACTS_START', totalCount: 0 },
      { type: 'END_OF_CONTACTS', mostRecentLastmod: 0 },
    ]);
  });

  it('CONTACT records carry the firmware fields', () => {
    const h = makeTestContext();
    h.state.contacts.push(
      contact(alice, {
        name: 'Alice',
        flags: 1,
        outPathLen: 2,
        outPath: Uint8Array.of(1, 2),
        lastAdvertTimestamp: 5,
        gpsLatE6: 1_500_000,
        gpsLonE6: -2_000_000,
        lastmod: 9,
      }),
    );
    run(h, { type: 'GET_CONTACTS' });
    expect(h.replies[1]).toEqual({
      type: 'CONTACT',
      publicKey: alice.publicKey,
      advType: ADV_TYPE.CHAT,
      flags: 1,
      outPathLen: 2,
      outPath: Uint8Array.of(1, 2),
      name: 'Alice',
      lastAdvertTimestamp: 5,
      lat: 1.5,
      lon: -2,
      lastmod: 9,
    });
  });
});

describe('GET_CONTACT_BY_KEY / REMOVE_CONTACT / RESET_PATH', () => {
  it('GET_CONTACT_BY_KEY → CONTACT or ERR NOT_FOUND (fw: :1371-1378)', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { name: 'Alice' }));
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: alice.publicKey });
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: bob.publicKey });
    expect(h.replies[0]).toMatchObject({ type: 'CONTACT', name: 'Alice' });
    expect(h.replies[1]).toEqual({ type: 'ERR', errCode: ERR_CODE.NOT_FOUND });
  });

  it('REMOVE_CONTACT shifts the table (fw: :1349-1358, helpers-BaseChatMesh.cpp:892-906)', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { name: 'A' }), contact(bob, { name: 'B' }));
    run(h, { type: 'REMOVE_CONTACT', publicKey: alice.publicKey });
    run(h, { type: 'REMOVE_CONTACT', publicKey: alice.publicKey });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    expect(h.state.contacts.map((c) => c.name)).toEqual(['B']);
  });

  it('RESET_PATH forgets the out-path, keeps lastmod (fw: :1317-1327)', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { outPathLen: 1, outPath: Uint8Array.of(9), lastmod: 42 }));
    run(h, { type: 'RESET_PATH', publicKey: alice.publicKey });
    run(h, { type: 'RESET_PATH', publicKey: bob.publicKey });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    expect(h.state.contacts[0]?.outPathLen).toBe(OUT_PATH_UNKNOWN);
    expect(h.state.contacts[0]?.outPath).toEqual(new Uint8Array(0));
    expect(h.state.contacts[0]?.lastmod).toBe(42);
  });
});

describe('ADD_UPDATE_CONTACT (fw: companion_radio-MyMesh.cpp:1328-1348, :194-217)', () => {
  const base = {
    type: 'ADD_UPDATE_CONTACT' as const,
    advType: ADV_TYPE.REPEATER,
    flags: 0x11,
    outPathLen: 2,
    outPath: Uint8Array.of(3, 4),
    name: 'Hill',
    lastAdvertTimestamp: 1234,
  };

  it('adds a new contact; lastmod falls back to the RTC', () => {
    const h = makeTestContext();
    run(h, { ...base, publicKey: alice.publicKey, lat: 1.25, lon: -3.5 });
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.state.contacts[0]).toMatchObject({
      name: 'Hill',
      type: ADV_TYPE.REPEATER,
      flags: 0x11,
      outPathLen: 2,
      outPath: Uint8Array.of(3, 4),
      lastAdvertTimestamp: 1234,
      gpsLatE6: 1_250_000,
      gpsLonE6: -3_500_000,
      lastmod: h.rtc.now(),
      syncSince: 0,
    });
  });

  it('updates an existing contact in place, taking lastmod from the frame', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { name: 'Old', gpsLatE6: 7 }));
    run(h, {
      ...base,
      publicKey: alice.publicKey,
      outPathLen: OUT_PATH_UNKNOWN,
      outPath: new Uint8Array(0),
      lat: 0,
      lon: 0,
      lastmod: 777,
    });
    expect(h.state.contacts).toHaveLength(1);
    expect(h.state.contacts[0]).toMatchObject({
      name: 'Hill',
      outPathLen: OUT_PATH_UNKNOWN,
      outPath: new Uint8Array(0),
      gpsLatE6: 0,
      lastmod: 777,
    });
  });

  it('without gps fields an update keeps the stored gps', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { gpsLatE6: 7, gpsLonE6: 8 }));
    run(h, { ...base, publicKey: alice.publicKey });
    expect(h.state.contacts[0]).toMatchObject({ gpsLatE6: 7, gpsLonE6: 8 });
  });

  it('full table → ERR TABLE_FULL; with overwrite-oldest → CONTACT_DELETED push + OK', () => {
    const h = makeTestContext({ limits: { maxContacts: 1 } });
    h.state.contacts.push(contact(bob, { lastmod: 1 }));
    run(h, { ...base, publicKey: alice.publicKey });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.TABLE_FULL }]);
    h.state.prefs.autoaddConfig = AUTO_ADD.OVERWRITE_OLDEST;
    run(h, { ...base, publicKey: alice.publicKey });
    expect(h.pushes).toEqual([{ type: 'CONTACT_DELETED', publicKey: bob.publicKey }]);
    expect(h.replies[1]).toEqual({ type: 'OK' });
    expect(h.state.contacts.map((c) => c.name)).toEqual(['Hill']);
  });

  it('type NONE goes to a transient anon slot (fw: helpers-BaseChatMesh.cpp:882-890, :75-86)', () => {
    const h = makeTestContext();
    run(h, { ...base, advType: ADV_TYPE.NONE, publicKey: alice.publicKey });
    expect(h.state.contacts).toEqual([]);
    expect(h.state.anonContacts[0]?.publicKey).toEqual(alice.publicKey); // the first free (all-zero) reserved slot
    expect(h.state.anonContacts.slice(1)).toEqual(RadioState.emptyAnonSlots().slice(1));
    // still found by key lookups (firmware scans the anon slots too)
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: alice.publicKey });
    expect(h.replies[1]).toMatchObject({ type: 'CONTACT', advType: ADV_TYPE.NONE });
  });

  it('all 8 anon slots in use: the type-NONE slot with the oldest lastmod is reused (first on ties), no CONTACT_DELETED; none → NULL (fw: helpers-BaseChatMesh.cpp:75-86)', () => {
    const h = makeTestContext();
    const anon = (i: number, lastmod: number, type: number = ADV_TYPE.NONE): ContactEntry => ({
      ...RadioState.newContact(createIdentity(createPrng(100 + i)).publicKey, { name: `anon${i}`, type }),
      lastmod,
    });
    const lastmods = [50, 20, 70, 10, 10, 90, 30, 5];
    for (const [i, lm] of lastmods.entries()) expect(allocateContactSlot(h.ctx, anon(i, lm), true)).toBeDefined();
    expect(h.state.anonContacts).toHaveLength(COMPANION_LIMITS.MAX_ANON_CONTACTS);
    // slot 7 (lastmod 5) holds a non-NONE type and is skipped (`contacts[i].type == ADV_TYPE_NONE`, fw: :78)
    (h.state.anonContacts[7] as ContactEntry).type = ADV_TYPE.CHAT;
    const ninth = anon(8, 100);
    expect(allocateContactSlot(h.ctx, ninth, true)).toBe(ninth);
    expect(h.state.anonContacts).toHaveLength(COMPANION_LIMITS.MAX_ANON_CONTACTS);
    expect(h.state.anonContacts.map((c) => c.name)).toEqual([
      'anon0',
      'anon1',
      'anon2',
      'anon8', // slot 3: lastmod 10, the first of the tie
      'anon4',
      'anon5',
      'anon6',
      'anon7',
    ]);
    const tenth = anon(9, 100);
    allocateContactSlot(h.ctx, tenth, true);
    expect(h.state.anonContacts[4]).toBe(tenth); // the other lastmod-10 slot
    expect(h.state.contacts).toEqual([]);
    expect(h.pushes).toEqual([]); // fw: :84 NOTE: do NOT call onContactOverwrite()
    // every anon slot holds a non-NONE type → NULL (fw: :105)
    for (const c of h.state.anonContacts) c.type = ADV_TYPE.CHAT;
    expect(allocateContactSlot(h.ctx, anon(10, 0), true)).toBeUndefined();
  });
});

describe('reserved anon slots (fw: helpers-BaseChatMesh.h:97-100 resetContacts)', () => {
  const ZERO_KEY = new Uint8Array(32);
  /** The CONTACT record of a memset-zero `ContactInfo` (fw: companion_radio-MyMesh.cpp:171-191). */
  const ZERO_CONTACT = {
    type: 'CONTACT',
    publicKey: ZERO_KEY,
    advType: ADV_TYPE.NONE,
    flags: 0,
    outPathLen: 0,
    outPath: new Uint8Array(0),
    name: '',
    lastAdvertTimestamp: 0,
    lat: 0,
    lon: 0,
    lastmod: 0,
  };
  const addBase = (id: { publicKey: Uint8Array }) => ({
    type: 'ADD_UPDATE_CONTACT' as const,
    publicKey: id.publicKey,
    advType: ADV_TYPE.CHAT,
    flags: 0,
    outPathLen: OUT_PATH_UNKNOWN,
    outPath: new Uint8Array(0),
    name: 'x',
    lastAdvertTimestamp: 0,
  });

  it('all 8 exist from boot as all-zero type-NONE records, outside GET_CONTACTS', () => {
    const h = makeTestContext();
    expect(h.state.anonContacts).toHaveLength(COMPANION_LIMITS.MAX_ANON_CONTACTS);
    expect(h.state.anonContacts.every((c) => c.type === ADV_TYPE.NONE && c.publicKey.every((b) => b === 0))).toBe(true);
    run(h, { type: 'GET_CONTACTS' });
    expect(h.replies[0]).toEqual({ type: 'CONTACTS_START', totalCount: 0 }); // num_contacts - MAX_ANON_CONTACTS (fw: .h:177)
  });

  it('GET_CONTACT_BY_KEY(32 zero bytes) → the all-zero CONTACT of slot 0 (lookupContactByPubKey scans every slot, fw: helpers-BaseChatMesh.cpp:874-880)', () => {
    const h = makeTestContext();
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: ZERO_KEY });
    expect(h.replies).toEqual([ZERO_CONTACT]);
  });

  it('SHARE_CONTACT(zeros) finds slot 0 but it has no stored advert → ERR TABLE_FULL (fw: companion_radio-MyMesh.cpp:1361-1366)', () => {
    const h = makeTestContext();
    run(h, { type: 'SHARE_CONTACT', publicKey: ZERO_KEY });
    expect(h.replies).toEqual([{ type: 'ERR', errCode: ERR_CODE.TABLE_FULL }]);
  });

  it('REMOVE_CONTACT(zeros) → OK and the shift pulls the first real contact into slot 7, out of GET_CONTACTS (fw: helpers-BaseChatMesh.cpp:892-906, :975-976)', () => {
    const h = makeTestContext();
    h.state.contacts.push(contact(alice, { name: 'A', lastmod: 1 }), contact(bob, { name: 'B', lastmod: 2 }));
    run(h, { type: 'REMOVE_CONTACT', publicKey: ZERO_KEY });
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.state.anonContacts[7]?.name).toBe('A');
    h.replies.length = 0;
    run(h, { type: 'GET_CONTACTS' });
    expect(h.replies).toEqual([
      { type: 'CONTACTS_START', totalCount: 1 },
      expect.objectContaining({ type: 'CONTACT', name: 'B' }),
      { type: 'END_OF_CONTACTS', mostRecentLastmod: 2 },
    ]);
    // still a contact for key lookups
    h.replies.length = 0;
    run(h, { type: 'GET_CONTACT_BY_KEY', publicKey: alice.publicKey });
    expect(h.replies[0]).toMatchObject({ type: 'CONTACT', name: 'A' });
    // it is saved (type != NONE, fw: companion_radio-MyMesh.cpp:2065-2067) and reloaded at the end on the next boot
    h.state.resetContacts();
    expect(h.state.anonContacts).toEqual(RadioState.emptyAnonSlots());
    expect(h.state.contacts.map((c) => c.name)).toEqual(['A', 'B']);
  });

  it('REMOVE_CONTACT(zeros) with no real contacts: 8 × OK, then NOT_FOUND; the count wraps as uint32 (fw: helpers-BaseChatMesh.h:177)', () => {
    const h = makeTestContext();
    for (let i = 0; i < 9; i++) run(h, { type: 'REMOVE_CONTACT', publicKey: ZERO_KEY });
    expect(h.replies).toEqual([...Array(8).fill({ type: 'OK' }), { type: 'ERR', errCode: ERR_CODE.NOT_FOUND }]);
    h.replies.length = 0;
    run(h, { type: 'GET_CONTACTS' });
    expect(h.replies[0]).toEqual({ type: 'CONTACTS_START', totalCount: 0xffffffff - 7 }); // 0 - 8
    // a new contact now lands in a reserved position (`contacts[num_contacts++]`, fw: helpers-BaseChatMesh.cpp:88-89)
    h.replies.length = 0;
    run(h, addBase(alice));
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.state.anonContacts.map((c) => c.publicKey)).toEqual([alice.publicKey]);
    expect(h.state.contacts).toEqual([]);
  });

  it('ADD_UPDATE_CONTACT(zeros) updates slot 0 in place (found by lookup), so it is no longer free (fw: companion_radio-MyMesh.cpp:1328-1336)', () => {
    const h = makeTestContext();
    run(h, { ...addBase({ publicKey: ZERO_KEY }), name: 'Zero' });
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.state.anonContacts[0]).toMatchObject({ name: 'Zero', type: ADV_TYPE.CHAT });
    expect(h.state.contacts).toEqual([]);
    // the next transient allocation skips it (type != NONE, fw: helpers-BaseChatMesh.cpp:78)
    const anon = RadioState.newContact(alice.publicKey.slice(), { type: ADV_TYPE.NONE, lastmod: 5 });
    expect(h.state.allocateTransientSlot(anon)).toBe(anon);
    expect(h.state.anonContacts[1]).toBe(anon);
  });
});

describe('EXPORT_CONTACT / SHARE_CONTACT / IMPORT_CONTACT', () => {
  it('EXPORT_CONTACT without key exports a signed self advert with ROUTE_TYPE_FLOOD (fw: :1379-1397)', () => {
    const h = makeTestContext({
      prefs: { nodeName: 'Base', advertLocPolicy: ADVERT_LOC.SHARE, nodeLat: 10.5, nodeLon: -20.25 },
    });
    run(h, { type: 'EXPORT_CONTACT' });
    const r = h.replies[0] as { type: string; advertPacket: Uint8Array };
    expect(r.type).toBe('EXPORT_CONTACT');
    const pkt = decodePacket(r.advertPacket);
    expect(pkt.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(pkt.path).toEqual(new Uint8Array(0));
    const adv = decodeAdvert(pkt.payload);
    expect(adv.publicKey).toEqual(h.identity.publicKey);
    expect(adv.timestamp).toBe(h.rtc.now());
    expect(verifyAdvert(adv.publicKey, adv.timestamp, adv.signature, adv.appData)).toBe(true);
    const data = decodeAdvertData(adv.appData);
    expect(data).toMatchObject({ type: ADV_TYPE.CHAT, name: 'Base', location: { latE6: 10_500_000, lonE6: -20_250_000 } });
  });

  it('self export omits the location with ADVERT_LOC_NONE', () => {
    const h = makeTestContext({ prefs: { nodeName: 'Base', nodeLat: 10.5, nodeLon: 1 } });
    run(h, { type: 'EXPORT_CONTACT' });
    const pkt = decodePacket((h.replies[0] as { advertPacket: Uint8Array }).advertPacket);
    expect(decodeAdvertData(decodeAdvert(pkt.payload).appData).location).toBeUndefined();
  });

  it('EXPORT_CONTACT with key returns the stored raw advert, else ERR NOT_FOUND (fw: :1398-1408)', () => {
    const h = makeTestContext();
    const raw = rawAdvert(alice, 'Alice');
    h.state.contacts.push(contact(alice, { advertPacket: raw }), contact(bob));
    run(h, { type: 'EXPORT_CONTACT', publicKey: alice.publicKey });
    run(h, { type: 'EXPORT_CONTACT', publicKey: bob.publicKey });
    run(h, { type: 'EXPORT_CONTACT', publicKey: carol.publicKey });
    expect(h.replies).toEqual([
      { type: 'EXPORT_CONTACT', advertPacket: raw },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
    ]);
  });

  it('SHARE_CONTACT re-sends the stored advert zero-hop with transport codes {0,0} (fw: helpers-BaseChatMesh.cpp:570-582)', () => {
    const h = makeTestContext();
    const raw = rawAdvert(alice, 'Alice');
    h.state.contacts.push(contact(alice, { advertPacket: raw }), contact(bob));
    run(h, { type: 'SHARE_CONTACT', publicKey: alice.publicKey });
    run(h, { type: 'SHARE_CONTACT', publicKey: bob.publicKey });
    run(h, { type: 'SHARE_CONTACT', publicKey: carol.publicKey });
    expect(h.replies).toEqual([
      { type: 'OK' },
      { type: 'ERR', errCode: ERR_CODE.TABLE_FULL },
      { type: 'ERR', errCode: ERR_CODE.NOT_FOUND },
    ]);
    expect(h.meshSends).toHaveLength(1);
    expect(h.meshSends[0]?.kind).toBe('zero-hop');
    expect(h.meshSends[0]?.opts).toEqual({ transportCodes: [0, 0] });
    expect(h.meshSends[0]?.packet.payload).toEqual(decodePacket(raw).payload);
  });

  it('IMPORT_CONTACT: OK, then the advert is processed as if received (fw: :1409-1414, helpers-BaseChatMesh.cpp:588-600)', () => {
    const h = makeTestContext();
    const raw = rawAdvert(alice, 'Imported', 1_700_000_000, ROUTE_TYPE.DIRECT);
    run(h, { type: 'IMPORT_CONTACT', advertPacket: raw });
    expect(h.replies).toEqual([{ type: 'OK' }]);
    expect(h.pushes).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
    expect(h.state.contacts[0]?.name).toBe('Imported');
    expect(decodePacket(h.state.contacts[0]?.advertPacket as Uint8Array).routeType).toBe(ROUTE_TYPE.FLOOD);
  });

  it('IMPORT_CONTACT of a non-advert or unparsable packet → ERR ILLEGAL_ARG', () => {
    const h = makeTestContext();
    const notAdvert = encodePacket({
      routeType: ROUTE_TYPE.FLOOD,
      payloadType: PAYLOAD_TYPE.ACK,
      payloadVersion: 0,
      pathHashSize: 1,
      path: new Uint8Array(0),
      payload: new Uint8Array(100),
    });
    run(h, { type: 'IMPORT_CONTACT', advertPacket: notAdvert });
    run(h, { type: 'IMPORT_CONTACT', advertPacket: Uint8Array.of(0x11, 0xff, 1, 2) }); // bad path_len
    expect(h.replies).toEqual([
      { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG },
      { type: 'ERR', errCode: ERR_CODE.ILLEGAL_ARG },
    ]);
  });

  it('IMPORT_CONTACT with a forged signature or our own advert: OK but nothing happens', () => {
    const h = makeTestContext();
    const forged = rawAdvert(alice, 'Alice');
    forged[forged.length - 1] ^= 0xff; // flip a name byte → signature no longer valid
    run(h, { type: 'IMPORT_CONTACT', advertPacket: forged });
    run(h, { type: 'IMPORT_CONTACT', advertPacket: rawAdvert(h.identity, 'Me') });
    expect(h.replies).toEqual([{ type: 'OK' }, { type: 'OK' }]);
    expect(h.pushes).toEqual([]);
    expect(h.state.contacts).toEqual([]);
  });
});

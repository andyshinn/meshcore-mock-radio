/**
 * `MockRadio.hears(node, opts)` (issue #5): a node's advert heard mid-session through the radio's on-air receive path
 * — LOG_RX_DATA, then BaseChatMesh::onAdvertRecv (fw: helpers-BaseChatMesh.cpp:122-201) + MyMesh::onDiscoveredContact
 * (fw: companion_radio-MyMesh.cpp:358-393) — driven and observed over the companion protocol.
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { type Command, decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { AUTO_ADD, ERR_CODE } from '../../src/constants/companion.js';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { decodePacket } from '../../src/packet/packet.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, withoutCommands } from '../../src/radio/profile.js';
import type { MockRadio } from '../../src/radio/radio.js';
import type { RadioOptions, RadioProfile } from '../../src/radio/types.js';
import type { ClientConnection } from '../../src/transports/types.js';
import { concatBytes } from '../../src/util/bytes.js';
import { World } from '../../src/world/world.js';

/** A recording connection attached to the radio (no transport). */
function fakeConn(radio: MockRadio): ClientConnection & { frames: Frame[] } {
  const c = {
    id: radio.allocConnectionId('in-process'),
    kind: 'in-process' as const,
    open: true,
    frames: [] as Frame[],
    write(frame: Uint8Array) {
      if (c.open) c.frames.push(decodeFrame(frame));
    },
    close(reason?: string) {
      if (!c.open) return;
      c.open = false;
      radio.detach(c, reason);
    },
  };
  radio.attach(c);
  return c;
}

function setup(opts: RadioOptions = {}, profile: RadioProfile = FW_1_18_PROFILE) {
  const world = new World({
    clock: new VirtualClock(),
    ownsClock: true,
    seed: 1,
    profile,
    strict: false,
    hopLatencyMs: 300,
  });
  const radio = world.radio(opts);
  const alice = world.companion({ name: 'Alice', location: { lat: 1.5, lon: -2.25 } });
  const bob = world.companion({ name: 'Bob' });
  const carol = world.companion({ name: 'Carol' });
  const rpt = world.repeater({ name: 'Rpt' });
  const conn = fakeConn(radio);
  const send = (cmd: Command) => radio.handleFrame(encodeCommand(cmd), conn);
  /** Frames received since the last call, without LOG_RX_DATA. */
  const take = (): Frame[] => conn.frames.splice(0).filter((f) => f.type !== 'LOG_RX_DATA');
  const contacts = async (): Promise<Frame[]> => {
    conn.frames.length = 0;
    await send({ type: 'GET_CONTACTS' });
    return conn.frames.splice(0).filter((f) => f.type === 'CONTACT');
  };
  return { world, radio, alice, bob, carol, rpt, conn, send, take, contacts };
}

const MANUAL_ADD = { type: 'SET_OTHER_PARAMS', manualAddContacts: 1 } as const;

describe('MockRadio.hears: auto-add (default prefs)', () => {
  it('a new node is stored and announced with LOG_RX_DATA then PUSH_ADVERT (fw: helpers-BaseChatMesh.cpp:156, 200)', async () => {
    const { radio, alice, conn, contacts } = setup();
    radio.hears(alice, { snr: 6.5, rssi: -88 });
    expect(conn.frames.map((f) => f.type)).toEqual(['LOG_RX_DATA', 'ADVERT']);
    const [log, push] = conn.frames as [Frame & { type: 'LOG_RX_DATA' }, Frame];
    expect(log).toMatchObject({ snr: 6.5, rssi: -88 });
    const pkt = decodePacket(log.raw);
    expect(pkt.payloadType).toBe(PAYLOAD_TYPE.ADVERT);
    expect(pkt.routeType).toBe(ROUTE_TYPE.FLOOD);
    expect(pkt.path.length).toBe(0);
    // the is_new=false quirk: a freshly auto-added contact gets the pubkey-only push (fw: companion_radio-MyMesh.cpp:362-366)
    expect(push).toEqual({ type: 'ADVERT', publicKey: alice.publicKey });

    const list = await contacts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      type: 'CONTACT',
      publicKey: alice.publicKey,
      advType: ADV_TYPE.CHAT,
      name: 'Alice',
      lastAdvertTimestamp: alice.rtc.now(),
      lastmod: radio.rtc.now(),
      lat: 1.5,
      lon: -2.25,
    });
    // stored advert blob (EXPORT_CONTACT) — fw: helpers-BaseChatMesh.cpp:141-149, 188
    expect(radio.state.contacts[0]?.advertPacket).toBeDefined();
  });

  it('nothing goes on air and no link is needed', () => {
    const { world, radio, alice } = setup();
    expect(world.links()).toHaveLength(0);
    radio.hears(alice);
    expect(world.onAir).toHaveLength(0);
  });

  it('with client repeat on, the radio relays the heard flood like any other (fw: companion_radio-MyMesh.cpp:487-489)', () => {
    const { world, radio, alice } = setup({ prefs: { clientRepeat: true } });
    radio.hears(alice);
    expect(world.onAir.map((e) => [e.from, e.payloadType, e.hops])).toEqual([['radio', 'ADVERT', 1]]);
  });

  it("as: 'auto-add' stores the node even in manual-add mode", async () => {
    const { radio, alice, send, take, contacts } = setup();
    await send(MANUAL_ADD);
    take();
    radio.hears(alice, { as: 'auto-add' });
    expect(take()).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
    expect((await contacts()).map((c) => (c as { name: string }).name)).toEqual(['Alice']);
  });

  it('an already-known contact is updated: PUSH_ADVERT, new timestamp / name / path (fw: :129-139, 189-200)', async () => {
    const { world, radio, alice, rpt, take, send, contacts } = setup();
    radio.knows(alice);
    const before = radio.state.contacts[0]?.lastAdvertTimestamp ?? 0;
    expect(take()).toEqual([]); // knows() is silent
    await world.advance('10s');
    alice.name = 'Alice 2';
    radio.hears(alice, { via: [rpt] });
    expect(take()).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
    const list = await contacts();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'Alice 2', lastAdvertTimestamp: before + 10, lastmod: radio.rtc.now() });
    // advert path cache (fw: companion_radio-MyMesh.cpp:369-388) → GET_ADVERT_PATH
    await send({ type: 'GET_ADVERT_PATH', publicKey: alice.publicKey });
    expect(take()).toEqual([
      { type: 'ADVERT_PATH', recvTimestamp: radio.rtc.now(), pathLen: 1, path: rpt.publicKey.subarray(0, 1) },
    ]);
  });

  it("as: 'auto-add' on a known contact is the same update", () => {
    const { world, radio, alice, take } = setup();
    radio.knows(alice);
    radio.hears(alice, { as: 'auto-add', timestamp: '1s' });
    expect(take()).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
    expect(world.warnings).toEqual([]);
  });
});

describe("MockRadio.hears: manual add / as: 'new-advert'", () => {
  it("as: 'new-advert' pushes PUSH_NEW_ADVERT with the would-be record and stores nothing (fw: :158-163)", async () => {
    const { radio, alice, take, contacts } = setup();
    radio.hears(alice, { as: 'new-advert' });
    expect(take()).toEqual([
      {
        type: 'NEW_ADVERT',
        publicKey: alice.publicKey,
        advType: ADV_TYPE.CHAT,
        flags: 0,
        outPathLen: 0xff,
        outPath: new Uint8Array(0),
        name: 'Alice',
        lastAdvertTimestamp: alice.rtc.now(),
        lat: 1.5,
        lon: -2.25,
        lastmod: radio.rtc.now(),
      },
    ]);
    expect(await contacts()).toEqual([]);
    expect(radio.state.contacts).toHaveLength(0);
  });

  it('default follows the prefs: manual-add mode → NEW_ADVERT', async () => {
    const { radio, alice, send, take, contacts } = setup();
    await send(MANUAL_ADD);
    take();
    radio.hears(alice);
    expect(take().map((f) => f.type)).toEqual(['NEW_ADVERT']);
    expect(await contacts()).toEqual([]);
  });

  it('pre-1.12 shape: no GET/SET_AUTOADD_CONFIG + manual add → ERR UNSUPPORTED_CMD and nothing stored', async () => {
    const profile = withoutCommands('fw-1.18', ['GET_AUTOADD_CONFIG', 'SET_AUTOADD_CONFIG']);
    const { world, radio, alice, rpt, send, take, contacts } = setup({ prefs: { manualAddContacts: 1 } }, profile);
    await send({ type: 'GET_AUTOADD_CONFIG' });
    await send({ type: 'SET_AUTOADD_CONFIG', config: AUTO_ADD.REPEATER });
    expect(take()).toEqual([
      { type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD },
      { type: 'ERR', errCode: ERR_CODE.UNSUPPORTED_CMD },
    ]);
    radio.hears(rpt);
    radio.hears(alice);
    expect(take().map((f) => f.type)).toEqual(['NEW_ADVERT', 'NEW_ADVERT']);
    expect(await contacts()).toEqual([]);
    expect(world.warnings).toEqual([]);
  });

  it('default follows the per-type auto-add bits in manual mode (fw: companion_radio-MyMesh.cpp:308-332)', async () => {
    const { radio, alice, rpt, send, take, contacts } = setup();
    await send(MANUAL_ADD);
    await send({ type: 'SET_AUTOADD_CONFIG', config: AUTO_ADD.REPEATER });
    take();
    radio.hears(rpt);
    radio.hears(alice);
    expect(take()).toEqual([
      { type: 'ADVERT', publicKey: rpt.publicKey },
      expect.objectContaining({ type: 'NEW_ADVERT', publicKey: alice.publicKey }),
    ]);
    expect(await contacts()).toEqual([
      expect.objectContaining({ publicKey: rpt.publicKey, advType: ADV_TYPE.REPEATER, name: 'Rpt' }),
    ]);
  });

  it("as: 'new-advert' throws for a stored contact (firmware always updates it)", () => {
    const { radio, alice, take } = setup();
    radio.knows(alice);
    expect(() => radio.hears(alice, { as: 'new-advert', timestamp: '1s' })).toThrow(/already a contact/);
    expect(take()).toEqual([]);
  });
});

describe('MockRadio.hears: hop limit and full table', () => {
  it('auto-add max hops: an advert over the limit is NEW_ADVERT, not stored (fw: :165-172)', async () => {
    const { radio, alice, bob, rpt, carol, send, take, contacts } = setup();
    await send({ type: 'SET_AUTOADD_CONFIG', config: 0, maxHops: 2 });
    take();
    radio.hears(alice, { as: 'auto-add', via: [rpt, carol] }); // 2 hops ≥ 2
    radio.hears(bob, { via: [rpt] }); // 1 hop
    expect(take()).toEqual([
      expect.objectContaining({ type: 'NEW_ADVERT', publicKey: alice.publicKey }),
      { type: 'ADVERT', publicKey: bob.publicKey },
    ]);
    expect((await contacts()).map((c) => (c as { name: string }).name)).toEqual(['Bob']);
    await send({ type: 'GET_ADVERT_PATH', publicKey: alice.publicKey });
    expect(take()).toEqual([
      {
        type: 'ADVERT_PATH',
        recvTimestamp: radio.rtc.now(),
        pathLen: 2,
        path: concatBytes(rpt.publicKey.subarray(0, 1), carol.publicKey.subarray(0, 1)),
      },
    ]);
  });

  it('table full without overwrite: NEW_ADVERT then PUSH_CONTACTS_FULL, not stored (fw: :174-182, companion_radio-MyMesh.cpp:351-356)', async () => {
    const { radio, alice, bob, carol, take, contacts } = setup({ limits: { maxContacts: 2 } });
    radio.knows(alice, bob);
    radio.hears(carol, { as: 'auto-add' });
    expect(take()).toEqual([
      expect.objectContaining({ type: 'NEW_ADVERT', publicKey: carol.publicKey }),
      { type: 'CONTACTS_FULL' },
    ]);
    expect((await contacts()).map((c) => (c as { name: string }).name)).toEqual(['Alice', 'Bob']);
  });

  it('table full with overwrite-oldest: the oldest non-favourite is evicted (fw: helpers-BaseChatMesh.cpp:89-101, companion_radio-MyMesh.cpp:342-349)', async () => {
    const { world, radio, alice, bob, carol, send, take, contacts } = setup({ limits: { maxContacts: 2 } });
    radio.knows(alice);
    await world.advance('5s');
    radio.knows(bob);
    await send({ type: 'SET_AUTOADD_CONFIG', config: AUTO_ADD.OVERWRITE_OLDEST });
    take();
    radio.hears(carol);
    // allocateContactSlot (onContactOverwrite) runs before onDiscoveredContact (fw: helpers-BaseChatMesh.cpp:174, 200)
    expect(take()).toEqual([
      { type: 'CONTACT_DELETED', publicKey: alice.publicKey },
      { type: 'ADVERT', publicKey: carol.publicKey },
    ]);
    expect((await contacts()).map((c) => (c as { name: string }).name)).toEqual(['Carol', 'Bob']);
  });

  it('overwrite-oldest skips favourites: all favourites → CONTACTS_FULL', async () => {
    const { radio, alice, bob, carol, send, take, contacts } = setup({ limits: { maxContacts: 2 } });
    radio.knows(alice, bob);
    for (const c of radio.state.contacts) c.flags |= 0x01;
    await send({ type: 'SET_AUTOADD_CONFIG', config: AUTO_ADD.OVERWRITE_OLDEST });
    take();
    radio.hears(carol);
    expect(take().map((f) => f.type)).toEqual(['NEW_ADVERT', 'CONTACTS_FULL']);
    expect(await contacts()).toHaveLength(2);
  });
});

describe('MockRadio.hears: ignored adverts and errors', () => {
  it('a replay right after knows() throws and pushes nothing past LOG_RX_DATA; a later timestamp works', () => {
    const { radio, alice, take } = setup();
    radio.knows(alice);
    expect(() => radio.hears(alice)).toThrow(/replay/);
    expect(take()).toEqual([]);
    radio.hears(alice, { timestamp: '1s' });
    expect(take()).toEqual([{ type: 'ADVERT', publicKey: alice.publicKey }]);
  });

  it('the identical packet twice is dropped by the duplicate table and throws', () => {
    const { radio, alice } = setup();
    radio.hears(alice, { as: 'new-advert' });
    expect(() => radio.hears(alice, { as: 'new-advert' })).toThrow(/duplicate/);
  });

  it('unknown node, itself, unknown relay, offline radio', () => {
    const { radio, alice } = setup();
    expect(() => radio.hears('ghost')).toThrow(/unknown node ghost/);
    expect(() => radio.hears(radio)).toThrow(/itself/);
    expect(() => radio.hears(alice, { via: ['ghost'] })).toThrow(/unknown relay ghost/);
    expect(() => radio.hears(alice, { via: [radio] })).toThrow(/relay/);
    radio.offline();
    expect(() => radio.hears(alice)).toThrow(/offline/);
  });

  it('without a client the contact is still stored, silently', () => {
    const { radio, alice, conn } = setup();
    conn.close();
    radio.hears(alice);
    expect(radio.state.contacts.map((c) => c.name)).toEqual(['Alice']);
    expect(conn.frames).toEqual([]);
  });

  it('an overridden advert receiver is used and gets the as-override', () => {
    const { radio, alice } = setup();
    const seen: unknown[] = [];
    radio.receivers = { ...radio.receivers, advert: (_ctx, _inb, _adv, opts) => void seen.push(opts) };
    radio.hears(alice, { as: 'new-advert' });
    radio.hears(alice, { timestamp: '1s' });
    expect(seen).toEqual([{ autoAdd: false }, {}]);
  });
});

describe('MockRadio.hears: profiles', () => {
  // allocateContactSlot / populateContactFromAdvert / onAdvertRecv are identical at companion-v1.17.1 (upstream
  // src/helpers/BaseChatMesh.cpp:70-199 = fw: helpers-BaseChatMesh.cpp:72-201), and MyMesh's auto-add / overwrite /
  // onContactsFull / onDiscoveredContact differ only in UI and listener calls (upstream
  // examples/companion_radio/MyMesh.cpp:299-390 vs fw: companion_radio-MyMesh.cpp:304-393).
  it.each([FW_1_17_PROFILE, FW_1_18_PROFILE])('$id: same frames for every variant', async (profile) => {
    const { world, radio, alice, bob, carol, send, take } = setup({ limits: { maxContacts: 1 } }, profile);
    radio.hears(alice); // added
    radio.hears(bob, { as: 'new-advert' }); // not stored
    radio.hears(carol); // full
    await world.advance('2s');
    radio.hears(alice); // updated
    await send({ type: 'SET_AUTOADD_CONFIG', config: AUTO_ADD.OVERWRITE_OLDEST });
    radio.hears(carol, { timestamp: '5s' }); // overwrite
    expect(take().map((f) => f.type)).toEqual([
      'ADVERT',
      'NEW_ADVERT',
      'NEW_ADVERT',
      'CONTACTS_FULL',
      'ADVERT',
      'OK',
      'CONTACT_DELETED',
      'ADVERT',
    ]);
    expect(radio.state.contacts.map((c) => c.name)).toEqual(['Carol']);
  });
});

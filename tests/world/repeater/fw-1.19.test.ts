/**
 * The fw-1.19 repeater switches (`RepeaterProfile`, src/profiles/types.ts), each under fw-1.19 and fw-1.18 (fw-1.17
 * behaves like fw-1.18 for all of them; one representative case runs on it too).
 *
 * Cites: `fw-1.19: <file>:<line>` = docs/firmware/v1.19.0, `fw: <file>:<line>` = the v1.18.0 copy.
 */
import { describe, expect, it } from 'vitest';
import { PAYLOAD_TYPE, PERM_ACL, REQ_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../../src/crypto/hash.js';
import { createIdentity } from '../../../src/crypto/identity.js';
import { createDatagram } from '../../../src/mesh/builders.js';
import { composeRequest } from '../../../src/mesh/index.js';
import type { Packet } from '../../../src/packet/packet.js';
import { decodeAdvert } from '../../../src/packet/payloads/advert.js';
import { decodeAdvertData } from '../../../src/packet/payloads/advertData.js';
import { createPrng } from '../../../src/util/prng.js';
import { decodeLpp, LPP } from '../../../src/world/lpp.js';
import { isFloodHopLimitExceeded } from '../../../src/world/nodes/repeater.js';
import { ClientAcl, DEFAULT_MAX_CLIENTS } from '../../../src/world/repeater/acl.js';
import { REGION_DENY_FLOOD } from '../../../src/world/repeater/regions.js';
import { collectRepeaterStats, decodeRepeaterStats, encodeRepeaterStats } from '../../../src/world/repeater/requests.js';
import { emptySubscription, SENSOR_READ_INTERVAL_SECS, telemHasChanged } from '../../../src/world/repeater/telemetry.js';
import { CLI_REPLY_MAX_BYTES_FW119, ERR_EVENT_DIAG1 } from '../../../src/world/repeater/text.js';
import type { RepeaterOptions } from '../../../src/world/types.js';
import { body, type RepeaterTestProfile, readU32, setupRepeater, TestClient, u32le } from './helpers.js';

const FW119 = 'fw-1.19' as const;
const FW118 = 'fw-1.18' as const;

/** Login replies the client can open (RESPONSE or PATH-carried), as `permissions` bytes. */
function loginPerms(c: TestClient): number[] {
  return c.opened().flatMap((o) => (o.kind === 'txt' ? [] : [o.data[7] as number]));
}

async function loginAs(profile: RepeaterTestProfile, password: string, opts: RepeaterOptions = {}) {
  const h = setupRepeater({ roPassword: 'ro-secret', ...opts }, profile);
  const c = new TestClient(h);
  c.login(password);
  await h.advance(1000);
  return { h, c };
}

describe('readOnlyPassword: `ro.password` logins (fw-1.19: simple_repeater-MyMesh.cpp:113-149)', () => {
  it('fw-1.19: the ro password logs in READ_ONLY (fw-1.19: :117-118)', async () => {
    const { h, c } = await loginAs(FW119, 'ro-secret');
    expect(loginPerms(c)).toEqual([PERM_ACL.READ_ONLY]);
    expect(h.rpt.clients[0]?.sharedLogin).toBe(true); // fw-1.19: :128-141 shared_pw
  });

  it('fw-1.19: admin password first, then ro, then guest (fw-1.19: :115-120)', async () => {
    const { c } = await loginAs(FW119, 'same', { password: 'same' });
    expect(loginPerms(c)).toEqual([PERM_ACL.ADMIN]);
    const g = await loginAs(FW119, 'same', { roPassword: 'same', guestPassword: 'same' });
    expect(loginPerms(g.c)).toEqual([PERM_ACL.READ_ONLY]);
  });

  it('fw-1.19: a blank ro.password is disabled (`_prefs.ro_password[0] &&`, fw-1.19: :117)', async () => {
    const h = setupRepeater({ roPassword: '', guestPassword: 'g' }, FW119);
    const c = new TestClient(h);
    c.login('');
    await h.advance(1000);
    expect(loginPerms(c)).toEqual([]); // "" is neither admin, ro (blank) nor guest → no reply
  });

  it('fw-1.18: no ro password — the same text fails (fw: simple_repeater-MyMesh.cpp:101-111)', async () => {
    for (const p of [FW118, 'fw-1.17'] as const) {
      const { c } = await loginAs(p, 'ro-secret');
      expect(loginPerms(c)).toEqual([]);
    }
  });

  it('set/get ro.password; set password / guest.password must differ (fw-1.19: helpers-CommonCLI.cpp)', () => {
    const h = setupRepeater({ password: 'adm', guestPassword: 'gst' }, FW119);
    expect(h.rpt.cli('set ro.password ro1')).toBe('OK');
    expect(h.rpt.cli('get ro.password')).toBe('> ro1');
    expect(h.rpt.cli('set ro.password adm')).toMatch(/^Error/);
    expect(h.rpt.cli('set guest.password ro1')).toMatch(/^Error/);
    expect(h.rpt.cli('password gst')).toMatch(/^Error/);
  });
});

describe('ClientACL shared logins (fw-1.19: helpers-ClientACL.cpp:64, :97-153)', () => {
  const secret = () => new Uint8Array(32);
  const key = (n: number) => createIdentity(createPrng(100 + n)).publicKey;

  it('fw-1.19: shared logins are evicted first and never persisted; a shared login never evicts a saved entry', () => {
    const acl = new ClientAcl(2, secret);
    const saved = acl.putClient(key(1), PERM_ACL.READ_WRITE);
    saved.lastActivity = 1; // older than the shared one
    const shared = acl.putClient(key(2), PERM_ACL.READ_ONLY, true);
    shared.lastActivity = 5;
    expect(acl.persisted()).toEqual([saved]); // fw-1.19: :64
    // a new saved-kind entry evicts the unsaved one even though the saved one is older (fw-1.19: :104-107, :118)
    const c3 = acl.putClient(key(3), 0);
    expect(acl.clients).toEqual([saved, c3]);
    // c3 has permissions 0 → unsaved; a shared login takes its slot
    const c4 = acl.tryPutClient(key(4), 0, true);
    expect(acl.clients).toEqual([saved, c4]);
    // now: saved + shared; a further shared login evicts the shared one, never the saved one
    const c5 = acl.tryPutClient(key(5), 0, true);
    expect(acl.clients).toEqual([saved, c5]);
  });

  it('fw-1.19: a shared login into a table of saved entries is refused (fw-1.19: :118-119)', () => {
    const acl = new ClientAcl(1, secret);
    acl.putClient(key(1), PERM_ACL.READ_WRITE);
    expect(acl.tryPutClient(key(2), 0, true)).toBeUndefined();
    expect(acl.tryPutClient(key(2), 0, false)).toBeDefined(); // a non-shared put still evicts the non-admin
  });

  it('fw-1.18: one eviction order, shared flag ignored, every permissions != 0 entry persists', () => {
    const acl = new ClientAcl(2, secret, { sharedLogins: false, keepAdmins: false });
    const a = acl.putClient(key(1), PERM_ACL.READ_WRITE);
    a.lastActivity = 1;
    const b = acl.putClient(key(2), PERM_ACL.READ_ONLY, true);
    b.lastActivity = 5;
    expect(b.sharedLogin).toBe(false);
    expect(acl.persisted()).toEqual([a, b]);
    const c = acl.putClient(key(3), 0); // least active non-admin (fw: helpers-ClientACL.cpp:102-105)
    expect(acl.clients).toEqual([c, b]);
  });

  it('fw-1.19: a ro login is not saved across a reboot; an admin login is', async () => {
    const h = setupRepeater({ roPassword: 'ro' }, FW119);
    const ro = new TestClient(h, 11);
    const adm = new TestClient(h, 12);
    ro.login('ro');
    adm.login('password');
    await h.advance(1000);
    expect(h.rpt.clients).toHaveLength(2);
    h.rpt.reboot({ delay: 0 });
    await h.advance(0);
    expect(h.rpt.clients.map((x) => x.permissions)).toEqual([PERM_ACL.ADMIN]);
  });

  it('fw-1.19: a shared-password login does not change a saved entry (fw-1.19: simple_repeater-MyMesh.cpp:138-142)', async () => {
    const h = setupRepeater({ roPassword: 'ro' }, FW119);
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'admin');
    c.login('ro');
    await h.advance(1000);
    expect(loginPerms(c)).toEqual([PERM_ACL.ADMIN]); // logged in, still admin
    expect(h.rpt.clients[0]?.sharedLogin).toBe(false);
  });

  it('fw-1.18: a guest-password login downgrades a saved entry (fw: simple_repeater-MyMesh.cpp:122-123)', async () => {
    const h = setupRepeater({ guestPassword: 'g' }, FW118);
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'read-write');
    c.login('g');
    await h.advance(1000);
    expect(loginPerms(c)).toEqual([PERM_ACL.GUEST]);
  });

  it('fw-1.19: lastActivity is set by a blank-password ACL login too (fw-1.19: :149); fw-1.18 is not (fw: :92-99)', async () => {
    for (const [p, expected] of [
      [FW119, true],
      [FW118, false],
    ] as const) {
      const h = setupRepeater({}, p);
      const c = new TestClient(h);
      h.rpt.grant(c.publicKey, 'read-write');
      await h.advance(5000);
      const before = h.rpt.clients[0]?.lastActivity;
      c.login('');
      await h.advance(1000);
      expect(loginPerms(c)).toEqual([PERM_ACL.READ_WRITE]);
      expect(h.rpt.clients[0]?.lastActivity !== before).toBe(expected);
    }
  });
});

describe('aclKeepsAdmins: a full table of admins (fw-1.19: helpers-ClientACL.cpp:99, :118-119)', () => {
  const key = (n: number) => createIdentity(createPrng(200 + n)).publicKey;
  const fullOfAdmins = (p: RepeaterTestProfile) => {
    const h = setupRepeater({}, p);
    for (let i = 0; i < DEFAULT_MAX_CLIENTS; i++) h.rpt.grant(key(i), 'admin');
    return h;
  };

  it('fw-1.19: a new login gets no reply and setperm fails; the admins stay', async () => {
    const h = fullOfAdmins(FW119);
    const c = new TestClient(h);
    c.login('password');
    await h.advance(1000);
    expect(loginPerms(c)).toEqual([]); // fw-1.19: simple_repeater-MyMesh.cpp:130
    const hex = Buffer.from(key(99)).toString('hex');
    expect(h.rpt.cli(`setperm ${hex} 3`)).toBe('Err - invalid params'); // fw-1.19: helpers-ClientACL.cpp:146
    expect(h.rpt.clients).toHaveLength(DEFAULT_MAX_CLIENTS);
    expect(h.rpt.clients.every((x) => x.permissions === PERM_ACL.ADMIN)).toBe(true);
  });

  it('fw-1.18: the last slot is overwritten (fw: helpers-ClientACL.cpp:99, :112)', async () => {
    const h = fullOfAdmins(FW118);
    const c = new TestClient(h);
    c.login('password');
    await h.advance(1000);
    expect(loginPerms(c)).toEqual([PERM_ACL.ADMIN]);
    expect(h.rpt.clients[DEFAULT_MAX_CLIENTS - 1]?.publicKey).toEqual(c.publicKey);
  });
});

describe('separateReqTimestamp (fw-1.19: simple_repeater-MyMesh.cpp:804, :808)', () => {
  it('fw-1.19: a REQ is checked against last_req_timestamp, not the CLI timestamp', async () => {
    for (const [p, replies] of [
      [FW119, 1],
      [FW118, 0],
    ] as const) {
      const h = setupRepeater({}, p);
      const c = new TestClient(h);
      h.rpt.grant(c.publicKey, 'admin');
      c.text('ver', TXT_TYPE.CLI_DATA, {}, 5000);
      await h.advance(2000);
      h.sent.length = 0;
      c.request([REQ_TYPE.GET_STATUS], {}, 100); // older than the CLI line
      await h.advance(1000);
      expect(c.opened().filter((o) => o.kind !== 'txt')).toHaveLength(replies);
    }
  });
});

describe('statusDupsSaturate (fw-1.19: simple_repeater-MyMesh.cpp:313-314)', () => {
  it('fw-1.19 clamps the dup counters at 0xFFFF; fw-1.18 wraps the u16 (fw: :232-233)', () => {
    for (const [p, expected] of [
      [FW119, 0xffff],
      [FW118, 70000 & 0xffff],
    ] as const) {
      const h = setupRepeater({}, p);
      const ctx = h.rpt.context;
      const s = collectRepeaterStats({ ...ctx, stats: { ...ctx.stats, directDups: 70000, floodDups: 70000 } });
      const wire = decodeRepeaterStats(encodeRepeaterStats(s)); // the u16 fields on the wire
      expect([wire.nDirectDups, wire.nFloodDups]).toEqual([expected, expected]);
    }
  });

  it('seedStats (issue #58): seeded dups + a live duplicate reach the client saturated (fw-1.19) or wrapped (fw-1.18)', async () => {
    for (const [p, expected] of [
      [FW119, [0xffff, 0xffff]],
      [FW118, [70_001 & 0xffff, 0]], // 65_535 + 1 flood dup wraps the u16
    ] as const) {
      const h = setupRepeater({}, p);
      const c = new TestClient(h);
      h.rpt.grant(c.publicKey, 'admin');
      expect(h.rpt.seedStats({ directDups: 70_000, floodDups: 65_535 })).toBe(h.rpt);
      const tag = c.request([REQ_TYPE.KEEP_ALIVE, 0, 0, 0, 0]); // no reply (fw: :376)
      c.request([REQ_TYPE.KEEP_ALIVE, 0, 0, 0, 0], {}, tag); // same bytes → a live direct dup on top of the seed
      expect(h.rpt.meshStats.directDups).toBe(70_001);
      const fl = c.request([REQ_TYPE.KEEP_ALIVE, 1, 0, 0, 0], { route: 'flood' });
      c.request([REQ_TYPE.KEEP_ALIVE, 1, 0, 0, 0], { route: 'flood' }, fl); // a live flood dup
      expect(h.rpt.meshStats.floodDups).toBe(65_536);
      c.request([REQ_TYPE.GET_STATUS]);
      await h.advance(1000);
      const s = decodeRepeaterStats(body(c.reply()));
      expect([s.nDirectDups, s.nFloodDups]).toEqual(expected);
    }
  });
});

describe('seedStats uint32 rollover (SimpleMeshTables `_direct_dups` is uint32_t)', () => {
  it('fw-1.19: a counter seeded at 0xFFFFFFFF plus one live dup wraps to 0 before the 0xFFFF clamp', async () => {
    const h = setupRepeater({ stats: { directDups: 0xffffffff, rawRecv: 0xffffffff } }, FW119);
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'admin');
    expect(h.rpt.seedStats({ rawRecv: 2 }).meshStats.rawRecv).toBe(1); // the seed sum wraps too
    const tag = c.request([REQ_TYPE.KEEP_ALIVE, 0, 0, 0, 0]);
    c.request([REQ_TYPE.KEEP_ALIVE, 0, 0, 0, 0], {}, tag);
    c.request([REQ_TYPE.GET_STATUS]);
    await h.advance(1000);
    expect(decodeRepeaterStats(body(c.reply()))).toMatchObject({ nDirectDups: 0, nPacketsRecv: 4 });
  });
});

/** An admin client whose `ping` override counts runs. */
function admin(profile: RepeaterTestProfile) {
  const h = setupRepeater({}, profile);
  const c = new TestClient(h);
  h.rpt.grant(c.publicKey, 'admin');
  const runs: string[] = [];
  h.rpt.onCli('ping', () => {
    runs.push('ping');
    return 'pong';
  });
  return { h, c, runs };
}

/** A TXT_MSG CLI_DATA to the repeater with raw text bytes. */
function rawText(c: TestClient, text: Uint8Array, ts = c.nextTs()): void {
  const plain = Uint8Array.from([...u32le(ts), TXT_TYPE.CLI_DATA << 2, ...text]);
  c.deliver(createDatagram(PAYLOAD_TYPE.TXT_MSG, c.identity, c.h.rpt.publicKey, c.secret, plain));
}

async function errEvents(c: TestClient): Promise<number> {
  c.h.sent.length = 0;
  c.request([REQ_TYPE.GET_STATUS]);
  await c.h.advance(1000);
  return decodeRepeaterStats(body(c.reply())).errEvents;
}

describe('textPayloadValidation (fw-1.19: simple_repeater-MyMesh.cpp:837-839)', () => {
  const bad = Uint8Array.from([0x70, 0x69, 0x6e, 0x67, 0xff]); // "ping" + a byte that is never UTF-8

  it('fw-1.19: invalid UTF-8 is dropped and the next GET_STATUS carries ERR_EVENT_DIAG1 (1 << 8)', async () => {
    const { h, c, runs } = admin(FW119);
    rawText(c, bad);
    await h.advance(2000);
    expect(h.sent).toEqual([]);
    expect(runs).toEqual([]);
    expect(ERR_EVENT_DIAG1).toBe(0x100); // fw-1.19: Dispatcher.h:113
    expect(await errEvents(c)).toBe(ERR_EVENT_DIAG1);
  });

  it('fw-1.19: text + zero padding is accepted (fw-1.19: helpers-UTF8Helpers.h:56-100)', async () => {
    const { h, c, runs } = admin(FW119);
    rawText(c, Uint8Array.from([0x70, 0x69, 0x6e, 0x67, 0, 0, 0]));
    await h.advance(2000);
    expect(runs).toEqual(['ping']);
  });

  it('fw-1.18: no check — the C string up to the bad byte runs (fw: simple_repeater-MyMesh.cpp:702-715)', async () => {
    const { h, c, runs } = admin(FW118);
    rawText(c, Uint8Array.from([...bad.subarray(0, 4), 0, 0xff]));
    await h.advance(2000);
    expect(runs).toEqual(['ping']);
    expect(await errEvents(c)).toBe(0);
  });
});

describe('replyEchoGuard (fw-1.19: simple_repeater-MyMesh.cpp:840-841, :884)', () => {
  /** Re-deliver the repeater's own CLI reply plaintext as a command, as a looping relay would make it look. */
  async function echo(profile: RepeaterTestProfile): Promise<string[]> {
    const { h, c, runs } = admin(profile);
    h.rpt.onCli('pong', () => {
      runs.push('pong');
      return 'ping-back';
    });
    c.text('ping', TXT_TYPE.CLI_DATA, {}, 1000); // older than the RTC: the reply's timestamp is newer
    await h.advance(2000);
    const reply = c.opened().find((o) => o.kind === 'txt');
    if (reply?.kind !== 'txt') throw new Error('no reply');
    expect(reply.message.text).toBe('pong');
    rawText(c, new TextEncoder().encode('pong'), reply.message.timestamp);
    await h.advance(2000);
    return runs;
  }

  it('fw-1.19: our own reply coming back is dropped', async () => {
    expect(await echo(FW119)).toEqual(['ping']);
  });

  it('fw-1.18: it runs as a command', async () => {
    expect(await echo(FW118)).toEqual(['ping', 'pong']);
  });

  it('the guard is RAM only: a reboot forgets it', async () => {
    const { h } = admin(FW119);
    h.rpt.state.replyEcho.note(Uint8Array.of(1, 2, 3));
    expect(h.rpt.state.replyEcho.matches(Uint8Array.of(1, 2, 3))).toBe(true);
    h.rpt.reboot({ delay: 0 });
    await h.advance(0);
    expect(h.rpt.state.replyEcho.matches(Uint8Array.of(1, 2, 3))).toBe(false);
  });
});

describe('cliReplyMaxBytes (fw-1.19: simple_repeater-MyMesh.cpp:865-866 temp[169]; fw: :733-735 temp[166])', () => {
  async function reply(profile: RepeaterTestProfile, n: number) {
    const { h, c } = admin(profile);
    h.rpt.onCli('long', () => 'x'.repeat(n));
    c.text('long');
    await h.advance(2000);
    const r = c.opened().find((o) => o.kind === 'txt');
    return { len: r?.kind === 'txt' ? r.message.text.length : undefined, warnings: h.world.warnings.map((w) => w.message) };
  }

  it('fw-1.18: a long reply is cut to 160 bytes and sent', async () => {
    expect(await reply(FW118, 200)).toEqual({ len: 160, warnings: ['CLI reply longer than 160 bytes truncated'] });
  });

  it('fw-1.19: the buffer holds 163 bytes, but only 162 fit a datagram (fw-1.19: Mesh.cpp:490: 5 + 163 + 2 + 15 > 184)', async () => {
    expect(CLI_REPLY_MAX_BYTES_FW119).toBe(163);
    expect(await reply(FW119, 162)).toEqual({ len: 162, warnings: [] });
    expect(await reply(FW119, 163)).toEqual({ len: undefined, warnings: [] }); // createDatagram → NULL, nothing sent
    expect(await reply(FW119, 200)).toEqual({ len: undefined, warnings: ['CLI reply longer than 163 bytes truncated'] });
  });
});

/** SUBSCRIBE body: type, push_tag u32, timeout u16, reserved, min_deltas_len, min_deltas (fw-1.19: :464-469). */
function subscribeReq(tag: number, timeoutSecs: number, minDeltas: number[]): number[] {
  return [REQ_TYPE.SUBSCRIBE, ...u32le(tag), timeoutSecs & 0xff, timeoutSecs >> 8, 0, minDeltas.length, ...minDeltas];
}

/** Watch channel 1 voltage with a 0.10 V min delta (LPP voltage: u16 BE, ×100). */
const VOLTAGE_DELTA = [1, LPP.VOLTAGE, 0, 10];

async function subscriber(
  profile: RepeaterTestProfile,
  opts: RepeaterOptions = {},
  role: 'read-only' | 'guest' = 'read-only',
) {
  const h = setupRepeater({ regions: ['sea'], defaultRegion: 'sea', battMv: 4000, ...opts }, profile);
  const c = new TestClient(h);
  if (role === 'guest') {
    c.login('');
    await h.advance(1000);
  } else {
    h.rpt.grant(c.publicKey, role);
  }
  h.sent.length = 0;
  return { h, c };
}

describe('subscribeRequests: REQ_TYPE_SUBSCRIBE / UNSUBSCRIBE (fw-1.19: simple_repeater-MyMesh.cpp:461-503)', () => {
  it('fw-1.19: reply = timeout u16, 0 u16, scope name; timeout clamped to 3600 (fw-1.19: :476-487)', async () => {
    const { h, c } = await subscriber(FW119);
    const at = h.rpt.rtc.now();
    c.request(subscribeReq(0xabcd1234, 7200, VOLTAGE_DELTA));
    await h.advance(1000);
    // reply_len = 8 + strlen(name) (fw-1.19: :487); the cipher pads the rest with zeros
    expect(Array.from(body(c.reply(), 7))).toEqual([0x10, 0x0e, 0, 0, ...new TextEncoder().encode('sea')]);
    const sub = h.rpt.clients[0]?.sensor;
    expect(sub?.pushTag).toBe(0xabcd1234);
    expect(sub?.expiryTimestamp).toBe(at + 3600); // fw-1.19: :480 RTC at the request + clamped timeout
  });

  it('fw-1.19: a request scoped to a region uses that region over the default (fw-1.19: :470-472)', async () => {
    const { h, c } = await subscriber(FW119, { regions: ['sea', 'hill'] });
    const p = composeRequest({
      self: c.identity,
      recipientPublicKey: h.rpt.publicKey,
      tag: c.nextTs(),
      data: Uint8Array.from(subscribeReq(1, 60, VOLTAGE_DELTA)),
    });
    if (!p) throw new Error('no packet');
    const code = calcTransportCode(hashtagKey('#hill'), p.payloadType, p.payload);
    c.deliver(p, { route: 'flood', transportCodes: [code, 0] });
    await h.advance(1000);
    expect(new TextDecoder().decode(body(c.reply(), 8).subarray(4))).toBe('hill');
    expect(h.rpt.clients[0]?.sensor?.scopeRegionId).toBe(h.rpt.state.regions.findByName('hill')?.id);
  });

  it('fw-1.19: no region and no default region → 4 zero bytes (fw-1.19: :488-490)', async () => {
    const { h, c } = await subscriber(FW119, { regions: [], defaultRegion: undefined });
    c.request(subscribeReq(1, 60, VOLTAGE_DELTA));
    await h.advance(1000);
    expect(Array.from(body(c.reply(), 4))).toEqual([0, 0, 0, 0]); // reply_len 8 (fw-1.19: :489-490)
  });

  it('fw-1.19: min_deltas_len outside 3..14 → 4 zero bytes', async () => {
    const { h, c } = await subscriber(FW119);
    c.request(subscribeReq(1, 60, [1, LPP.VOLTAGE]));
    await h.advance(1000);
    expect(Array.from(body(c.reply(), 4))).toEqual([0, 0, 0, 0]); // reply_len 8 (fw-1.19: :489-490)
  });

  it('fw-1.19: guests get no reply (role < READ_ONLY, fw-1.19: :464)', async () => {
    const { h, c } = await subscriber(FW119, {}, 'guest');
    c.request(subscribeReq(1, 60, VOLTAGE_DELTA));
    await h.advance(1000);
    expect(c.opened()).toEqual([]);
  });

  it('fw-1.19: UNSUBSCRIBE replies 8 zero bytes + 2 random bytes and stops the pushes (fw-1.19: :494-503)', async () => {
    const { h, c } = await subscriber(FW119);
    c.request(subscribeReq(7, 600, VOLTAGE_DELTA));
    await h.advance(1000);
    h.sent.length = 0;
    c.request([REQ_TYPE.UNSUBSCRIBE]);
    await h.advance(1000);
    const b = body(c.reply(), 10); // 12 + 2 (fw-1.19: :502)
    expect(Array.from(b.subarray(0, 8))).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(h.rpt.clients[0]?.sensor?.expiryTimestamp).toBe(0);
    h.sent.length = 0;
    await h.advance(5 * 60_000);
    expect(h.sent).toEqual([]);
  });

  it('fw-1.18: unknown request types — no reply (fw: simple_repeater-MyMesh.cpp:211-377)', async () => {
    const { h, c } = await subscriber(FW118);
    c.request(subscribeReq(1, 60, VOLTAGE_DELTA));
    c.request([REQ_TYPE.UNSUBSCRIBE]);
    await h.advance(1000);
    expect(c.opened()).toEqual([]);
  });
});

describe('subscription pushes (fw-1.19: simple_repeater-MyMesh.cpp:1458-1499)', () => {
  /** The pushes the client can open: [push_tag, timestamp, LPP]. */
  function pushes(c: TestClient) {
    return c
      .opened()
      .flatMap((o) => (o.kind === 'response' ? [{ entry: o.entry, tag: readU32(o.data), lpp: o.data.subarray(8) }] : []));
  }

  it('fw-1.19: a push on the 60 s grid when a watched value moved by more than its delta; scoped flood without a path', async () => {
    const { h, c } = await subscriber(FW119);
    c.request(subscribeReq(0x55, 600, VOLTAGE_DELTA));
    await h.advance(1000);
    h.sent.length = 0;
    await h.advance(SENSOR_READ_INTERVAL_SECS * 1000);
    const first = pushes(c);
    expect(first).toHaveLength(1); // prev_telem starts at 0 → the first read differs (fw-1.19: :268)
    expect(first[0]?.tag).toBe(0x55);
    expect(decodeLpp(first[0]?.lpp ?? new Uint8Array())[0]).toMatchObject({ channel: 1, type: LPP.VOLTAGE, value: 4 });
    const e = first[0]?.entry;
    expect(e?.routeType).toBe('TRANSPORT_FLOOD'); // fw-1.19: :1490-1491 sendFloodScoped(region key)
    const p = e?.packet as Packet;
    expect(p.transportCodes).toEqual([calcTransportCode(hashtagKey('#sea'), p.payloadType, p.payload), 0]);

    h.sent.length = 0;
    h.rpt.state.battMv = 4050; // +0.05 V: not more than 0.10
    await h.advance(SENSOR_READ_INTERVAL_SECS * 1000);
    expect(pushes(c)).toEqual([]);
    h.rpt.state.battMv = 4200; // +0.20 V from the last pushed value
    await h.advance(SENSOR_READ_INTERVAL_SECS * 1000);
    expect(pushes(c)).toHaveLength(1);
  });

  it('fw-1.19: a known out-path pushes direct (fw-1.19: :1488-1489)', async () => {
    const { h, c } = await subscriber(FW119);
    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    client.outPath = Uint8Array.of(0xaa);
    client.outPathLen = 1;
    c.request(subscribeReq(9, 600, VOLTAGE_DELTA));
    await h.advance(1000);
    h.sent.length = 0;
    await h.advance(SENSOR_READ_INTERVAL_SECS * 1000);
    expect(pushes(c).map((x) => x.entry.routeType)).toEqual(['DIRECT']);
  });

  it('fw-1.19: no pushes after expiry; the timer stops (VirtualClock.runAll terminates)', async () => {
    const { h, c } = await subscriber(FW119);
    c.request(subscribeReq(9, 60, VOLTAGE_DELTA));
    await h.advance(1000);
    await h.advance(5 * 60_000);
    h.sent.length = 0;
    h.rpt.state.battMv = 3000;
    await h.advance(5 * 60_000);
    expect(pushes(c)).toEqual([]);
    await h.clock.runAll();
  });
});

describe('min_deltas is a fixed 14-byte buffer with a separate length (fw-1.19: helpers-ClientACL.h:34-36, simple_repeater-MyMesh.cpp:481-482, :498)', () => {
  it('a shorter re-subscribe overwrites only its own bytes; UNSUBSCRIBE clears just the length', async () => {
    const { h, c } = await subscriber(FW119);
    c.request(subscribeReq(1, 600, [1, LPP.VOLTAGE, 0, 10, 2, LPP.TEMPERATURE, 0, 5]));
    await h.advance(1000);
    c.request(subscribeReq(1, 600, [1, LPP.VOLTAGE, 0, 20]));
    await h.advance(1000);
    const sub = () => h.rpt.clients[0]?.sensor;
    expect(sub()?.minDeltasLen).toBe(4);
    expect(toHexBytes(sub()?.minDeltas.subarray(0, 8))).toBe(
      toHexBytes(Uint8Array.of(1, LPP.VOLTAGE, 0, 20, 2, LPP.TEMPERATURE, 0, 5)),
    );
    c.request([REQ_TYPE.UNSUBSCRIBE]);
    await h.advance(1000);
    expect(sub()?.minDeltasLen).toBe(0);
    expect(sub()?.minDeltas[3]).toBe(20); // the bytes stay (fw-1.19: :495-498)
  });
});

const toHexBytes = (b: Uint8Array | undefined) =>
  Array.from(b ?? [])
    .map((x) => x.toString(16).padStart(2, '0'))
    .join('');

describe('subscription reads run on the node RTC (fw-1.19: simple_repeater-MyMesh.cpp:1458-1459, :1476)', () => {
  const pushCount = (c: TestClient) => c.opened().filter((o) => o.kind === 'response').length;

  it('a fast RTC (skew 0.5) reaches the 60 s read after 40 s of world time, before a 72 s subscription expires', async () => {
    const { h, c } = await subscriber(FW119, { rtc: { skew: 0.5 } });
    c.request(subscribeReq(1, 72, VOLTAGE_DELTA));
    await h.advance(1000);
    h.sent.length = 0;
    await h.advance(38_000); // world 39 s → RTC +58.5 s
    expect(pushCount(c)).toBe(0);
    await h.advance(2_000); // world 41 s → RTC +61.5 s: the read is due
    expect(pushCount(c)).toBe(1);
  });

  it('a frozen RTC (skew -1) never reaches the next read: no timer is left, runAll terminates', async () => {
    const { h, c } = await subscriber(FW119, { rtc: { skew: -1 } });
    c.request(subscribeReq(1, 600, VOLTAGE_DELTA));
    await h.advance(1000);
    h.sent.length = 0;
    await h.clock.runAll({ maxTimers: 12 });
    expect(pushCount(c)).toBe(0);
    // setting the RTC re-evaluates the read: now due
    h.rpt.rtc.set(h.rpt.rtc.now() + 60);
    await h.clock.runAll({ maxTimers: 12 });
    expect(pushCount(c)).toBe(1);
  });
});

describe('telemHasChanged reads LPP values like LPPData::getFloat (uint32 accumulator; fw-1.19: helpers-sensors-LPPDataHelpers.h:125-139)', () => {
  it('a 9-byte GPS value whose last 4 bytes are zero reads 0: a fixed fix at lat 1, lon 0, alt 0 never differs from the zeroed snapshot', async () => {
    const telemetry = [{ channel: 3, type: 'GPS' as const, value: { lat: 1, lon: 0, alt: 0 } }];
    const { h, c } = await subscriber(FW119, { telemetry });
    c.request(subscribeReq(1, 600, [3, LPP.GPS, 0, 0, 0, 0, 0, 0, 0, 0, 0])); // GPS, min delta 0
    await h.advance(1000);
    h.sent.length = 0;
    await h.advance(3 * SENSOR_READ_INTERVAL_SECS * 1000);
    // fw-1.19: simple_repeater-MyMesh.cpp:264-268: getFloat(00 27 10 00 00 00 00 00 00) = 0, |0 - 0| > 0 is false
    expect(c.opened().filter((o) => o.kind === 'response')).toEqual([]);
  });
});

describe('telemHasChanged (fw-1.19: simple_repeater-MyMesh.cpp:253-290)', () => {
  it('compares with float32 |v - prev| > delta and snapshots every watched value on a change', () => {
    const sub = emptySubscription();
    sub.minDeltas.set(VOLTAGE_DELTA);
    sub.minDeltasLen = VOLTAGE_DELTA.length;
    const lpp = (v: number) => Uint8Array.of(1, LPP.VOLTAGE, (v >> 8) & 0xff, v & 0xff); // ×100
    expect(telemHasChanged(sub, lpp(400))).toBe(true);
    expect(Array.from(sub.prevTelem.subarray(0, 4))).toEqual([1, LPP.VOLTAGE, 1, 144]);
    expect(telemHasChanged(sub, lpp(410))).toBe(false); // exactly the delta: not more
    expect(telemHasChanged(sub, lpp(411))).toBe(true);
  });
});

describe('gpsPrefsCli (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319)', () => {
  const cases: [string, string][] = [
    ['gps', 'Error, gps provider not found'],
    ['gps on', 'Error, gps toggle not found'],
    ['gps off', 'Error, gps toggle not found'],
    ['gps sync', 'Error, gps provider not found'],
    ['gps fix', 'Error, gps provider not found'],
    ['gps period', '> 0 (continuous)'],
    ['gps period 5x', 'Error, invalid gps period'],
    ['gps period 5m', 'Error, gps provider not found'],
    ['gps advert', '> prefs'], // default ADVERT_LOC_PREFS (fw-1.19: simple_repeater-MyMesh.cpp:1061)
    ['gps advert share', 'OK'],
  ];

  it('fw-1.19: no LocationProvider on the mock board', () => {
    const h = setupRepeater({}, FW119);
    for (const [cmd, reply] of cases) expect([cmd, h.rpt.cli(cmd)]).toEqual([cmd, reply]);
    expect(h.rpt.cli('get advert.loc')).toBe('> share');
  });

  it('fw-1.18: the ENV_INCLUDE_GPS commands are not modelled (fw: helpers-CommonCLI.cpp:346-437)', () => {
    const h = setupRepeater({}, FW118);
    expect(h.rpt.cli('gps')).toMatch(/not implemented/);
    expect(h.rpt.cli('gps period')).toMatch(/not implemented/); // the `gps` prefix catch-all
  });
});

describe('advertLocCommands: get/set advert.loc (fw-1.19: helpers-CommonCLI.cpp:476-491, :707-719)', () => {
  it('fw-1.19', () => {
    const h = setupRepeater({}, FW119);
    expect(h.rpt.cli('get advert.loc')).toBe('> prefs');
    expect(h.rpt.cli('set advert.loc none')).toBe('OK');
    expect(h.rpt.cli('get advert.loc')).toBe('> none');
    expect(h.rpt.cli('set advert.loc bogus')).toBe('Error, invalid policy');
  });

  it('the self advert follows the policy: none → no location, prefs → the prefs lat/lon, share → the sensor manager location (0,0 on the mock board, flag set) (helpers-CommonCLI.cpp:170-181)', () => {
    const h = setupRepeater({}, FW119);
    h.rpt.cli('set lat 30');
    h.rpt.cli('set lon -97');
    const location = () => {
      const built = h.rpt.buildAdvert();
      if (!built) throw new Error('no advert');
      const appData = decodeAdvert(built.packet.payload).appData;
      return decodeAdvertData(appData).location;
    };
    expect(location()).toEqual({ latE6: 30_000_000, lonE6: -97_000_000 }); // default ADVERT_LOC_PREFS (fw-1.19: :1061)
    h.rpt.cli('set advert.loc none');
    expect(location()).toBeUndefined(); // fw: :171-173
    h.rpt.cli('set advert.loc share');
    // fw: :174-176 `_sensors->node_lat/lon`: SensorManager starts at 0,0 (helpers-SensorManager.h:17) and the mock has
    // no LocationProvider to move it; AdvertDataBuilder(…, lat, lon) always sets the flag (helpers-AdvertDataHelpers.h:27-30)
    expect(location()).toEqual({ latE6: 0, lonE6: 0 });
  });

  it('fw-1.18: unknown commands', () => {
    const h = setupRepeater({}, FW118);
    expect(h.rpt.cli('get advert.loc')).toBe('??: advert.loc'); // fw: helpers-CommonCLI.cpp get fall-through
    expect(h.rpt.cli('set advert.loc none')).toMatch(/^unknown config/);
  });
});

describe('sensorListPaging (fw-1.19: helpers-CommonCLI.cpp:327-359)', () => {
  // 10 entries of 25 bytes ("kN=" + 21 chars + "\n") after the 8-byte "10 vars\n"
  const sensorSettings = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`k${i}`, 'v'.repeat(21)]));
  const line = (i: number) => `k${i}=${'v'.repeat(21)}\n`;

  it('fw-1.19: an entry goes on the page only if it fits 160 − 16 bytes', () => {
    const h = setupRepeater({ sensorSettings }, FW119);
    expect(h.rpt.cli('sensor list')).toBe(`10 vars\n${[0, 1, 2, 3, 4].map(line).join('')}... next:5`);
  });

  it('fw-1.18: entries while fewer than 134 bytes were written (fw: helpers-CommonCLI.cpp:319-343)', () => {
    const h = setupRepeater({ sensorSettings }, FW118);
    expect(h.rpt.cli('sensor list')).toBe(`10 vars\n${[0, 1, 2, 3, 4, 5].map(line).join('')}... next:6`);
  });
});

describe('numericRadioArgs / signedTxPower (fw-1.19: helpers-CommonRadioPrefs.cpp:14-18, :88, :106, :154)', () => {
  it('fw-1.19: `set af nan` is refused; `get tx` is signed', () => {
    const h = setupRepeater({}, FW119);
    expect(h.rpt.cli('set af nan')).toBe('ERROR: af must be 0-9'); // fw-1.19: helpers-CommonRadioPrefs.cpp:88-89
    expect(h.rpt.cli('set tx -9')).toBe('OK');
    expect(h.rpt.cli('get tx')).toBe('> -9');
  });

  it('fw-1.18: `set af nan` is taken; `get tx` prints the uint8', () => {
    const h = setupRepeater({}, FW118);
    expect(h.rpt.cli('set af nan')).toBe('OK');
    expect(h.rpt.cli('set tx -9')).toBe('OK');
    expect(h.rpt.cli('get tx')).toBe('> 247');
  });
});

describe('scopeZeroUnscoped (fw-1.19: helpers-RegionMap.cpp:191, helpers-RoutingPolicy.h:15-23)', () => {
  const pkt: Packet = {
    routeType: ROUTE_TYPE.TRANSPORT_FLOOD,
    payloadType: PAYLOAD_TYPE.GRP_TXT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: Uint8Array.of(1, 2, 3),
    payload: Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8),
    transportCodes: [0, 0],
  };

  it('fw-1.19: code 0 yields the wildcard only when its flags allow flooding', () => {
    const h = setupRepeater({}, FW119);
    expect(h.rpt.regionOf(pkt)?.id).toBe(0);
    h.rpt.state.regions.wildcard.flags = REGION_DENY_FLOOD;
    expect(h.rpt.regionOf(pkt)).toBeUndefined();
  });

  it('fw-1.18: code 0 is always the wildcard (fw: helpers-RegionMap.cpp:191)', () => {
    const h = setupRepeater({}, FW118);
    h.rpt.state.regions.wildcard.flags = REGION_DENY_FLOOD;
    expect(h.rpt.regionOf(pkt)?.id).toBe(0);
  });

  it('hop limit: a code-0 TRANSPORT_FLOOD counts against flood.max.unscoped only under fw-1.19', () => {
    expect(isFloodHopLimitExceeded(pkt, 64, 3, 8, true)).toBe(true);
    expect(isFloodHopLimitExceeded(pkt, 64, 3, 8, false)).toBe(false);
    expect(isFloodHopLimitExceeded({ ...pkt, transportCodes: [5, 0] }, 64, 3, 8, true)).toBe(false);
  });
});

describe('byte-exact CLI strings: StrHelper::strncpy / snprintf cut bytes, not characters', () => {
  const enc = new TextEncoder();
  const admin = 'a'.repeat(14);
  /** The raw reply text bytes (up to the NUL) of every CLI_DATA reply the client got. */
  const replyBytes = (c: TestClient) =>
    c
      .opened()
      .flatMap((o) =>
        o.kind === 'txt' ? [o.data.subarray(5, o.data.indexOf(0, 5) < 0 ? undefined : o.data.indexOf(0, 5))] : [],
      );
  async function adminSession(profile: RepeaterTestProfile, opts: RepeaterOptions = {}) {
    const h = setupRepeater({ password: admin, ...opts }, profile);
    const c = new TestClient(h);
    c.login(admin);
    await h.advance(1000);
    h.sent.length = 0;
    return { h, c };
  }

  it('fw-1.19: `set ro.password` keeps the lead byte of a cut "é", so it differs from the 14-byte admin password (helpers-CommonCLI.cpp:502-510)', async () => {
    const { h } = await adminSession(FW119);
    expect(h.rpt.cli(`set ro.password ${admin}é`)).toBe('OK');
    // the stored password is the 15 bytes `admin + 0xC3`: a login with exactly those bytes is read-only
    const ro = new TestClient(h, 8);
    ro.anonRaw([...enc.encode(admin), 0xc3]);
    await h.advance(1000);
    expect(loginPerms(ro)).toEqual([PERM_ACL.READ_ONLY]);
  });

  it('`password` stores and echoes 15 raw bytes (helpers-CommonCLI.cpp:267-272, upstream TxtDataHelpers.cpp:3-9)', async () => {
    for (const profile of [FW119, FW118]) {
      const { h, c } = await adminSession(profile);
      c.text(`password ${'b'.repeat(14)}é`);
      await h.advance(2000);
      expect(replyBytes(c), profile).toEqual([Uint8Array.from([...enc.encode(`password now: ${'b'.repeat(14)}`), 0xc3])]);
      // the console shows the cut byte as U+FFFD
      expect(h.rpt.cli('password x')).toBe('password now: x');
      expect(h.rpt.cli(`password ${'b'.repeat(14)}é`)).toBe(`password now: ${'b'.repeat(14)}�`);
    }
  });

  it('fw-1.19 `sensor list`: one oversized entry is cut by snprintf mid-character — 143 bytes ending in 0xC3 (helpers-CommonCLI.cpp:347-357)', async () => {
    const { h, c } = await adminSession(FW119, { sensorSettings: { k: `${'x'.repeat(133)}é` } });
    c.text('sensor list');
    await h.advance(2000);
    const [bytes] = replyBytes(c);
    expect(bytes).toEqual(Uint8Array.from([...enc.encode(`1 vars\nk=${'x'.repeat(133)}`), 0xc3]));
    expect(bytes).toHaveLength(143);
  });
});

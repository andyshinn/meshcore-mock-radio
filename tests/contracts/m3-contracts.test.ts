/**
 * Tests for the parts of the M3 contracts the architect implemented (docs/M3-CONTRACTS.md): profiles, RadioState
 * helpers, ClientAcl, RateLimiter, reply routing policy, repeater state / option precedence / CLI override API,
 * SensorNode construction, and the schema file generator.
 */

import { readFileSync } from 'node:fs';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { renderSchema } from '../../scripts/gen-schema.js';
import { COMPANION_LIMITS } from '../../src/constants/companion.js';
import { PERM_ACL } from '../../src/constants/packet.js';
import { createIdentity } from '../../src/crypto/identity.js';
import {
  companionFeatures,
  FW_1_17_PROFILE,
  FW_1_18_PROFILE,
  FW_1_19_PROFILE,
  RADIO_PROFILES,
  repeaterProfile,
  resolveProfile,
} from '../../src/profiles/index.js';
import * as radioProfile from '../../src/radio/profile.js';
import { defaultRadioPrefs, RadioState } from '../../src/radio/state.js';
import { createPrng } from '../../src/util/prng.js';
import { createWorld } from '../../src/world/createWorld.js';
import { SensorNode } from '../../src/world/nodes/sensor.js';
import { ClientAcl, isAdmin } from '../../src/world/repeater/acl.js';
import { chooseReplyRoute, chooseReplyScope } from '../../src/world/repeater/routing.js';
import { createRepeaterState, RateLimiter, rebootRepeaterState } from '../../src/world/repeater/state.js';
import type { RepeaterCliEvent } from '../../src/world/repeater/types.js';

const key = (n: number) => createIdentity(createPrng(n)).publicKey;
const fakeSecret = (pub: Uint8Array) => pub.slice(0, 32).reverse();

describe('profiles', () => {
  it('registers fw-1.19 (default), fw-1.18 and fw-1.17; src/radio/profile.ts re-exports the same bindings', () => {
    expect(resolveProfile(undefined)).toBe(FW_1_19_PROFILE);
    expect(resolveProfile('fw-1.17')).toBe(FW_1_17_PROFILE);
    expect(Object.keys(RADIO_PROFILES)).toEqual(['fw-1.19', 'fw-1.18', 'fw-1.17']);
    expect(radioProfile.resolveProfile).toBe(resolveProfile);
    expect(radioProfile.FW_1_18_PROFILE).toBe(FW_1_18_PROFILE);
    expect(() => resolveProfile('fw-0.1')).toThrow(/unknown firmware profile/);
  });

  it('fw-1.17: FIRMWARE_VER_CODE 13, no RUN_CLI_COMMAND, 1.17 behaviour switches and repeater section', () => {
    expect(FW_1_17_PROFILE.fwVerCode).toBe(13);
    expect(FW_1_17_PROFILE.fwVersion).toBe('v1.17.1');
    expect(FW_1_17_PROFILE.commands?.has('RUN_CLI_COMMAND')).toBe(false);
    expect(FW_1_17_PROFILE.commands?.has('SEND_LOGIN')).toBe(true);
    expect(companionFeatures(FW_1_17_PROFILE)).toMatchObject({ cliCommandTxtType: false, maxSearchResults: 8 });
    expect(repeaterProfile(FW_1_17_PROFILE)).toMatchObject({ fwVersion: 'v1.17.1', maxClients: 20, loopDetectDefault: 0 });
  });

  it('missing sections resolve to fw-1.18 behaviour', () => {
    const custom = { ...FW_1_18_PROFILE, id: 'custom', features: { maxSearchResults: 4 }, repeater: undefined };
    expect(companionFeatures(custom)).toMatchObject({ maxSearchResults: 4, cliCommandTxtType: true });
    expect(repeaterProfile(custom).fwLevel).toBe(2);
  });
});

describe('RadioState M3 helpers', () => {
  const state = () => new RadioState({ profile: FW_1_18_PROFILE, prefs: defaultRadioPrefs(key(1)) });

  it('clearPendingReqs zeroes every pending slot (fw: companion_radio-MyMesh.h:192-194)', () => {
    const s = state();
    s.pending = { login: 1, status: 2, telemetry: 3, discovery: 4, req: 5 };
    s.clearPendingReqs();
    expect(s.pending).toEqual({ login: 0, status: 0, telemetry: 0, discovery: 0, req: 0 });
  });

  it('allocateAnonContact fills the free reserved slots in order, then overwrites the oldest lastmod', () => {
    const s = state();
    for (let i = 0; i < COMPANION_LIMITS.MAX_ANON_CONTACTS; i++) s.allocateAnonContact(key(10 + i), 100 + i);
    expect(s.anonContacts).toHaveLength(8);
    const c = s.allocateAnonContact(key(99), 500);
    expect(s.anonContacts).toHaveLength(8);
    expect(s.anonContacts[0]).toBe(c);
    expect(c).toMatchObject({ type: 0, outPathLen: 0, lastmod: 500 });
  });
});

describe('ClientAcl (fw: helpers-ClientACL.cpp)', () => {
  it('putClient returns existing entries and evicts the least-active non-admin when full', () => {
    const acl = new ClientAcl(3, fakeSecret);
    const a = acl.putClient(key(1), PERM_ACL.ADMIN);
    a.lastActivity = 1;
    const g1 = acl.putClient(key(2), 0);
    g1.lastActivity = 50;
    const g2 = acl.putClient(key(3), 0);
    g2.lastActivity = 10;
    expect(acl.putClient(key(2), 0)).toBe(g1);
    const n = acl.putClient(key(4), 0);
    expect(acl.clients).toEqual([a, g1, n]);
    expect(n.sharedSecret).toEqual(fakeSecret(key(4)));
  });

  it('applyPermissions: guest deletes by prefix, others need the full key; reload keeps persisted entries only', () => {
    const acl = new ClientAcl(32, fakeSecret);
    expect(acl.applyPermissions(key(1), 6, PERM_ACL.ADMIN)).toBe(false);
    expect(acl.applyPermissions(key(1), 32, PERM_ACL.ADMIN)).toBe(true);
    expect(isAdmin(acl.getClient(key(1)) ?? { permissions: 0 })).toBe(true);
    acl.putClient(key(2), 0).lastTimestamp = 99;
    acl.reload();
    expect(acl.clients.map((c) => c.permissions)).toEqual([PERM_ACL.ADMIN]);
    expect(acl.applyPermissions(key(1).subarray(0, 4), 4, PERM_ACL.GUEST)).toBe(true);
    expect(acl.clients).toHaveLength(0);
  });
});

describe('RateLimiter (upstream RateLimiter.h)', () => {
  it('allows `maximum` per window and restarts the window after it expires', () => {
    const r = new RateLimiter(4, 180);
    expect([1000, 1001, 1002, 1003, 1004].map((t) => r.allow(t))).toEqual([true, true, true, true, false]);
    expect(r.allow(1180)).toBe(true);
  });
});

describe('reply routing (upstream RoutingPolicy.h)', () => {
  it('chooseReplyRoute / chooseReplyScope', () => {
    expect(chooseReplyRoute(true, true, true)).toBe('path-return');
    expect(chooseReplyRoute(false, true, true)).toBe('direct-supplied');
    expect(chooseReplyRoute(false, false, true)).toBe('direct-out-path');
    expect(chooseReplyRoute(false, false, false)).toBe('flood');
    expect(chooseReplyScope(true, true, true)).toBe('request');
    expect(chooseReplyScope(false, true, true)).toBe('none');
    expect(chooseReplyScope(false, false, true)).toBe('default');
    expect(chooseReplyScope(false, false, false)).toBe('none');
  });
});

describe('repeater state and node', () => {
  it('createRepeaterState: firmware defaults, profile-driven loop detect, reboot keeps persisted data', () => {
    const s = createRepeaterState({
      name: 'Hill',
      profile: repeaterProfile(FW_1_18_PROFILE),
      secretFor: fakeSecret,
      nowMs: 5,
    });
    expect(s.prefs).toMatchObject({
      nodeName: 'Hill',
      password: 'password',
      guestPassword: '',
      loopDetect: 1,
      floodMax: 64,
    });
    expect(s.neighbours).toHaveLength(50);
    s.acl.putClient(key(1), PERM_ACL.ADMIN);
    s.acl.putClient(key(2), 0);
    s.neighbours[0] = { publicKey: key(3), advertTimestamp: 1, heardAt: 2, snrX4: 3 };
    rebootRepeaterState(s, 77);
    expect(s.acl.clients).toHaveLength(1);
    expect(s.neighbours[0]?.heardAt).toBe(0);
    expect(s.bootedAt).toBe(77);
  });

  it('options override prefs; M2 relay fields are views over prefs; ACL seeds; fw-1.17 repeater', () => {
    const world = createWorld({ profile: 'fw-1.17' });
    const alice = world.companion({ name: 'Alice' });
    const rpt = world.repeater({
      name: 'Hill',
      password: 'hunter2',
      prefs: { password: 'ignored', guestPassword: 'g' },
      owner: 'Ops|ops@example.com',
      floodMax: 10,
      acl: [{ node: alice, role: 'read-write' }],
    });
    expect(rpt.state.prefs).toMatchObject({ password: 'hunter2', guestPassword: 'g', ownerInfo: 'Ops\nops@example.com' });
    expect(rpt.floodMax).toBe(10);
    rpt.disableForward = true;
    expect(rpt.state.prefs.disableFwd).toBe(true);
    expect(rpt.clients[0]?.permissions).toBe(PERM_ACL.READ_WRITE);
    expect(rpt.state.profile.fwVersion).toBe('v1.17.1');
    expect(rpt.state.prefs.loopDetect).toBe(0);
    expect(rpt.requestHandlers.has(0x01)).toBe(true);
    expect(rpt.requestHandlers.has(0x02)).toBe(false); // KEEP_ALIVE: no reply (fw: simple_repeater-MyMesh.cpp:376)
  });

  it('onCli / on("cli", key, fn) install overrides; on("cli", fn) subscribes to the event', () => {
    const world = createWorld();
    const rpt = world.repeater({ name: 'Hill', cli: { ver: 'v9' } });
    expect(rpt.cliHandlers.has('ver')).toBe(true);
    const off = rpt.on('cli', 'neighbors', () => '-none-');
    expect(rpt.cliHandlers.has('neighbors')).toBe(true);
    off();
    expect(rpt.cliHandlers.has('neighbors')).toBe(false);
    rpt.on('cli', 'clock', null);
    expect(rpt.cliHandlers.get('clock')?.('', {} as never)).toBeUndefined();
    const seen: RepeaterCliEvent[] = [];
    rpt.on('cli', (e) => seen.push(e));
    rpt.emit('cli', { command: 'ver', reply: 'v9', senderTimestamp: 0 });
    expect(seen).toHaveLength(1);
    expectTypeOf(rpt.on).toBeFunction();
  });

  it('world.sensor builds a SensorNode with profile identity and ACL seeds', () => {
    const world = createWorld();
    const bob = world.companion({ name: 'Bob' });
    const s = world.sensor({ name: 'Temp', acl: [{ node: bob }] });
    expect(s).toBeInstanceOf(SensorNode);
    expect(s.kind).toBe('sensor');
    expect(s.profile.fwLevel).toBe(1);
    expect(isAdmin(s.clients[0] ?? { permissions: 0 })).toBe(true);
  });
});

describe('scenario schema file', () => {
  it('schema/scenario.schema.json is generated from SCENARIO_SCHEMA (run `pnpm schema`)', () => {
    const file = readFileSync(new URL('../../schema/scenario.schema.json', import.meta.url), 'utf8');
    expect(file).toBe(renderSchema());
  });
});

/**
 * Companion board options (#74): PIN_BUZZER `get/set buzzer`, an adjustable battery ADC (`adc.multiplier`) and a
 * scriptable GPS behind the fw-1.19 CommonGpsPrefs `gps …` commands. Cites: `fw-1.19:` = docs/firmware/v1.19.0/.
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { FW_1_18_PROFILE, FW_1_19_PROFILE, type RadioProfile } from '../../src/profiles/index.js';
import {
  applyBootPrefs,
  companionCliPrefs,
  parseGpsDuration,
  resetCompanionCliPrefs,
  runCompanionCli,
} from '../../src/radio/cli.js';
import { MockGps } from '../../src/radio/gps.js';
import type { MockRadio } from '../../src/radio/radio.js';
import type { RadioOptions } from '../../src/radio/types.js';
import type { ClientConnection } from '../../src/transports/types.js';
import { World } from '../../src/world/world.js';
import { makeTestContext, type TestHarness } from './helpers/context.js';

const v119 = () => makeTestContext({ profile: FW_1_19_PROFILE });
const v118 = () => makeTestContext({ profile: FW_1_18_PROFILE });
const cli = (h: TestHarness, text: string) => runCompanionCli(h.ctx, text, 0);
const reply = (h: TestHarness, text: string) => {
  const r = cli(h, text);
  expect(r.handled, text).toBe(true);
  return r.reply;
};
const withGps = (h: TestHarness, opts: ConstructorParameters<typeof MockGps>[1] = {}) => {
  h.state.gps = new MockGps(h.clock, opts);
  return h.state.gps;
};

describe('buzzer (board.buzzer: PIN_BUZZER; fw-1.19: companion_radio-MyMesh.cpp:2121-2136)', () => {
  it('get/set on|off, stored as buzzer_quiet; anything else is refused', () => {
    const h = v119();
    h.state.board.buzzer = true;
    expect(reply(h, 'get buzzer')).toBe('> on');
    expect(reply(h, 'set buzzer off')).toBe('OK');
    expect(reply(h, 'get buzzer')).toBe('> off');
    for (const v of ['On', 'of', 'off ', '1', ''])
      expect(reply(h, `set buzzer ${v}`), v).toBe('Error: state must be on or off');
    expect(reply(h, 'set buzzer on')).toBe('OK');
    expect(reply(h, 'AB|get buzzer')).toBe('AB|> on');
  });

  it('a board without a buzzer: "Unknown command" (not handled)', () => {
    const h = v119();
    for (const c of ['get buzzer', 'set buzzer off']) expect(cli(h, c).handled, c).toBe(false);
  });

  it('fw-1.18 (switch cliBuzzer off): no buzzer command even on a buzzer board', () => {
    const h = v118();
    h.state.board.buzzer = true;
    for (const c of ['get buzzer', 'set buzzer off']) expect(cli(h, c).handled, c).toBe(false);
  });
});

describe('adc.multiplier (board.adcMultiplier; fw-1.19: companion_radio-MyMesh.cpp:2231-2256)', () => {
  it('an adjustable board: set stores the value, 0 = board default, get reports the multiplier in use', () => {
    const h = v119();
    h.state.board.adcMultiplier = 1.7;
    expect(reply(h, 'get adc.multiplier')).toBe('> 1.700');
    expect(reply(h, 'set adc.multiplier 2.5')).toBe('OK - multiplier set to 2.500');
    expect(reply(h, 'get adc.multiplier')).toBe('> 2.500');
    expect(reply(h, 'set adc.multiplier 1.23456')).toBe('OK - multiplier set to 1.235');
    expect(reply(h, 'set adc.multiplier 0')).toBe('OK - using default board multiplier');
    expect(reply(h, 'get adc.multiplier')).toBe('> 1.700');
    expect(reply(h, 'set adc.multiplier 10.5')).toBe('Error, must be from 0 to 10');
    expect(reply(h, 'set adc.multiplier nan')).toBe('OK - multiplier set to nan'); // NaN passes the range test
    expect(reply(h, 'get adc.multiplier')).toBe('> nan');
  });

  it('boot clamps the stored value and drops it when the board no longer takes it (fw-1.19: :983-984)', () => {
    const h = v119();
    h.state.board.adcMultiplier = 2;
    reply(h, 'set adc.multiplier 3');
    applyBootPrefs(h.ctx);
    expect(reply(h, 'get adc.multiplier')).toBe('> 3.000');
    h.state.board.adcMultiplier = undefined;
    applyBootPrefs(h.ctx);
    h.state.board.adcMultiplier = 2;
    expect(reply(h, 'get adc.multiplier')).toBe('> 2.000');
  });

  it('a pref written directly reaches the board only at the next boot', () => {
    const h = v119();
    h.state.board.adcMultiplier = 1.7;
    companionCliPrefs(h.state).adcMultiplier = 20;
    expect(reply(h, 'get adc.multiplier')).toBe('> 1.700');
    applyBootPrefs(h.ctx); // clamped to 10
    expect(reply(h, 'get adc.multiplier')).toBe('> 10.000');
  });
});

describe('gps … over a MockGps (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319)', () => {
  it('gps: off / on with activity, fix and mode', async () => {
    const h = v119();
    const gps = withGps(h);
    expect(reply(h, 'gps')).toBe('> off, continuous');
    expect(reply(h, 'gps on')).toBe('OK');
    expect(gps.on).toBe(true);
    expect(reply(h, 'gps')).toBe('> on, active, no fix, continuous');
    gps.update({ fix: true, sats: 7 });
    expect(reply(h, 'gps')).toBe('> on, active, 7 sats 0s ago, continuous');
    gps.fix = false; // lost now: the last fix ages with the clock
    await h.clock.advance(125_000);
    expect(reply(h, 'gps')).toBe('> on, active, 7 sats 2m ago, continuous');
    gps.ageSec = 7200;
    expect(reply(h, 'gps')).toBe('> on, active, 7 sats 2h ago, continuous');
    gps.active = false;
    expect(reply(h, 'gps')).toBe('> on, inactive, 7 sats 2h ago, continuous');
    gps.hwEnabled = false;
    expect(reply(h, 'gps')).toBe('> on, off(hw), 7 sats 2h ago, continuous');
    gps.active = undefined; // derived again: the hardware switch is off, so not active
    expect(reply(h, 'gps')).toBe('> on, off(hw), 7 sats 2h ago, continuous');
    gps.hwEnabled = undefined;
    expect(reply(h, 'gps')).toBe('> on, active, 7 sats 2h ago, continuous');
    expect(reply(h, 'gps period 5m')).toBe('OK');
    expect(reply(h, 'gps')).toBe('> on, waiting, 7 sats 2h ago, periodic (300s)');
    expect(reply(h, 'gps off')).toBe('OK');
    expect(reply(h, 'gps')).toBe('> off, periodic (300s)');
  });

  it('gps fix: no fix / current fix / stale fix, with the acquisition age while active', () => {
    const h = v119();
    const gps = withGps(h, { active: true, acquisitionSec: 42 });
    expect(reply(h, 'gps fix')).toBe('> No fix, acq 42s');
    gps.active = false;
    expect(reply(h, 'gps fix')).toBe('> No fix');
    gps.update({ fix: true, sats: 9, lat: 47.123456, lon: -122.5 });
    expect(reply(h, 'gps fix')).toBe('> Fix (9 sat): 47.123456, -122.500000');
    gps.update({ fix: false, ageSec: 90, active: true });
    expect(reply(h, 'gps fix')).toBe('> Fix 1m ago (9 sat), acq 42s: 47.123456, -122.500000');
    gps.active = false;
    expect(reply(h, 'gps fix')).toBe('> Fix 1m ago (9 sat): 47.123456, -122.500000');
  });

  it('gps once: hw switch, state word, -s syncs time, unsupported', () => {
    const h = v119();
    const gps = withGps(h);
    expect(reply(h, 'gps once')).toBe('OK - turning on and acquiring');
    expect(gps.onceCount).toBe(1);
    expect(reply(h, 'gps')).toBe('> on, active, no fix, continuous'); // receiver on, not the gps_enabled pref
    expect(reply(h, 'gps diag')).toBe('> req:0 en:1 sat:0 fix:0');
    expect(reply(h, 'gps once -s')).toBe('OK - gps already on');
    expect(gps.syncCount).toBe(1);
    expect(reply(h, 'gps period 60')).toBe('OK'); // restarts the receiver: periodic, waiting
    expect(gps.active).toBe(false);
    expect(reply(h, 'gps once')).toBe('OK - waking gps');
    expect(gps.active).toBe(true); // acquiring now
    expect(reply(h, 'gps off')).toBe('OK');
    expect(reply(h, 'gps diag')).toBe('> req:0 en:0 sat:0 fix:0'); // switching off ends the acquisition
    expect(reply(h, 'gps once')).toBe('OK - turning on and acquiring');
    gps.hwEnabled = false;
    expect(gps.active).toBe(false);
    gps.hwEnabled = false;
    expect(reply(h, 'gps once')).toBe('Error, gps hw switch off');
    gps.update({ hwEnabled: true, once: false });
    expect(reply(h, 'gps once')).toBe('Error, gps once not supported');
  });

  it('gps period / firstfix / sync store prefs and drive the provider', () => {
    const h = v119();
    const gps = withGps(h, { firstFixTimeout: 120 });
    expect(reply(h, 'gps firstfix')).toBe('> 120');
    expect(reply(h, 'gps firstfix 0')).toBe('OK');
    expect(reply(h, 'gps firstfix')).toBe('> 0 (no limit)');
    expect(reply(h, 'gps firstfix 1d')).toBe('OK');
    expect(reply(h, 'gps firstfix 86401')).toBe('Error, invalid first fix timeout');
    expect(reply(h, 'gps firstfix x')).toBe('Error, invalid first fix timeout');
    expect(reply(h, 'gps period 2h')).toBe('OK');
    expect(reply(h, 'gps period')).toBe('> 7200');
    expect([gps.period, gps.on]).toEqual([7200, true]);
    expect(reply(h, 'gps period 5x')).toBe('Error, invalid gps period');
    expect(reply(h, 'gps sync')).toBe('OK');
    expect(gps.syncCount).toBe(1);
    expect(h.state.gps).toBe(gps);
  });

  it('gps fix_stats and gps diag', () => {
    const h = v119();
    const gps = withGps(h);
    expect(reply(h, 'gps fix_stats')).toBe('> ttf:-/- ok:0 miss:0');
    gps.update({ fixStats: { lastTtffMs: 29_500, maxTtffMs: 125_000, consecutiveFixes: 3, consecutiveMisses: 0 } });
    expect(reply(h, 'gps fix_stats')).toBe('> ttf:30s/2m ok:3 miss:0');
    expect(reply(h, 'gps diag')).toBe('> req:0 en:0 sat:0 fix:0');
    reply(h, 'gps on');
    gps.update({ sats: 4, fix: true });
    expect(reply(h, 'gps diag')).toBe('> req:1 en:1 sat:4 fix:1');
    gps.diagnostics = 'x'.repeat(200);
    expect(reply(h, 'gps diag')).toBe(`> req:1 ${'x'.repeat(159 - 8)}`); // snprintf(reply, 160)
  });

  it('boot applies the saved prefs to the GPS (fw-1.19: companion_radio-main.cpp:321)', () => {
    const h = v119();
    const gps = withGps(h, { firstFixTimeout: 60 });
    reply(h, 'gps period 30');
    reply(h, 'gps firstfix 10');
    gps.update({ on: false, period: 0, firstFixTimeout: 99 });
    applyBootPrefs(h.ctx);
    expect([gps.on, gps.period, gps.firstFixTimeout]).toEqual([true, 30, 10]);
    h.state.board.adcMultiplier = 1; // unrelated: still boots fine
    resetCompanionCliPrefs(h.state); // factory reset: no saved first-fix timeout → the build default again
    applyBootPrefs(h.ctx);
    expect([gps.on, gps.period, gps.firstFixTimeout]).toEqual([false, 0, 60]);
  });

  it('fw-1.18: no gps commands even with a GPS', () => {
    const h = v118();
    withGps(h);
    for (const c of ['gps', 'gps on', 'gps period']) expect(cli(h, c).handled, c).toBe(false);
  });
});

describe('parseGpsDuration (fw-1.19: helpers-CommonGpsPrefs.cpp:67-79, 32-bit unsigned long)', () => {
  it('units, empty / junk, strtoul sign and saturation, wrap of the product', () => {
    expect(parseGpsDuration('45')).toBe(45);
    expect(parseGpsDuration('45s')).toBe(45);
    expect(parseGpsDuration('2m')).toBe(120);
    expect(parseGpsDuration('3h')).toBe(10_800);
    expect(parseGpsDuration('1d')).toBe(86_400);
    expect(parseGpsDuration('m')).toBe(0);
    expect(parseGpsDuration(' 7')).toBe(7);
    expect(parseGpsDuration('-1')).toBe(0xffffffff);
    expect(parseGpsDuration('99999999999')).toBe(0xffffffff);
    expect(parseGpsDuration('50000000d')).toBe((50_000_000 * 86_400) % 2 ** 32);
    for (const t of ['', ' ', 'x', '5x', '5mm', '5 m', ' m']) expect(parseGpsDuration(t), t).toBeUndefined();
  });
});

describe('MockGps', () => {
  it('rejects bad readings', () => {
    const clock = new VirtualClock();
    expect(() => new MockGps(clock, { sats: 1.5 })).toThrow(RangeError);
    expect(() => new MockGps(clock, { ageSec: -1 })).toThrow(RangeError);
    expect(() => new MockGps(clock, { firstFixTimeout: -1 })).toThrow(RangeError);
    expect(() => new MockGps(clock, { fixStats: { maxTtffMs: 2 ** 32 } })).toThrow(RangeError);
  });

  it('a stale fix keeps the position; a new fix resets the age', async () => {
    const clock = new VirtualClock();
    const gps = new MockGps(clock, { fix: true, lat: 1, lon: 2 });
    expect([gps.hasValidFix(), gps.ageSec]).toEqual([true, 0]);
    gps.fix = false;
    await clock.advance(61_000);
    expect([gps.hasValidFix(), gps.ageSec, gps.latE6()]).toEqual([true, 61, 1_000_000]);
    gps.fix = true;
    expect(gps.ageSec).toBe(0);
    gps.update({ fix: false, ageSec: undefined });
    expect([gps.hasValidFix(), gps.ageSec, gps.lastFixAge()]).toEqual([true, 0, 0]);
    gps.ageSec = undefined;
    expect([gps.hasValidFix(), gps.lastFixAge()]).toEqual([false, 0xffffffff]);
  });
});

// ---- through MockRadio (RUN_CLI_COMMAND) -------------------------------------------------------------------------

const makeWorld = (profile: RadioProfile = FW_1_19_PROFILE) =>
  new World({ clock: new VirtualClock(), ownsClock: true, strict: false, seed: 1, profile, hopLatencyMs: 300 });

function setup(opts: RadioOptions = {}, profile: RadioProfile = FW_1_19_PROFILE) {
  const world = makeWorld(profile);
  const radio: MockRadio = world.radio(opts);
  const frames: Frame[] = [];
  const conn: ClientConnection = {
    id: radio.allocConnectionId('in-process'),
    kind: 'in-process',
    open: true,
    write: (f) => frames.push(decodeFrame(f)),
    close: () => {},
  };
  radio.attach(conn);
  const run = async (command: string) => {
    frames.length = 0;
    await radio.handleFrame(encodeCommand({ type: 'RUN_CLI_COMMAND', command }), conn);
    const f = frames[0];
    if (f?.type !== 'CLI_REPLY') throw new Error(`${command}: ${JSON.stringify(f)}`);
    return f.reply;
  };
  return { world, radio, conn, run };
}

describe('MockRadio board / gps options', () => {
  it('board: buzzer and adcMultiplier, live through radio.board; cliPrefs shows what the CLI stored', async () => {
    const { radio, run } = setup({ board: { buzzer: true, adcMultiplier: 1.5 } });
    expect(radio.board).toEqual({ buzzer: true, adcMultiplier: 1.5 });
    expect(await run('set buzzer off')).toBe('OK');
    expect(await run('set adc.multiplier 2')).toBe('OK - multiplier set to 2.000');
    expect(radio.cliPrefs).toMatchObject({ buzzerQuiet: true, adcMultiplier: 2 });
    radio.board.buzzer = false;
    expect(await run('get buzzer')).toBe('Unknown command');
  });

  it('rejects a bad board.adcMultiplier / gps option before taking the id', () => {
    const world = makeWorld();
    expect(() => world.radio({ board: { adcMultiplier: 0 } })).toThrow(/adcMultiplier/);
    expect(() => world.radio({ gps: { period: -1 } })).toThrow(/period/);
    expect(() => world.radio({ gps: { sats: Number.NaN } })).toThrow(/sats/);
    expect(world.radio().id).toBe('radio');
  });

  it('gps: options seed the prefs and readings; the GPS is applied at boot and survives a reboot', async () => {
    const { radio, conn, run } = setup({ gps: { enabled: true, period: 60, fix: true, sats: 5, lat: 1.5, lon: 2.25 } });
    const gps = radio.gps as MockGps;
    expect([gps.on, gps.period]).toEqual([true, 60]);
    gps.active = true;
    expect(await run('gps')).toBe('> on, active, 5 sats 0s ago, periodic (60s)');
    expect(await run('gps fix')).toBe('> Fix (5 sat): 1.500000, 2.250000');
    expect(await run('gps off')).toBe('OK');
    gps.on = true; // hardware state is not a pref: the reboot re-applies gps_enabled = 0
    await radio.handleFrame(encodeCommand({ type: 'REBOOT' }), conn);
    expect(radio.gps).toBe(gps);
    expect(gps.on).toBe(false);
    expect(radio.cliPrefs.gpsPeriod).toBe(60);
  });

  it('FACTORY_RESET restores the default gps / buzzer / adc prefs', async () => {
    const { radio, conn, run } = setup({ gps: { firstFixTimeout: 120 }, board: { buzzer: true, adcMultiplier: 1 } });
    await run('gps firstfix 0');
    await run('gps period 30');
    await run('set buzzer off');
    await run('set adc.multiplier 4');
    await radio.handleFrame(encodeCommand({ type: 'FACTORY_RESET' }), conn);
    expect(radio.cliPrefs).toMatchObject({ gpsPeriod: 0, gpsEnabled: false, buzzerQuiet: false, adcMultiplier: 0 });
    expect(radio.gps?.on).toBe(false);
    expect(radio.gps?.firstFixTimeout).toBe(120);
  });

  it('setGps adds, replaces and removes the GPS mid-test', async () => {
    const { radio, run } = setup();
    expect(await run('gps')).toBe('Error, gps provider not found');
    radio.cliPrefs.adcMultiplier = 20; // not a GPS pref: setGps leaves it for the next boot
    const gps = radio.setGps({ enabled: true, sats: 3 });
    expect(radio.cliPrefs.adcMultiplier).toBe(20);
    expect(radio.gps).toBe(gps);
    expect(await run('gps')).toBe('> on, active, no fix, continuous');
    expect(radio.setGps(false)).toBeUndefined();
    expect(await run('gps')).toBe('Error, gps provider not found');
    expect(await run('gps period')).toBe('> 0 (continuous)');
  });
});

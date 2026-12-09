/**
 * A scriptable LocationProvider for the companion radio (`RadioOptions.gps`, `radio.gps`): what
 * `sensors.getLocationProvider()` returns on a board with a GPS (fw-1.19: helpers-SensorManager.h:25). The fw-1.19
 * companion CLI's CommonGpsPrefs `gps …` commands read and drive it (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319,
 * src/radio/cli.ts); without one they answer "Error, gps provider not found".
 *
 * The mock has no NMEA stream: a test sets the fix, satellites, position and the other provider readings directly,
 * and changes them mid-test through the same fields (or `update()`). The CLI writes `on`, `period` and
 * `firstFixTimeout` the way firmware's `setGpsOn` / `setGpsPeriod` / `setFirstFixTimeout` do, and counts `syncTime()`
 * / `startOnce()` calls.
 *
 * Not modelled: the provider feeding the node position, adverts or the RTC (the mock never reads the GPS outside the
 * CLI), periodic wake-ups (`active` does not change by itself) and GPS_GUARD.
 */
import type { Clock } from '../clock/types.js';

/** `LocationProvider::FixStats` (fw-1.19: helpers-sensors-LocationProvider.h:24-29). */
export interface GpsFixStats {
  /** Time to the last fix, ms. */
  lastTtffMs: number;
  /** Longest time to fix, ms; 0 = no fix yet (`gps fix_stats` prints "-"). */
  maxTtffMs: number;
  consecutiveFixes: number;
  consecutiveMisses: number;
}

/** Initial readings of a `MockGps` (`RadioOptions.gps`); later changes go through `radio.gps` / `radio.gps.update()`. */
export interface MockGpsOptions {
  /** `isValid()`: the current fix is valid. Default false. */
  fix?: boolean;
  /** `satellitesCount()`. Default 0. */
  sats?: number;
  /** Fix latitude in degrees (`getLatitude()` reports micro-degrees, rounded). Default 0. */
  lat?: number;
  /** Fix longitude in degrees. Default 0. */
  lon?: number;
  /**
   * Seconds since the last valid fix while `fix` is false (a stale fix: `hasValidFix()` true, `isValid()` false).
   * It grows with the world clock. Default: no fix ever (`hasValidFix()` false). Ignored while `fix` is true (age 0).
   */
  ageSec?: number;
  /**
   * `isActive()`: the receiver is acquiring. Default: follows `on` in continuous mode (on, `period` 0 and the hardware
   * switch not off) and is false in periodic mode until set or `gps once`.
   */
  active?: boolean;
  /**
   * The board's GPS hardware switch: undefined = none (`hasHardwareEnableState()` false), true / false = present and
   * on / off (`isHardwareEnabled()`). Default none.
   */
  hwEnabled?: boolean;
  /** `getAcquisitionAge()`: seconds the current acquisition has run (shown by `gps fix` while active). Default 0. */
  acquisitionSec?: number;
  /**
   * The build's first-fix timeout in seconds: `getFirstFixTimeout()` while no `gps firstfix <t>` is saved (restored at
   * boot when the saved value is unset, e.g. after a factory reset); 0 = no limit. Default 0.
   */
  firstFixTimeout?: number;
  /**
   * `startOnce()` succeeds (`gps once`): like the NMEA provider it switches the receiver on (not the `gps_enabled`
   * pref) and starts an acquisition (`active` while on, until `gps on|off` or a reboot restarts the receiver). false → "Error, gps once not supported". Default true.
   */
  once?: boolean;
  /** `getFixStats()`. Default all 0. */
  fixStats?: Partial<GpsFixStats>;
  /** `formatDiagnostics()` text for `gps diag`; default the base provider's `en:%u sat:%ld fix:%u`. */
  diagnostics?: string;
  /** Initial `gps_enabled` pref (the provider is switched on at boot when set). Default false. */
  enabled?: boolean;
  /** Initial `gps_period` pref in seconds (0 = continuous). Default 0. */
  period?: number;
}

/** Fields `MockGps.update()` accepts: the readings, not the boot-time prefs. */
export type MockGpsUpdate = Omit<MockGpsOptions, 'enabled' | 'period' | 'firstFixTimeout'> & {
  /** `isGpsOn()`. */
  on?: boolean;
  /** The provider's period (`getGpsPeriod()`), seconds. */
  period?: number;
  /** The provider's first-fix timeout (`getFirstFixTimeout()`), seconds. */
  firstFixTimeout?: number;
};

const UINT32_MAX = 0xffffffff;

function uint32(v: number, what: string): number {
  if (!Number.isInteger(v) || v < 0 || v > UINT32_MAX) throw new RangeError(`MockGps: ${what} must be a uint32, got ${v}`);
  return v;
}

function int32(v: number, what: string): number {
  if (!Number.isInteger(v) || v < -0x80000000 || v > 0x7fffffff)
    throw new RangeError(`MockGps: ${what} must be an int32, got ${v}`);
  return v;
}

/** The companion board's LocationProvider. Every field is live: assign it mid-test to change what the CLI reports. */
export class MockGps {
  /** `isGpsOn()`. Set by `gps on` / `gps off` / `gps period <t>` and at boot from the `gps_enabled` pref. */
  on = false;
  /** `satellitesCount()`. */
  sats = 0;
  /** Fix latitude, degrees. */
  lat = 0;
  /** Fix longitude, degrees. */
  lon = 0;
  /** See `MockGpsOptions.hwEnabled`. */
  hwEnabled: boolean | undefined = undefined;
  /** `getAcquisitionAge()`, seconds. */
  acquisitionSec = 0;
  /** `getGpsPeriod()` of the provider, seconds (`setGpsPeriod`). */
  period = 0;
  /** `getFirstFixTimeout()`, seconds (0 = no limit). */
  firstFixTimeout = 0;
  /** The build default first-fix timeout (`MockGpsOptions.firstFixTimeout`), applied at boot when none is saved. */
  readonly defaultFirstFixTimeout: number = 0;
  /** `startOnce()` succeeds. */
  once = true;
  /** `getFixStats()`. */
  fixStats: GpsFixStats = { lastTtffMs: 0, maxTtffMs: 0, consecutiveFixes: 0, consecutiveMisses: 0 };
  /** `formatDiagnostics()` override; undefined = the base provider's text. */
  diagnostics: string | undefined = undefined;
  /** `syncTime()` calls (`gps sync`, `gps once -s`). */
  syncCount = 0;
  /** Successful `startOnce()` calls (`gps once`). */
  onceCount = 0;

  private valid = false;
  /** Clock ms of the last stored fix while not valid; undefined = never (or the fix is current). */
  private lastFixAt: number | undefined;
  private activeOverride: boolean | undefined;
  /** A `gps once` acquisition is running (until the receiver is switched off or reset). */
  private acquiringOnce = false;
  private readonly clock: Pick<Clock, 'now'>;

  constructor(clock: Pick<Clock, 'now'>, opts: Omit<MockGpsOptions, 'enabled' | 'period'> = {}) {
    this.clock = clock;
    if (opts.firstFixTimeout !== undefined) {
      this.defaultFirstFixTimeout = uint32(opts.firstFixTimeout, 'firstFixTimeout');
      this.firstFixTimeout = this.defaultFirstFixTimeout;
    }
    this.update(opts);
  }

  /** `isValid()`: the current fix is valid. Losing it keeps the position as the last fix, aged from now. */
  get fix(): boolean {
    return this.valid;
  }

  set fix(v: boolean) {
    if (this.valid && !v) this.lastFixAt = this.clock.now();
    if (v) this.lastFixAt = undefined;
    this.valid = v;
  }

  /** Seconds since the last valid fix (0 while `fix`); undefined = never had one. Assign to age a stale fix. */
  get ageSec(): number | undefined {
    if (this.valid) return 0;
    if (this.lastFixAt === undefined) return undefined;
    return Math.max(0, Math.floor((this.clock.now() - this.lastFixAt) / 1000));
  }

  set ageSec(v: number | undefined) {
    if (v === undefined) {
      this.lastFixAt = undefined;
      return;
    }
    if (!Number.isFinite(v) || v < 0) throw new RangeError(`MockGps: ageSec must be a non-negative number, got ${v}`);
    this.lastFixAt = this.clock.now() - v * 1000;
  }

  /**
   * `isActive()`: an explicit value, else on in continuous mode (`on`, `period` 0, hardware switch not off). Assign
   * undefined to go back to the derived value.
   */
  get active(): boolean {
    return this.activeOverride ?? (this.on && (this.period === 0 || this.acquiringOnce) && !this.hwOff());
  }

  set active(v: boolean | undefined) {
    this.activeOverride = v;
  }

  /** Change several readings at once; omitted fields keep their value. */
  update(u: MockGpsUpdate): this {
    if (u.on !== undefined) this.on = u.on;
    if (u.fix !== undefined) this.fix = u.fix;
    if (u.ageSec !== undefined) this.ageSec = u.ageSec;
    if (u.sats !== undefined) this.sats = int32(u.sats, 'sats');
    if (u.lat !== undefined) this.lat = u.lat;
    if (u.lon !== undefined) this.lon = u.lon;
    if ('active' in u) this.active = u.active;
    if ('hwEnabled' in u) this.hwEnabled = u.hwEnabled;
    if (u.acquisitionSec !== undefined) this.acquisitionSec = uint32(u.acquisitionSec, 'acquisitionSec');
    if (u.period !== undefined) this.period = uint32(u.period, 'period');
    if (u.firstFixTimeout !== undefined) this.firstFixTimeout = uint32(u.firstFixTimeout, 'firstFixTimeout');
    if (u.once !== undefined) this.once = u.once;
    if (u.fixStats) {
      const s = { ...this.fixStats, ...u.fixStats };
      for (const [k, v] of Object.entries(s)) uint32(v, `fixStats.${k}`);
      this.fixStats = s;
    }
    if ('diagnostics' in u) this.diagnostics = u.diagnostics;
    return this;
  }

  // ---- LocationProvider surface used by CommonGpsPrefs (fw-1.19: helpers-sensors-LocationProvider.h) ----------

  /** `hasValidFix()` = last fix valid || isValid() (fw-1.19: helpers-sensors-LocationProvider.h:58). */
  hasValidFix(): boolean {
    return this.valid || this.lastFixAt !== undefined;
  }

  /** `getLastFixAge()`: seconds, UINT32_MAX if never (fw-1.19: helpers-sensors-LocationProvider.h:88-91). */
  lastFixAge(): number {
    const age = this.ageSec;
    return age === undefined ? UINT32_MAX : Math.min(age, UINT32_MAX);
  }

  /** `getLatitude()` / `getLongitude()`: micro-degrees as `long` (int32 on the companion's MCUs). */
  latE6(): number {
    return Math.round(this.lat * 1e6) | 0;
  }

  lonE6(): number {
    return Math.round(this.lon * 1e6) | 0;
  }

  /** `hasHardwareEnableState() && !isHardwareEnabled()`. */
  hwOff(): boolean {
    return this.hwEnabled === false;
  }

  /** `setGpsOn(on)`: switching (or restarting at boot) the receiver ends a `gps once` acquisition. */
  setGpsOn(on: boolean): void {
    this.on = on;
    this.acquiringOnce = false;
  }

  /** `syncTime()`. */
  syncTime(): void {
    this.syncCount++;
  }

  /**
   * `startOnce()`: false when not supported; else the receiver is switched on (when off) and acquires now
   * (upstream src/helpers/sensors/MicroNMEALocationProvider.h:265-273 @ companion-v1.19.0).
   */
  startOnce(): boolean {
    if (!this.once) return false;
    this.on = true;
    this.acquiringOnce = true;
    this.onceCount++;
    return true;
  }

  /** `formatDiagnostics()` (fw-1.19: helpers-sensors-LocationProvider.h:119-125): "en:%u sat:%ld fix:%u" unless overridden. */
  formatDiagnostics(): string {
    if (this.diagnostics !== undefined) return this.diagnostics;
    return `en:${this.active ? 1 : 0} sat:${this.sats} fix:${this.valid ? 1 : 0}`;
  }
}

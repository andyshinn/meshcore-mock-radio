/**
 * The board's SensorManager settings (fw: helpers-SensorManager.h:22-36 getNumSettings / getSettingName /
 * getSettingValue / setSettingValue / getSettingByKey), shared by the companion radio (GET_CUSTOM_VARS /
 * SET_CUSTOM_VAR) and the repeater CLI (`sensor get` / `sensor set` / `sensor list`).
 */

import { cAtoi } from './repeater/cli/format.js';

/** One readable setting (`getSettingName(i)` / `getSettingValue(i)`). */
export interface SensorSetting {
  name: string;
  value: string;
}

/**
 * A SensorManager's settings. The readable list and the writable names need not match: firmware's
 * EnvironmentSensorManager lists only `gps` but also accepts the write-only `gps_interval`
 * (upstream src/helpers/sensors/EnvironmentSensorManager.cpp:702-744 @ companion-v1.18.0).
 */
export interface SensorSettings {
  /**
   * The readable settings, in order: GET_CUSTOM_VARS (fw: companion_radio-MyMesh.cpp:1853-1866), `sensor list` and
   * `sensor get` (fw: helpers-CommonCLI.cpp:300-343, getSettingByKey).
   */
  get(): readonly SensorSetting[];
  /**
   * SET_CUSTOM_VAR / `sensor set` (`setSettingValue`): true = accepted; false → ERR ILLEGAL_ARG
   * (fw: companion_radio-MyMesh.cpp:1888) / "can't find custom var" (fw: helpers-CommonCLI.cpp:316).
   */
  set(name: string, value: string): boolean;
}

/**
 * The default settings built from a `customVars` / `sensorSettings` map: every name is readable (insertion order)
 * and writable, the value stored as written; other names are refused. An empty map is the base SensorManager
 * (no settings, every set refused; fw: helpers-SensorManager.h:22-25).
 */
export function sensorSettingsFromRecord(record: Readonly<Record<string, string>> = {}): SensorSettings {
  const values = new Map(Object.entries(record));
  return {
    get: () => [...values].map(([name, value]) => ({ name, value })),
    set: (name, value) => {
      if (!values.has(name)) return false;
      values.set(name, value);
      return true;
    },
  };
}

export interface GpsSensorSettingsOptions {
  /** `gps_detected`: false hides `gps` from the list and refuses `gps` sets (`gps_interval` is still accepted). Default true. */
  detected?: boolean;
  /** `gps_active` at boot. Default false (off until set; PERSISTANT_GPS boards start it, upstream EnvironmentSensorManager.cpp:782-792). */
  active?: boolean;
  /** `gps_update_interval_sec` at boot. Default 1 (upstream src/helpers/sensors/EnvironmentSensorManager.h:24). */
  intervalSec?: number;
}

/** The settings of a board with a GPS (`gpsSensorSettings`); `active` and `intervalSec` are live and mutable. */
export interface GpsSensorSettings extends SensorSettings {
  detected: boolean;
  /** `gps_active`, listed as `gps` = "1" / "0". */
  active: boolean;
  /** `gps_update_interval_sec`, set through the write-only `gps_interval`. */
  intervalSec: number;
}

/**
 * EnvironmentSensorManager on a board built with ENV_INCLUDE_GPS (upstream
 * src/helpers/sensors/EnvironmentSensorManager.cpp:702-744 @ companion-v1.18.0):
 * - lists only `gps` (when detected), reported as "1" or "0" whatever was written;
 * - `gps` = "0" stops the GPS, any other value starts it (refused when no GPS is detected);
 * - `gps_interval` is write-only: `atoi(value)` as uint32, 0 → 1.
 */
export function gpsSensorSettings(opts: GpsSensorSettingsOptions = {}): GpsSensorSettings {
  const s: GpsSensorSettings = {
    detected: opts.detected ?? true,
    active: opts.active ?? false,
    intervalSec: opts.intervalSec ?? 1,
    get: () => (s.detected ? [{ name: 'gps', value: s.active ? '1' : '0' }] : []),
    set: (name, value) => {
      if (s.detected && name === 'gps') {
        s.active = value !== '0';
        return true;
      }
      if (name === 'gps_interval') {
        const sec = cAtoi(value) >>> 0;
        s.intervalSec = sec > 0 ? sec : 1;
        return true;
      }
      return false;
    },
  };
  return s;
}

/** `getSettingByKey` (fw: helpers-SensorManager.h:28-36): the first readable setting with this name. */
export function sensorSettingByKey(settings: SensorSettings, key: string): string | undefined {
  return settings.get().find((s) => s.name === key)?.value;
}

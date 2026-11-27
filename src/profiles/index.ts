/**
 * Firmware profiles (DESIGN §10, docs/M3-CONTRACTS.md §6): registry, resolution and section defaults.
 *
 * Implemented by the architect; owner after hand-off: profiles. `src/radio/profile.ts` re-exports this module
 * for M2 compatibility.
 */
import { FW_1_17_PROFILE } from './fw-1.17.js';
import { FW_1_18_FEATURES, FW_1_18_PROFILE, FW_1_18_REPEATER, FW_1_18_SENSOR } from './fw-1.18.js';
import type { CompanionFeatures, RadioProfile, RepeaterProfile, SensorProfile } from './types.js';

export {
  FW_1_17_COMMANDS,
  FW_1_17_FEATURES,
  FW_1_17_PROFILE,
  FW_1_17_REPEATER,
  FW_1_17_SENSOR,
} from './fw-1.17.js';
export { FW_1_18_FEATURES, FW_1_18_PROFILE, FW_1_18_REPEATER, FW_1_18_SENSOR } from './fw-1.18.js';
export type * from './types.js';

export const DEFAULT_RADIO_PROFILE: RadioProfile = FW_1_18_PROFILE;

/** Profiles by name. */
export const RADIO_PROFILES: Readonly<Record<string, RadioProfile>> = Object.freeze({
  'fw-1.18': FW_1_18_PROFILE,
  'fw-1.17': FW_1_17_PROFILE,
});

/** Resolve a profile option; throws for unknown names. */
export function resolveProfile(profile: string | RadioProfile | undefined): RadioProfile {
  if (profile === undefined) return DEFAULT_RADIO_PROFILE;
  if (typeof profile === 'object') return profile;
  const p = RADIO_PROFILES[profile];
  if (!p) throw new TypeError(`unknown firmware profile "${profile}" (known: ${Object.keys(RADIO_PROFILES).join(', ')})`);
  return p;
}

/** The profile's companion behaviour switches, missing fields filled with the fw-1.18 behaviour. */
export function companionFeatures(profile: RadioProfile): CompanionFeatures {
  return { ...FW_1_18_FEATURES, ...profile.features };
}

/** The profile's repeater section (fw-1.18 repeater when absent). */
export function repeaterProfile(profile: RadioProfile): RepeaterProfile {
  return profile.repeater ?? FW_1_18_REPEATER;
}

/** The profile's sensor section (fw-1.18 sensor when absent). */
export function sensorProfile(profile: RadioProfile): SensorProfile {
  return profile.sensor ?? FW_1_18_SENSOR;
}

/** SET_PATH_HASH_MODE values the profile accepts (default 0..2). */
export function pathHashModes(profile: RadioProfile): readonly number[] {
  return profile.pathHashModes ?? [0, 1, 2];
}

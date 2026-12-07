/**
 * Firmware profiles (DESIGN §10, docs/M3-CONTRACTS.md §6): registry, resolution and section defaults.
 *
 * Implemented by the architect; owner after hand-off: profiles. `src/radio/profile.ts` re-exports this module
 * for M2 compatibility.
 */
import type { CommandType } from '../codec/index.js';
import { FW_1_17_PROFILE } from './fw-1.17.js';
import { FW_1_18_PROFILE } from './fw-1.18.js';
import { FW_1_19_COMMANDS, FW_1_19_FEATURES, FW_1_19_PROFILE, FW_1_19_REPEATER, FW_1_19_SENSOR } from './fw-1.19.js';
import type { CompanionFeatures, RadioProfile, RepeaterProfile, SensorProfile } from './types.js';

export {
  FW_1_17_COMMANDS,
  FW_1_17_FEATURES,
  FW_1_17_PROFILE,
  FW_1_17_REPEATER,
  FW_1_17_SENSOR,
} from './fw-1.17.js';
export {
  FW_1_18_COMMANDS,
  FW_1_18_FEATURES,
  FW_1_18_PROFILE,
  FW_1_18_REPEATER,
  FW_1_18_SENSOR,
} from './fw-1.18.js';
export {
  FW_1_19_COMMANDS,
  FW_1_19_FEATURES,
  FW_1_19_PROFILE,
  FW_1_19_REPEATER,
  FW_1_19_SENSOR,
} from './fw-1.19.js';
export type * from './types.js';

export const DEFAULT_RADIO_PROFILE: RadioProfile = FW_1_19_PROFILE;

/** Profiles by name. */
export const RADIO_PROFILES: Readonly<Record<string, RadioProfile>> = Object.freeze({
  'fw-1.19': FW_1_19_PROFILE,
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

/**
 * The profile's companion behaviour switches, missing fields filled with the fw-1.19 behaviour. A field set to
 * `undefined` counts as missing (a plain spread would copy the `undefined` over the default); `false` / `0` are kept.
 */
export function companionFeatures(profile: RadioProfile): CompanionFeatures {
  const overrides = Object.entries(profile.features ?? {}).filter(([, v]) => v !== undefined);
  return { ...FW_1_19_FEATURES, ...Object.fromEntries(overrides) };
}

/**
 * The profile's repeater section (fw-1.19 repeater when absent). Not merged with the defaults: the section is a whole
 * object, and every optional switch is read as `!== false` / `=== false` / `??`, so an undefined field already means
 * the documented default.
 */
export function repeaterProfile(profile: RadioProfile): RepeaterProfile {
  return profile.repeater ?? FW_1_19_REPEATER;
}

/** The profile's sensor section (fw-1.19 sensor when absent; undefined fields read as in `repeaterProfile`). */
export function sensorProfile(profile: RadioProfile): SensorProfile {
  return profile.sensor ?? FW_1_19_SENSOR;
}

/** SET_PATH_HASH_MODE values the profile accepts (default 0..2). */
export function pathHashModes(profile: RadioProfile): readonly number[] {
  return profile.pathHashModes ?? [0, 1, 2];
}

/**
 * A copy of `profile` (name or object) whose firmware lacks `types`: the dispatcher answers them ERR UNSUPPORTED_CMD
 * with no warning, as firmware does for a command it does not have. The base set is the profile's own `commands`
 * (every codec command when undefined), so `withoutCommands('fw-1.18', ['GET_STATS'])` keeps RUN_CLI_COMMAND and
 * `withoutCommands('fw-1.17', …)` does not add it. The id gets one `-TYPE` suffix per removed command (e.g.
 * `'fw-1.18-GET_STATS'`); types the base already lacks change nothing. Throws for names the codec does not know.
 */
export function withoutCommands(profile: string | RadioProfile, types: readonly CommandType[]): RadioProfile {
  const base = resolveProfile(profile);
  const commands = new Set(base.commands ?? FW_1_19_COMMANDS);
  const removed: CommandType[] = [];
  for (const type of types) {
    if (!FW_1_19_COMMANDS.has(type)) throw new TypeError(`unknown command type "${type}"`);
    if (commands.delete(type)) removed.push(type);
  }
  return Object.freeze({ ...base, id: [base.id, ...removed].join('-'), commands });
}

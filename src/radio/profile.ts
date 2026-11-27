/**
 * Built-in firmware profile(s) for M2. The full profile system (`fw-1.17`, command subsets, login shapes)
 * is M4 (DESIGN §10) and will move to src/profiles/; until then this is the single source.
 */
import { COMPANION_DEFAULTS, COMPANION_LIMITS } from '../constants/companion.js';
import type { RadioProfile } from './types.js';

/**
 * Companion firmware v1.18.0 (FIRMWARE_VER_CODE 14). Build-flag limits use the typical companion build
 * values (MAX_CONTACTS 350, MAX_GROUP_CHANNELS 40) since the source has no default for the latter; the offline
 * queue uses the source default 16 (fw: companion_radio-MyMesh.h:61-63).
 */
export const FW_1_18_PROFILE: RadioProfile = Object.freeze({
  id: 'fw-1.18',
  fwVerCode: COMPANION_DEFAULTS.FIRMWARE_VER_CODE,
  fwVersion: COMPANION_DEFAULTS.FIRMWARE_VERSION,
  buildDate: COMPANION_DEFAULTS.FIRMWARE_BUILD_DATE,
  manufacturer: 'Mock Radio',
  maxContacts: COMPANION_LIMITS.MAX_CONTACTS_TYPICAL_BUILD,
  maxGroupChannels: COMPANION_LIMITS.MAX_GROUP_CHANNELS,
  offlineQueueSize: COMPANION_LIMITS.OFFLINE_QUEUE_SIZE,
  maxTxPowerDbm: COMPANION_LIMITS.TX_POWER_MAX_DBM,
  // -D ENABLE_PRIVATE_KEY_IMPORT=1 / EXPORT=1 in the shared build env (upstream platformio.ini:33-34 @ companion-v1.18.0)
  privateKeyExport: true,
  privateKeyImport: true,
});

export const DEFAULT_RADIO_PROFILE = FW_1_18_PROFILE;

/** Profiles by name. */
export const RADIO_PROFILES: Readonly<Record<string, RadioProfile>> = Object.freeze({
  'fw-1.18': FW_1_18_PROFILE,
});

/** Resolve a profile option; throws for unknown names. */
export function resolveProfile(profile: string | RadioProfile | undefined): RadioProfile {
  if (profile === undefined) return DEFAULT_RADIO_PROFILE;
  if (typeof profile === 'object') return profile;
  const p = RADIO_PROFILES[profile];
  if (!p) throw new TypeError(`unknown firmware profile "${profile}" (known: ${Object.keys(RADIO_PROFILES).join(', ')})`);
  return p;
}

/**
 * Shared CLI prefs helper.
 */
import type { CliState } from './types.js';

/**
 * `CommonCLI::savePrefs()` (fw: helpers-CommonCLI.cpp:160-168): a manually configured node turns the local
 * advert timer off when it is under 60 minutes (`advert_interval * 2 < MIN_LOCAL_ADVERT_INTERVAL`), then persists
 * (prefs are live state in the mock, so persisting is a no-op). Runs after every prefs-changing command, so the
 * fresh-install default `advert.interval` of 2 minutes reads back as 0 after the first `set …`, like firmware.
 */
export function savePrefs(state: Pick<CliState, 'prefs'>): void {
  if (state.prefs.advertInterval * 2 < 60) state.prefs.advertInterval = 0; // :163-165
}

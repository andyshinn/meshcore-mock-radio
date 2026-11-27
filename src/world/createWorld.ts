/**
 * `createWorld` — the package's front door (DESIGN §8, docs/M2-CONTRACTS.md §1.1).
 */

import { parseDuration } from '../clock/duration.js';
import { createClock } from '../clock/index.js';
import { resolveProfile } from '../radio/profile.js';
import type { WorldOptions } from './types.js';
import { World } from './world.js';

/**
 * Build a World:
 * - clock: `createClock(opts.clock ?? 'virtual', opts.clockOptions)`; the world owns (and `stop()` disposes)
 *   the clock only when the caller did not pass a ready `Clock`.
 * - seed: `opts.seed ?? 1` (uint32).
 * - profile: `resolveProfile(opts.profile)` (default `'fw-1.18'`).
 * - strict: `opts.strict ?? false`; hopLatencyMs: `parseDuration(opts.hopLatency ?? 300)`, must be ≥ 0.
 *
 * No timers are started and no node exists until the caller creates one.
 */
export function createWorld(opts: WorldOptions = {}): World {
  const seed = opts.seed ?? 1;
  if (!Number.isFinite(seed)) throw new TypeError(`createWorld: seed must be a finite number (got ${String(seed)})`);
  const hopLatencyMs = parseDuration(opts.hopLatency ?? 300);
  if (!(hopLatencyMs >= 0)) throw new RangeError(`createWorld: hopLatency must be >= 0 (got ${String(opts.hopLatency)})`);
  // Resolve everything that can throw before building a clock, so a bad option never leaks one.
  const profile = resolveProfile(opts.profile);
  const ownsClock = typeof opts.clock !== 'object';
  const clock = createClock(opts.clock ?? 'virtual', opts.clockOptions ?? {});
  return new World({
    clock,
    ownsClock,
    seed: seed >>> 0,
    profile,
    strict: opts.strict ?? false,
    hopLatencyMs,
  });
}

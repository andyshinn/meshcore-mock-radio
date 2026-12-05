import { RealClock } from './real.js';
import type { Clock } from './types.js';
import { VirtualClock, type VirtualClockOptions } from './virtual.js';
import { VitestClock, type VitestClockOptions } from './vitest.js';

export { parseDuration } from './duration.js';
export { RealClock } from './real.js';
export type { Clock, Duration, TimerHandle } from './types.js';
export {
  DEFAULT_MICROTASK_ROUNDS,
  DEFAULT_VIRTUAL_START_TIME,
  type RunAllOptions,
  VirtualClock,
  type VirtualClockOptions,
} from './virtual.js';
export { type VitestAdvancer, VitestClock, type VitestClockOptions, type VitestSystemTimeSetter } from './vitest.js';

export type ClockKind = Clock['kind'];

/** Options for {@link createClock}; each clock kind reads the fields it understands. */
export type CreateClockOptions = VirtualClockOptions & VitestClockOptions;

/**
 * Build a clock by kind, or pass an existing `Clock` through unchanged.
 * Default kind is `'virtual'`.
 */
export function createClock(clock: ClockKind | Clock = 'virtual', opts: CreateClockOptions = {}): Clock {
  if (typeof clock === 'object') return clock;
  switch (clock) {
    case 'virtual':
      return new VirtualClock({ startTime: opts.startTime, microtaskRounds: opts.microtaskRounds });
    case 'real':
      return new RealClock();
    case 'vitest':
      return new VitestClock({ advance: opts.advance, startTime: opts.startTime, setSystemTime: opts.setSystemTime });
    default:
      throw new TypeError(`createClock: unknown clock kind "${String(clock)}"`);
  }
}

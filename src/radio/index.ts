/**
 * MockRadio and its building blocks (docs/M2-CONTRACTS.md §1.4, §3).
 */
export * from './airtime.js';
export type { CompanionCliPrefs } from './cli.js';
export type * from './context.js';
export { type DispatchEnv, dispatchCommand, getHandler, HANDLERS, isStrictModeError, mergeHandlers } from './dispatcher.js';
export * from './gps.js';
export { isValidClientRepeatFreq, repeatFreqRanges } from './handlers/device.js';
export * from './profile.js';
export { MockRadio } from './radio.js';
export * from './state.js';
export type * from './types.js';

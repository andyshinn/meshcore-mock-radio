/**
 * World module barrel: the medium, node base class and remote node models (DESIGN §4.4, §4.6).
 */
export { createWorld } from './createWorld.js';
export { BaseNode, type NodeDefaults, NodeRtc } from './node.js';
export {
  CompanionNode,
  type CompanionPeer,
  RETURN_PATH_RETRY_DELAY_MS,
  TXT_ACK_DELAY_MS,
} from './nodes/companion.js';
export {
  isFloodHopLimitExceeded,
  REPEATER_DEFAULTS,
  type RepeaterClient,
  type RepeaterCliHandler,
  type RepeaterLoginHook,
  RepeaterNode,
  type RepeaterRequestHandler,
} from './nodes/repeater.js';
export { ClockTimerScope } from './timers.js';
export type * from './types.js';
export { StrictModeError, World, type WorldInit } from './world.js';

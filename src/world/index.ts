/**
 * World module barrel: the medium, node base class and remote node models (DESIGN §4.4, §4.6), the repeater
 * remote-admin modules and CayenneLPP (M3).
 */
export { createWorld } from './createWorld.js';
export * from './lpp.js';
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
  type RepeaterRequest,
  type RepeaterRequestHandler,
  type RepeaterRequestHandlerSync,
} from './nodes/repeater.js';
export {
  defaultSensorPrefs,
  type ResolvedSensorProfile,
  SENSOR_DEFAULT_PASSWORD,
  SENSOR_DEFAULTS,
  SENSOR_PERM,
  type SensorCliHandler,
  type SensorCliOverride,
  SensorNode,
} from './nodes/sensor.js';
export * from './repeater/index.js';
export * from './sensorSettings.js';
export { ClockTimerScope } from './timers.js';
export type * from './types.js';
export { DEFAULT_ADVANCE_STEP_MS, StrictModeError, World, type WorldInit } from './world.js';

/**
 * Repeater remote-admin modules (DESIGN §5, docs/M3-CONTRACTS.md §2). Barrel — owned by repeater-core.
 */
export * from './acl.js';
export * from './anon.js';
export {
  CLI_COMMANDS,
  type CliResult,
  NOT_IMPLEMENTED_PREFIX,
  notImplementedCommands,
  runCli,
  runCliResult,
  UNKNOWN_COMMAND_REPLY,
} from './cli/index.js';
export { handleRadioPrefsCommand } from './cli/radioPrefs.js';
export type * from './cli/types.js';
export * from './control.js';
export * from './deferred.js';
export * from './login.js';
export * from './neighbours.js';
export * from './regions.js';
export * from './requests.js';
export * from './routing.js';
export * from './state.js';
export * from './text.js';
export type * from './types.js';

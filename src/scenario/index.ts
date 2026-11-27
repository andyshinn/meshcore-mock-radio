/**
 * Scenario module barrel (DESIGN §8–§9, docs/M3-CONTRACTS.md §4): builder, YAML / JSON loader + validator, the
 * JSON Schema, and the runner behind `world.play`.
 */
export { buildScenario, createScenarioBuilder } from './builder.js';
export {
  createWorldFromScenario,
  loadScenario,
  parseScenario,
  ScenarioValidationError,
  validateScenario,
} from './loader.js';
export { compileScenario, DEFAULT_LINK, playScenario, runScenario, ScenarioStepError } from './runner.js';
export { SCENARIO_SCHEMA, SCENARIO_SCHEMA_ID } from './schema.js';
export type * from './types.js';
export { formatIssue } from './validate.js';

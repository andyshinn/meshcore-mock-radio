/**
 * @andyshinn/meshcore-mock-radio — public entry point.
 *
 * Keep this file a flat list of export lines; each module owner appends theirs. Every name is
 * exported once: modules that share a firmware constant re-export the single source
 * (src/crypto/constants.ts re-exports src/constants/packet.ts).
 */

import { createRequire } from 'node:module';

/** Replaced with package.json `version` by the build (vite.config.ts) and by vitest.config.ts. */
declare const __PKG_VERSION__: string | undefined;

/**
 * Package version: package.json `version`. The build inlines it (`__PKG_VERSION__`, re-read after the release job's
 * `pnpm version`), so the published bundle reads nothing at runtime; running the TypeScript sources directly (tsx)
 * falls back to reading ../package.json.
 */
export const VERSION: string =
  typeof __PKG_VERSION__ === 'string'
    ? __PKG_VERSION__
    : (createRequire(import.meta.url)('../package.json') as { version: string }).version;

export * from './clock/index.js';
export * from './codec/index.js';
export * from './constants/index.js';
export * from './crypto/index.js';
export * from './mesh/index.js';
export * from './packet/index.js';
export * from './profiles/index.js';
export * from './radio/index.js';
export * from './scenario/index.js';
export * from './serve/index.js';
export * from './testing/index.js';
export * from './transports/index.js';
export * from './util/bytes.js';
export * from './util/events.js';
export * from './util/prng.js';
export * from './world/index.js';

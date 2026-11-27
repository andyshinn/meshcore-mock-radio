/**
 * Writes `schema/scenario.schema.json` from `SCENARIO_SCHEMA` (src/scenario/schema.ts — the single source).
 *
 *   pnpm schema            regenerate
 *   pnpm schema --check    exit 1 when the file is missing or stale (CI / tests)
 *
 * Implemented by the architect; owner after hand-off: scenario.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCENARIO_SCHEMA } from '../src/scenario/schema.js';

export const SCHEMA_FILE = join(dirname(fileURLToPath(import.meta.url)), '..', 'schema', 'scenario.schema.json');

/** The exact file contents (2-space JSON + trailing newline). */
export function renderSchema(): string {
  return `${JSON.stringify(SCENARIO_SCHEMA, null, 2)}\n`;
}

function main(argv: readonly string[]): number {
  const text = renderSchema();
  if (argv.includes('--check')) {
    let current = '';
    try {
      current = readFileSync(SCHEMA_FILE, 'utf8');
    } catch {
      // missing → stale
    }
    if (current !== text) {
      process.stderr.write(`${SCHEMA_FILE} is out of date; run \`pnpm schema\`\n`);
      return 1;
    }
    return 0;
  }
  mkdirSync(dirname(SCHEMA_FILE), { recursive: true });
  writeFileSync(SCHEMA_FILE, text);
  process.stdout.write(`wrote ${SCHEMA_FILE}\n`);
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}

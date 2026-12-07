/**
 * Derives the firmware facts the test suite checks against from a fetched firmware tree (`pnpm firmware:fetch`,
 * docs/firmware/PROVENANCE.md) and writes them to `tests/fixtures/firmware/*.json`, so `pnpm test` needs no
 * firmware sources (and no network):
 *
 * - `companion-defines.json`: the `#define CMD_* / RESP_* / PUSH_CODE_*` tables of
 *   fw: companion_radio-MyMesh.cpp:9-133 (tests/codec/coverage.test.ts).
 * - `cli-keywords.json`: every command keyword of the v1.18.0 and v1.19.0 repeater CLI grammars with file, line,
 *   build-flag branch and serial-only guard, plus the string literals on each comparison line of the scanned functions so
 *   `fw:` / `fw-1.19:` cites in the CLI table can be checked (tests/world/repeater/cli-catalog.test.ts).
 *
 *   pnpm firmware:fixtures            regenerate (needs a fetched tree)
 *   pnpm firmware:fixtures --check    exit 1 when a fixture is missing or stale
 *
 * tests/meta/firmware-fixtures.test.ts runs the `--check` comparison whenever a fetched tree is present.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
/** Where `scripts/fetch-firmware.sh` puts the sources (v1.18.0 at the top, v1.19.0 under `v1.19.0/`). */
export const FIRMWARE_DIR = join(ROOT, 'docs', 'firmware');
export const FIXTURE_DIR = join(ROOT, 'tests', 'fixtures', 'firmware');

// ---------------------------------------------------------------------------------------------------------------
// Fetched tree

/** `docs/firmware/SHA256SUMS` → { local path: sha256 hex }. */
export function recordedChecksums(fwDir = FIRMWARE_DIR): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(join(fwDir, 'SHA256SUMS'), 'utf8').split('\n')) {
    const m = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
    if (m) out[m[2] as string] = m[1] as string;
  }
  return out;
}

/** True when every file listed in SHA256SUMS exists (it may still be the wrong bytes: see `checksumMismatches`). */
export function firmwarePresent(fwDir = FIRMWARE_DIR): boolean {
  return Object.keys(recordedChecksums(fwDir)).every((f) => existsSync(join(fwDir, f)));
}

/** Local paths whose bytes differ from SHA256SUMS (missing files included). */
export function checksumMismatches(fwDir = FIRMWARE_DIR): string[] {
  return Object.entries(recordedChecksums(fwDir))
    .filter(([f, sum]) => {
      const p = join(fwDir, f);
      return !existsSync(p) || createHash('sha256').update(readFileSync(p)).digest('hex') !== sum;
    })
    .map(([f]) => f);
}

function firmwareLines(fwDir: string, path: string): string[] {
  return readFileSync(join(fwDir, path), 'utf8').split('\n');
}

// ---------------------------------------------------------------------------------------------------------------
// companion-defines.json

export interface CompanionDefines {
  CMD: Record<string, number>;
  RESP: Record<string, number>;
  PUSH: Record<string, number>;
}

/** `#define <prefix><NAME> <value>` from fw: companion_radio-MyMesh.cpp → { NAME: value }, in file order. */
function fwDefines(text: string, prefix: RegExp): Record<string, number> {
  const out: Record<string, number> = {};
  const re = new RegExp(`^#define\\s+${prefix.source}(\\w+)\\s+(0x[0-9a-fA-F]+|\\d+)\\b`, 'gm');
  for (const m of text.matchAll(re)) out[m[1] as string] = Number(m[2]);
  return out;
}

export function extractCompanionDefines(fwDir = FIRMWARE_DIR): CompanionDefines {
  const text = readFileSync(join(fwDir, 'companion_radio-MyMesh.cpp'), 'utf8');
  return {
    CMD: fwDefines(text, /CMD_/),
    // RESP_ALLOWED_REPEAT_FREQ lacks the _CODE_ infix in firmware (fw: companion_radio-MyMesh.cpp:101).
    RESP: fwDefines(text, /RESP_(?:CODE_)?/),
    PUSH: fwDefines(text, /PUSH_CODE_/),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// cli-keywords.json

export type CliKind = 'top' | 'get' | 'set' | 'region' | 'repeater' | 'radio';
export type CliBuild = 'base' | 'gps' | 'bridge' | 'lr2021' | 'guard';

export interface FwKeyword {
  kind: CliKind;
  /** The literal as firmware compares it (may end with a space). */
  literal: string;
  /** Firmware file name (without the `v1.19.0/` directory). */
  file: string;
  /** 1-based line of the comparison. */
  line: number;
  build: CliBuild;
  /** `sender_timestamp == 0 &&` guard on the branch. */
  serial: boolean;
}

/** One release's grammar: the keywords, and `literals[file][line]` = the string literals on each scanned line. */
export interface CliGrammar {
  keywords: FwKeyword[];
  literals: Record<string, Record<string, string[]>>;
}

export interface CliKeywords {
  'fw-1.18': CliGrammar;
  'fw-1.19': CliGrammar;
}

/** 1-based [start, end] of a top-level function body, by its signature prefix. */
function functionRange(lines: string[], signature: string): [number, number] {
  const start = lines.findIndex((l) => l.startsWith(signature));
  if (start < 0) throw new Error(`firmware function not found: ${signature}`);
  const end = lines.findIndex((l, i) => i > start && l === '}');
  return [start + 1, end + 1];
}

/** Which build-flag branch line `n` (1-based) sits in. */
function buildAt(lines: string[], n: number): CliBuild {
  const stack: string[] = [];
  for (let i = 0; i < n - 1; i++) {
    const l = (lines[i] as string).trim();
    if (/^#if/.test(l)) stack.push(l);
    else if (/^#el/.test(l)) stack[stack.length - 1] = `${stack[stack.length - 1]} ${l}`;
    else if (/^#endif/.test(l)) stack.pop();
  }
  const active = stack.join(' ');
  if (active.includes('GPS_GUARD')) return 'guard';
  if (active.includes('ENV_INCLUDE_GPS')) return 'gps';
  if (active.includes('BRIDGE')) return 'bridge';
  if (active.includes('USE_LR2021')) return 'lr2021';
  return 'base';
}

const STRING_LITERAL = /"((?:[^"\\]|\\.)*)"/g;
const COMPARISON = /\b(?:memcmp|strcmp|strncmp|strcasecmp)\(/;

interface Scan {
  file: string;
  signature: string;
  kind: CliKind;
  re: RegExp;
  /** Drop these literals (e.g. `get ` / `set `, which dispatch to the get/set tables). */
  skip?: string[];
}

function extractGrammar(fwDir: string, dir: string, scans: Scan[]): CliGrammar {
  const keywords: FwKeyword[] = [];
  const literals: Record<string, Record<string, string[]>> = {};
  for (const { file, signature, kind, re, skip = [] } of scans) {
    const lines = firmwareLines(fwDir, `${dir}${file}`);
    const [start, end] = functionRange(lines, signature);
    literals[file] ??= {};
    const lits = literals[file];
    for (let n = start; n <= end; n++) {
      const text = lines[n - 1] as string;
      // only comparison lines: the literals a CLI table cite must point at, not reply strings
      const onLine = COMPARISON.test(text) ? [...text.matchAll(STRING_LITERAL)].map((m) => m[1] as string) : [];
      if (onLine.length > 0) lits[String(n)] = onLine;
      for (const m of text.matchAll(re)) {
        if (skip.includes(m[1] as string)) continue;
        keywords.push({
          kind,
          literal: m[1] as string,
          file,
          line: n,
          build: buildAt(lines, n),
          serial: text.includes('sender_timestamp == 0'),
        });
      }
    }
  }
  for (const [file, byLine] of Object.entries(literals)) {
    literals[file] = Object.fromEntries(Object.entries(byLine).sort(([a], [b]) => Number(a) - Number(b)));
  }
  return { keywords, literals };
}

const CLI = 'helpers-CommonCLI.cpp';
const RPT = 'simple_repeater-MyMesh.cpp';
const COMMAND = /(?:memcmp|strcmp)\(command, "([^"]+)"/g;

export function extractCliKeywords(fwDir = FIRMWARE_DIR): CliKeywords {
  return {
    'fw-1.18': extractGrammar(fwDir, '', [
      // fw: simple_repeater-MyMesh.cpp:1198-1287
      { file: RPT, signature: 'void MyMesh::handleCommand(', kind: 'repeater', re: COMMAND },
      // fw: helpers-CommonCLI.cpp:183-484 (`get ` / `set ` dispatch to the tables below)
      { file: CLI, signature: 'void CommonCLI::handleCommand(', kind: 'top', re: COMMAND, skip: ['get ', 'set '] },
      // fw: helpers-CommonCLI.cpp:701-835
      { file: CLI, signature: 'void CommonCLI::handleGetCmd(', kind: 'get', re: /memcmp\(config, "([^"]+)"/g },
      // fw: helpers-CommonCLI.cpp:486-699 — keys end with a space; `loop.detect` values ("off", …) don't
      { file: CLI, signature: 'void CommonCLI::handleSetCmd(', kind: 'set', re: /memcmp\(config, "([^"]+ )"/g },
      // fw: helpers-CommonCLI.cpp:889-1027
      { file: CLI, signature: 'void CommonCLI::handleRegionCmd(', kind: 'region', re: /strncmp\(cmd, "region (def)"/g },
      { file: CLI, signature: 'void CommonCLI::handleRegionCmd(', kind: 'region', re: /strcmp\(parts\[1\], "([^"]+)"\)/g },
    ]),
    // fw-1.19: same functions, plus CommonGpsPrefs and CommonRadioPrefs (fetched for 1.19; a hand fixture for 1.18)
    'fw-1.19': extractGrammar(fwDir, 'v1.19.0/', [
      { file: RPT, signature: 'void MyMesh::handleCommand(', kind: 'repeater', re: COMMAND },
      { file: CLI, signature: 'void CommonCLI::handleCommand(', kind: 'top', re: COMMAND, skip: ['get ', 'set '] },
      // fw-1.19: helpers-CommonGpsPrefs.cpp:81-319
      { file: 'helpers-CommonGpsPrefs.cpp', signature: 'bool CommonGpsPrefs::handleCommand(', kind: 'top', re: COMMAND },
      { file: CLI, signature: 'void CommonCLI::handleGetCmd(', kind: 'get', re: /memcmp\(config, "([^"]+)"/g },
      // `set ro.password` is matched without the trailing space (fw-1.19: helpers-CommonCLI.cpp:502)
      { file: CLI, signature: 'void CommonCLI::handleSetCmd(', kind: 'set', re: /memcmp\(config, "([^"]+ |ro\.password)"/g },
      { file: CLI, signature: 'void CommonCLI::handleRegionCmd(', kind: 'region', re: /strncmp\(cmd, "region (def)"/g },
      { file: CLI, signature: 'void CommonCLI::handleRegionCmd(', kind: 'region', re: /strcmp\(parts\[1\], "([^"]+)"\)/g },
      {
        file: 'helpers-CommonRadioPrefs.cpp',
        signature: 'bool CommonRadioPrefs::handleCommand(',
        kind: 'radio',
        re: COMMAND,
      },
    ]),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Fixture files

/** Fixture file name → exact contents (2-space JSON + trailing newline). */
export function renderFirmwareFixtures(fwDir = FIRMWARE_DIR): Record<string, string> {
  const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;
  return {
    'companion-defines.json': json(extractCompanionDefines(fwDir)),
    'cli-keywords.json': json(extractCliKeywords(fwDir)),
  };
}

/** Fixture files that are missing or differ from what the fetched tree yields. */
export function staleFirmwareFixtures(fwDir = FIRMWARE_DIR, fixtureDir = FIXTURE_DIR): string[] {
  return Object.entries(renderFirmwareFixtures(fwDir))
    .filter(([name, text]) => {
      const p = join(fixtureDir, name);
      return !existsSync(p) || readFileSync(p, 'utf8') !== text;
    })
    .map(([name]) => name);
}

function main(argv: readonly string[]): number {
  const bad = checksumMismatches();
  if (bad.length > 0) {
    process.stderr.write(
      `docs/firmware is missing or differs from SHA256SUMS (${bad.join(', ')}); run \`pnpm firmware:fetch\`\n`,
    );
    return 1;
  }
  if (argv.includes('--check')) {
    const stale = staleFirmwareFixtures();
    if (stale.length > 0) {
      process.stderr.write(`out of date: ${stale.join(', ')}; run \`pnpm firmware:fixtures\`\n`);
      return 1;
    }
    return 0;
  }
  mkdirSync(FIXTURE_DIR, { recursive: true });
  for (const [name, text] of Object.entries(renderFirmwareFixtures())) {
    writeFileSync(join(FIXTURE_DIR, name), text);
    process.stdout.write(`wrote ${join(FIXTURE_DIR, name)}\n`);
  }
  return 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = main(process.argv.slice(2));
}

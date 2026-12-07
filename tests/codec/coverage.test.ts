/**
 * Codec coverage gate: every companion code the firmware defines has a codec in the dispatcher.
 *
 * Two sources are checked: the constants in src/constants/companion.ts, and the `#define`s of the firmware itself
 * (fw: companion_radio-MyMesh.cpp:9-68 CMD_*, :75-104 RESP_CODE_*, :117-133 PUSH_CODE_*), so a constant missing
 * from companion.ts is caught too. The defines come from tests/fixtures/firmware/companion-defines.json, extracted
 * from the fetched firmware by scripts/gen-firmware-fixtures.ts (tests/meta/firmware-fixtures.test.ts keeps it current).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CompanionDefines } from '../../scripts/gen-firmware-fixtures.js';
import {
  commandCodecs,
  commandTypeOf,
  decodeCommand,
  frameCodecs,
  frameKind,
  frameTypeOf,
  getCommandCodec,
  isCodecError,
} from '../../src/codec/index.js';
import { CMD, CMD_ALIASES, type CmdAlias, canonicalCmdName, ERR_CODE, PUSH, RESP } from '../../src/constants/companion.js';

/**
 * Codes deliberately without a codec, each with a firmware-cited reason. Empty: firmware v1.18.0 handles
 * every CMD_* in `handleCmdFrame` and every RESP_CODE_* / PUSH_CODE_* is written somewhere, so all have codecs.
 */
const MISSING_COMMANDS: Record<string, string> = {};
const MISSING_FRAMES: Record<string, string> = {};

/** `#define CMD_* / RESP_* / PUSH_CODE_*` of fw: companion_radio-MyMesh.cpp, prefixes stripped, in file order. */
const FW: CompanionDefines = JSON.parse(
  readFileSync(new URL('../fixtures/firmware/companion-defines.json', import.meta.url), 'utf8'),
);
const FW_CMD = FW.CMD;
// RESP_ALLOWED_REPEAT_FREQ lacks the _CODE_ infix in firmware (fw: companion_radio-MyMesh.cpp:101).
const FW_RESP = FW.RESP;
const FW_PUSH = FW.PUSH;

describe('firmware ↔ constants', () => {
  it('parsed the firmware define blocks', () => {
    expect(Object.keys(FW_CMD)).toHaveLength(59);
    expect(Object.keys(FW_RESP)).toHaveLength(30);
    expect(Object.keys(FW_PUSH)).toHaveLength(17);
  });

  it('CMD / RESP / PUSH mirror the firmware defines exactly', () => {
    expect({ ...CMD }).toEqual(FW_CMD);
    expect({ ...RESP }).toEqual(FW_RESP);
    expect({ ...PUSH }).toEqual(FW_PUSH);
  });
});

describe('command codec coverage', () => {
  it.each(Object.entries(CMD))('CMD.%s (%i) has a command codec', (name, code) => {
    if (name in MISSING_COMMANDS) {
      expect(commandCodecs.has(code)).toBe(false);
      return;
    }
    const codec = commandCodecs.get(code);
    expect(codec, `no codec for CMD.${name}`).toBeDefined();
    expect(codec?.type).toBe(name);
    expect(commandTypeOf(code)).toBe(name);
    expect(getCommandCodec(name)).toBe(codec);
  });

  it('no codec exists for a code without a CMD constant', () => {
    const known = new Set<number>(Object.values(CMD));
    for (const code of commandCodecs.keys()) expect(known.has(code)).toBe(true);
    expect(commandCodecs.size).toBe(Object.keys(CMD).length - Object.keys(MISSING_COMMANDS).length);
  });

  it('unassigned codes 44..49 and 53 decode to ERR UNSUPPORTED_CMD (fw: companion_radio-MyMesh.cpp:52, :2059-2060)', () => {
    for (const code of [44, 45, 46, 47, 48, 49, 53, 0, 67, 0x7f, 0xff]) {
      expect(commandTypeOf(code)).toBeUndefined();
      let err: unknown;
      try {
        decodeCommand(Uint8Array.of(code, 0, 0, 0));
      } catch (e) {
        err = e;
      }
      expect(isCodecError(err) && err.errCode).toBe(ERR_CODE.UNSUPPORTED_CMD);
    }
  });

  it('every meshcore-ts alias resolves to a command with a codec', () => {
    for (const alias of Object.keys(CMD_ALIASES) as CmdAlias[]) {
      const canonical = canonicalCmdName(alias);
      expect(canonical).toBeDefined();
      expect(getCommandCodec(canonical as string)?.type).toBe(canonical);
    }
  });
});

describe('frame codec coverage', () => {
  const all = [
    ...Object.entries(RESP).map(([n, c]) => [n, c, 'response'] as const),
    ...Object.entries(PUSH).map(([n, c]) => [n, c, 'push'] as const),
  ];

  it.each(all)('%s (%i) has a %s codec', (name, code, kind) => {
    if (name in MISSING_FRAMES) {
      expect(frameCodecs.has(code)).toBe(false);
      return;
    }
    const codec = frameCodecs.get(code);
    expect(codec, `no codec for ${name}`).toBeDefined();
    expect(codec?.type).toBe(name);
    expect(codec?.kind).toBe(kind);
    expect(frameTypeOf(code)).toBe(name);
    expect(frameKind(code)).toBe(kind);
  });

  it('no codec exists for a code without a RESP / PUSH constant', () => {
    const known = new Set<number>([...Object.values(RESP), ...Object.values(PUSH)]);
    for (const code of frameCodecs.keys()) expect(known.has(code)).toBe(true);
    expect(frameCodecs.size).toBe(all.length - Object.keys(MISSING_FRAMES).length);
    expect(frameKind(0x91)).toBeUndefined();
    expect(frameKind(30)).toBeUndefined();
  });
});

/**
 * Repeater CLI catalog cross-check (DESIGN §5.3, docs/M3-CONTRACTS.md §2.8): every command keyword of the
 * v1.18.0 and v1.19.0 grammars, as extracted from the firmware (helpers-CommonCLI.cpp `handleCommand` / `handleGetCmd` /
 * `handleSetCmd` / `handleRegionCmd`, simple_repeater-MyMesh.cpp `handleCommand`) plus the CommonRadioPrefs table
 * (not in the fetched v1.18.0 set — fixture below), must dispatch to a `CLI_COMMANDS` entry that is implemented
 * or replies `mock: not implemented: <cmd>` with a warning. Build-flag branches the mock board does not have
 * (`WITH_*_BRIDGE`, `USE_LR2021`, fw-1.19 `GPS_GUARD`) must fall through exactly like such a build. The v1.19.0 grammar
 * adds `CommonGpsPrefs::handleCommand` (fw-1.19: helpers-CommonGpsPrefs.cpp:81-319) and its CommonRadioPrefs is fetched.
 *
 * The keywords come from tests/fixtures/firmware/cli-keywords.json, extracted from the fetched firmware by
 * scripts/gen-firmware-fixtures.ts (`pnpm firmware:fixtures`; tests/meta/firmware-fixtures.test.ts keeps it current).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { CliKeywords, FwKeyword, CliKind as Kind } from '../../../scripts/gen-firmware-fixtures.js';
import { FW_1_18_PROFILE, FW_1_19_PROFILE, type RadioProfile } from '../../../src/profiles/index.js';
import {
  CLI_COMMANDS,
  createCliContext,
  findCliCommand,
  NOT_IMPLEMENTED_PREFIX,
  notImplementedCommands,
  UNKNOWN_COMMAND_REPLY,
} from '../../../src/world/repeater/cli/index.js';
import { makeWorld } from '../helpers.js';

const FIXTURE: CliKeywords = JSON.parse(
  readFileSync(new URL('../../fixtures/firmware/cli-keywords.json', import.meta.url), 'utf8'),
);

const CLI = 'helpers-CommonCLI.cpp';
const RPT = 'simple_repeater-MyMesh.cpp';

/** Every keyword of the v1.18.0 grammar, in firmware order (fw: simple_repeater-MyMesh.cpp:1198-1287, helpers-CommonCLI.cpp:183-1027). */
const FIRMWARE_KEYWORDS: FwKeyword[] = FIXTURE['fw-1.18'].keywords;

/** The v1.19.0 grammar (fw-1.19: same functions; plus CommonGpsPrefs and CommonRadioPrefs). */
const FIRMWARE_KEYWORDS_119: FwKeyword[] = FIXTURE['fw-1.19'].keywords;

/** Commands the mock answers `mock: not implemented: <cmd>` per release (the GPS ones: no LocationProvider model). */
const NOT_IMPLEMENTED_118 = [
  'start ota',
  'erase',
  'gps on',
  'gps off',
  'gps sync',
  'gps diag',
  'gps setloc',
  'gps advert',
  'gps',
];
const NOT_IMPLEMENTED_119 = ['start ota', 'erase', 'gps setloc'];

/**
 * `CommonRadioPrefs::handleCommand` (upstream src/helpers/CommonRadioPrefs.cpp @ repeater-v1.18.0, not in the fetched set):
 * literal and line of each branch.
 */
const RADIO_PREFS_FIXTURE: [string, number][] = [
  ['get radio', 32],
  ['set radio ', 39],
  ['get freq', 60],
  ['get af', 65],
  ['set af ', 69],
  ['get dutycycle', 81],
  ['set dutycycle ', 88],
  ['get int.thresh', 102],
  ['set int.thresh ', 106],
  ['get cad', 112],
  ['set cad ', 116],
  ['get radio.rxgain', 122],
  ['set radio.rxgain ', 126],
  ['get tx', 137],
  ['set tx ', 141],
  ['get rxdelay', 148],
  ['set rxdelay ', 152],
  ['get agc.reset.interval', 163],
  ['set agc.reset.interval ', 167],
  ['get path.hash.mode', 175],
  ['set path.hash.mode ', 179],
  ['get multi.acks', 191],
  ['set multi.acks ', 195],
  ['get txdelay', 201],
  ['set txdelay ', 205],
  ['get direct.txdelay', 216],
  ['set direct.txdelay ', 220],
];

/** The table entry name a firmware keyword maps to. */
function entryName(k: FwKeyword): string {
  const lit = k.literal.trim();
  if (k.kind === 'radio') return lit;
  if (k.kind === 'get') return `get ${lit}`;
  if (k.kind === 'set') return `set ${lit}`;
  if (k.kind === 'region') return `region ${lit}`;
  return lit;
}

/** A command line that reaches the keyword's branch. */
function sample(k: FwKeyword): string {
  if (k.kind === 'get') return `get ${k.literal}`;
  if (k.kind === 'radio') return k.literal.endsWith(' ') ? `${k.literal}1` : k.literal;
  if (k.kind === 'set') return k.literal.endsWith(' ') ? `set ${k.literal}1` : `set ${k.literal} 1`;
  if (k.kind === 'region') return `region ${k.literal} x`;
  return k.literal.endsWith(' ') ? `${k.literal}1` : k.literal;
}

/** A fresh repeater and a console (or remote) CLI context on it. */
function freshContext(senderTimestamp = 0, profile: RadioProfile = FW_1_18_PROFILE) {
  const world = makeWorld({ profile });
  const node = world.repeater({ name: 'Hilltop' });
  return { world, node, ctx: createCliContext(node, { senderTimestamp }) };
}

describe('firmware keyword extraction', () => {
  it('finds the whole v1.18.0 grammar', () => {
    const byKind = (kind: Kind) => FIRMWARE_KEYWORDS.filter((k) => k.kind === kind).map((k) => k.literal.trim());
    expect(byKind('repeater')).toEqual(['setperm', 'get acl', 'discover.neighbors']);
    expect(byKind('top')).toEqual([
      'poweroff',
      'shutdown',
      'reboot',
      'clkreboot',
      'advert.zerohop',
      'advert',
      'clock sync',
      'start ota',
      'clock',
      'time',
      'neighbors',
      'neighbor.remove',
      'tempradio',
      'password',
      'clear stats',
      'erase',
      'ver',
      'board',
      'power',
      'sensor get',
      'sensor set',
      'sensor list',
      'region',
      'gps on',
      'gps off',
      'gps sync',
      'gps diag',
      'gps setloc',
      'gps advert',
      'gps',
      'powersaving on',
      'powersaving off',
      'powersaving',
      'log start',
      'log stop',
      'log erase',
      'log',
      'stats-packets',
      'stats-radio',
      'stats-core',
    ]);
    expect(byKind('get')).toHaveLength(30);
    expect(byKind('set')).toHaveLength(23);
    expect(byKind('region')).toEqual([
      'def',
      'load',
      'save',
      'allowf',
      'denyf',
      'get',
      'home',
      'home',
      'default',
      'default',
      'put',
      'remove',
      'list',
    ]);
    const builds = new Set(FIRMWARE_KEYWORDS.map((k) => `${k.kind}:${k.literal.trim()}:${k.build}`));
    expect(builds).toContain('top:gps diag:gps');
    expect(builds).toContain('get:bridge.enabled:bridge');
    expect(builds).toContain('set:extra.sf:lr2021');
    expect(builds).toContain('get:bridge.type:base'); // the #ifdef is inside the sprintf (fw: :755-764)
    expect(builds).toContain('get:extra.sf:base');
  });
});

describe('every firmware command dispatches to an implementation or an explicit not-implemented reply', () => {
  const cases = FIRMWARE_KEYWORDS.map((k) => [`${k.file}:${k.line} ${entryName(k)} [${k.build}]`, k] as const);

  it.each(cases)('%s', (_label, k) => {
    const cmd = sample(k);
    const { world, ctx } = freshContext(0);
    const entry = findCliCommand(cmd, ctx);
    expect(entry, cmd).toBeDefined();
    const reply = entry?.run(cmd, ctx);

    if (k.build === 'bridge' || k.build === 'lr2021') {
      // Not compiled into a generic board build: the generic `get` / `set` fallbacks answer (fw: :832-834, :695-698)
      expect(entry?.name).toBe(k.kind);
      expect(reply).toBe(k.kind === 'get' ? `??: ${k.literal}` : `unknown config: ${k.literal}1`);
      return;
    }
    expect(entry?.name).toBe(entryName(k));
    expect(entry?.fw, entry?.name).toBeTruthy();
    if (k.serial) expect(entry?.flags?.serialOnly, entry?.name).toBe(true);
    if (NOT_IMPLEMENTED_118.includes(entryName(k))) {
      expect(reply).toBe(`${NOT_IMPLEMENTED_PREFIX}${cmd}`);
      expect(world.warnings.some((w) => w.message.includes(`not implemented: ${cmd}`))).toBe(true);
    } else {
      expect(reply ?? '').not.toContain(NOT_IMPLEMENTED_PREFIX);
      expect(reply).not.toBe(UNKNOWN_COMMAND_REPLY);
      expect(world.warnings).toEqual([]);
    }
    if (k.build === 'gps') expect(NOT_IMPLEMENTED_118).toContain(entryName(k)); // no LocationProvider in the mock
  });

  it.each(RADIO_PREFS_FIXTURE)('CommonRadioPrefs %s (crp:%i)', (literal, line) => {
    const cmd = literal.endsWith(' ') ? `${literal}1` : literal;
    const { ctx } = freshContext(0);
    const entry = findCliCommand(cmd, ctx);
    expect(entry?.name).toBe(literal.trim());
    expect(entry?.fw).toContain(`CommonRadioPrefs.cpp :${line}-`);
    expect(entry?.run(cmd, ctx)).not.toBe(UNKNOWN_COMMAND_REPLY);
  });

  it('serial-only commands fall through remotely like firmware', () => {
    const remote = FIRMWARE_KEYWORDS.filter((k) => k.serial && k.build === 'base');
    expect(remote.map(entryName)).toEqual([
      'get acl',
      'erase',
      'log',
      'stats-packets',
      'stats-radio',
      'stats-core',
      'get prv.key',
      'set freq',
    ]);
    for (const k of remote) {
      const { ctx } = freshContext(1_767_225_600);
      const entry = findCliCommand(sample(k), ctx);
      expect(entry?.name, sample(k)).not.toBe(entryName(k));
    }
  });

  it('the table holds nothing but firmware commands (v1.18.0 ∪ v1.19.0)', () => {
    const known = new Set([
      ...FIRMWARE_KEYWORDS.filter((k) => k.build === 'base' || k.build === 'gps').map(entryName),
      ...FIRMWARE_KEYWORDS_119.filter((k) => k.build === 'base' || k.build === 'gps').map(entryName),
      ...RADIO_PREFS_FIXTURE.map(([l]) => l.trim()),
      'get', // fw: helpers-CommonCLI.cpp:276-277 + the handleGetCmd fallback
      'set', // fw: helpers-CommonCLI.cpp:278-279 + the handleSetCmd fallback
    ]);
    const names = CLI_COMMANDS.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length); // unique
    expect(names.filter((n) => !known.has(n))).toEqual([]);
    expect([...known].filter((n) => !names.includes(n))).toEqual([]);
  });

  it('notImplementedCommands() lists the gaps of every release (the fw-1.18-only GPS gaps answer per profile)', () => {
    expect([...notImplementedCommands()].sort()).toEqual([...NOT_IMPLEMENTED_119].sort());
  });
});

describe('fw-1.19: every v1.19.0 command dispatches to an implementation or an explicit not-implemented reply', () => {
  it('finds the v1.19.0 additions', () => {
    const lits = (kind: Kind) => FIRMWARE_KEYWORDS_119.filter((k) => k.kind === kind).map((k) => k.literal.trim());
    const top = lits('top');
    for (const c of ['gps', 'gps fix', 'gps once', 'gps on', 'gps off', 'gps period', 'gps firstfix', 'gps sync']) {
      expect(top).toContain(c);
    }
    expect(top).toContain('gps fix_stats');
    expect(top).toContain('gps diag');
    expect(top).not.toContain('gps on '); // fw-1.18's catch-all `gps` prefix is gone
    expect(lits('get')).toEqual(expect.arrayContaining(['advert.loc', 'ro.password']));
    expect(lits('set')).toEqual(expect.arrayContaining(['advert.loc', 'ro.password', 'guest.password']));
    expect(lits('radio')).toHaveLength(27);
    const builds = new Set(FIRMWARE_KEYWORDS_119.map((k) => `${k.literal.trim()}:${k.build}`));
    expect(builds).toContain('gps setloc:gps');
    expect(builds).toContain('gps advert:gps');
    expect(builds).toContain('gps guard:guard');
    expect(builds).toContain('gps diag:base'); // CommonGpsPrefs is compiled into every build
  });

  const cases = FIRMWARE_KEYWORDS_119.map((k) => [`fw-1.19: ${k.file}:${k.line} ${entryName(k)} [${k.build}]`, k] as const);

  it.each(cases)('%s', (_label, k) => {
    const cmd = sample(k);
    const { world, ctx } = freshContext(0, FW_1_19_PROFILE);
    const entry = findCliCommand(cmd, ctx);
    if (k.build === 'bridge' || k.build === 'lr2021') {
      expect(entry?.name).toBe(k.kind);
      return;
    }
    if (k.build === 'guard') {
      // no GPS_GUARD build: CommonGpsPrefs returns false, nothing else matches (fw-1.19: helpers-CommonGpsPrefs.cpp:261-307)
      expect(entry, cmd).toBeUndefined();
      return;
    }
    expect(entry, cmd).toBeDefined();
    expect(entry?.name).toBe(entryName(k));
    const reply = entry?.run(cmd, ctx);
    if (k.serial) expect(entry?.flags?.serialOnly, entry?.name).toBe(true);
    if (NOT_IMPLEMENTED_119.includes(entryName(k))) {
      expect(reply).toBe(`${NOT_IMPLEMENTED_PREFIX}${cmd}`);
    } else {
      expect(reply ?? '').not.toContain(NOT_IMPLEMENTED_PREFIX);
      expect(reply).not.toBe(UNKNOWN_COMMAND_REPLY);
      expect(world.warnings).toEqual([]);
    }
  });
});

describe('fw cites', () => {
  /**
   * Does `file:line` of a release compare a string literal that contains `lit`? The fixture keeps the string
   * literals of every comparison line in the scanned CLI functions, so this matches `line.includes(lit)` on the source.
   */
  function citedLineHas(release: keyof CliKeywords, file: string, line: number, lit: string): boolean {
    const literals = FIXTURE[release].literals[file]?.[String(line)] ?? [];
    return literals.some((l) => `"${l}"`.includes(lit));
  }

  /** The string literal the cited line must contain. */
  function literalFor(name: string): string {
    if (name === 'get' || name === 'set') return `"${name} `;
    if (name === 'region' || name === 'region def') return `"${name}"`;
    if (name.startsWith('region ')) return `"${name.slice(7)}"`;
    if (name.startsWith('get ') && name !== 'get acl') return `"${name.slice(4)}`;
    if (name.startsWith('set ')) return `"${name.slice(4)} `;
    return `"${name}`;
  }

  const cited118 = CLI_COMMANDS.filter((c) => /^(helpers-CommonCLI|simple_repeater-MyMesh)\.cpp:\d+/.test(c.fw ?? ''));
  const cited119 = CLI_COMMANDS.filter((c) => /fw-1\.19: [\w-]+\.cpp:\d+/.test(c.fw ?? ''));

  it.each(cited119.map((c) => [c.name, c.fw] as const))('fw-1.19: %s → %s', (name, fw) => {
    const m = /fw-1\.19: ([\w-]+\.cpp):(\d+)/.exec(fw ?? '');
    const lit = name === 'set ro.password' ? '"ro.password"' : literalFor(name);
    expect(citedLineHas('fw-1.19', m?.[1] as string, Number(m?.[2]), lit), `${fw} has ${lit}`).toBe(true);
  });

  it('cover every fw-cited entry', () => {
    expect(cited118.length).toBeGreaterThan(80);
  });

  it.each(cited118.map((c) => [c.name, c.fw] as const))('%s → %s', (name, fw) => {
    const m = /^([\w-]+\.cpp):(\d+)/.exec(fw ?? '');
    expect(m?.[1] === CLI || m?.[1] === RPT).toBe(true);
    expect(
      citedLineHas('fw-1.18', m?.[1] as string, Number(m?.[2]), literalFor(name)),
      `${fw} has ${literalFor(name)}`,
    ).toBe(true);
  });
});

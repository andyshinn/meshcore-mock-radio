/**
 * Drift check: our constants vs meshcore-ts's `Protocol` tables (devDependency, oracle only — DESIGN §3).
 *
 * For every entry meshcore-ts defines:
 *  - if the (normalised) name exists here, the values must be equal;
 *  - if the name doesn't exist here but its value does under another name, the naming difference must be
 *    declared explicitly (CMD_ALIASES or the per-table map below), otherwise the test fails;
 *  - otherwise it is reported as one-sided (soft, console only).
 * Entries only we define are reported softly too (meshcore-ts doesn't cover every firmware code).
 */
import { Protocol } from '@andyshinn/meshcore-ts';
import { describe, expect, it } from 'vitest';
import { CMD, CMD_ALIASES, ERR_CODE, PUSH, RESP, STATS_TYPE } from '../../src/constants/companion.js';
import { ADV_TYPE, ANON_REQ_TYPE, PAYLOAD_TYPE, REQ_TYPE, ROUTE_TYPE, TXT_TYPE } from '../../src/constants/packet.js';

type Table = Readonly<Record<string, number>>;

interface Case {
  name: string;
  ours: Table;
  theirs: Table | undefined;
  /** meshcore-ts key → our key, for names that differ for the same code. */
  aliases?: Readonly<Record<string, string>>;
}

const P = Protocol as unknown as Record<string, Table | undefined>;

const cases: Case[] = [
  // CMD names here follow firmware (companion_radio-MyMesh.cpp:9-68); meshcore-ts renamed five of them.
  { name: 'CMD', ours: CMD, theirs: P.CMD, aliases: CMD_ALIASES },
  { name: 'RESP', ours: RESP, theirs: P.RESP },
  { name: 'PUSH', ours: PUSH, theirs: P.PUSH },
  { name: 'ERR_CODE', ours: ERR_CODE, theirs: P.ERR_CODE },
  { name: 'STATS_TYPE', ours: STATS_TYPE, theirs: P.STATS_TYPE },
  { name: 'PAYLOAD_TYPE', ours: PAYLOAD_TYPE, theirs: P.PAYLOAD_TYPE },
  { name: 'ROUTE_TYPE', ours: ROUTE_TYPE, theirs: P.ROUTE_TYPE },
  { name: 'REQ_TYPE', ours: REQ_TYPE, theirs: P.REQ_TYPE },
  { name: 'ANON_REQ_TYPE', ours: ANON_REQ_TYPE, theirs: P.ANON_REQ_TYPE },
  { name: 'TXT_TYPE', ours: TXT_TYPE, theirs: P.TXT_TYPE },
  { name: 'ADV_TYPE', ours: ADV_TYPE, theirs: P.ADV_TYPE },
];

function compare(c: Case) {
  const theirs = c.theirs ?? {};
  const aliases = c.aliases ?? {};
  const ourByValue = new Map(Object.entries(c.ours).map(([k, v]) => [v, k]));
  const mismatches: string[] = [];
  const undeclaredRenames: string[] = [];
  const onlyTheirs: string[] = [];
  const matchedOurs = new Set<string>();

  for (const [theirKey, theirVal] of Object.entries(theirs)) {
    if (typeof theirVal !== 'number') continue;
    const key = aliases[theirKey] ?? theirKey;
    if (Object.hasOwn(c.ours, key)) {
      matchedOurs.add(key);
      if (c.ours[key] !== theirVal)
        mismatches.push(`${c.name}.${key}: ours=${c.ours[key]} meshcore-ts(${theirKey})=${theirVal}`);
    } else if (ourByValue.has(theirVal)) {
      undeclaredRenames.push(`${c.name}: meshcore-ts ${theirKey}=${theirVal} is our ${ourByValue.get(theirVal)}`);
    } else {
      onlyTheirs.push(`${theirKey}=${theirVal}`);
    }
  }
  const onlyOurs = Object.entries(c.ours)
    .filter(([k]) => !matchedOurs.has(k))
    .map(([k, v]) => `${k}=${v}`);
  return { mismatches, undeclaredRenames, onlyTheirs, onlyOurs, matched: matchedOurs.size };
}

describe('constants drift vs @andyshinn/meshcore-ts Protocol', () => {
  it('exposes the tables we compare against', () => {
    for (const t of ['CMD', 'RESP', 'PUSH', 'ERR_CODE', 'PAYLOAD_TYPE', 'ROUTE_TYPE']) {
      expect(P[t], `Protocol.${t}`).toBeTypeOf('object');
    }
  });

  for (const c of cases) {
    it(`${c.name} agrees for every shared name`, () => {
      if (c.theirs === undefined) {
        console.info(`[drift] meshcore-ts has no Protocol.${c.name}; skipped`);
        return;
      }
      const r = compare(c);
      if (r.onlyTheirs.length) console.info(`[drift] ${c.name} only in meshcore-ts: ${r.onlyTheirs.join(', ')}`);
      if (r.onlyOurs.length) console.info(`[drift] ${c.name} only here: ${r.onlyOurs.join(', ')}`);
      expect(r.mismatches).toEqual([]);
      expect(r.undeclaredRenames).toEqual([]);
      expect(r.matched).toBeGreaterThan(0);
    });
  }

  it('every CMD alias targets a real command with the same code meshcore-ts uses', () => {
    const theirs = P.CMD ?? {};
    for (const [alias, canonical] of Object.entries(CMD_ALIASES)) {
      expect(CMD[canonical]).toBeTypeOf('number');
      if (alias in theirs) expect(theirs[alias]).toBe(CMD[canonical]);
    }
  });
});

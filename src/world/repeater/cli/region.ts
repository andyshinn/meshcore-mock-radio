/**
 * CLI `region …` commands (`CommonCLI::handleRegionCmd`, fw: helpers-CommonCLI.cpp:837-1027) and the
 * `region load` line loader (`MyMesh::startRegionsLoad` / `handleCommand` load mode, fw:
 * simple_repeater-MyMesh.cpp:1147-1152, :1199-1230), over the node's `RegionMap` (repeater-core's methods).
 */
import { REGION_DENY_FLOOD, RegionMap } from '../regions.js';
import { onDefaultRegionChanged } from '../state.js';
import type { RegionEntry, RepeaterState } from '../types.js';
import { isBlank, isRegionNameChar, parseTextParts } from './format.js';
import { savePrefs } from './prefs.js';
import type { CliCommand, CliContext } from './types.js';

/** CommonCLI's reply buffer size for region output (fw: helpers-CommonCLI.cpp:903, :910 `exportTo(reply, 160)`). */
const REPLY_MAX = 160;

/** `parseTextParts(command, parts, 4, ' ')` (fw: helpers-CommonCLI.cpp:907-908). */
function regionParts(command: string): string[] {
  return parseTextParts(command, 4, ' ');
}

/** `skipSpaces` + `rtrimSpaces` (fw: helpers-CommonCLI.cpp:837-845). */
const skipSpaces = (s: string) => s.replace(/^ +/, '');
const rtrimSpaces = (s: string) => s.replace(/ +$/, '');

/** `processRegionDefSegment` (fw: helpers-CommonCLI.cpp:869-887). Returns the new cursor, or an error reply. */
function regionDefSegment(map: RegionMap, tok: string, cursor: RegionEntry): RegionEntry | { error: string } {
  // fw: :857-867 splitNameJump — first '|' or ',' splits "name" from "jump"
  const cut = tok.search(/[|,]/);
  const jump = cut >= 0 ? rtrimSpaces(skipSpaces(tok.slice(cut + 1))) : undefined;
  const name = skipSpaces(cut >= 0 ? tok.slice(0, cut) : tok);
  if (name === '') return { error: 'Err - empty name' }; // :872
  if (jump !== undefined && jump === '') return { error: 'Err - empty jump' }; // :873
  const r = map.putRegion(name, cursor.id); // :875
  if (!r) return { error: `Err - put failed: ${name}` }; // :876
  r.flags = 0; // :877
  if (jump !== undefined) {
    const j = map.findByNamePrefix(jump); // :880
    if (!j) return { error: `Err - unknown jump: ${jump}` }; // :881
    return j;
  }
  return r;
}

/** `region def <name>[|jump] …` (fw: helpers-CommonCLI.cpp:892-905). */
function regionDef(command: string, ctx: CliContext): string {
  let payload = rtrimSpaces(skipSpaces(skipSpaces(command).slice(10))); // :895-896
  if (payload === '') return 'Err - empty def'; // :897
  const map = ctx.state.regions;
  let cursor: RegionEntry = map.wildcard; // :899
  // fw: :900 takeToken — space-separated tokens
  for (;;) {
    payload = skipSpaces(payload);
    if (payload === '') break;
    const sp = payload.indexOf(' ');
    const tok = sp >= 0 ? payload.slice(0, sp) : payload;
    payload = sp >= 0 ? payload.slice(sp + 1) : '';
    const next = regionDefSegment(map, tok, cursor);
    if ('error' in next) return next.error; // :901 (reply holds the error)
    cursor = next;
  }
  return map.exportTo(REPLY_MAX); // :903
}

/** The temp map of an active `region load` (firmware's `temp_map` member). */
const loadMaps = new WeakMap<RepeaterState, RegionMap>();

/** `startRegionsLoad` (fw: simple_repeater-MyMesh.cpp:1147-1152): `temp_map.resetFrom(region_map)`, stack[0] = `*`. */
export function startRegionsLoad(state: RepeaterState): void {
  const temp = new RegionMap();
  temp.nextId = state.regions.nextId; // fw: helpers-RegionMap.h:52 resetFrom: num_regions = 0, next_id copied
  loadMaps.set(state, temp);
  const stack: (RegionEntry | undefined)[] = new Array(8).fill(undefined);
  stack[0] = temp.wildcard;
  state.regionLoad = { stack, pending: temp.regions };
}

/**
 * One line while `region load` is active (fw: simple_repeater-MyMesh.cpp:1199-1230). A blank line commits the
 * temp map (`region_map = temp_map`: regions, next id, and the temp map's never-set home/default ids and wildcard
 * flags — so a load clears home/default, like firmware) and replies "OK - loaded N regions"; any other line
 * replies nothing.
 */
export function regionLoadLine(state: RepeaterState, command: string): string {
  const load = state.regionLoad;
  let temp = loadMaps.get(state);
  if (!load) return '';
  if (!temp || temp.regions !== load.pending) {
    // regionLoad was set without startRegionsLoad (e.g. by a test): rebuild a temp map around it
    temp = new RegionMap();
    temp.nextId = state.regions.nextId;
    temp.regions.push(...load.pending);
    load.pending = temp.regions;
    loadMaps.set(state, temp);
  }
  if (isBlank(command)) {
    const map = state.regions;
    map.regions.splice(0, map.regions.length, ...temp.regions); // :1201 region_map = temp_map
    map.nextId = temp.nextId;
    map.homeId = temp.homeId;
    map.defaultId = temp.defaultId; // the cached default_scope is NOT touched (fw: :1201; refreshed only at boot)
    map.wildcard.flags = temp.wildcard.flags;
    state.regionLoad = undefined; // :1202
    loadMaps.delete(state);
    return `OK - loaded ${map.regions.length} regions`; // :1204
  }
  let i = 0;
  while (command[i] === ' ') i++; // :1207 skip indent
  const indent = i;
  let e = i;
  while (e < command.length && isRegionNameChar(command[e] as string)) e++; // :1211
  const name = command.slice(i, e);
  if (e < command.length) e++; // :1212 terminator consumed
  while (e < command.length && command[e] !== 'F') e++; // :1214 optional flags
  const allowFlood = command[e] === 'F';
  if (indent > 0 && indent < 8 && name.length > 0) {
    const parent = load.stack[indent - 1]; // :1217
    if (parent) {
      const old = state.regions.findByName(name); // :1219
      const nw = temp.putRegion(name, parent.id, old ? old.id : 0); // :1220
      if (nw) {
        nw.flags = old ? old.flags : allowFlood ? 0 : REGION_DENY_FLOOD; // :1222
        load.stack[indent] = nw; // :1224
      }
    }
  }
  return ''; // :1228
}

const isRegion = (c: string) => c.startsWith('region'); // fw: helpers-CommonCLI.cpp:344 memcmp(command, "region", 6)

function sub(name: string, fw: string, cond: (p: string[]) => boolean, run: CliCommand['run']): CliCommand {
  return { name, fw, match: (c) => isRegion(c) && cond(regionParts(c)), run };
}

const flagF = (r: RegionEntry) => ((r.flags & REGION_DENY_FLOOD) !== 0 ? '' : 'F');

/** The `region` branch of the CommonCLI chain, flattened in `handleRegionCmd` order (fw: helpers-CommonCLI.cpp:889-1027). */
export const REGION_COMMANDS: readonly CliCommand[] = [
  {
    name: 'region def',
    fw: 'helpers-CommonCLI.cpp:894-905',
    match: (c) => {
      const cmd = skipSpaces(c);
      return isRegion(c) && cmd.startsWith('region def') && (cmd.length === 10 || cmd[10] === ' ');
    },
    run: (c, ctx) => regionDef(c, ctx),
  },
  sub(
    'region load',
    'helpers-CommonCLI.cpp:911-912',
    (p) => p.length >= 2 && p[1] === 'load',
    (_c, ctx) => {
      startRegionsLoad(ctx.state);
      return ''; // reply[0] = 0 (fw: :890)
    },
  ),
  sub(
    'region save',
    'helpers-CommonCLI.cpp:913-917',
    (p) => p.length >= 2 && p[1] === 'save',
    (_c, ctx) => {
      ctx.state.prefs.discoveryModTimestamp = ctx.rtc.now(); // :914
      savePrefs(ctx.state); // :915
      return 'OK'; // :916-917 (saveRegions always succeeds in the mock)
    },
  ),
  sub(
    'region allowf',
    'helpers-CommonCLI.cpp:918-925',
    (p) => p.length >= 3 && p[1] === 'allowf',
    (c, ctx) => {
      const r = ctx.state.regions.findByNamePrefix(regionParts(c)[2] as string);
      if (!r) return 'Err - unknown region';
      r.flags &= ~REGION_DENY_FLOOD;
      return 'OK';
    },
  ),
  sub(
    'region denyf',
    'helpers-CommonCLI.cpp:926-933',
    (p) => p.length >= 3 && p[1] === 'denyf',
    (c, ctx) => {
      const r = ctx.state.regions.findByNamePrefix(regionParts(c)[2] as string);
      if (!r) return 'Err - unknown region';
      r.flags |= REGION_DENY_FLOOD;
      return 'OK';
    },
  ),
  sub(
    'region get',
    'helpers-CommonCLI.cpp:934-945',
    (p) => p.length >= 3 && p[1] === 'get',
    (c, ctx) => {
      const map = ctx.state.regions;
      const r = map.findByNamePrefix(regionParts(c)[2] as string);
      if (!r) return 'Err - unknown region';
      const parent = map.findById(r.parent);
      if (parent && parent.id !== 0) return ` ${r.name} (${parent.name}) ${flagF(r)}`; // :939
      return ` ${r.name} ${flagF(r)}`; // :941
    },
  ),
  sub(
    'region home',
    'helpers-CommonCLI.cpp:946-956',
    (p) => p[1] === 'home' && p.length >= 2,
    (c, ctx) => {
      const map = ctx.state.regions;
      const p = regionParts(c);
      if (p.length >= 3) {
        const home = map.findByNamePrefix(p[2] as string); // :947
        if (!home) return 'Err - unknown region';
        map.setHomeRegion(home);
        return ` home is now ${home.name}`; // :950
      }
      const home = map.getHomeRegion(); // :955
      return ` home is ${home ? home.name : '*'}`;
    },
  ),
  sub(
    'region default',
    'helpers-CommonCLI.cpp:957-980',
    (p) => p[1] === 'default' && p.length >= 2,
    (c, ctx) => {
      const map = ctx.state.regions;
      const p = regionParts(c);
      if (p.length >= 3) {
        const arg = p[2] as string;
        if (arg === '<null>') {
          map.setDefaultRegion(undefined); // :959
          onDefaultRegionChanged(ctx.state, undefined); // :960
          return ' default scope is now <null>';
        }
        const def = map.findByNamePrefix(arg) ?? map.putRegion(arg, 0); // :964-967 auto-create
        if (!def) return 'Err - region table full'; // :975
        def.flags = 0; // :969
        map.setDefaultRegion(def); // :970
        onDefaultRegionChanged(ctx.state, def); // :971
        return ` default scope is now ${def.name}`; // :973
      }
      const def = map.getDefaultRegion(); // :979
      return ` default scope is ${def ? def.name : '<null>'}`;
    },
  ),
  sub(
    'region put',
    'helpers-CommonCLI.cpp:981-993',
    (p) => p.length >= 3 && p[1] === 'put',
    (c, ctx) => {
      const map = ctx.state.regions;
      const p = regionParts(c);
      const parent = p.length >= 4 ? map.findByNamePrefix(p[3] as string) : map.wildcard; // :982
      if (!parent) return 'Err - unknown parent';
      const r = map.putRegion(p[2] as string, parent.id);
      if (!r) return 'Err - unable to put';
      r.flags = 0; // :990
      return 'OK - (flood allowed)';
    },
  ),
  sub(
    'region remove',
    'helpers-CommonCLI.cpp:994-1004',
    (p) => p.length >= 3 && p[1] === 'remove',
    (c, ctx) => {
      const map = ctx.state.regions;
      const r = map.findByName(regionParts(c)[2] as string); // :995 exact name
      if (!r) return 'Err - not found';
      return map.removeRegion(r) ? 'OK' : 'Err - not empty';
    },
  ),
  sub(
    'region list',
    'helpers-CommonCLI.cpp:1005-1023',
    (p) => p.length >= 3 && p[1] === 'list',
    (c, ctx) => {
      const which = regionParts(c)[2];
      if (which !== 'allowed' && which !== 'denied') return "Err - use 'allowed' or 'denied'"; // :1016
      const names = ctx.state.regions.exportNamesTo(REPLY_MAX, REGION_DENY_FLOOD, which === 'denied');
      return names.length === 0 ? '-none-' : names; // :1021-1023
    },
  ),
  {
    name: 'region',
    fw: 'helpers-CommonCLI.cpp:344-345, :909-910, :1024-1026',
    match: isRegion,
    run: (c, ctx) => (regionParts(c).length === 1 ? ctx.state.regions.exportTo(REPLY_MAX) : 'Err - ??'),
  },
];

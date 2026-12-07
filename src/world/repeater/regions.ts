/**
 * `RegionMap` port (fw: helpers-RegionMap.h, helpers-RegionMap.cpp) — region scopes for TRANSPORT_FLOOD relaying,
 * ANON_REQ regions replies, `sendFloodReply` scope and the CLI `region …` commands.
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.6). Transport keys: an explicit (`$private`) region key store is
 * not modelled — every region uses the auto hashtag key, `hashtagKey(name)` for "#name" regions and
 * `hashtagKey("#" + name)` otherwise (fw: helpers-RegionMap.cpp:173-187; upstream src/helpers/TransportKeyStore.cpp:38-50
 * @ repeater-v1.18.0 `getAutoKeyFor` = SHA-256(name)[0..16]). `$` regions have no key and never match.
 * Deviation: firmware caches auto keys by region id (TransportKeyStore.cpp:38-44), so a region renamed in place keeps
 * its first key until reboot; the mock derives the key from the current name.
 */
import { calcTransportCode, hashtagKey } from '../../crypto/hash.js';
import type { Packet } from '../../packet/packet.js';
import { utf8, validUtf8PrefixLength } from '../../packet/text.js';
import type { RegionEntry } from './types.js';

/** fw: helpers-RegionMap.h:9-10. */
export const REGION_DENY_FLOOD = 0x01;
export const REGION_DENY_DIRECT = 0x02;
/** fw: helpers-RegionMap.h:5-7. */
export const MAX_REGION_ENTRIES = 32;
/** `char name[31]` (fw: helpers-RegionMap.h:17) — at most 30 bytes. */
export const REGION_NAME_MAX_BYTES = 30;

/** fw: helpers-RegionMap.cpp:57-59 `skip_hash`. */
function skipHash(name: string): string {
  return name.startsWith('#') ? name.slice(1) : name;
}

/** `StrHelper::strncpy(region->name, name, sizeof(region->name))` — keep a valid UTF-8 prefix of ≤ 30 bytes. */
function clampName(name: string): string {
  const b = utf8(name);
  if (b.length <= REGION_NAME_MAX_BYTES) return name;
  return new TextDecoder().decode(b.subarray(0, validUtf8PrefixLength(b, REGION_NAME_MAX_BYTES)));
}

export class RegionMap {
  /** fw: helpers-RegionMap.cpp:44-50 — id 0, flags 0 (allow flood + direct), name "*". */
  readonly wildcard: RegionEntry = { id: 0, parent: 0, flags: 0, name: '*' };
  /** `regions[0..num_regions)`, insertion order. */
  readonly regions: RegionEntry[] = [];
  nextId = 1;
  /** 0 = none (fw: helpers-RegionMap.cpp:46). */
  homeId = 0;
  defaultId = 0;

  /** fw: helpers-RegionMap.cpp:52-55 `is_name_char` (applied per UTF-8 byte; every byte ≥ 0x80 passes `c >= 'A'`). */
  static isNameChar(c: string): boolean {
    const code = c.codePointAt(0) ?? 0;
    return code === 0x2d || code === 0x24 || code === 0x23 || (code >= 0x30 && code <= 0x39) || code >= 0x41;
  }

  /** Number of regions (excluding the wildcard) — `getCount()` (fw: helpers-RegionMap.h:52). */
  get count(): number {
    return this.regions.length;
  }

  /**
   * `putRegion(name, parent_id, id)` (fw: helpers-RegionMap.cpp:149-171): an illegal name char → undefined; an
   * existing name is re-parented (undefined when `parentId` is its own id); otherwise a new entry with flags
   * REGION_DENY_FLOOD (deny by default), id `nextId++` (or `id`), undefined when full (unless `id` is given).
   */
  putRegion(name: string, parentId: number, id = 0): RegionEntry | undefined {
    for (const ch of name) if (!RegionMap.isNameChar(ch)) return undefined; // fw: :150-154
    let region = this.findByName(name); // fw: :156
    if (region) {
      if (region.id === parentId) return undefined; // fw: :158 invalid parent
      region.parent = parentId; // fw: :160 re-parent
    } else {
      if (id === 0 && this.regions.length >= MAX_REGION_ENTRIES) return undefined; // fw: :162 full
      // fw: :164 — firmware writes regions[num_regions++] even when full with an explicit id (overflow); the mock
      // refuses instead.
      if (this.regions.length >= MAX_REGION_ENTRIES) return undefined;
      region = {
        flags: REGION_DENY_FLOOD, // fw: :165 DENY by default
        id: id === 0 ? this.nextId++ : id, // fw: :166
        name: clampName(name), // fw: :167
        parent: parentId, // fw: :168
      };
      this.regions.push(region);
    }
    return region;
  }

  /**
   * `findMatch(packet, mask)` (fw: helpers-RegionMap.cpp:190-205): the wildcard when `transport_codes[0] == 0`;
   * else the first region allowed by `mask` whose key yields the packet's code; undefined when none.
   * `codeZeroWildcard` false = fw-1.17 (no :191 line; no key yields code 0, so code 0 matches nothing).
   * `checkWildcardFlags` (default true = fw-1.19: helpers-RegionMap.cpp:191): code 0 yields the wildcard only when the
   * wildcard's flags allow `mask`; false = fw-1.18 (always the wildcard).
   */
  findMatch(packet: Packet, mask: number, codeZeroWildcard = true, checkWildcardFlags = true): RegionEntry | undefined {
    const code = packet.transportCodes?.[0] ?? 0;
    if (code === 0) {
      if (!codeZeroWildcard) return undefined; // fw-1.17: none
      if (checkWildcardFlags && (this.wildcard.flags & mask) !== 0) return undefined; // fw-1.19: :191
      return this.wildcard; // fw: :191
    }
    for (const region of this.regions) {
      if ((region.flags & mask) !== 0) continue; // fw: :194
      const key = this.transportKeyFor(region); // fw: :195-196
      if (key && calcTransportCode(key, packet.payloadType, packet.payload) === code) return region; // fw: :197-201
    }
    return undefined; // fw: :205
  }

  /** `findByName` (fw: helpers-RegionMap.cpp:208-217): "*" = wildcard; a leading '#' is ignored on both sides. */
  findByName(name: string): RegionEntry | undefined {
    if (name === '*') return this.wildcard; // fw: :209
    const n = skipHash(name); // fw: :211
    return this.regions.find((r) => skipHash(r.name) === n); // fw: :212-215
  }

  /** `findByNamePrefix` (fw: helpers-RegionMap.cpp:219-232): exact match preferred, else the LAST prefix match. */
  findByNamePrefix(prefix: string): RegionEntry | undefined {
    if (prefix === '*') return this.wildcard; // fw: :220
    const p = skipHash(prefix); // fw: :222
    let partial: RegionEntry | undefined;
    for (const r of this.regions) {
      const rn = skipHash(r.name);
      if (rn === p) return r; // fw: :226
      if (rn.startsWith(p)) partial = r; // fw: :227-229 (memcmp over strlen(prefix))
    }
    return partial;
  }

  /** fw: helpers-RegionMap.cpp:234-242 (id 0 = the wildcard). */
  findById(id: number): RegionEntry | undefined {
    if (id === 0) return this.wildcard; // fw: :235
    return this.regions.find((r) => r.id === id);
  }

  /** fw: helpers-RegionMap.cpp:244-246 (home_id 0 → the wildcard, like firmware's findById(0)). */
  getHomeRegion(): RegionEntry | undefined {
    return this.findById(this.homeId);
  }

  /** fw: helpers-RegionMap.cpp:248-250. */
  setHomeRegion(r: RegionEntry | undefined): void {
    this.homeId = r ? r.id : 0;
  }

  /** fw: helpers-RegionMap.cpp:252-254 (undefined when default_id == 0). */
  getDefaultRegion(): RegionEntry | undefined {
    return this.defaultId === 0 ? undefined : this.findById(this.defaultId);
  }

  /** fw: helpers-RegionMap.cpp:256-258. */
  setDefaultRegion(r: RegionEntry | undefined): void {
    this.defaultId = r ? r.id : 0;
  }

  /**
   * `removeRegion` (fw: helpers-RegionMap.cpp:260-281): false for the wildcard, for a region that still has
   * children ("Err - not empty") or one not in the map.
   */
  removeRegion(r: RegionEntry): boolean {
    if (r.id === 0) return false; // fw: :261
    if (this.regions.some((x) => x.parent === r.id)) return false; // fw: :263-266
    const i = this.regions.findIndex((x) => x.id === r.id); // fw: :268-272
    if (i < 0) return false; // fw: :273
    this.regions.splice(i, 1); // fw: :275-279
    return true;
  }

  /** `clear()` (fw: helpers-RegionMap.cpp:283-286): drops every region (ids, home/default are kept). */
  clear(): void {
    this.regions.length = 0;
  }

  /**
   * The 16-byte transport key of a region (fw: helpers-RegionMap.cpp:173-187 `getTransportKeysFor`): auto hashtag
   * key; undefined for the wildcard (callers check `isWildcard()` first in firmware) and for `$private` regions
   * (key store not modelled).
   */
  transportKeyFor(r: RegionEntry): Uint8Array | undefined {
    if (r.id === 0) return undefined;
    if (r.name.startsWith('$')) return undefined; // fw: :175-176 private region: keys from the store (not modelled)
    if (r.name.startsWith('#')) return hashtagKey(r.name); // fw: :177-179
    return hashtagKey(`#${r.name}`); // fw: :180-185 implicit auto hashtag region
  }

  /**
   * `exportNamesTo(dest, max_len, mask, invert)` (fw: helpers-RegionMap.cpp:319-349) as a string: "*" when the
   * wildcard matches the filter, then every matching region name (without '#') that fits, comma separated.
   * `maxLen` counts bytes like the C buffer.
   */
  exportNamesTo(maxLen: number, mask: number, invert = false): string {
    const parts: string[] = [];
    let len = 0;
    const matches = (flags: number) => (invert ? (flags & mask) !== 0 : (flags & mask) === 0);
    if (matches(this.wildcard.flags)) {
      parts.push('*'); // fw: :323-327 (written without a length check)
      len += 2;
    }
    for (const r of this.regions) {
      if (!matches(r.flags)) continue; // fw: :333
      const name = skipHash(r.name);
      const n = utf8(name).length;
      if (len + n + 2 < maxLen) {
        parts.push(name); // fw: :336-341 only append if the name fits
        len += n + 1;
      }
    }
    return parts.join(','); // fw: :345 no trailing comma
  }

  /**
   * `exportTo(dest, max_len)` (fw: helpers-RegionMap.cpp:288-317): the indented tree the CLI `region` command
   * replies with — one line per region, `<indent><name>[^][ F]\n` (`^` = home, ` F` = flood allowed), children under
   * their parent; truncated to `maxLen - 1` bytes like `BufStream`.
   */
  exportTo(maxLen: number): string {
    if (maxLen <= 0) return ''; // fw: :312
    const lines: string[] = [];
    const visit = (indent: number, parent: RegionEntry, depth: number) => {
      const home = parent.id === this.homeId ? '^' : '';
      const flood = parent.flags & REGION_DENY_FLOOD ? '' : ' F'; // fw: :293-297
      lines.push(`${' '.repeat(indent)}${skipHash(parent.name)}${home}${flood}\n`);
      if (depth > MAX_REGION_ENTRIES) return; // mock guard against a parent cycle (firmware would recurse forever)
      for (const r of this.regions) if (r.parent === parent.id && r !== parent) visit(indent + 1, r, depth + 1); // fw: :299-304
    };
    visit(0, this.wildcard, 0); // fw: :308
    const all = utf8(lines.join(''));
    const cut = Math.min(all.length, maxLen - 1); // fw: :15 BufStream keeps room for the NUL
    return new TextDecoder().decode(all.subarray(0, cut));
  }
}

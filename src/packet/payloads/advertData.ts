import { ADV_FLAG, MAX_ADVERT_DATA_SIZE } from '../../constants/packet.js';
import { ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';
import { cStringBytes, lossyBytes, utf8, validUtf8PrefixLength } from '../text.js';

/**
 * Advert app_data (AdvertDataBuilder / AdvertDataParser).
 * fw: helpers-AdvertDataHelpers.cpp:4-29 (encodeTo), helpers-AdvertDataHelpers.cpp:39-69 (parser)
 *   flags u8 (type | HAS_* bits) | [lat i32 LE, lon i32 LE] | [feat1 u16 LE] | [feat2 u16 LE] | [name bytes]
 */
export interface AdvertData {
  /** ADV_TYPE (low nibble of flags). */
  type: number;
  /** Coordinates as int32 micro-degrees (degrees × 1e6). */
  location?: { latE6: number; lonE6: number };
  /** Optional 16-bit feature words; 0 is never encoded (fw: helpers-AdvertDataHelpers.cpp:12, 16). */
  feat1?: number;
  feat2?: number;
  name?: string;
  /**
   * The raw name bytes (firmware keeps `char _name[]` as bytes: memcpy in, memcpy out —
   * fw: helpers-AdvertDataHelpers.cpp:24, :62-63). Decode sets it only when the bytes do not survive a UTF-8 round
   * trip through `name` (e.g. a sender that cut a multi-byte character, or a Latin-1 byte); encode uses it instead
   * of `utf8(name)`, still cut to its longest valid UTF-8 prefix like AdvertDataBuilder.
   */
  nameBytes?: Uint8Array;
}

export interface DecodedAdvertData extends AdvertData {
  /** Raw flags byte. */
  flags: number;
  /** Parser validity: false when flags promise more fields than the data holds. fw: helpers-AdvertDataHelpers.cpp:58 */
  valid: boolean;
}

/**
 * Degrees → int32 micro-degrees, as AdvertDataBuilder's ctor does with `_lat(lat * 1E6)`:
 * a C double → int32 conversion, which truncates toward zero. fw: helpers-AdvertDataHelpers.h:30
 */
export function degreesToE6(deg: number): number {
  return Math.trunc(deg * 1e6) | 0;
}

/** int32 micro-degrees → degrees. fw: helpers-AdvertDataHelpers.h:66-67 */
export function e6ToDegrees(e6: number): number {
  return e6 / 1000000.0;
}

/** Convenience: build a location from degrees. */
export function advertLocation(lat: number, lon: number): { latE6: number; lonE6: number } {
  return { latE6: degreesToE6(lat), lonE6: degreesToE6(lon) };
}

/**
 * Encode app_data exactly like AdvertDataBuilder::encodeTo. The name is cut to the longest
 * valid UTF-8 prefix that fits the remaining MAX_ADVERT_DATA_SIZE bytes.
 */
export function encodeAdvertData(d: AdvertData): Uint8Array {
  check(Number.isInteger(d.type) && d.type >= 0 && d.type <= ADV_FLAG.TYPE_MASK, `invalid advert type ${d.type}`);
  let flags = d.type; // fw: helpers-AdvertDataHelpers.cpp:5
  const body = new ByteWriter(MAX_ADVERT_DATA_SIZE);
  if (d.location) {
    flags |= ADV_FLAG.HAS_LOCATION; // fw: helpers-AdvertDataHelpers.cpp:8
    body.i32(d.location.latE6).i32(d.location.lonE6); // fw: helpers-AdvertDataHelpers.cpp:9-10
  }
  if (d.feat1) {
    flags |= ADV_FLAG.HAS_FEATURE1; // fw: helpers-AdvertDataHelpers.cpp:13
    body.u16(d.feat1); // fw: helpers-AdvertDataHelpers.cpp:14
  }
  if (d.feat2) {
    flags |= ADV_FLAG.HAS_FEATURE2; // fw: helpers-AdvertDataHelpers.cpp:17
    body.u16(d.feat2); // fw: helpers-AdvertDataHelpers.cpp:18
  }
  // fw: helpers-AdvertDataHelpers.cpp:20 — `_name && *_name != 0`
  const nameBytes = d.nameBytes ?? (d.name ? utf8(d.name) : undefined);
  if (nameBytes && nameBytes.length > 0 && nameBytes[0] !== 0) {
    const i = 1 + body.length;
    const n = validUtf8PrefixLength(nameBytes, MAX_ADVERT_DATA_SIZE - i); // fw: helpers-AdvertDataHelpers.cpp:21
    if (n > 0) {
      flags |= ADV_FLAG.HAS_NAME; // fw: helpers-AdvertDataHelpers.cpp:23
      body.bytes(nameBytes.subarray(0, n)); // fw: helpers-AdvertDataHelpers.cpp:24
    }
  }
  return new ByteWriter(1 + body.length).u8(flags).bytes(body.finish()).finish();
}

/**
 * Decode app_data like AdvertDataParser. Never throws; see `valid`. Only the first
 * MAX_ADVERT_DATA_SIZE bytes are parsed, as firmware clamps app_data_len before onAdvertRecv
 * (fw: Mesh.cpp:269, helpers-BaseChatMesh.cpp:123).
 */
export function decodeAdvertData(fullAppData: Uint8Array): DecodedAdvertData {
  const appData = fullAppData.subarray(0, MAX_ADVERT_DATA_SIZE); // fw: Mesh.cpp:269
  const flags = appData.length > 0 ? (appData[0] as number) : 0; // fw: helpers-AdvertDataHelpers.cpp:42
  const out: DecodedAdvertData = { flags, type: flags & ADV_FLAG.TYPE_MASK, valid: false };
  if (appData.length === 0) return out;
  const view = new DataView(appData.buffer, appData.byteOffset, appData.byteLength);
  const has = (n: number) => i + n <= appData.length;
  let i = 1;
  if (flags & ADV_FLAG.HAS_LOCATION) {
    if (!has(8)) return out;
    out.location = { latE6: view.getInt32(i, true), lonE6: view.getInt32(i + 4, true) }; // fw: helpers-AdvertDataHelpers.cpp:48-49
    i += 8;
  }
  if (flags & ADV_FLAG.HAS_FEATURE1) {
    if (!has(2)) return out;
    out.feat1 = view.getUint16(i, true); // fw: helpers-AdvertDataHelpers.cpp:52
    i += 2;
  }
  if (flags & ADV_FLAG.HAS_FEATURE2) {
    if (!has(2)) return out;
    out.feat2 = view.getUint16(i, true); // fw: helpers-AdvertDataHelpers.cpp:55
    i += 2;
  }
  // fw: helpers-AdvertDataHelpers.cpp:58-67 — name is the remainder, memcpy'd raw and used as a C string (stops at
  // NUL); `hasName()` is `_name[0] != 0` (fw: helpers-AdvertDataHelpers.h:60), a byte test, so a name whose
  // bytes decode to '' (a lone BOM) still counts — `name` is then '' with `nameBytes` set.
  if (flags & ADV_FLAG.HAS_NAME && appData.length > i) {
    const raw = cStringBytes(appData.subarray(i));
    if (raw.length > 0) {
      out.name = new TextDecoder().decode(raw);
      const lossy = lossyBytes(raw);
      if (lossy) out.nameBytes = lossy;
    }
  }
  out.valid = true;
  return out;
}

/** Firmware name rule: none of `[ ] \ : , ? *`. fw: helpers-AdvertDataHelpers.cpp:31-37 */
export function isValidAdvertName(name: string): boolean {
  return !/[[\]\\:,?*]/.test(name);
}

/**
 * CayenneLPP payload builder and decoder (DESIGN §4.6 SensorNode; docs/M3-CONTRACTS.md §3.2).
 *
 * Two firmware encoders exist and they disagree, so both are modelled:
 *
 * - Telemetry (`GET_TELEMETRY_DATA`, the radio's self telemetry) is built with the ElectronicCats CayenneLPP library
 *   pinned by firmware (`electroniccats/CayenneLPP @ 1.6.1`, upstream platformio.ini:27 @ repeater-v1.18.0; used as
 *   `CayenneLPP telemetry(MAX_PACKET_PAYLOAD - 4)`, fw: simple_sensor-SensorMesh.cpp:788, :151-159). `LppBuilder`
 *   and `decodeLpp` follow that library: relative humidity ×2 (0.5 %), voltage and current SIGNED
 *   (`CayenneLPP::getTypeSigned`, CayenneLPP.cpp @ 1.6.1). Cited below as `lib: CayenneLPP.cpp`.
 * - The sensor's min/max/avg series and subscription deltas use `LPPData` (fw: helpers-sensors-LPPDataHelpers.h:66-165):
 *   `lppDataSize` / `lppMultiplier` / `lppIsSigned` / `lppPutFloat` / `lppGetFloat`. Firmware quirk kept:
 *   `LPPData::getMultiplier(LPP_RELATIVE_HUMIDITY)` is 10 although the type is 1 byte at 0.5 % (fw: :114 vs :42),
 *   and voltage / current are unsigned there (fw: :120-123).
 *
 * Values are encoded big-endian as `(uint32_t)(fabs(value) * multiplier)` in float32 arithmetic (emulated with
 * `Math.fround`, like the C++), two's complement for signed types; integer-typed adds (`addLuminosity(uint32_t)`, …)
 * use integer arithmetic.
 */
import { MAX_PACKET_PAYLOAD } from '../constants/packet.js';
import type { MinMaxAvg } from './types.js';

/** LPP data type ids (fw: helpers-sensors-LPPDataHelpers.h:5-31). */
export const LPP = {
  DIGITAL_INPUT: 0,
  DIGITAL_OUTPUT: 1,
  ANALOG_INPUT: 2,
  ANALOG_OUTPUT: 3,
  GENERIC_SENSOR: 100,
  LUMINOSITY: 101,
  PRESENCE: 102,
  TEMPERATURE: 103,
  RELATIVE_HUMIDITY: 104,
  ACCELEROMETER: 113,
  BAROMETRIC_PRESSURE: 115,
  VOLTAGE: 116,
  CURRENT: 117,
  FREQUENCY: 118,
  PERCENTAGE: 120,
  ALTITUDE: 121,
  CONCENTRATION: 125,
  POWER: 128,
  DISTANCE: 130,
  ENERGY: 131,
  DIRECTION: 132,
  UNIXTIME: 133,
  GYROMETER: 134,
  COLOUR: 135,
  GPS: 136,
  SWITCH: 142,
  POLYLINE: 240,
} as const;
export type LppTypeName = keyof typeof LPP;

/** `TELEM_CHANNEL_SELF` (fw: helpers-SensorManager.h:10). */
export const TELEM_CHANNEL_SELF = 1;

/** A GPS reading (degrees, metres). */
export interface LppGps {
  lat: number;
  lon: number;
  alt: number;
}

/** Value shapes: scalar; `[x, y, z]` (accelerometer, gyrometer); `[r, g, b]` (colour); GPS object. */
export type LppValue = number | readonly [number, number, number] | LppGps;

/** One reading to encode (options, scenario files). `type` by name or numeric id. */
export interface LppReading {
  channel: number;
  type: LppTypeName | number;
  value: LppValue;
}

/** One decoded entry. */
export interface LppEntry {
  channel: number;
  type: number;
  /** Undefined for ids not in `LPP`. */
  typeName: LppTypeName | undefined;
  value: LppValue;
  /** The entry's data bytes (after channel + type). */
  raw: Uint8Array;
}

const TYPE_NAMES = new Map<number, LppTypeName>(
  (Object.entries(LPP) as [LppTypeName, number][]).map(([name, id]) => [id, name]),
);

/** The `LPP` key for a type id (undefined when unknown). */
export function lppTypeName(type: number): LppTypeName | undefined {
  return TYPE_NAMES.get(type);
}

/** Resolve a type given by name or id to its id. Throws for an unknown name. */
export function lppTypeId(type: LppTypeName | number): number {
  if (typeof type === 'number') return type & 0xff;
  const id = (LPP as Record<string, number>)[type];
  if (id === undefined) throw new RangeError(`unknown LPP type "${type}"`);
  return id;
}

// =============================================================================================
// LPPData (fw: helpers-sensors-LPPDataHelpers.h:66-165) — series / delta encoding
// =============================================================================================

/** `LPPData::getDataSize` (fw: helpers-sensors-LPPDataHelpers.h:68-100). Unknown types: 1. */
export function lppDataSize(type: number): number {
  switch (type) {
    case LPP.GPS:
      return 9; // fw: :70-71
    case LPP.POLYLINE:
      return 8; // fw: :72-73 (minimum)
    case LPP.GYROMETER:
    case LPP.ACCELEROMETER:
      return 6; // fw: :74-76
    case LPP.GENERIC_SENSOR:
    case LPP.FREQUENCY:
    case LPP.DISTANCE:
    case LPP.ENERGY:
    case LPP.UNIXTIME:
      return 4; // fw: :77-82
    case LPP.COLOUR:
      return 3; // fw: :83-84
    case LPP.ANALOG_INPUT:
    case LPP.ANALOG_OUTPUT:
    case LPP.LUMINOSITY:
    case LPP.TEMPERATURE:
    case LPP.CONCENTRATION:
    case LPP.BAROMETRIC_PRESSURE:
    case LPP.RELATIVE_HUMIDITY: // fw quirk: 2 here, 1 in the CayenneLPP library (lib: LPP_RELATIVE_HUMIDITY_SIZE)
    case LPP.ALTITUDE:
    case LPP.VOLTAGE:
    case LPP.CURRENT:
    case LPP.DIRECTION:
    case LPP.POWER:
      return 2; // fw: :85-97
  }
  return 1; // fw: :99
}

/** `LPPData::getMultiplier` (fw: helpers-sensors-LPPDataHelpers.h:102-118). */
export function lppMultiplier(type: number): number {
  switch (type) {
    case LPP.CURRENT:
    case LPP.DISTANCE:
    case LPP.ENERGY:
      return 1000; // fw: :104-107
    case LPP.VOLTAGE:
    case LPP.ANALOG_INPUT:
    case LPP.ANALOG_OUTPUT:
      return 100; // fw: :108-111
    case LPP.TEMPERATURE:
    case LPP.BAROMETRIC_PRESSURE:
    case LPP.RELATIVE_HUMIDITY: // fw quirk: 10 (the library uses 2)
      return 10; // fw: :112-115
  }
  return 1; // fw: :117
}

/** `LPPData::isSigned` (fw: helpers-sensors-LPPDataHelpers.h:120-123). */
export function lppIsSigned(type: number): boolean {
  return (
    type === LPP.ALTITUDE ||
    type === LPP.TEMPERATURE ||
    type === LPP.GYROMETER ||
    type === LPP.ANALOG_INPUT ||
    type === LPP.ANALOG_OUTPUT ||
    type === LPP.GPS ||
    type === LPP.ACCELEROMETER
  );
}

/** C `(uint32_t)f` for a float: truncate; NaN / negative → 0, saturating at 2^32 − 1 (ARM `vcvt.u32.f32`). */
function floatToU32(f: number): number {
  if (!(f > 0)) return 0;
  if (f >= 4294967296) return 0xffffffff;
  return Math.trunc(f);
}

/** C `(int32_t)f`: truncate, saturating (ARM `vcvt.s32.f32`); NaN → 0. */
function floatToI32(f: number): number {
  if (Number.isNaN(f)) return 0;
  if (f >= 2147483647) return 2147483647;
  if (f <= -2147483648) return -2147483648;
  return Math.trunc(f);
}

/** Big-endian low `size` bytes of a non-negative integer < 2^32 (`dest[size - i] = v & 0xFF; v >>= 8`). */
function beBytes(v: number, size: number): Uint8Array {
  const out = new Uint8Array(size);
  let x = v;
  for (let i = 1; i <= size; i++) {
    out[size - i] = x % 256;
    x = Math.floor(x / 256);
  }
  return out;
}

/**
 * `putFloat(dest, value, size, multiplier, is_signed)` (fw: helpers-sensors-LPPDataHelpers.h:142-163; identical to
 * the float path of lib: CayenneLPP.cpp `addField`): `v = (uint32_t)(|value| * multiplier)` in float32; a negative
 * value of a signed type is stored two's complement in `size` bytes; a negative value of an UNSIGNED type is stored
 * as its magnitude (firmware behaviour). Returns the `size` big-endian bytes.
 */
export function lppPutFloat(value: number, size: number, multiplier: number, isSigned: boolean): Uint8Array {
  let f = Math.fround(value);
  const sign = f < 0; // fw: :144
  if (sign) f = -f; // fw: :145
  let v = floatToU32(Math.fround(f * multiplier)); // fw: :148 (float * uint32 → float)
  if (isSigned && sign) {
    const mask = 2 ** (size * 8) - 1; // fw: :152
    v = v % (mask + 1); // fw: :153
    v = mask - v + 1; // fw: :154
  }
  return beBytes(v % 2 ** (size * 8), size); // fw: :158-161
}

/**
 * `getFloat(buffer, size, multiplier, is_signed)` (fw: helpers-sensors-LPPDataHelpers.h:125-140): big-endian
 * unsigned, two's complement when signed, divided by the multiplier. Computed in double precision (the C++ returns
 * a float): `4.1`, not `4.099999904632568`.
 */
export function lppGetFloat(bytes: Uint8Array, size: number, multiplier: number, isSigned: boolean): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = value * 256 + (bytes[i] ?? 0); // fw: :127-129
  let sign = 1;
  if (isSigned) {
    const bit = 2 ** (size * 8 - 1); // fw: :133
    if (value >= bit) {
      value = bit * 2 - value; // fw: :135
      sign = -1;
    }
  }
  return sign * (value / multiplier); // fw: :139
}

/**
 * C `1 << n` / `1ul << n` on a 32-bit int: a shift count of 32 or more is undefined behaviour; the mock takes it mod 32,
 * as ESP32 (Xtensa `ssl`/`sll`, RISC-V `sll`) and x86 do — the mock's board is ESP32-like. (A Cortex-M `lsl` by
 * register gives 0 instead.) Only reached for LPP fields over 4 bytes (GPS 9, accelerometer / gyrometer 6).
 */
function shl32(n: number): number {
  return 2 ** (n & 31);
}

/**
 * `LPPData::getFloat` exactly as firmware computes it (fw: helpers-sensors-LPPDataHelpers.h:125-139; same in fw-1.19):
 * a `uint32_t` accumulator (bytes past the last 4 shift out), `bit = 1ul << (size * 8 - 1)` (see `shl32`), then
 * `sign * ((float)value / multiplier)` in float32. Used where firmware compares values (subscription deltas); for
 * fields of ≤ 3 bytes it equals `lppGetFloat` rounded to float32.
 */
export function lppGetFloatFw(bytes: Uint8Array, size: number, multiplier: number, isSigned: boolean): number {
  let value = 0;
  for (let i = 0; i < size; i++) value = ((value << 8) + (bytes[i] ?? 0)) >>> 0; // fw: :127-129
  let sign = 1;
  if (isSigned) {
    const bit = shl32(size * 8 - 1); // fw: :133
    if ((value & bit) >>> 0 === bit) {
      value = ((bit * 2) % 2 ** 32) - value; // fw: :135 (bit << 1) - value, uint32
      value = ((value % 2 ** 32) + 2 ** 32) % 2 ** 32;
      sign = -1;
    }
  }
  return Math.fround(sign * Math.fround(Math.fround(value) / multiplier)); // fw: :139
}

/**
 * `LPPData::putFloat` exactly as firmware computes it (fw: helpers-sensors-LPPDataHelpers.h:142-163): like
 * `lppPutFloat`, but the two's-complement mask is the `int` `(1 << (size * 8)) - 1` (see `shl32`) and every byte past
 * the low 4 of the `uint32_t` is 0. Equal to `lppPutFloat` for fields of ≤ 3 bytes.
 */
export function lppPutFloatFw(value: number, size: number, multiplier: number, isSigned: boolean): Uint8Array {
  let f = Math.fround(value);
  const sign = f < 0; // fw: :144
  if (sign) f = -f; // fw: :145
  let v = floatToU32(Math.fround(f * multiplier)); // fw: :148
  if (isSigned && sign) {
    const mask = (shl32(size * 8) - 1 + 2 ** 32) % 2 ** 32; // fw: :152
    v = (v & mask) >>> 0; // fw: :153
    v = (mask - v + 1 + 2 ** 32) % 2 ** 32; // fw: :154
  }
  const out = new Uint8Array(size);
  for (let i = 1; i <= size; i++) {
    out[size - i] = v & 0xff; // fw: :158-161
    v = Math.floor(v / 256);
  }
  return out;
}

// =============================================================================================
// CayenneLPP library 1.6.1 (telemetry)
// =============================================================================================

/**
 * `CayenneLPP::isType` (lib: CayenneLPP.cpp, ARDUINO build): every id in `LPP` except POLYLINE, which the library
 * only supports off-Arduino (`#ifndef ARDUINO`).
 */
export function isCayenneType(type: number): boolean {
  return type !== LPP.POLYLINE && TYPE_NAMES.has(type);
}

/** `CayenneLPP::getTypeSize` (lib: CayenneLPP.h `LPP_*_SIZE`): 0 for unsupported types. */
export function cayenneTypeSize(type: number): number {
  if (!isCayenneType(type)) return 0;
  return type === LPP.RELATIVE_HUMIDITY ? 1 : lppDataSize(type); // lib: LPP_RELATIVE_HUMIDITY_SIZE 1
}

/** `CayenneLPP::getTypeMultiplier` (lib: CayenneLPP.h `LPP_*_MULT`): 0 for unsupported types. */
export function cayenneMultiplier(type: number): number {
  if (!isCayenneType(type)) return 0;
  switch (type) {
    case LPP.RELATIVE_HUMIDITY:
      return 2; // lib: LPP_RELATIVE_HUMIDITY_MULT
    case LPP.ACCELEROMETER:
      return 1000; // lib: LPP_ACCELEROMETER_MULT
    case LPP.GYROMETER:
      return 100; // lib: LPP_GYROMETER_MULT
    default:
      return lppMultiplier(type); // the remaining multipliers agree with LPPData (fw: :34-60)
  }
}

/** `CayenneLPP::getTypeSigned` (lib: CayenneLPP.cpp): voltage and current are signed in the library. */
export function cayenneIsSigned(type: number): boolean {
  return type === LPP.VOLTAGE || type === LPP.CURRENT || lppIsSigned(type);
}

/** Library add methods whose value parameter is `uint32_t` (integer arithmetic, no float rounding). */
const UINT32_PARAM_TYPES: ReadonlySet<number> = new Set([
  LPP.DIGITAL_INPUT,
  LPP.DIGITAL_OUTPUT,
  LPP.LUMINOSITY,
  LPP.PRESENCE,
  LPP.FREQUENCY,
  LPP.PERCENTAGE,
  LPP.UNIXTIME,
  LPP.SWITCH,
  LPP.CONCENTRATION,
]);

function isTriple(v: LppValue): v is readonly [number, number, number] {
  return Array.isArray(v) && v.length === 3 && v.every((x) => typeof x === 'number');
}

function isGps(v: LppValue): v is LppGps {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && 'lat' in v && 'lon' in v;
}

/** `int16_t v = x * MULT` (lib: CayenneLPP.cpp addAccelerometer / addGyrometer) → 2 big-endian bytes. */
function i16Bytes(x: number, mult: number): [number, number] {
  const v = floatToI32(Math.fround(Math.fround(x) * mult)) & 0xffff;
  return [v >> 8, v & 0xff];
}

/** `int32_t v = x * MULT`, written as `v >> 16, v >> 8, v` (lib: CayenneLPP.cpp addGPS). */
function i24Bytes(x: number, mult: number): [number, number, number] {
  const v = floatToI32(Math.fround(Math.fround(x) * mult));
  return [(v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
}

/**
 * CayenneLPP writer with a capacity (firmware `CayenneLPP telemetry(MAX_PACKET_PAYLOAD - 4)`, fw:
 * simple_sensor-SensorMesh.cpp:788, simple_repeater-MyMesh.cpp:867). An add that would overflow is ignored (returns
 * `this`, size unchanged), like the library's 0 return (lib: CayenneLPP.cpp `addField` overflow check). Types the
 * library rejects (`isType` false: POLYLINE, unknown ids) throw a RangeError instead of being silently dropped, and
 * a value of the wrong shape throws a TypeError — both are configuration mistakes in a mock.
 */
export class LppBuilder {
  private readonly buf: Uint8Array;
  private cursor = 0;

  constructor(readonly maxSize: number = MAX_PACKET_PAYLOAD - 4) {
    this.buf = new Uint8Array(Math.max(0, maxSize));
  }

  /** Generic add by type (name or id), dispatching to the library's `addX` for that type. */
  add(channel: number, type: LppTypeName | number, value: LppValue): this {
    const t = lppTypeId(type);
    if (!isCayenneType(t)) throw new RangeError(`LppBuilder: unsupported LPP type ${t}`); // lib: isType → 0
    const size = cayenneTypeSize(t);
    if (this.cursor + size + 2 > this.maxSize) return this; // lib: `(_cursor + size + 2) > _maxsize` → overflow
    let data: ArrayLike<number>;
    switch (t) {
      case LPP.ACCELEROMETER:
      case LPP.GYROMETER: {
        // lib: addAccelerometer / addGyrometer — int16 per axis, MULT 1000 / 100
        if (!isTriple(value)) throw new TypeError(`LppBuilder: ${lppTypeName(t)} needs [x, y, z]`);
        const m = cayenneMultiplier(t);
        data = [...i16Bytes(value[0], m), ...i16Bytes(value[1], m), ...i16Bytes(value[2], m)];
        break;
      }
      case LPP.COLOUR: {
        // lib: addColour(uint8_t r, uint8_t g, uint8_t b) — raw bytes
        if (!isTriple(value)) throw new TypeError('LppBuilder: COLOUR needs [r, g, b]');
        data = value.map((x) => Math.trunc(x) & 0xff);
        break;
      }
      case LPP.GPS: {
        // lib: addGPS — int32 lat/lon ×10000, alt ×100, low 24 bits each, big-endian
        const g = isGps(value) ? value : isTriple(value) ? { lat: value[0], lon: value[1], alt: value[2] } : undefined;
        if (!g) throw new TypeError('LppBuilder: GPS needs { lat, lon, alt }');
        data = [...i24Bytes(g.lat, 10000), ...i24Bytes(g.lon, 10000), ...i24Bytes(g.alt ?? 0, 100)];
        break;
      }
      default: {
        if (typeof value !== 'number') throw new TypeError(`LppBuilder: ${lppTypeName(t)} needs a number`);
        if (UINT32_PARAM_TYPES.has(t)) {
          // lib: addField<uint32_t> — `value < 0` is false, `v = value * multiplier` (all these multipliers are 1)
          const v = (Math.trunc(value) >>> 0) * cayenneMultiplier(t);
          data = beBytes(v % 2 ** 32, size);
        } else {
          // lib: addField<float>
          data = lppPutFloat(value, size, cayenneMultiplier(t), cayenneIsSigned(t));
        }
      }
    }
    this.buf[this.cursor++] = channel & 0xff; // lib: header
    this.buf[this.cursor++] = t;
    this.buf.set(data, this.cursor);
    this.cursor += size;
    return this;
  }

  /** Add every reading in order. */
  addAll(readings: readonly LppReading[]): this {
    for (const r of readings) this.add(r.channel, r.type, r.value);
    return this;
  }

  addVoltage(channel: number, volts: number): this {
    return this.add(channel, LPP.VOLTAGE, volts);
  }

  addTemperature(channel: number, celsius: number): this {
    return this.add(channel, LPP.TEMPERATURE, celsius);
  }

  addRelativeHumidity(channel: number, percent: number): this {
    return this.add(channel, LPP.RELATIVE_HUMIDITY, percent);
  }

  addBarometricPressure(channel: number, hpa: number): this {
    return this.add(channel, LPP.BAROMETRIC_PRESSURE, hpa);
  }

  addGps(channel: number, lat: number, lon: number, alt: number): this {
    return this.add(channel, LPP.GPS, { lat, lon, alt });
  }

  addCurrent(channel: number, amps: number): this {
    return this.add(channel, LPP.CURRENT, amps);
  }

  addPower(channel: number, watts: number): this {
    return this.add(channel, LPP.POWER, watts);
  }

  addAltitude(channel: number, metres: number): this {
    return this.add(channel, LPP.ALTITUDE, metres);
  }

  addLuminosity(channel: number, lux: number): this {
    return this.add(channel, LPP.LUMINOSITY, lux);
  }

  addGenericSensor(channel: number, value: number): this {
    return this.add(channel, LPP.GENERIC_SENSOR, value);
  }

  addAccelerometer(channel: number, x: number, y: number, z: number): this {
    return this.add(channel, LPP.ACCELEROMETER, [x, y, z]);
  }

  addGyrometer(channel: number, x: number, y: number, z: number): this {
    return this.add(channel, LPP.GYROMETER, [x, y, z]);
  }

  addColour(channel: number, r: number, g: number, b: number): this {
    return this.add(channel, LPP.COLOUR, [r, g, b]);
  }

  /** Bytes written so far. */
  get size(): number {
    return this.cursor;
  }

  reset(): this {
    this.cursor = 0; // lib: reset
    return this;
  }

  /** A copy of the buffer. */
  toBytes(): Uint8Array {
    return this.buf.slice(0, this.cursor);
  }
}

/** Decode one entry's data bytes (library `getValue` per field; double precision). */
function decodeValue(type: number, raw: Uint8Array): LppValue {
  switch (type) {
    case LPP.GPS:
      // fw: helpers-sensors-LPPDataHelpers.h:189-194 readGPS
      return {
        lat: lppGetFloat(raw.subarray(0, 3), 3, 10000, true),
        lon: lppGetFloat(raw.subarray(3, 6), 3, 10000, true),
        alt: lppGetFloat(raw.subarray(6, 9), 3, 100, true),
      };
    case LPP.ACCELEROMETER:
    case LPP.GYROMETER: {
      const m = cayenneMultiplier(type);
      return [
        lppGetFloat(raw.subarray(0, 2), 2, m, true),
        lppGetFloat(raw.subarray(2, 4), 2, m, true),
        lppGetFloat(raw.subarray(4, 6), 2, m, true),
      ];
    }
    case LPP.COLOUR:
      return [raw[0] ?? 0, raw[1] ?? 0, raw[2] ?? 0];
    case LPP.POLYLINE:
      return Number.NaN; // variable length; only the 8-byte minimum is consumed (fw: :72-73)
  }
  if (!isCayenneType(type)) return lppGetFloat(raw, raw.length, 1, false); // unknown: the raw byte
  return lppGetFloat(raw, raw.length, cayenneMultiplier(type), cayenneIsSigned(type));
}

/**
 * Decode an LPP buffer (`LPPReader` framing, fw: helpers-sensors-LPPDataHelpers.h:167-227): a header is read while
 * `pos + 2 < len`; channel 0 ends the data (so AES zero padding is ignored); unknown types consume
 * `lppDataSize(type)` (1) bytes. Values use the CayenneLPP library's multipliers / signedness (the encoder's
 * counterpart: humidity /2 like `LPPReader::readRelativeHumidity`, fw: :215-218; voltage / current signed). A
 * trailing entry cut short by the end of the buffer is dropped.
 */
export function decodeLpp(bytes: Uint8Array): LppEntry[] {
  const out: LppEntry[] = [];
  let pos = 0;
  while (pos + 2 < bytes.length) {
    // fw: :179-187 readHeader
    const channel = bytes[pos++] as number;
    const type = bytes[pos++] as number;
    if (channel === 0) break; // fw: :184 end-of-data
    const size = isCayenneType(type) ? cayenneTypeSize(type) : lppDataSize(type);
    if (pos + size > bytes.length) break; // fw: reads would return false (`_pos <= _len`)
    const raw = bytes.slice(pos, pos + size);
    pos += size; // fw: :224-226 skipData
    out.push({ channel, type, typeName: lppTypeName(type), value: decodeValue(type, raw), raw });
  }
  return out;
}

// =============================================================================================
// GET_AVG_MIN_MAX series entries (fw: simple_sensor-SensorMesh.cpp:186-196)
// =============================================================================================

/**
 * Encode series entries: per entry `channel, lpp_type, putFloat(min), putFloat(max), putFloat(avg)` with LPPData
 * size / multiplier / signedness (fw: simple_sensor-SensorMesh.cpp:186-196).
 */
export function encodeMinMaxAvg(entries: readonly MinMaxAvg[]): Uint8Array {
  const parts: number[] = [];
  for (const d of entries) {
    const t = lppTypeId(d.type);
    const sz = lppDataSize(t); // fw: :190
    const mult = lppMultiplier(t); // fw: :191
    const signed = lppIsSigned(t); // fw: :192
    parts.push(d.channel & 0xff, t); // fw: :188-189
    for (const v of [d.min, d.max, d.avg]) parts.push(...lppPutFloat(v, sz, mult, signed)); // fw: :193-195
  }
  return Uint8Array.from(parts);
}

/** Inverse of `encodeMinMaxAvg` (bytes after the tag and RTC). A truncated trailing entry is dropped. */
export function decodeMinMaxAvg(bytes: Uint8Array): MinMaxAvg[] {
  const out: MinMaxAvg[] = [];
  let i = 0;
  while (i + 2 <= bytes.length) {
    const channel = bytes[i] as number;
    const type = bytes[i + 1] as number;
    const sz = lppDataSize(type);
    if (i + 2 + 3 * sz > bytes.length) break;
    const mult = lppMultiplier(type);
    const signed = lppIsSigned(type);
    const at = (k: number) => lppGetFloat(bytes.subarray(i + 2 + k * sz, i + 2 + (k + 1) * sz), sz, mult, signed);
    out.push({ channel, type, min: at(0), max: at(1), avg: at(2) });
    i += 2 + 3 * sz;
  }
  return out;
}

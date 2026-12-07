/**
 * CayenneLPP encoder / decoder (src/world/lpp.ts). Vectors hand-derived from the CayenneLPP library 1.6.1
 * (`addField`, `addGPS`, `addAccelerometer`, …) the firmware links, and from LPPData
 * (fw: helpers-sensors-LPPDataHelpers.h:66-165); cross-checked against the oracle decoders in
 * @liamcottle/meshcore.js (`CayenneLpp.parse`) and @andyshinn/meshcore-ts (`parseTelemetryLpp`, `parseAvgMinMax`).
 */
import { Protocol } from '@andyshinn/meshcore-ts';
import * as meshcoreJs from '@liamcottle/meshcore.js';
import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../../src/util/bytes.js';
import {
  cayenneIsSigned,
  cayenneMultiplier,
  cayenneTypeSize,
  decodeLpp,
  decodeMinMaxAvg,
  encodeMinMaxAvg,
  LPP,
  LppBuilder,
  lppDataSize,
  lppGetFloat,
  lppGetFloatFw,
  lppIsSigned,
  lppMultiplier,
  lppPutFloat,
  lppPutFloatFw,
  TELEM_CHANNEL_SELF,
} from '../../src/world/lpp.js';

/** `CayenneLpp.parse` from meshcore.js (not in tests/e2e/meshcorejs.d.ts, so typed locally). */
const CayenneLpp = (
  meshcoreJs as unknown as {
    CayenneLpp: { parse(bytes: Uint8Array): { channel: number; type: number; value: unknown }[] };
  }
).CayenneLpp;

const hex = (b: LppBuilder) => toHex(b.toBytes());

describe('LPPData tables (fw: helpers-sensors-LPPDataHelpers.h:68-123)', () => {
  it('data sizes', () => {
    expect(lppDataSize(LPP.GPS)).toBe(9);
    expect(lppDataSize(LPP.POLYLINE)).toBe(8);
    expect(lppDataSize(LPP.ACCELEROMETER)).toBe(6);
    expect(lppDataSize(LPP.GYROMETER)).toBe(6);
    for (const t of [LPP.GENERIC_SENSOR, LPP.FREQUENCY, LPP.DISTANCE, LPP.ENERGY, LPP.UNIXTIME]) {
      expect(lppDataSize(t)).toBe(4);
    }
    expect(lppDataSize(LPP.COLOUR)).toBe(3);
    // fw quirk: RELATIVE_HUMIDITY is in the 2-byte group (:91)
    for (const t of [LPP.VOLTAGE, LPP.TEMPERATURE, LPP.RELATIVE_HUMIDITY, LPP.CURRENT, LPP.POWER, LPP.DIRECTION]) {
      expect(lppDataSize(t)).toBe(2);
    }
    expect(lppDataSize(LPP.DIGITAL_INPUT)).toBe(1);
    expect(lppDataSize(LPP.SWITCH)).toBe(1);
    expect(lppDataSize(0xee)).toBe(1); // unknown
  });

  it('multipliers and signedness', () => {
    expect(lppMultiplier(LPP.CURRENT)).toBe(1000);
    expect(lppMultiplier(LPP.VOLTAGE)).toBe(100);
    expect(lppMultiplier(LPP.TEMPERATURE)).toBe(10);
    expect(lppMultiplier(LPP.RELATIVE_HUMIDITY)).toBe(10); // fw quirk (:114)
    expect(lppMultiplier(LPP.GYROMETER)).toBe(1);
    expect(lppIsSigned(LPP.TEMPERATURE)).toBe(true);
    expect(lppIsSigned(LPP.GPS)).toBe(true);
    expect(lppIsSigned(LPP.VOLTAGE)).toBe(false);
    expect(lppIsSigned(LPP.CURRENT)).toBe(false);
  });

  it('library tables differ for humidity, voltage, current, accelerometer, gyrometer', () => {
    expect(cayenneTypeSize(LPP.RELATIVE_HUMIDITY)).toBe(1);
    expect(cayenneMultiplier(LPP.RELATIVE_HUMIDITY)).toBe(2);
    expect(cayenneMultiplier(LPP.ACCELEROMETER)).toBe(1000);
    expect(cayenneMultiplier(LPP.GYROMETER)).toBe(100);
    expect(cayenneIsSigned(LPP.VOLTAGE)).toBe(true);
    expect(cayenneIsSigned(LPP.CURRENT)).toBe(true);
    expect(cayenneTypeSize(LPP.POLYLINE)).toBe(0); // not supported by the Arduino build
  });

  it('putFloat / getFloat', () => {
    expect(toHex(lppPutFloat(21.5, 2, 10, true))).toBe('00d7');
    expect(toHex(lppPutFloat(-5.5, 2, 10, true))).toBe('ffc9'); // 0x10000 - 55
    expect(toHex(lppPutFloat(-5.5, 2, 10, false))).toBe('0037'); // unsigned: magnitude stored (fw: :144-148)
    expect(toHex(lppPutFloat(4.1, 2, 100, false))).toBe('019a'); // fround(fround(4.1) * 100) = 410
    expect(toHex(lppPutFloat(1, 1, 1, false))).toBe('01');
    // float32 truncation: fround(fround(4.2) * 100) = 419.99998 → 419, as on the MCU
    expect(toHex(lppPutFloat(4.2, 2, 100, false))).toBe('01a3');
    expect(lppGetFloat(fromHex('ffc9'), 2, 10, true)).toBe(-5.5);
    expect(lppGetFloat(fromHex('019a'), 2, 100, false)).toBe(4.1);
    expect(lppGetFloat(fromHex('fffc19'), 3, 10000, true)).toBeCloseTo(-0.0999, 10);
  });

  it('putFloat / getFloat with firmware integer widths (fw: helpers-sensors-LPPDataHelpers.h:125-163)', () => {
    // ≤ 3-byte fields: same as the double-precision helpers, rounded to float32
    expect(lppGetFloatFw(fromHex('ffc9'), 2, 10, true)).toBe(-5.5);
    expect(lppGetFloatFw(fromHex('019a'), 2, 100, false)).toBe(Math.fround(4.1));
    expect(toHex(lppPutFloatFw(-5.5, 2, 10, true))).toBe('ffc9');
    // 4 bytes: (float)uint32 rounds — 16777217 is not a float32
    expect(lppGetFloatFw(fromHex('01000001'), 4, 1, false)).toBe(16777216);
    // 9 bytes: only the last 4 survive the uint32 accumulator; `1ul << 71` = 0x80 (shift count mod 32)
    expect(lppGetFloatFw(fromHex('002710000000000000'), 9, 10000, true)).toBe(0); // lat 1, lon 0, alt 0
    expect(lppGetFloatFw(fromHex('0493e0f132f0003a98'), 9, 10000, true)).toBe(-26842.0703125);
    expect(toHex(lppPutFloatFw(-26842.0703125, 9, 10000, true))).toBe('0000000000000000a0'); // mask (1 << 72) - 1 = 0xff
    expect(toHex(lppPutFloatFw(26842.0703125, 9, 10000, true))).toBe('00000000000fffc660');
  });
});

describe('LppBuilder (CayenneLPP 1.6.1)', () => {
  it('voltage on TELEM_CHANNEL_SELF: battery mV / 1000 in float32', () => {
    const volts = Math.fround(Math.fround(4100) / 1000); // fw: simple_sensor-SensorMesh.cpp:152
    expect(hex(new LppBuilder().addVoltage(TELEM_CHANNEL_SELF, volts))).toBe('0174019a');
    expect(hex(new LppBuilder().addVoltage(1, 3.7))).toBe('01740172');
    expect(hex(new LppBuilder().addVoltage(1, -1.5))).toBe('0174ff6a'); // signed in the library
  });

  it('scalar types', () => {
    const b = new LppBuilder()
      .addTemperature(1, 21.5) // 0x00d7
      .addTemperature(2, -12.3) // 123 → 0xff85
      .addRelativeHumidity(2, 55.5) // ×2 → 111 = 0x6f, 1 byte
      .addBarometricPressure(2, 1013.25) // 10132 = 0x2794
      .addCurrent(3, -0.5) // signed: 0x10000 - 500 = 0xfe0c
      .addPower(3, -5) // unsigned float: magnitude 5
      .addAltitude(3, -42) // 0xffd6
      .addLuminosity(4, 1234) // uint32_t param, 2 bytes
      .add(4, 'PERCENTAGE', 300) // uint32_t, low byte = 44
      .add(4, 'UNIXTIME', 1_700_000_000) // 0x6553f100
      .addGenericSensor(5, 123456789) // float32 → 123456792 = 0x075bcd18
      .add(5, 'DISTANCE', 1.5) // 1500 in 4 bytes
      .add(5, LPP.SWITCH, 1);
    expect(hex(b)).toBe(
      [
        '016700d7',
        '0267ff85',
        '02686f',
        '02732794',
        '0375fe0c',
        '03800005',
        '0379ffd6',
        '046504d2',
        '04782c',
        '04856553f100',
        '0564075bcd18',
        '0582000005dc',
        '058e01',
      ].join(''),
    );
  });

  it('vector types: accelerometer, gyrometer, colour, GPS', () => {
    const b = new LppBuilder()
      .addAccelerometer(1, 0.5, -0.25, 1) // 500, -250, 1000
      .addGyrometer(1, 1.5, -2, 0) // 150, -200, 0
      .addColour(1, 255, 128, 0)
      .addGps(1, 1.5, -2.25, 10.5); // 15000, -22500, 1050 (24-bit)
    expect(hex(b)).toBe(['017101f4ff0603e8', '01860096ff380000', '0187ff8000', '0188003a98ffa81c00041a'].join(''));
  });

  it('ignores an add that would overflow, rejects unsupported types and bad shapes', () => {
    const b = new LppBuilder(6).addVoltage(1, 4).addTemperature(1, 20);
    expect(b.size).toBe(4);
    expect(new LppBuilder(4).addVoltage(1, 4).size).toBe(4); // exactly fits
    expect(() => new LppBuilder().add(1, LPP.POLYLINE, 0)).toThrow(RangeError);
    expect(() => new LppBuilder().add(1, 0x55, 0)).toThrow(RangeError);
    expect(() => new LppBuilder().add(1, 'NOPE' as 'GPS', 0)).toThrow(RangeError);
    expect(() => new LppBuilder().add(1, 'GPS', 3)).toThrow(TypeError);
    expect(() => new LppBuilder().add(1, 'TEMPERATURE', [1, 2, 3])).toThrow(TypeError);
  });

  it('addAll, reset, toBytes copies', () => {
    const b = new LppBuilder().addAll([
      { channel: 2, type: 'TEMPERATURE', value: 20 },
      { channel: 2, type: LPP.RELATIVE_HUMIDITY, value: 40 },
    ]);
    const bytes = b.toBytes();
    expect(toHex(bytes)).toBe('026700c8026850');
    bytes[0] = 9;
    expect(b.toBytes()[0]).toBe(2);
    expect(b.reset().size).toBe(0);
  });

  it('default capacity MAX_PACKET_PAYLOAD - 4 = 180', () => {
    const b = new LppBuilder();
    for (let i = 0; i < 100; i++) b.addTemperature(1, 1);
    expect(b.size).toBe(180);
  });
});

describe('decodeLpp', () => {
  it('decodes every supported type back', () => {
    const b = new LppBuilder()
      .addVoltage(1, 4.1)
      .addTemperature(2, -12.3)
      .addRelativeHumidity(2, 55.5)
      .addBarometricPressure(2, 1013.2)
      .addGps(3, 37.7749, -122.4194, 12.34)
      .addAccelerometer(4, 0.5, -0.25, 1)
      .addColour(4, 1, 2, 3)
      .add(4, 'DIGITAL_INPUT', 1)
      .add(4, 'ENERGY', 2.5);
    const e = decodeLpp(b.toBytes());
    expect(e.map((x) => [x.channel, x.typeName])).toEqual([
      [1, 'VOLTAGE'],
      [2, 'TEMPERATURE'],
      [2, 'RELATIVE_HUMIDITY'],
      [2, 'BAROMETRIC_PRESSURE'],
      [3, 'GPS'],
      [4, 'ACCELEROMETER'],
      [4, 'COLOUR'],
      [4, 'DIGITAL_INPUT'],
      [4, 'ENERGY'],
    ]);
    expect(e[0]?.value).toBe(4.1);
    expect(e[1]?.value).toBe(-12.3);
    expect(e[2]?.value).toBe(55.5);
    expect(e[3]?.value).toBe(1013.2);
    const gps = e[4]?.value as { lat: number; lon: number; alt: number };
    expect(gps.lat).toBeCloseTo(37.7749, 3);
    expect(gps.lon).toBeCloseTo(-122.4194, 3);
    expect(gps.alt).toBeCloseTo(12.34, 1);
    expect(e[5]?.value).toEqual([0.5, -0.25, 1]);
    expect(e[6]?.value).toEqual([1, 2, 3]);
    expect(e[7]?.value).toBe(1);
    expect(e[8]?.value).toBe(2.5);
    expect(toHex(e[0]?.raw ?? new Uint8Array())).toBe('019a');
  });

  it('LPPReader framing: stops at channel 0 (AES zero padding) and at a cut-short entry', () => {
    const padded = new Uint8Array(16);
    padded.set(new LppBuilder().addVoltage(1, 4.1).toBytes());
    expect(decodeLpp(padded)).toHaveLength(1);
    expect(decodeLpp(fromHex('017401'))).toEqual([]); // data runs past the end
    expect(decodeLpp(fromHex('0174'))).toEqual([]); // `pos + 2 < len` fails
  });

  it('unknown types consume lppDataSize (1) bytes', () => {
    const e = decodeLpp(fromHex('0255070167fff6'));
    expect(e).toHaveLength(2);
    expect(e[0]).toMatchObject({ channel: 2, type: 0x55, typeName: undefined, value: 7 });
    expect(e[1]).toMatchObject({ channel: 1, typeName: 'TEMPERATURE', value: -1 });
  });
});

describe('oracle cross-checks', () => {
  const sample = () =>
    new LppBuilder()
      .addVoltage(TELEM_CHANNEL_SELF, Math.fround(Math.fround(3987) / 1000))
      .addTemperature(TELEM_CHANNEL_SELF, 23.4)
      .addRelativeHumidity(2, 61)
      .addBarometricPressure(2, 1009.8)
      .addCurrent(3, -0.123)
      .addAltitude(3, 120)
      .addGps(4, 51.5074, -0.1278, 35.5)
      .toBytes();

  it('meshcore.js CayenneLpp.parse', () => {
    const parsed = CayenneLpp.parse(sample());
    const ours = decodeLpp(sample());
    expect(parsed).toHaveLength(ours.length);
    for (let i = 0; i < ours.length; i++) {
      const p = parsed[i] as { channel: number; type: number; value: unknown };
      const o = ours[i] as (typeof ours)[number];
      expect([p.channel, p.type]).toEqual([o.channel, o.type]);
      if (o.type === LPP.GPS) {
        const g = o.value as { lat: number; lon: number; alt: number };
        expect(p.value).toEqual({ latitude: g.lat, longitude: g.lon, altitude: g.alt });
      } else {
        expect(p.value).toBe(o.value);
      }
    }
    expect(parsed[0]?.value).toBe(3.98);
    expect(parsed[4]?.value).toBe(-0.123);
  });

  it('meshcore-ts parseTelemetryLpp', () => {
    const fields = Protocol.parseTelemetryLpp(Buffer.from(sample()));
    expect(fields.map((f) => [f.channel, f.name])).toEqual([
      [1, 'Voltage'],
      [1, 'Temperature'],
      [2, 'Humidity'],
      [2, 'Barometer'],
      [3, 'Current'],
      [3, 'Altitude'],
      [4, 'GPS'],
    ]);
    expect(fields.map((f) => f.value).slice(0, 6)).toEqual([3.98, 23.4, 61, 1009.8, -0.123, 120]);
  });

  it('meshcore-ts parseAvgMinMax on encodeMinMaxAvg (LPPData encoding)', () => {
    const entries = [
      { channel: 1, type: LPP.VOLTAGE, min: 3.5, max: 4.25, avg: 3.9 },
      { channel: 2, type: LPP.TEMPERATURE, min: -3.5, max: 25.1, avg: 10 },
      { channel: 2, type: LPP.RELATIVE_HUMIDITY, min: 40, max: 60, avg: 50.5 },
    ];
    const body = encodeMinMaxAvg(entries);
    // voltage 350/425/390, temperature -35/251/100, humidity ×10 in 2 bytes (fw quirk)
    expect(toHex(body)).toBe('0174015e01a90186' + '0267ffdd00fb0064' + '02680190025801f9');
    const now = new Uint8Array([0x10, 0x20, 0x30, 0x40]);
    const parsed = Protocol.parseAvgMinMax(Buffer.concat([now, body]));
    expect(parsed?.nowUnix).toBe(0x40302010);
    expect(parsed?.series.map((s) => [s.channel, s.lppType, s.min, s.max, s.avg])).toEqual(
      entries.map((e) => [e.channel, e.type, e.min, e.max, e.avg]),
    );
    expect(decodeMinMaxAvg(body)).toEqual(entries);
  });
});

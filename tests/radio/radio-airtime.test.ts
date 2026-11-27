/**
 * LoRa airtime estimate (src/radio/airtime.ts): RadioLib SX126x getTimeOnAir / 1000 with MeshCore's preamble rule
 * (upstream src/helpers/radiolib/RadioLibWrappers.cpp:162-163, RadioLibWrappers.h:56 @ companion-v1.18.0).
 * Expected values are worked by hand from the Semtech formula (SX1262 datasheet §6.1.4).
 */
import { describe, expect, it } from 'vitest';
import { estAirtimeMs, loraTimeOnAirUs, preambleLengthForSF } from '../../src/radio/airtime.js';

describe('airtime', () => {
  it('preamble is 32 symbols for SF <= 8, else 16', () => {
    expect(preambleLengthForSF(7)).toBe(32);
    expect(preambleLengthForSF(8)).toBe(32);
    expect(preambleLengthForSF(9)).toBe(16);
  });

  it('SF10 / 250 kHz / 4:5, 10 bytes (companion defaults)', () => {
    // Tsym 4096 µs; (16 + 4.25) + 8 + ceil((80 - 40 + 44) / 40) * 5 = 43.25 symbols
    expect(loraTimeOnAirUs(10, { sf: 10, bwKhz: 250, cr: 5 })).toBe(177_152);
    expect(estAirtimeMs(10, { sf: 10, bwKhz: 250, cr: 5 })).toBe(177);
  });

  it('SF7 / 125 kHz / 4:5, 20 bytes (32-symbol preamble)', () => {
    // Tsym 1024 µs; (32 + 4.25) + 8 + ceil(176 / 28) * 5 = 79.25 symbols
    expect(loraTimeOnAirUs(20, { sf: 7, bwKhz: 125, cr: 5 })).toBe(81_152);
  });

  it('SF12 / 125 kHz uses low-data-rate optimisation', () => {
    // Tsym 32768 µs ≥ 16 ms → divisor 4 × (12 − 2); ceil(76 / 40) = 2 → 38.25 symbols
    expect(loraTimeOnAirUs(10, { sf: 12, bwKhz: 125, cr: 5 })).toBe(1_253_376);
  });

  it('SF6 uses the 6.25-symbol sync and no extra header term', () => {
    // Tsym 256 µs at 250 kHz; bits 8·10 + 16 − 24 + 0 + 20 = 92 → ceil(92/24) = 4; (32 + 8) + 6.25 + 4 × 5 = 66.25
    expect(loraTimeOnAirUs(10, { sf: 6, bwKhz: 250, cr: 5 })).toBe(16_960);
  });
});

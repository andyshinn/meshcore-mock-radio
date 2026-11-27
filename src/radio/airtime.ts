/**
 * LoRa time on air, as the companion firmware estimates it (`_radio->getEstAirtimeFor(len)`).
 *
 * Firmware: `RadioLibWrapper::getEstAirtimeFor(len) = _radio->getTimeOnAir(len) / 1000` (ms, integer division;
 * upstream src/helpers/radiolib/RadioLibWrappers.cpp:162-163 @ companion-v1.18.0), with the preamble set to
 * `preambleLengthForSF(sf) = sf <= 8 ? 32 : 16` symbols (upstream src/helpers/radiolib/RadioLibWrappers.h:56-57 @
 * companion-v1.18.0). `getTimeOnAir` is RadioLib's SX126x formula (datasheet §6.1.4): explicit header, CRC on,
 * low-data-rate optimisation when the symbol time is >= 16 ms (RadioLib auto-LDRO).
 *
 * Deviation note: docs/M2-CONTRACTS.md §3.5 says "preamble 16 symbols"; firmware uses 32 for SF <= 8, so
 * firmware wins here.
 */

export interface LoraParams {
  /** Spreading factor 5..12. */
  sf: number;
  /** Bandwidth in kHz (firmware `prefs.bw`). */
  bwKhz: number;
  /** Coding-rate denominator 5..8 (firmware `prefs.cr`, i.e. 4/cr). */
  cr: number;
  /** Preamble symbols; default `preambleLengthForSF(sf)`. */
  preambleSymbols?: number;
}

/** upstream src/helpers/radiolib/RadioLibWrappers.h:56 @ companion-v1.18.0 */
export function preambleLengthForSF(sf: number): number {
  return sf <= 8 ? 32 : 16;
}

/** RadioLib SX126x time on air in microseconds (integer, truncated like the C++). */
export function loraTimeOnAirUs(lenBytes: number, p: LoraParams): number {
  const sf = p.sf;
  const preamble = p.preambleSymbols ?? preambleLengthForSF(sf);
  // (uint32_t)(1000 * 10 * (1 << sf)) / (bw * 10) → float, truncated when stored as uint32
  const symbolUs = Math.trunc((10_000 * 2 ** sf) / Math.fround(p.bwKhz * 10));
  let sfCoeff1x4 = 17; // 4.25 symbols × 4
  let sfCoeff2 = 8;
  if (sf === 5 || sf === 6) {
    sfCoeff1x4 = 25; // 6.25 symbols × 4
    sfCoeff2 = 0;
  }
  const ldro = symbolUs >= 16_000;
  const sfDivisor = 4 * (ldro ? sf - 2 : sf);
  const crcBits = 16;
  const headerBits = 20; // explicit header
  let bitCount = 8 * lenBytes + crcBits - 4 * sf + sfCoeff2 + headerBits;
  if (bitCount < 0) bitCount = 0;
  const preCoded = Math.floor((bitCount + sfDivisor - 1) / sfDivisor);
  const nSymbolX4 = (preamble + 8) * 4 + sfCoeff1x4 + preCoded * p.cr * 4;
  return Math.floor((symbolUs * nSymbolX4) / 4);
}

/** `getEstAirtimeFor(len)`: milliseconds, truncated (`getTimeOnAir(len) / 1000`). */
export function estAirtimeMs(lenBytes: number, p: LoraParams): number {
  return Math.floor(loraTimeOnAirUs(lenBytes, p) / 1000);
}

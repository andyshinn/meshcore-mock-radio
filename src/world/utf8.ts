/**
 * Text-payload validation shared by the remote node models (fw-1.19 `mesh::isValidUtf8TextAndPadding`,
 * fw-1.19: helpers-UTF8Helpers.h:56-100). The repeater uses it on CLI text (fw-1.19: simple_repeater-MyMesh.cpp:837);
 * the sensor (fw-1.19: simple_sensor-SensorMesh.cpp) and room server use the same check.
 */

/** `isUtf8Continuation` (fw-1.19: helpers-UTF8Helpers.h:8-10). */
const isContinuation = (b: number | undefined): boolean => b !== undefined && (b & 0xc0) === 0x80;

/**
 * `isValidUtf8TextAndPadding(data, len)` (fw-1.19: helpers-UTF8Helpers.h:56-100): `data` is text, then optional zero
 * padding. The text may hold TAB / LF / CR but no other control character below 0x20, and only well-formed UTF-8
 * sequences by lead byte (0xC2-0xDF two bytes, 0xE0-0xEF three, 0xF0-0xF4 four; continuation bytes 10xxxxxx — no
 * overlong / surrogate checks, like firmware). After the first NUL only zeros may follow, except the byte right after
 * it, which may be an extended attempt byte (≥ 4 and not 0xFF; composeMsgPacket). Empty input is valid.
 */
export function isValidUtf8TextAndPadding(data: Uint8Array): boolean {
  const len = data.length;
  let offset = 0;
  let seenNull = false;
  let nullPos = 0;
  while (offset < len) {
    const first = data[offset] as number;
    if (seenNull) {
      if (first === 0) {
        offset++; // :63-64 zero padding
      } else if (offset === nullPos + 1 && first >= 4 && first !== 0xff) {
        offset++; // :65-66 extended attempt byte
      } else {
        return false; // :67-68 non-zero padding
      }
      continue;
    }
    if (first === 0) {
      seenNull = true; // :71-74
      nullPos = offset;
      offset++;
      continue;
    }
    let seq: number;
    if (first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false; // :78-79 control character
    if (first <= 0x7f) seq = 1;
    else if (first >= 0xc2 && first <= 0xdf) seq = 2;
    else if (first >= 0xe0 && first <= 0xef) seq = 3;
    else if (first >= 0xf0 && first <= 0xf4) seq = 4;
    else return false; // :88-89 unsupported encoding
    if (offset + seq > len) return false; // :91
    for (let i = 1; i < seq; i++) if (!isContinuation(data[offset + i])) return false; // :92-94
    offset += seq;
  }
  return true;
}

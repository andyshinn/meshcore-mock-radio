/**
 * `mesh::isValidUtf8TextAndPadding` (fw-1.19: helpers-UTF8Helpers.h:56-100), the fw-1.19 check on an inbound TXT_MSG
 * text (fw-1.19: helpers-BaseChatMesh.cpp:246-249; also simple_repeater-MyMesh.cpp:837, simple_room_server-MyMesh.cpp:452,
 * simple_sensor-SensorMesh.cpp:736). Pure function over bytes, no profile logic: callers gate it.
 */

/** `isUtf8Continuation` (fw-1.19: helpers-UTF8Helpers.h:8-10). */
function isUtf8Continuation(b: number): boolean {
  return (b & 0xc0) === 0x80;
}

/**
 * True when `data` (the decrypted plaintext from the text offset to the end of the decrypted block) is:
 * well-formed UTF-8 text with no control character other than TAB / LF / CR, then optionally a NUL followed only by
 * zero padding — except that the byte right after the NUL may be an "extended attempt" byte (≥ 4 and ≠ 0xFF, see
 * composeMsgPacket). Lead bytes 0xC2-0xDF / 0xE0-0xEF / 0xF0-0xF4 start 2 / 3 / 4-byte sequences whose following
 * bytes must be continuations; nothing else is checked (overlongs after 0xE0 / 0xF0, surrogates and > U+10FFFF
 * after 0xF4 pass, as in firmware). An empty text is valid.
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
        offset++; // zero padding
      } else if (offset === nullPos + 1 && first >= 4 && first !== 0xff) {
        offset++; // extended attempt byte
      } else {
        return false; // non-zero padding
      }
    } else if (first === 0) {
      seenNull = true;
      nullPos = offset;
      offset++;
    } else {
      let seqLen: number;
      if (first < 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false; // control character
      if (first <= 0x7f) seqLen = 1;
      else if (first >= 0xc2 && first <= 0xdf) seqLen = 2;
      else if (first >= 0xe0 && first <= 0xef) seqLen = 3;
      else if (first >= 0xf0 && first <= 0xf4) seqLen = 4;
      else return false; // unsupported lead byte
      if (offset + seqLen > len) return false; // truncated sequence
      for (let i = 1; i < seqLen; i++) {
        if (!isUtf8Continuation(data[offset + i] as number)) return false;
      }
      offset += seqLen;
    }
  }
  return true;
}

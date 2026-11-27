/**
 * Helpers shared by the companion codec feature files (device.ts, contacts.ts, remote.ts).
 *
 * The first block (path length and SNR/RSSI wire scaling) is public API, re-exported from
 * `src/codec/index.ts`. The rest are internal building blocks for the feature codecs.
 */
import { COMPANION_LIMITS, isPushCode } from '../constants/companion.js';
import { MAX_PATH_SIZE } from '../constants/packet.js';
import { ByteReader } from '../util/bytes.js';
import { CodecError } from './errors.js';
import type { CodecContext, FrameCodec } from './types.js';

// ---------------------------------------------------------------------------------------------
// Public helpers
// ---------------------------------------------------------------------------------------------

/**
 * Byte length `mesh::Packet::writePath` copies for a `path_len` byte: hash_count × hash_size, or 0
 * when that exceeds MAX_PATH_SIZE (so 0xFF "unknown" → 0). fw: Packet.cpp:20-30
 *
 * For the raw product (as `Packet::getPathByteLen` returns, unclamped) use `decodePathLen().byteLength`
 * from `src/packet/path.ts`; for validity use `isValidPathLen` from the same module.
 */
export function pathByteLength(pathLen: number): number {
  const count = pathLen & 63; // fw: Packet.cpp:21
  const size = ((pathLen & 0xff) >> 6) + 1; // fw: Packet.cpp:22
  const len = count * size; // fw: Packet.cpp:23
  return len > MAX_PATH_SIZE ? 0 : len; // fw: Packet.cpp:24-27
}

/** Clamp to the int8 range (non-finite → 0), as a saturating stand-in for C's `(int8_t)` cast. */
export function clampI8(v: number): number {
  if (!Number.isFinite(v)) return 0;
  return Math.max(-128, Math.min(127, v));
}

/**
 * SNR in dB → wire int8 `(int8_t)(snr * 4)`: C truncation toward zero, clamped to int8.
 * fw: companion_radio-MyMesh.cpp:445 (CONTACT_MSG_RECV_V3), :295 (LOG_RX_DATA), :839 (RAW_DATA)
 */
export function snrToWire(snr: number): number {
  return clampI8(Math.trunc(snr * 4));
}

/** Wire int8 → SNR in dB (`_snr / 4.0f`). fw: Packet.h:92 */
export function snrFromWire(raw: number): number {
  return raw / 4;
}

/** RSSI in dBm → wire int8 `(int8_t)(rssi)`: truncated, clamped. fw: companion_radio-MyMesh.cpp:296, :840 */
export function rssiToWire(rssi: number): number {
  return clampI8(Math.trunc(rssi));
}

// ---------------------------------------------------------------------------------------------
// Internal helpers for feature codecs
// ---------------------------------------------------------------------------------------------

/** Max companion frame length for this context (code byte included). fw: companion_radio-MyMesh.cpp:462-463 */
export function maxFrameSize(ctx: CodecContext): number {
  return ctx.maxFrameSize ?? COMPANION_LIMITS.MAX_FRAME_SIZE;
}

/** Full command frame length as firmware sees it (`len`, code byte included), for a reader at byte 1. */
export function cmdFrameLen(r: ByteReader): number {
  return 1 + r.remaining;
}

/**
 * Read `n` bytes, zero-filling what the frame lacks. Mirrors the closest observable behaviour of
 * firmware branches with no length guard, which read stale `cmd_frame` bytes when short.
 */
export function readZeroFilled(r: ByteReader, n: number): Uint8Array {
  const out = new Uint8Array(n);
  out.set(r.bytes(Math.min(n, r.remaining)));
  return out;
}

/** `readZeroFilled` as a reader, for decoding several fixed fields from a guard-less branch. */
export function zeroFilledReader(r: ByteReader, n: number): ByteReader {
  return new ByteReader(readZeroFilled(r, n));
}

/** Encode-side check that a byte field is exactly `size` bytes. Throws CodecError (no errCode). */
export function requireBytes(field: string, b: Uint8Array | undefined, size: number): Uint8Array {
  if (!(b instanceof Uint8Array) || b.length !== size) {
    throw new CodecError(`${field} must be ${size} bytes (got ${b instanceof Uint8Array ? b.length : typeof b})`);
  }
  return b;
}

/** Encode-side check that a number fits a u8. Throws CodecError (no errCode). */
export function requireU8(v: number, field: string): number {
  if (!Number.isInteger(v) || v < 0 || v > 0xff) throw new CodecError(`${field} must be a u8 (got ${v})`);
  return v;
}

/** Wrap a frame decoder so short input surfaces as a CodecError (no errCode: nothing to reply). */
export function truncationGuard<T extends { type: string }>(c: FrameCodec<T>): FrameCodec<T> {
  const decode = c.decode;
  return {
    ...c,
    decode(r, ctx) {
      try {
        return decode(r, ctx);
      } catch (e) {
        if (e instanceof RangeError)
          throw new CodecError(`${c.type}: truncated frame (${e.message})`, undefined, { cause: e });
        throw e;
      }
    },
  };
}

/** Codec for a frame with an empty body. `kind` follows the code (`>= 0x80` is a push). */
export function emptyFrame<T extends { type: string }>(code: number, type: T['type']): FrameCodec<T> {
  return {
    code,
    type,
    kind: isPushCode(code) ? 'push' : 'response',
    decode: () => ({ type }) as T,
    encode() {},
  };
}

import { APP_TARGET_VER_V3, COMPANION_DEFAULTS, COMPANION_LIMITS } from '../constants/companion.js';
import type { ByteReader, ByteWriter } from '../util/bytes.js';

/**
 * Per-connection knobs that change frame layouts. Supplied by the firmware profile and by the
 * client handshake (DEVICE_QUERY's app target version).
 */
export interface CodecContext {
  /** Radio FIRMWARE_VER_CODE (fw: companion_radio-MyMesh.h:7). Gates layouts that grew over versions. */
  fwVerCode: number;
  /**
   * Protocol version the client announced in DEVICE_QUERY byte 1 (`app_target_ver`).
   * >= 3 selects the *_MSG_RECV_V3 frames (fw: companion_radio-MyMesh.cpp:443, :561). Firmware starts at 0
   * (fw: companion_radio-MyMesh.cpp:907); undefined here means "use the V3 layouts".
   */
  appTargetVer?: number;
  /** Max companion frame length; text is truncated to fit (fw: companion_radio-MyMesh.cpp:462-463). Default 176. */
  maxFrameSize?: number;
}

export const DEFAULT_CODEC_CONTEXT: CodecContext = Object.freeze({
  fwVerCode: COMPANION_DEFAULTS.FIRMWARE_VER_CODE,
  appTargetVer: APP_TARGET_VER_V3,
  maxFrameSize: COMPANION_LIMITS.MAX_FRAME_SIZE,
});

/**
 * Codec for one client → radio command. The dispatcher reads/writes the leading code byte;
 * `decode` starts at byte 1 and `encode` writes from byte 1 on.
 * `decode` throws `CodecError` (with the ERR_CODE firmware would reply) on malformed input.
 */
export interface CommandCodec<T extends { type: string }> {
  code: number;
  type: T['type'];
  decode(r: ByteReader, ctx: CodecContext): T;
  encode(cmd: T, w: ByteWriter, ctx: CodecContext): void;
}

/**
 * Codec for one radio → client frame. Responses (< 0x80) and pushes (>= 0x80) share the
 * first-byte namespace. The dispatcher reads/writes the code byte; encode/decode handle the body.
 */
export interface FrameCodec<T extends { type: string }> {
  code: number;
  type: T['type'];
  kind: 'response' | 'push';
  decode(r: ByteReader, ctx: CodecContext): T;
  encode(frame: T, w: ByteWriter, ctx: CodecContext): void;
}

export type FrameKind = FrameCodec<{ type: string }>['kind'];

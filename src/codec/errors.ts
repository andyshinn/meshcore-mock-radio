import { ERR_CODE } from '../constants/companion.js';

/**
 * Thrown by a codec's decode/encode when bytes or a typed frame are malformed.
 *
 * `errCode` is the ERR_CODE the radio should reply with, mirroring the firmware's reaction:
 * a command frame failing its length/guard check falls through every `else if` in
 * `handleCmdFrame` to `writeErrFrame(ERR_CODE_UNSUPPORTED_CMD)` (fw: companion_radio-MyMesh.cpp:2059-2060),
 * while some branches reply ILLEGAL_ARG explicitly (e.g. fw: companion_radio-MyMesh.cpp:1199-1201).
 * Leave it undefined when the firmware would send nothing (e.g. a dropped frame) or for encode errors.
 */
export class CodecError extends Error {
  override readonly name = 'CodecError';
  readonly errCode?: number;

  constructor(message: string, errCode?: number, options?: { cause?: unknown }) {
    super(message, options);
    if (errCode !== undefined) this.errCode = errCode;
  }

  /** Malformed/short command: firmware falls through to UNSUPPORTED_CMD. fw: companion_radio-MyMesh.cpp:2060 */
  static unsupported(message: string): CodecError {
    return new CodecError(message, ERR_CODE.UNSUPPORTED_CMD);
  }

  /** Command recognised but an argument is invalid. */
  static illegalArg(message: string): CodecError {
    return new CodecError(message, ERR_CODE.ILLEGAL_ARG);
  }
}

export function isCodecError(e: unknown): e is CodecError {
  return e instanceof CodecError;
}

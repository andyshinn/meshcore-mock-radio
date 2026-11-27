/**
 * Thrown by every packet/payload encoder and decoder when bytes or fields break a
 * firmware structural rule (bad path_len, oversize payload, truncated field, ...).
 */
export class PacketFormatError extends Error {
  override readonly name = 'PacketFormatError';
}

/** Throws PacketFormatError unless `cond` holds. */
export function check(cond: boolean, message: string): asserts cond {
  if (!cond) throw new PacketFormatError(message);
}

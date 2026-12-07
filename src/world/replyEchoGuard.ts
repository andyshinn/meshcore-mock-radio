/**
 * `ReplyEchoGuard` (fw-1.19: helpers-ReplyEchoGuard.h): remembers the last 16 CLI replies a node sent, as an FNV-1a
 * hash of each reply's plaintext (timestamp, flags, text), so the same bytes coming back as a command are refused
 * (fw-1.19: simple_repeater-MyMesh.cpp:840-841, :884). RAM only: a reboot starts empty. Shared by the remote node
 * models (repeater; the sensor and room server use the same guard).
 */

/** fw-1.19: helpers-ReplyEchoGuard.h:11. */
export const REPLY_ECHO_SLOTS = 16;

/** FNV-1a 32-bit, never zero (zero marks an empty slot; fw-1.19: helpers-ReplyEchoGuard.h:15-21). */
export function replyEchoHash(plain: Uint8Array): number {
  let h = 2166136261;
  for (const b of plain) h = Math.imul(h ^ b, 16777619) >>> 0;
  return h === 0 ? 1 : h;
}

export class ReplyEchoGuard {
  private readonly hashes = new Uint32Array(REPLY_ECHO_SLOTS);
  private next = 0;

  /** `note(plain, len)` (fw-1.19: helpers-ReplyEchoGuard.h:24-27): remember a sent reply (ring of 16). */
  note(plain: Uint8Array): void {
    this.hashes[this.next] = replyEchoHash(plain);
    this.next = (this.next + 1) % REPLY_ECHO_SLOTS;
  }

  /** `matches(plain, len)` (fw-1.19: helpers-ReplyEchoGuard.h:29-35). */
  matches(plain: Uint8Array): boolean {
    return this.hashes.includes(replyEchoHash(plain));
  }

  /** Forget everything (a reboot: the guard lives in RAM). */
  reset(): void {
    this.hashes.fill(0);
    this.next = 0;
  }
}

/**
 * Duplicate-suppression table: port of upstream `SimpleMeshTables` (src/helpers/SimpleMeshTables.h
 * @ companion-v1.18.0, not in the fetched set): a circular buffer of MAX_PACKET_HASHES 8-byte packet hashes.
 */
import { calculatePacketHash, isRouteDirect, type Packet } from '../packet/packet.js';
import { toHex } from '../util/bytes.js';

/** Default seen-table size: MAX_PACKET_HASHES = 128 + 32 (upstream src/helpers/SimpleMeshTables.h:9 @ companion-v1.18.0). */
export const DEFAULT_SEEN_CAPACITY = 160;

/**
 * Duplicate-suppression table keyed by `calculatePacketHash` (8 bytes; path excluded except TRACE),
 * a circular buffer of `capacity` hashes exactly like upstream `SimpleMeshTables`
 * (wasSeen / markSeen / clear; flood/direct dup counters).
 *
 * Deviation: firmware zero-fills the ring, so a packet whose hash is all zero bytes would read as
 * seen before anything was marked; empty slots here never match.
 */
export class SeenTable {
  readonly capacity: number;
  floodDups = 0;
  directDups = 0;
  /** Ring slots (hex hash, '' = empty), plus a multiset index for O(1) lookups. */
  private readonly ring: string[];
  private readonly counts = new Map<string, number>();
  private nextIdx = 0;

  constructor(capacity: number = DEFAULT_SEEN_CAPACITY) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError(`seen capacity must be >= 1 (got ${capacity})`);
    this.capacity = capacity;
    this.ring = new Array<string>(capacity).fill('');
  }

  /** True when the packet hash is in the table; bumps floodDups/directDups like `wasSeen`. */
  wasSeen(packet: Packet): boolean {
    if (!this.counts.has(toHex(calculatePacketHash(packet)))) return false;
    // SimpleMeshTables.h wasSeen: direct vs flood dup counters by the packet's route.
    if (isRouteDirect(packet.routeType)) this.directDups++;
    else this.floodDups++;
    return true;
  }

  /** Insert the hash at the next circular slot (overwriting the oldest). */
  markSeen(packet: Packet): void {
    const h = toHex(calculatePacketHash(packet));
    const old = this.ring[this.nextIdx] as string;
    if (old !== '') this.dec(old);
    this.ring[this.nextIdx] = h;
    this.counts.set(h, (this.counts.get(h) ?? 0) + 1);
    this.nextIdx = (this.nextIdx + 1) % this.capacity; // SimpleMeshTables.h markSeen
  }

  /** Remove the hash if present (first matching slot only, like `clear`). */
  clear(packet: Packet): void {
    const h = toHex(calculatePacketHash(packet));
    const i = this.ring.indexOf(h);
    if (i < 0) return;
    this.ring[i] = '';
    this.dec(h);
  }

  /** Zero the dup counters (SimpleMeshTables `resetStats`). */
  resetStats(): void {
    this.floodDups = 0;
    this.directDups = 0;
  }

  /** Forget every hash and zero the counters — the RAM-only table after a reboot (`SimpleMeshTables` is not persisted). */
  reset(): void {
    this.ring.fill('');
    this.counts.clear();
    this.nextIdx = 0;
    this.resetStats();
  }

  private dec(h: string): void {
    const n = (this.counts.get(h) ?? 0) - 1;
    if (n <= 0) this.counts.delete(h);
    else this.counts.set(h, n);
  }
}

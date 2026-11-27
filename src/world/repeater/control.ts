/**
 * Repeater CONTROL handling: node discovery (fw: simple_repeater-MyMesh.cpp:786-862).
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.7).
 */
import { ADV_TYPE, CTL_DISCOVER_PREFIX_ONLY, CTL_TYPE, CTL_TYPE_MASK, PUB_KEY_SIZE } from '../../constants/packet.js';
import { createControlData } from '../../mesh/builders.js';
import { snrToTraceByte } from '../../mesh/router.js';
import type { InboundPacket } from '../../mesh/types.js';
import { ByteWriter, bytesEqual } from '../../util/bytes.js';
import { putNeighbour } from './neighbours.js';
import type { RepeaterContext } from './types.js';

/** `pending_discover_until = futureMillis(60000)` (fw: simple_repeater-MyMesh.cpp:852). */
export const DISCOVER_PENDING_MS = 60_000;

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/** `isHiddenNode()` (fw: simple_repeater-MyMesh.h:190-192): both advert intervals 0. */
export function isHiddenNode(ctx: Pick<RepeaterContext, 'state'>): boolean {
  return ctx.state.prefs.advertInterval === 0 && ctx.state.prefs.floodAdvertInterval === 0;
}

/**
 * `onControlDataRecv` (fw: :789-844): NODE_DISCOVER_REQ (forwarding on, `discoverLimiter` allows, not hidden,
 * filter has the repeater bit, `discoveryModTimestamp >= since`) → zero-hop NODE_DISCOVER_RESP after
 * `getRetransmitDelay × 4` (mock 0); NODE_DISCOVER_RESP matching `state.pendingDiscover` → `putNeighbour`.
 * The hidden-node check is skipped when `profile.discoverWhenHidden` (fw-1.17: repeater-v1.17.1 lacked it).
 */
export function onControlData(ctx: RepeaterContext, inbound: InboundPacket): void {
  const { state } = ctx;
  const payload = inbound.packet.payload;
  const type = (payload[0] ?? 0) & CTL_TYPE_MASK; // fw: :790
  if (type === CTL_TYPE.NODE_DISCOVER_REQ) {
    if (
      !(
        payload.length >= 6 && // fw: :791
        !state.prefs.disableFwd && // fw: :792
        state.discoverLimiter.allow(ctx.rtc.now()) && // fw: :792 (consumed only when the checks before pass)
        // fw: :793 `!isHiddenNode()`; absent in upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:791-793
        (state.profile.discoverWhenHidden === true || !isHiddenNode(ctx))
      )
    ) {
      return;
    }
    const filter = payload[1] ?? 0; // fw: :796
    const tag = readU32(payload, 2); // fw: :797-798
    const since = payload.length >= 10 ? readU32(payload, 6) : 0; // fw: :799-804 optional since field
    if ((filter & (1 << ADV_TYPE.REPEATER)) === 0 || state.prefs.discoveryModTimestamp < since) return; // fw: :806
    const prefixOnly = ((payload[0] ?? 0) & CTL_DISCOVER_PREFIX_ONLY) !== 0; // fw: :807
    const data = new ByteWriter(6 + PUB_KEY_SIZE)
      .u8(CTL_TYPE.NODE_DISCOVER_RESP | ADV_TYPE.REPEATER) // fw: :809 low 4 bits = node type
      .u8(snrToTraceByte(inbound.rx.snr)) // fw: :810 packet->_snr (inbound SNR x 4)
      .u32(tag) // fw: :811
      .bytes(ctx.identity.publicKey.subarray(0, prefixOnly ? 8 : PUB_KEY_SIZE)) // fw: :812-813
      .finish();
    const resp = createControlData(data); // fw: :813
    if (resp) ctx.sendZeroHop(resp, 0); // fw: :815 getRetransmitDelay(resp) * 4 — mock retransmit delay is 0
    return;
  }
  if (type === CTL_TYPE.NODE_DISCOVER_RESP && payload.length >= 6) {
    if (((payload[0] ?? 0) & 0x0f) !== ADV_TYPE.REPEATER) return; // fw: :819-822
    if (payload.length < 6 + PUB_KEY_SIZE) return; // fw: :823-826 pubkey too short
    const pending = state.pendingDiscover;
    // millisHasNowPassed = now - until > 0 (fw: Dispatcher.cpp:382-384)
    if (pending.tag === 0 || ctx.clock.now() > pending.until) {
      state.pendingDiscover = { tag: 0, until: pending.until }; // fw: :828-831
      return;
    }
    if (readU32(payload, 2) !== pending.tag) return; // fw: :832-836
    const id = payload.subarray(6, 6 + PUB_KEY_SIZE); // fw: :838
    if (bytesEqual(id, ctx.identity.publicKey)) return; // fw: :839-841
    putNeighbour(state, id, ctx.rtc.now(), inbound.rx.snr, ctx.rtc.now()); // fw: :842
  }
}

/** `sendNodeDiscoverReq` (fw: :846-862): random tag, pending for 60 s, zero-hop CONTROL. CLI `discover.neighbors`. */
export function sendNodeDiscoverReq(ctx: RepeaterContext): void {
  const tagBytes = ctx.prng.bytes(4); // fw: :850
  const tag = readU32(tagBytes, 0);
  ctx.state.pendingDiscover = { tag, until: ctx.clock.now() + DISCOVER_PENDING_MS }; // fw: :851-852
  const data = new ByteWriter(10)
    .u8(CTL_TYPE.NODE_DISCOVER_REQ) // fw: :848 prefix_only = 0
    .u8(1 << ADV_TYPE.REPEATER) // fw: :849
    .bytes(tagBytes) // fw: :850
    .u32(0) // fw: :853-854 since = 0
    .finish();
  const pkt = createControlData(data); // fw: :856
  if (pkt) ctx.sendZeroHop(pkt); // fw: :857-859
}

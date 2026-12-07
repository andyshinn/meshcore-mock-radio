/**
 * ACK receiver: `BaseChatMesh::onAckRecv` (fw: helpers-BaseChatMesh.cpp:372-383; fw-1.19: helpers-BaseChatMesh.cpp:383-395)
 * → companion `processAck` (fw: companion_radio-MyMesh.cpp:417-438) → SEND_CONFIRMED push with the round trip.
 */

import { OUT_PATH_UNKNOWN } from '../../constants/packet.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { companionFeatures } from '../../profiles/index.js';
import type { RadioCoreContext } from '../context.js';
import type { RadioReceivers } from '../types.js';
import { handleReturnPathRetry, processAck } from './shared.js';

function onAck(ctx: RadioCoreContext, inbound: InboundPacket, ackCrc: number): void {
  const matched = processAck(ctx, ackCrc); // fw: helpers-BaseChatMesh.cpp:374
  // fw: :374 — processAck returns the slot's contact pointer; a never-used slot yields NULL → nothing more.
  const from = matched?.contact;
  if (!from) return;
  if (companionFeatures(ctx.profile).ackReturnPathRetry) {
    // fw-1.19: helpers-BaseChatMesh.cpp:388-393 — the route is tested BEFORE markDoNotRetransmit() rewrites the header:
    // a flooded ACK from a contact we already have a direct path to gets a reciprocal PATH (direct, after 3 s), in case
    // the sender never received our earlier path return.
    const packet = inbound.packet;
    if (isRouteFlood(packet.routeType) && from.outPathLen !== OUT_PATH_UNKNOWN) {
      handleReturnPathRetry(ctx, from, packet.path, packetPathLen(packet));
    }
    inbound.markDoNotRetransmit(); // fw-1.19: :393
    return;
  }
  inbound.markDoNotRetransmit(); // fw: :376
  // fw-1.18: :378-381 guards handleReturnPathRetry with `packet->isRouteFlood()`, but it is evaluated AFTER
  // markDoNotRetransmit() set `header = 0xFF` (fw: Packet.h:89); the route bits then read 3 (TRANSPORT_DIRECT,
  // fw: Packet.h:62-64), so the branch is dead in v1.18.0 (and v1.17.1) and no return-path retry is ever sent from an
  // ACK. (The flooded-RESPONSE retry, fw: helpers-BaseChatMesh.cpp:334-337, runs before any mark and is live.)
}

export const receivers: RadioReceivers = {
  ack: onAck,
};

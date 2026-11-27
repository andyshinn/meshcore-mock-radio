/**
 * ACK receiver: `BaseChatMesh::onAckRecv` (fw: helpers-BaseChatMesh.cpp:372-383) → companion `processAck`
 * (fw: companion_radio-MyMesh.cpp:417-438) → SEND_CONFIRMED push with the round trip.
 */

import type { InboundPacket } from '../../mesh/types.js';
import type { RadioCoreContext } from '../context.js';
import type { RadioReceivers } from '../types.js';
import { processAck } from './shared.js';

function onAck(ctx: RadioCoreContext, inbound: InboundPacket, ackCrc: number): void {
  const matched = processAck(ctx, ackCrc); // fw: helpers-BaseChatMesh.cpp:374
  // fw: :374 — processAck returns the slot's contact pointer; a never-used slot yields NULL → nothing more.
  const from = matched?.contact;
  if (!from) return;
  inbound.markDoNotRetransmit(); // fw: :376
  // fw: :378-381 guards handleReturnPathRetry with `packet->isRouteFlood()`, but it is evaluated AFTER
  // markDoNotRetransmit() set `header = 0xFF` (fw: Packet.h:89); the route bits then read 3 (TRANSPORT_DIRECT,
  // fw: Packet.h:62-64), so the branch is dead in v1.18.0 and no return-path retry is ever sent from an ACK.
  // (The flooded-RESPONSE retry, fw: helpers-BaseChatMesh.cpp:334-337, runs before any mark and is live.)
}

export const receivers: RadioReceivers = {
  ack: onAck,
};

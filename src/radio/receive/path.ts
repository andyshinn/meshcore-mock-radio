/**
 * PATH receiver: companion `MyMesh::onContactPathRecv` (fw: companion_radio-MyMesh.cpp:779-808) falling through to
 * `BaseChatMesh::onContactPathRecv` (fw: helpers-BaseChatMesh.cpp:341-370). The router sends the reciprocal path
 * return itself when this returns true and the PATH came by flood (fw: Mesh.cpp:173-177).
 */
import { PAYLOAD_TYPE } from '../../constants/packet.js';
import type { InboundPacket, PathRecv } from '../../mesh/types.js';
import { packetPathLen } from '../../packet/packet.js';
import { isValidPathLen } from '../../packet/path.js';
import type { RadioCoreContext } from '../context.js';
import type { ContactEntry, RadioReceivers } from '../types.js';
import { processAck, readU32 } from './shared.js';

type PeerDataReceiver = NonNullable<NonNullable<RadioReceivers['peerData']>['RESPONSE']>;

let contactResponse: PeerDataReceiver | undefined;

/**
 * Wire `onContactResponse` for PATH-embedded responses to the merged `peerData.RESPONSE` receiver (set by
 * ./index.ts after merging, which avoids a circular import).
 */
export function setContactResponseReceiver(fn: PeerDataReceiver | undefined): void {
  contactResponse = fn;
}

function onPeerPath(
  ctx: RadioCoreContext,
  inbound: InboundPacket,
  from: ContactEntry,
  secret: Uint8Array,
  path: PathRecv,
): boolean {
  const inPathLen = packetPathLen(inbound.packet);

  // fw: companion_radio-MyMesh.cpp:780-805 — a PATH whose RESPONSE extra carries the pending path-discovery tag
  // becomes PATH_DISCOVERY_RESPONSE and suppresses the reciprocal path. (Like firmware, a tag of 0 matches an
  // idle pending_discovery of 0.)
  if (path.extraType === PAYLOAD_TYPE.RESPONSE && path.extra.length > 4) {
    const tag = readU32(path.extra);
    if (tag === ctx.state.pending.discovery >>> 0) {
      ctx.state.pending.discovery = 0; // fw: :785
      if (isValidPathLen(inPathLen) && isValidPathLen(path.pathLen)) {
        ctx.push({
          type: 'PATH_DISCOVERY_RESPONSE',
          pubKeyPrefix: from.publicKey.slice(0, 6),
          outPathLen: path.pathLen,
          outPath: path.path.slice(),
          inPathLen,
          inPath: inbound.packet.path.slice(),
        }); // fw: :790-801 (telemetry in 'extra' discarded)
      }
      return false; // fw: :803
    }
  }

  // fw: helpers-BaseChatMesh.cpp:353-370 — always replace the out-path, bump lastmod, PATH_UPDATED.
  from.outPathLen = path.pathLen; // fw: :356
  from.outPath = path.path.slice();
  from.lastmod = ctx.rtc.now(); // fw: :357
  // fw: companion_radio-MyMesh.cpp:409-415 — written unconditionally ("app may not be connected").
  ctx.push({ type: 'PATH_UPDATED', publicKey: from.publicKey.slice() });

  if (path.extraType === PAYLOAD_TYPE.ACK && path.extra.length >= 4) {
    processAck(ctx, readU32(path.extra)); // fw: helpers-BaseChatMesh.cpp:361-365
  } else if (path.extraType === PAYLOAD_TYPE.RESPONSE && path.extra.length > 0) {
    // fw: :366-368 onContactResponse — owned by the M3 remote receivers (peerData.RESPONSE) when present.
    contactResponse?.(ctx, inbound, from, secret, path.extra);
  }
  return true; // fw: :369
}

export const receivers: RadioReceivers = {
  peerPath: onPeerPath,
};

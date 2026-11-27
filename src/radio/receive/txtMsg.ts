/**
 * TXT_MSG receiver: `BaseChatMesh::onPeerDataRecv` text branch (fw: helpers-BaseChatMesh.cpp:222-310) and the
 * companion `onMessageRecv` / `onCommandDataRecv` / `onCLICommandRecv` / `onSignedMessageRecv` → `queueMessage`
 * (fw: companion_radio-MyMesh.cpp:440-479, 527-556).
 *
 * Messages are only ever queued: the client is tickled with MSG_WAITING and pulls them with SYNC_NEXT_MESSAGE
 * (fw: companion_radio-MyMesh.cpp:467-473). REQ / RESPONSE payloads (M3) are not handled here.
 */
import { APP_TARGET_VER_V3, CONTACT_FLAG } from '../../constants/companion.js';
import { PAYLOAD_TYPE, TXT_TYPE } from '../../constants/packet.js';
import { createPathReturn, plainTextAck, signedTextAck } from '../../mesh/index.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { cString, cStringBytes } from '../../packet/text.js';
import type { RadioCoreContext } from '../context.js';
import type { ContactEntry, RadioReceivers } from '../types.js';
import { markConnectionActive, readU32, sendAckTo, TXT_ACK_DELAY } from './shared.js';

/**
 * `MyMesh::queueMessage` (fw: companion_radio-MyMesh.cpp:440-479): CONTACT_MSG_RECV_V3 when the client announced
 * app_target_ver ≥ 3 (snr byte, two reserved zero bytes), else CONTACT_MSG_RECV; `path_len` = packet path_len for
 * floods, 0xFF for direct; text truncated to the frame by the codec. Queued + MSG_WAITING via `ctx.queueOffline`.
 * `text` may be the raw C-string bytes from the plaintext: they are then copied into the frame verbatim, like
 * firmware's memcpy (fw: :461-466), even when not valid UTF-8.
 */
export function queueMessage(
  ctx: RadioCoreContext,
  from: ContactEntry,
  txtType: number,
  inbound: InboundPacket,
  senderTimestamp: number,
  text: string | Uint8Array,
  senderPrefix?: Uint8Array,
): void {
  markConnectionActive(ctx, from); // fw: companion_radio-MyMesh.cpp:529, 534, 540, 552
  const fields = {
    pubKeyPrefix: from.publicKey.slice(0, 6), // fw: :451-452
    pathLen: isRouteFlood(inbound.packet.routeType) ? packetPathLen(inbound.packet) : 0xff, // fw: :453
    txtType, // fw: :454
    senderTimestamp: senderTimestamp >>> 0, // fw: :455-456
    ...(typeof text === 'string' ? { text } : { text: cString(text), textBytes: text.slice() }), // fw: :461-466
    ...(senderPrefix ? { senderPrefix } : {}), // fw: :457-460
  };
  if (ctx.state.appTargetVer >= APP_TARGET_VER_V3) {
    ctx.queueOffline({ type: 'CONTACT_MSG_RECV_V3', snr: inbound.rx.snr, ...fields }); // fw: :443-447
  } else {
    ctx.queueOffline({ type: 'CONTACT_MSG_RECV', ...fields }); // fw: :448-449
  }
}

/** The plaintext `len > 5` guard and branches of fw: helpers-BaseChatMesh.cpp:231-310. */
function onTxtMsg(
  ctx: RadioCoreContext,
  inbound: InboundPacket,
  from: ContactEntry,
  secret: Uint8Array,
  data: Uint8Array,
): void {
  if (data.length <= 5) return; // fw: :231
  const senderTimestamp = readU32(data); // fw: :232-233
  const flags = (data[4] as number) >> 2; // fw: :234
  const packet = inbound.packet;
  const flood = isRouteFlood(packet.routeType);

  if (flags === TXT_TYPE.PLAIN) {
    from.lastmod = ctx.rtc.now(); // fw: :240
    queueMessage(ctx, from, TXT_TYPE.PLAIN, inbound, senderTimestamp, cStringBytes(data.subarray(5))); // fw: :241, companion :527-531
    const ack = plainTextAck(data, from.publicKey, ctx.prng); // fw: :243-248
    if (flood) {
      // fw: :250-254 — path return (to the sender, along the path it came by) carrying the ACK, flooded after 200 ms.
      const p = createPathReturn(
        ctx.identity,
        from.publicKey,
        secret,
        packet.path,
        packetPathLen(packet),
        PAYLOAD_TYPE.ACK,
        ack,
        ctx.prng,
      );
      if (p) ctx.transmit(p, { route: 'flood', delayMs: TXT_ACK_DELAY });
    } else {
      sendAckTo(ctx, from, ack); // fw: :255-257
    }
  } else if (flags === TXT_TYPE.CLI_DATA) {
    // fw: :258-261 + companion :533-536 — queued as CLI_DATA; no ACK.
    queueMessage(ctx, from, TXT_TYPE.CLI_DATA, inbound, senderTimestamp, cStringBytes(data.subarray(5)));
  } else if (flags === TXT_TYPE.CLI_COMMAND) {
    // fw: :262-289 + companion :538-548 — no ACK. Without the contact's REMOTE_CLI flag the command is queued for
    // the app; with it the companion runs its own CLI and DMs the reply back.
    if ((from.flags & CONTACT_FLAG.REMOTE_CLI) !== 0) {
      markConnectionActive(ctx, from); // fw: companion_radio-MyMesh.cpp:540
      ctx.warn('mock: not implemented: remote CLI command on the companion radio (contact has REMOTE_CLI flag)', {
        from: from.name,
      });
    } else {
      queueMessage(ctx, from, TXT_TYPE.CLI_COMMAND, inbound, senderTimestamp, cStringBytes(data.subarray(5)));
    }
  } else if (flags === TXT_TYPE.SIGNED_PLAIN) {
    if (senderTimestamp > from.syncSince) from.syncSince = senderTimestamp; // fw: :291-293
    from.lastmod = ctx.rtc.now(); // fw: :294
    // fw: :295 + companion :550-556 — sender prefix data[5..9], text from data[9].
    queueMessage(
      ctx,
      from,
      TXT_TYPE.SIGNED_PLAIN,
      inbound,
      senderTimestamp,
      cStringBytes(data.subarray(9)),
      data.slice(5, 9),
    );
    const ack = signedTextAck(data, ctx.identity.publicKey); // fw: :297-298
    if (flood) {
      const p = createPathReturn(
        ctx.identity,
        from.publicKey,
        secret,
        packet.path,
        packetPathLen(packet),
        PAYLOAD_TYPE.ACK,
        ack,
        ctx.prng,
      ); // fw: :300-304
      if (p) ctx.transmit(p, { route: 'flood', delayMs: TXT_ACK_DELAY });
    } else {
      sendAckTo(ctx, from, ack); // fw: :305-307
    }
  }
  // else: unsupported txt type → ignored (fw: :308-310)
}

export const receivers: RadioReceivers = {
  peerData: { TXT_MSG: onTxtMsg },
};

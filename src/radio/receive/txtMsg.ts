/**
 * TXT_MSG receiver: `BaseChatMesh::onPeerDataRecv` text branch (fw: helpers-BaseChatMesh.cpp:222-310) and the
 * companion `onMessageRecv` / `onCommandDataRecv` / `onCLICommandRecv` / `onSignedMessageRecv` → `queueMessage`
 * (fw: companion_radio-MyMesh.cpp:440-479, 527-556).
 *
 * Messages are only ever queued: the client is tickled with MSG_WAITING and pulls them with SYNC_NEXT_MESSAGE
 * (fw: companion_radio-MyMesh.cpp:467-473). REQ / RESPONSE payloads are handled in ./remote.ts. The CLI_DATA /
 * CLI_COMMAND branches (remote CLI, fw-1.17 switches) are owned by radio-remote (docs/M3-CONTRACTS.md §5.3).
 */
import { APP_TARGET_VER_V3, CONTACT_FLAG } from '../../constants/companion.js';
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, TXT_TYPE } from '../../constants/packet.js';
import { createDatagram, createPathReturn, plainTextAck, signedTextAck } from '../../mesh/index.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { cString, cStringBytes, isValidUtf8TextAndPadding } from '../../packet/text.js';
import { companionFeatures } from '../../profiles/index.js';
import { concatBytes } from '../../util/bytes.js';
import { runCompanionCli } from '../cli.js';
import type { RadioCoreContext } from '../context.js';
import type { ContactEntry, RadioReceivers } from '../types.js';
import { CLI_REPLY_DELAY_MILLIS, markConnectionActive, readU32, sendAckTo, TXT_ACK_DELAY } from './shared.js';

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

const enc = new TextEncoder();

/**
 * CLI_COMMAND branch (fw: helpers-BaseChatMesh.cpp:262-289) with the companion's `onCLICommandRecv`
 * (fw: companion_radio-MyMesh.cpp:538-548): `markConnectionActive`; REMOTE_CLI contact → `handleCommand` (+ "Unknown
 * command" when not handled), else the command is queued for the app (reply stays empty). A non-empty reply goes back
 * as a CLI_DATA TXT_MSG stamped `getCurrentTimeUnique()` (+1 when equal to the sender's timestamp), flooded
 * (`sendFloodScoped`) when the out-path is unknown else direct, after CLI_REPLY_DELAY_MILLIS (600 ms). `reboot`
 * reboots before anything is sent (`board.reboot()` does not return).
 */
function onCliCommand(
  ctx: RadioCoreContext,
  from: ContactEntry,
  secret: Uint8Array,
  inbound: InboundPacket,
  senderTimestamp: number,
  data: Uint8Array,
): void {
  const textBytes = cStringBytes(data.subarray(5)); // fw: :264 (data[len] = 0 → C string)
  markConnectionActive(ctx, from); // fw: companion_radio-MyMesh.cpp:540
  let replyBytes: Uint8Array = new Uint8Array(0);
  if ((from.flags & CONTACT_FLAG.REMOTE_CLI) !== 0) {
    // fw: companion_radio-MyMesh.cpp:541-544 — the raw char* (a non-UTF-8 `set name` keeps its bytes)
    const r = runCompanionCli(ctx, cString(textBytes), senderTimestamp, textBytes);
    if (r.rebooted) return;
    replyBytes = r.replyBytes ?? enc.encode(r.reply);
    if (!r.handled) replyBytes = concatBytes(replyBytes, enc.encode('Unknown command'));
  } else {
    queueMessage(ctx, from, TXT_TYPE.CLI_COMMAND, inbound, senderTimestamp, textBytes); // fw: :545-547
  }
  // `temp[166]` / fw-1.19 `temp[169]` with the reply at `temp[5]` (fw: helpers-BaseChatMesh.cpp:263-265; fw-1.19:
  // :272-276). A longer reply overflows the firmware buffer: the mock cuts it and warns.
  const max = companionFeatures(ctx.profile).cliReplyMaxBytes;
  if (replyBytes.length > max) {
    ctx.warn(`CLI reply longer than ${max} bytes truncated`);
    replyBytes = replyBytes.subarray(0, max);
  }
  if (replyBytes.length === 0) return; // fw: helpers-BaseChatMesh.cpp:271-272
  let timestamp = ctx.rtc.nowUnique(); // fw: :273
  if (timestamp === senderTimestamp >>> 0) timestamp = (timestamp + 1) >>> 0; // fw: :274-277 workaround
  const plain = new Uint8Array(5 + replyBytes.length);
  new DataView(plain.buffer).setUint32(0, timestamp, true); // fw: :278
  plain[4] = TXT_TYPE.CLI_DATA << 2; // fw: :279
  plain.set(replyBytes, 5);
  // fw: :281 — refuses more than 162 text bytes (Mesh.cpp:488-490): a 163-byte fw-1.19 reply is not sent
  const pkt = createDatagram(PAYLOAD_TYPE.TXT_MSG, ctx.identity, from.publicKey, secret, plain);
  if (!pkt) return;
  if (from.outPathLen === OUT_PATH_UNKNOWN) {
    ctx.transmit(pkt, { route: 'flood', delayMs: CLI_REPLY_DELAY_MILLIS }); // fw: :283-284
  } else {
    ctx.transmit(pkt, {
      route: 'direct',
      outPath: from.outPath,
      outPathLen: from.outPathLen,
      delayMs: CLI_REPLY_DELAY_MILLIS,
    }); // fw: :285-286
  }
}

/**
 * The plaintext `len > 5` guard and branches of fw: helpers-BaseChatMesh.cpp:231-310, with the fw-1.19 text check
 * (`txtMsgUtf8Validation`, fw-1.19: helpers-BaseChatMesh.cpp:246-249) in front of them.
 */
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

  if (companionFeatures(ctx.profile).txtMsgUtf8Validation) {
    // fw-1.19: helpers-BaseChatMesh.cpp:246-249 — the text (after the 4-byte sender prefix for SIGNED_PLAIN) up to the
    // end of the decrypted block must be valid UTF-8 + zero padding, else the message is dropped before any branch:
    // no push, no ACK, no CLI handling. fw-1.18 has no check (fw: :236-239).
    const textOfs = flags === TXT_TYPE.SIGNED_PLAIN ? 9 : 5;
    if (data.length < textOfs || !isValidUtf8TextAndPadding(data.subarray(textOfs))) return;
  }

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
    if (flood && companionFeatures(ctx.profile).cliDataPathReturn) {
      // fw-1.17 only (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:258-263): a flooded CLI_DATA is answered
      // with a reciprocal PATH return (no extra → 0xFF + 4 random bytes), `sendFloodScoped(from, path)` at once.
      const p = createPathReturn(
        ctx.identity,
        from.publicKey,
        secret,
        packet.path,
        packetPathLen(packet),
        0,
        new Uint8Array(0),
        ctx.prng,
      );
      if (p) ctx.transmit(p, { route: 'flood' });
    }
  } else if (flags === TXT_TYPE.CLI_COMMAND && companionFeatures(ctx.profile).cliCommandTxtType) {
    // fw: :262-289 + companion :538-548 — no ACK. Without the contact's REMOTE_CLI flag the command is queued for
    // the app; with it the companion runs its own CLI and DMs the reply back. fw-1.17 has no CLI_COMMAND branch
    // (type 3 falls through to "unsupported message type", fw: :308-310).
    onCliCommand(ctx, from, secret, inbound, senderTimestamp, data);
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

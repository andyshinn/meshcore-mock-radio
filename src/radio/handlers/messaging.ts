/**
 * Command handlers: messaging group (docs/M2-CONTRACTS.md §3.8) — SEND_TXT_MSG, SEND_CHANNEL_TXT_MSG,
 * SYNC_NEXT_MESSAGE. Firmware: companion_radio-MyMesh.cpp handleCmdFrame + helpers-BaseChatMesh.cpp send helpers.
 *
 * Retries are the client's business (firmware has no automatic DM retry in the companion): a client re-sends
 * SEND_TXT_MSG with a higher `attempt` after `est_timeout` without SEND_CONFIRMED.
 */
import { ERR_CODE } from '../../constants/companion.js';
import { MAX_TEXT_LEN, OUT_PATH_UNKNOWN, PAYLOAD_TYPE, TXT_TYPE } from '../../constants/packet.js';
import { composeTextMessage, createGroupDatagram } from '../../mesh/index.js';
import { cStringBytes, nameBytesOf } from '../../packet/text.js';
import { companionFeatures } from '../../profiles/index.js';
import { ByteWriter, concatBytes } from '../../util/bytes.js';
import { builderRawLength, calcDirectTimeoutMillis, calcFloodTimeoutMillis, lookupContact } from '../receive/shared.js';
import type { HandlerMap } from '../types.js';

const enc = new TextEncoder();

/**
 * `BaseChatMesh::sendGroupMessage` plaintext (fw: helpers-BaseChatMesh.cpp:518-531): timestamp, TXT_TYPE_PLAIN,
 * `"<sender>: "` then the text bytes, truncated (bytewise, like memcpy) so prefix + text ≤ MAX_TEXT_LEN.
 * `senderName` may be the raw name bytes (sprintf "%s" copies them unchanged).
 */
export function groupMessagePlaintext(timestamp: number, senderName: string | Uint8Array, text: Uint8Array): Uint8Array {
  const name = typeof senderName === 'string' ? enc.encode(senderName) : cStringBytes(senderName);
  const prefix = concatBytes(name, enc.encode(': ')); // fw: :523-525
  let textLen = text.length;
  if (textLen + prefix.length > MAX_TEXT_LEN) textLen = Math.max(0, MAX_TEXT_LEN - prefix.length); // fw: :527
  return new ByteWriter(5 + prefix.length + textLen)
    .u32(timestamp >>> 0) // fw: :520
    .u8(0) // TXT_TYPE_PLAIN, fw: :521
    .bytes(prefix)
    .bytes(text.subarray(0, textLen)) // fw: :528
    .finish();
}

export const handlers: HandlerMap = {
  /**
   * fw: companion_radio-MyMesh.cpp:1132-1177. Recipient by 6-byte prefix (unknown → ERR NOT_FOUND); txt types PLAIN,
   * CLI_DATA, CLI_COMMAND (else ERR UNSUPPORTED_CMD). CLI types use the radio's unique RTC timestamp and expect no
   * ACK (fw: :1149-1152, helpers-BaseChatMesh.cpp:492-516). Too-long text → ERR TABLE_FULL (MSG_SEND_FAILED).
   * Flood when the out-path is unknown (scoped per `sendFloodScoped`), else direct; SENT {flood, expected ack,
   * est_timeout} where est_timeout uses the airtime of the builder's raw length (see `builderRawLength`).
   */
  SEND_TXT_MSG: (cmd, ctx) => {
    const recipient = lookupContact(ctx.state, cmd.pubKeyPrefix, 6); // fw: :1141
    const txtType = cmd.txtType;
    // fw-1.17 knows only PLAIN | CLI_DATA (profile switch `cliCommandTxtType`): upstream companion-v1.17.1
    // examples/companion_radio/MyMesh.cpp:1095 vs fw: :1142.
    const supported =
      txtType === TXT_TYPE.PLAIN ||
      txtType === TXT_TYPE.CLI_DATA ||
      (txtType === TXT_TYPE.CLI_COMMAND && companionFeatures(ctx.profile).cliCommandTxtType);
    if (!recipient || !supported) {
      ctx.err(recipient ? ERR_CODE.UNSUPPORTED_CMD : ERR_CODE.NOT_FOUND); // fw: :1174-1176
      return;
    }
    const isCli = txtType !== TXT_TYPE.PLAIN;
    const timestamp = isCli ? ctx.rtc.nowUnique() : cmd.timestamp >>> 0; // fw: :1150
    // C string: the text ends at the first NUL (fw: :1146 `text[tlen] = 0` + strlen in composeMsgPacket).
    const nul = cmd.text.indexOf('\0');
    const text = nul >= 0 ? cmd.text.slice(0, nul) : cmd.text;
    const composed = composeTextMessage({
      self: ctx.identity,
      recipientPublicKey: recipient.publicKey,
      secret: ctx.sharedSecret(recipient),
      timestamp,
      attempt: cmd.attempt,
      text,
      textBytes: cmd.textBytes, // raw client bytes when not valid UTF-8 (fw: helpers-BaseChatMesh.cpp:452-459)
      txtType,
    });
    if (!composed) {
      ctx.err(ERR_CODE.TABLE_FULL); // MSG_SEND_FAILED, fw: :1157-1158
      return;
    }
    const expectedAck = isCli ? 0 : composed.expectedAck >>> 0; // fw: :1152
    const t = ctx.airtimeMs(builderRawLength(composed.packet)); // fw: helpers-BaseChatMesh.cpp:477, 504
    const flood = recipient.outPathLen === OUT_PATH_UNKNOWN;
    let estTimeout: number;
    if (flood) {
      ctx.transmit(composed.packet, { route: 'flood' }); // sendFloodScoped(recipient, pkt), fw: :481
      estTimeout = calcFloodTimeoutMillis(t); // fw: :482
    } else {
      ctx.transmit(composed.packet, { route: 'direct', outPath: recipient.outPath, outPathLen: recipient.outPathLen }); // fw: :485
      estTimeout = calcDirectTimeoutMillis(t, recipient.outPathLen); // fw: :486
    }
    if (expectedAck) ctx.state.addExpectedAck(expectedAck, ctx.clock.now(), recipient); // fw: :1160-1165
    ctx.reply({ type: 'SENT', isFlood: flood, expectedAck, estTimeoutMs: estTimeout }); // fw: :1167-1171
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1178-1197. txt_type must be PLAIN (else ERR UNSUPPORTED_CMD); any index below
   * MAX_GROUP_CHANNELS is accepted — an unconfigured slot sends with its all-zero key, like firmware's getChannel;
   * a bad index → ERR NOT_FOUND. Text is sent as `"<node_name>: <text>"`, flooded with `sendFloodScoped(channel)`.
   * fw-1.19 (`channelTxtLengthGuard`): a frame shorter than 7 bytes falls through to the final else → ERR
   * UNSUPPORTED_CMD (fw-1.19: companion_radio-MyMesh.cpp:1167, :2052-2054); fw-1.18 sends it with an empty text.
   */
  SEND_CHANNEL_TXT_MSG: (cmd, ctx) => {
    if (cmd.txtType !== TXT_TYPE.PLAIN || (cmd.shortFrame && companionFeatures(ctx.profile).channelTxtLengthGuard)) {
      ctx.err(ERR_CODE.UNSUPPORTED_CMD); // fw: :1187-1188
      return;
    }
    const channel = ctx.state.channels[cmd.channelIdx];
    const pkt = channel
      ? createGroupDatagram(
          PAYLOAD_TYPE.GRP_TXT,
          channel,
          groupMessagePlaintext(
            cmd.timestamp,
            nameBytesOf(ctx.state.prefs.nodeName, ctx.state.prefs.nodeNameBytes), // raw node_name, fw: :523
            cmd.textBytes ?? enc.encode(cmd.text), // raw, fw: :527-528
          ),
        )
      : undefined;
    if (!pkt) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1194-1195
      return;
    }
    ctx.transmit(pkt, { route: 'flood' }); // fw: helpers-BaseChatMesh.cpp:533
    ctx.ok(); // fw: :1193
  },

  /** fw: companion_radio-MyMesh.cpp:1415-1423 — oldest queued frame as stored, else NO_MORE_MESSAGES. */
  SYNC_NEXT_MESSAGE: (_cmd, ctx) => {
    const frame = ctx.state.popOfflineQueue();
    if (frame) ctx.reply(frame);
    else ctx.reply({ type: 'NO_MORE_MESSAGES' });
  },
};

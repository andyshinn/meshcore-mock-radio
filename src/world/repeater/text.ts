/**
 * Admin CLI over TXT_MSG (fw: simple_repeater-MyMesh.cpp:702-764; DESIGN §5.2 row "CLI command").
 *
 * Owned by repeater-core (docs/M3-CONTRACTS.md §2.5). The reply TEXT comes from `runCli`
 * (src/world/repeater/cli, repeater-cli).
 */
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, TXT_TYPE } from '../../constants/packet.js';
import { ackHash } from '../../crypto/ack.js';
import { createAck, createDatagram } from '../../mesh/builders.js';
import type { InboundPacket } from '../../mesh/types.js';
import type { Packet } from '../../packet/packet.js';
import { cStringBytes, cStrLen, decodeRaw, encodeRaw, validUtf8PrefixLength } from '../../packet/text.js';
import { ByteWriter } from '../../util/bytes.js';
import { isValidUtf8TextAndPadding } from '../utf8.js';
import { isAdmin } from './acl.js';
import { type CliResult, runCliResult } from './cli/index.js';
import { isPromiseLike } from './deferred.js';
import type { ClientInfo, RepeaterContext } from './types.js';

/** fw: simple_repeater-MyMesh.cpp:59 CLI_REPLY_DELAY_MILLIS. */
export const CLI_REPLY_DELAY_MS = 600;
/** fw: simple_repeater-MyMesh.cpp:40-42 TXT_ACK_DELAY. */
export const REPEATER_TXT_ACK_DELAY_MS = 200;
/** fw: simple_repeater-MyMesh.cpp:36-38 SERVER_RESPONSE_DELAY. */
export const SERVER_RESPONSE_DELAY_MS = 300;
/**
 * fw-1.18 `uint8_t temp[166]; char *reply = (char *)&temp[5]` (fw: :733-735) — at most 160 reply bytes + NUL.
 * fw-1.19 `temp[169]` adds room for a reflected 3-byte `XX|` prefix (fw-1.19: simple_repeater-MyMesh.cpp:866-867):
 * `CLI_REPLY_MAX_BYTES_FW119`. The node's limit is `RepeaterProfile.cliReplyMaxBytes` (`cliReplyMaxBytes()`).
 */
export const CLI_REPLY_MAX_BYTES = 160;
/** fw-1.19: simple_repeater-MyMesh.cpp:866-867 — 3-byte prefix + 160 reply bytes. */
export const CLI_REPLY_MAX_BYTES_FW119 = 163;
/** `ERR_EVENT_DIAG1` (fw-1.19: Dispatcher.h:113): a CLI text was not valid UTF-8 text + zero padding. */
export const ERR_EVENT_DIAG1 = 1 << 8;

/** The longest CLI reply this node's reply buffer holds (profile `cliReplyMaxBytes`, default fw-1.19's 163). */
export function cliReplyMaxBytes(ctx: RepeaterContext): number {
  return ctx.state.profile.cliReplyMaxBytes ?? CLI_REPLY_MAX_BYTES_FW119;
}

function readU32(b: Uint8Array, at: number): number {
  return ((b[at] ?? 0) | ((b[at + 1] ?? 0) << 8) | ((b[at + 2] ?? 0) << 16) | ((b[at + 3] ?? 0) << 24)) >>> 0;
}

/** Send to a known client: direct along its out-path, else `sendFloodReply` (fw: :725-729, :753-757). */
function sendToClient(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  client: ClientInfo,
  packet: Packet,
  delayMs: number,
): void {
  if (client.outPathLen === OUT_PATH_UNKNOWN) {
    ctx.sendFloodReply(packet, delayMs, inbound.packet.pathHashSize, inbound);
  } else {
    ctx.sendDirect(packet, client.outPath, client.outPathLen, delayMs);
  }
}

/**
 * `onPeerDataRecv` TXT_MSG branch (fw: :702-764; fw-1.19: :830-899), admins only (`len > 5`): txt type must be PLAIN,
 * CLI_DATA or (when `state.profile.cliCommandTxtType`) CLI_COMMAND; fw-1.19 (profile `textPayloadValidation`): the
 * bytes after the header must be valid UTF-8 text + zero padding, else dropped with ERR_EVENT_DIAG1 set in
 * `state.errFlags` (fw-1.19: :837-839); fw-1.19 (profile `replyEchoGuard`): a text equal to one of our last 16 CLI
 * replies is dropped (fw-1.19: :840-841); `senderTimestamp >= lastTimestamp` (equal = retry → empty reply);
 * PLAIN → 4-byte ACK (sha256 of timestamp+flags+text + client key) after 200 ms; reply text from
 * `runCliResult(node, text, { senderTimestamp, client })`; non-empty → TXT_MSG CLI_DATA datagram with
 * `rtc.nowUnique()` (+1 if equal to the sender's), direct along the out-path or `sendFloodReply`, after 600 ms.
 * Mock extension (issue #2): an override's `{ reply, delay }` holds the reply back `delay` first, and a promise
 * holds it until it settles (`ctx.deferred`; a reboot drops it). The datagram is built when it is due.
 * Everything else (non-admin, short, unsupported type, replay) is silently dropped — no ACK, no reply.
 */
export function onTextMessage(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  client: ClientInfo,
  secret: Uint8Array,
  data: Uint8Array,
): void {
  if (!(data.length > 5 && isAdmin(client))) return; // fw: :702
  const senderTimestamp = readU32(data, 0); // fw: :703-704
  const flags = (data[4] ?? 0) >> 2; // fw: :705
  const supported =
    flags === TXT_TYPE.PLAIN ||
    flags === TXT_TYPE.CLI_DATA ||
    (flags === TXT_TYPE.CLI_COMMAND && ctx.state.profile.cliCommandTxtType); // fw: :707 (repeater-v1.17.1: no CLI_COMMAND)
  if (!supported) return; // fw: :708 unsupported text type
  const { profile } = ctx.state;
  if (profile.textPayloadValidation !== false && !isValidUtf8TextAndPadding(data.subarray(5))) {
    ctx.state.errFlags |= ERR_EVENT_DIAG1; // fw-1.19: :837-839 invalid text payload, reported in the next GET_STATUS
    return;
  }
  // fw-1.19: :840-841 the text is our own CLI reply coming back (hash of timestamp + flags + text up to the NUL)
  if (profile.replyEchoGuard !== false && ctx.state.replyEcho.matches(data.subarray(0, 5 + cStrLen(data, 5)))) return;
  if (!(senderTimestamp >= client.lastTimestamp)) return; // fw: :709, :760-762 possible replay attack

  const isRetry = senderTimestamp === client.lastTimestamp; // fw: :710
  client.lastTimestamp = senderTimestamp; // fw: :711
  client.lastActivity = ctx.rtc.now(); // fw: :712

  const textLen = cStrLen(data, 5); // fw: :715 data[len] = 0 → C string
  if (flags === TXT_TYPE.PLAIN) {
    // fw: :717-731 legacy CLI: ACK = sha256(data[0 .. 5+strlen] ‖ client pub)[0..4]
    const ack = createAck(ackHash(data.subarray(0, 5 + textLen), client.publicKey));
    sendToClient(ctx, inbound, client, ack, REPEATER_TXT_ACK_DELAY_MS);
  }

  // fw: :734 the raw char* — bytes that are not UTF-8 (fw-1.18 has no text check) survive as `decodeRaw` escapes
  const command = decodeRaw(cStringBytes(data.subarray(5)));
  if (isRetry) return; // fw: :736-742 a retry runs nothing: text_len == 0 → nothing sent
  const result = runCliResult(ctx.node, command, { senderTimestamp, client }); // fw: :739
  const send = (r: CliResult): void => {
    const reply = r.reply;
    if (reply === undefined || reply === '') return; // fw: :741-742 text_len == 0 → nothing sent
    // A late reply (override `{ reply, delay }` / promise) is built when it is due: fresh RTC stamp, current out-path.
    ctx.deferred.after(r.delayMs, () => sendCliReply(ctx, inbound, client, secret, senderTimestamp, command, reply));
  };
  if (isPromiseLike(result)) {
    ctx.deferred.settle(result, send, (err) => ctx.warn('CLI override failed: no reply sent', { command, error: err }));
  } else {
    send(result);
  }
}

/** The CLI_DATA reply datagram (fw: :743-758; fw-1.19: :876-893), sent CLI_REPLY_DELAY later. */
function sendCliReply(
  ctx: RepeaterContext,
  inbound: InboundPacket,
  client: ClientInfo,
  secret: Uint8Array,
  senderTimestamp: number,
  command: string,
  reply: string,
): void {
  let text = encodeRaw(reply); // raw bytes (a byte-cut password, `sensor list` entry) go out as they are
  const max = cliReplyMaxBytes(ctx);
  if (text.length > max) {
    // Firmware would overflow `temp[166]` / `temp[169]`; the mock cuts the reply and warns.
    ctx.warn(`CLI reply longer than ${max} bytes truncated`, { command, length: text.length });
    text = text.subarray(0, validUtf8PrefixLength(text, max));
  }
  let timestamp = ctx.rtc.nowUnique(); // fw: :743
  if (timestamp === senderTimestamp) timestamp = (timestamp + 1) >>> 0; // fw: :744-747 WORKAROUND: must differ
  const plain = new ByteWriter(5 + text.length)
    .u32(timestamp) // fw: :748
    .u8(TXT_TYPE.CLI_DATA << 2) // fw: :749 (legacy was TXT_TYPE_PLAIN)
    .bytes(text)
    .finish();
  if (ctx.state.profile.replyEchoGuard !== false) ctx.state.replyEcho.note(plain); // fw-1.19: :884
  const datagram = createDatagram(PAYLOAD_TYPE.TXT_MSG, ctx.identity, client.publicKey, secret, plain); // fw: :751
  if (datagram) sendToClient(ctx, inbound, client, datagram, CLI_REPLY_DELAY_MS); // fw: :752-758
}

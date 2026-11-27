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
import { cString, cStrLen, utf8, validUtf8PrefixLength } from '../../packet/text.js';
import { ByteWriter } from '../../util/bytes.js';
import { isAdmin } from './acl.js';
import { runCli } from './cli/index.js';
import type { ClientInfo, RepeaterContext } from './types.js';

/** fw: simple_repeater-MyMesh.cpp:59 CLI_REPLY_DELAY_MILLIS. */
export const CLI_REPLY_DELAY_MS = 600;
/** fw: simple_repeater-MyMesh.cpp:40-42 TXT_ACK_DELAY. */
export const REPEATER_TXT_ACK_DELAY_MS = 200;
/** fw: simple_repeater-MyMesh.cpp:36-38 SERVER_RESPONSE_DELAY. */
export const SERVER_RESPONSE_DELAY_MS = 300;
/** `uint8_t temp[166]; char *reply = (char *)&temp[5]` (fw: :733-735) — at most 160 reply bytes + NUL. */
export const CLI_REPLY_MAX_BYTES = 160;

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
 * `onPeerDataRecv` TXT_MSG branch (fw: :702-764), admins only (`len > 5`): txt type must be PLAIN, CLI_DATA or (when
 * `state.profile.cliCommandTxtType`) CLI_COMMAND; `senderTimestamp >= lastTimestamp` (equal = retry → empty reply);
 * PLAIN → 4-byte ACK (sha256 of timestamp+flags+text + client key) after 200 ms; reply text from
 * `runCli(node, text, { senderTimestamp, client })`; non-empty → TXT_MSG CLI_DATA datagram with `rtc.nowUnique()`
 * (+1 if equal to the sender's), direct along the out-path or `sendFloodReply`, after 600 ms.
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

  const command = cString(data.subarray(5)); // fw: :734
  const reply = isRetry ? '' : (runCli(ctx.node, command, { senderTimestamp, client }) ?? ''); // fw: :736-740
  if (reply === '') return; // fw: :741-742 text_len == 0 → nothing sent

  let text = utf8(reply);
  if (text.length > CLI_REPLY_MAX_BYTES) {
    // Firmware would overflow `temp[166]`; the mock cuts the reply and warns.
    ctx.warn(`CLI reply longer than ${CLI_REPLY_MAX_BYTES} bytes truncated`, { command, length: text.length });
    text = text.subarray(0, validUtf8PrefixLength(text, CLI_REPLY_MAX_BYTES));
  }
  let timestamp = ctx.rtc.nowUnique(); // fw: :743
  if (timestamp === senderTimestamp) timestamp = (timestamp + 1) >>> 0; // fw: :744-747 WORKAROUND: must differ
  const plain = new ByteWriter(5 + text.length)
    .u32(timestamp) // fw: :748
    .u8(TXT_TYPE.CLI_DATA << 2) // fw: :749 (legacy was TXT_TYPE_PLAIN)
    .bytes(text)
    .finish();
  const datagram = createDatagram(PAYLOAD_TYPE.TXT_MSG, ctx.identity, client.publicKey, secret, plain); // fw: :751
  if (datagram) sendToClient(ctx, inbound, client, datagram, CLI_REPLY_DELAY_MS); // fw: :752-758
}

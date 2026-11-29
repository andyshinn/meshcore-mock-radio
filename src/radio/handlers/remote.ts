/**
 * Command handlers: remote group (DESIGN §7 Tier 2, docs/M3-CONTRACTS.md §5.1) — SEND_LOGIN, LOGOUT,
 * SEND_STATUS_REQ, SEND_TELEMETRY_REQ, SEND_BINARY_REQ, SEND_ANON_REQ, SEND_PATH_DISCOVERY_REQ, SEND_TRACE_PATH,
 * SEND_RAW_DATA, SEND_CONTROL_DATA, SEND_CHANNEL_DATA, SEND_RAW_PACKET, RUN_CLI_COMMAND.
 * Firmware: companion_radio-MyMesh.cpp:1118-1131, :1198-1240, :1557-1760, :1813-1840, :2015-2057 +
 * helpers-BaseChatMesh.cpp:538-567, :603-715 (sendGroupData / sendLogin / sendAnonReq / sendRequest).
 *
 * Frame-length guards and the validation firmware does before touching state (path sizes, the 0x80 control bit,
 * `tryParsePacket`, …) live in the codec (src/codec/remote.ts, src/codec/contacts.ts): a frame that fails them
 * never reaches these handlers and is answered with the firmware's error code by the dispatcher.
 *
 * Every remote send clears ALL pending requests first (`clearPendingReqs`, fw: companion_radio-MyMesh.h:192-194)
 * and then arms exactly one, so only the latest request's response is matched (fw: companion_radio-MyMesh.cpp:690-777).
 * Keep-alives are never sent: firmware has `checkConnections()` commented out (fw: companion_radio-MyMesh.cpp:2408-2410).
 */
import { ERR_CODE } from '../../constants/companion.js';
import {
  ADV_TYPE,
  DATA_TYPE,
  MAX_GROUP_DATA_LENGTH,
  MAX_PACKET_PAYLOAD,
  OUT_PATH_UNKNOWN,
  PAYLOAD_TYPE,
  REQ_TYPE,
  TELEM_PERM,
} from '../../constants/packet.js';
import {
  createAnonDatagram,
  createControlData,
  createDatagram,
  createGroupDatagram,
  createRawData,
  createTrace,
} from '../../mesh/index.js';
import type { Packet } from '../../packet/packet.js';
import { companionFeatures } from '../../profiles/index.js';
import { ByteWriter, concatBytes } from '../../util/bytes.js';
import { runCompanionCli } from '../cli.js';
import type { RadioContext } from '../context.js';
import { selfTelemetry } from '../receive/remote.js';
import {
  builderRawLength,
  calcDirectTimeoutMillis,
  calcFloodTimeoutMillis,
  lookupContact,
  readU32,
} from '../receive/shared.js';
import type { ContactEntry, HandlerMap } from '../types.js';

const enc = new TextEncoder();

/** `MSG_SEND_SENT_FLOOD` / `MSG_SEND_SENT_DIRECT` + `est_timeout` (fw: helpers-BaseChatMesh.h:16-18). */
interface SendResult {
  flood: boolean;
  estTimeout: number;
}

/**
 * Tail shared by `sendLogin`, `sendAnonReq` and both `sendRequest` overloads (fw: helpers-BaseChatMesh.cpp:623-634,
 * :648-659, :674-686, :702-713): airtime of the builder's raw length (`pkt->getRawLength()`, see `builderRawLength`);
 * unknown out-path → `sendFloodScoped(recipient, pkt)` + flood timeout, else `sendDirect` along the out-path +
 * direct timeout.
 */
function sendToRecipient(ctx: RadioContext, recipient: ContactEntry, pkt: Packet): SendResult {
  const t = ctx.airtimeMs(builderRawLength(pkt)); // fw: helpers-BaseChatMesh.cpp:624
  if (recipient.outPathLen === OUT_PATH_UNKNOWN) {
    ctx.transmit(pkt, { route: 'flood' }); // fw: :626 sendFloodScoped(recipient, pkt)
    return { flood: true, estTimeout: calcFloodTimeoutMillis(t) }; // fw: :627-628
  }
  ctx.transmit(pkt, { route: 'direct', outPath: recipient.outPath, outPathLen: recipient.outPathLen }); // fw: :630
  return { flood: false, estTimeout: calcDirectTimeoutMillis(t, recipient.outPathLen) }; // fw: :631-632
}

/** RESP_CODE_SENT {flood, tag, est_timeout} (fw: companion_radio-MyMesh.cpp:1590-1594 and siblings). */
function replySent(ctx: RadioContext, r: SendResult, tag: number): void {
  ctx.reply({ type: 'SENT', isFlood: r.flood, expectedAck: tag >>> 0, estTimeoutMs: r.estTimeout >>> 0 });
}

/**
 * `BaseChatMesh::sendLogin` plaintext (fw: helpers-BaseChatMesh.cpp:603-619): `getCurrentTimeUnique()` u32, then for a
 * room server its `sync_since` u32, then at most 15 bytes of the password (strlen; no NUL).
 */
function loginPlaintext(ctx: RadioContext, recipient: ContactEntry, pw: Uint8Array): Uint8Array {
  const now = ctx.rtc.nowUnique(); // fw: :607
  const pwLen = Math.min(pw.length, 15); // fw: :611, :615 (strlen, max 15 bytes)
  const room = recipient.type === ADV_TYPE.ROOM; // fw: :609
  const w = new ByteWriter((room ? 8 : 4) + pwLen).u32(now); // fw: :608
  if (room) w.u32(recipient.syncSince >>> 0); // fw: :610
  return w.bytes(pw.subarray(0, pwLen)).finish(); // fw: :612-613 / :616-617
}

/**
 * `BaseChatMesh::sendRequest(recipient, req_type, …)` (fw: helpers-BaseChatMesh.cpp:690-715): 13 bytes = tag
 * (`getCurrentTimeUnique()`), req type, 4 reserved zeros, 4 random bytes. Returns the packet and its tag.
 */
function shortRequest(
  ctx: RadioContext,
  recipient: ContactEntry,
  reqType: number,
): { pkt: Packet | undefined; tag: number } {
  const tag = ctx.rtc.nowUnique(); // fw: :694
  const plain = new ByteWriter(13)
    .u32(tag) // fw: :695
    .u8(reqType) // fw: :696
    .bytes(new Uint8Array(4)) // fw: :697 reserved
    .bytes(ctx.prng.bytes(4)) // fw: :698 random blob
    .finish();
  const pkt = createDatagram(PAYLOAD_TYPE.REQ, ctx.identity, recipient.publicKey, ctx.sharedSecret(recipient), plain); // fw: :700
  return { pkt, tag };
}

/**
 * `BaseChatMesh::sendRequest(recipient, req_data, data_len, …)` (fw: helpers-BaseChatMesh.cpp:663-688): fails when
 * `data_len > MAX_PACKET_PAYLOAD - 16` (before the tag is taken); plaintext = tag ‖ req_data.
 */
function longRequest(
  ctx: RadioContext,
  recipient: ContactEntry,
  reqData: Uint8Array,
): { pkt: Packet | undefined; tag: number } {
  // fw: :664 — `data_len` is a uint8_t parameter: the frame length is cut to 8 bits by the call.
  const data = reqData.subarray(0, reqData.length & 0xff);
  if (data.length > MAX_PACKET_PAYLOAD - 16) return { pkt: undefined, tag: 0 }; // fw: :664
  const tag = ctx.rtc.nowUnique(); // fw: :668
  const plain = new ByteWriter(4 + data.length).u32(tag).bytes(data).finish(); // fw: :669-670
  const pkt = createDatagram(PAYLOAD_TYPE.REQ, ctx.identity, recipient.publicKey, ctx.sharedSecret(recipient), plain); // fw: :672
  return { pkt, tag };
}

export const handlers: HandlerMap = {
  /**
   * fw: companion_radio-MyMesh.cpp:1577-1597. Recipient by full key (anon slots included, like
   * `lookupContactByPubKey`), else ERR NOT_FOUND. `sendLogin` → ANON_REQ; failure → ERR TABLE_FULL. Then
   * `clearPendingReqs()`, `pending_login` = first 4 key bytes (matched against the responder's key in
   * `onContactResponse`), SENT {flood, tag = pending_login, est_timeout}.
   */
  SEND_LOGIN: (cmd, ctx) => {
    const recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1579
    if (!recipient) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1595-1596
      return;
    }
    // fw: :1581 — the password is the C string after the key (the codec already cut it at the first NUL); its raw
    // bytes are copied unchanged (fw: helpers-BaseChatMesh.cpp:611-617 memcpy), so non-UTF-8 bytes survive.
    const plain = loginPlaintext(ctx, recipient, cmd.passwordBytes ?? enc.encode(cmd.password));
    const pkt = createAnonDatagram(ctx.identity, recipient.publicKey, ctx.sharedSecret(recipient), plain); // bcm:621
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1585-1586 MSG_SEND_FAILED
      return;
    }
    const r = sendToRecipient(ctx, recipient, pkt);
    ctx.state.clearPendingReqs(); // fw: :1588
    ctx.state.pending.login = readU32(recipient.publicKey); // fw: :1589 memcpy(&pending_login, pub_key, 4)
    replySent(ctx, r, ctx.state.pending.login); // fw: :1590-1594
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1599-1628. Unknown key → a transient anon contact (type NONE, out_path_len 0 =
   * zero-hop direct, lastmod = RTC) via `addContact` (fw: :1603-1611; `allocateAnonContact`); no reserved slot of type
   * NONE left → ERR TABLE_FULL (fw: :1626-1627). `sendAnonReq` (bcm:638-661): plaintext tag (`getCurrentTimeUnique`)
   * ‖ data. `pending_req = tag`.
   */
  SEND_ANON_REQ: (cmd, ctx) => {
    let recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1601
    if (!recipient) recipient = ctx.state.allocateAnonContact(cmd.publicKey, ctx.rtc.now()); // fw: :1603-1611
    if (!recipient) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1626-1627 contacts full
      return;
    }
    // fw: :1615 — `len - (1 + PUB_KEY_SIZE)` passed as a uint8_t.
    const data = cmd.data.subarray(0, cmd.data.length & 0xff);
    const tag = ctx.rtc.nowUnique(); // bcm:642
    const plain = new ByteWriter(4 + data.length).u32(tag).bytes(data).finish(); // bcm:643-644
    const pkt = createAnonDatagram(ctx.identity, recipient.publicKey, ctx.sharedSecret(recipient), plain); // bcm:646
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1616-1617
      return;
    }
    const r = sendToRecipient(ctx, recipient, pkt);
    ctx.state.clearPendingReqs(); // fw: :1619
    ctx.state.pending.req = tag; // fw: :1620
    replySent(ctx, r, tag); // fw: :1621-1625
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1630-1649. `sendRequest(GET_STATUS)` (13-byte REQ). The pending status uses the
   * LEGACY matching scheme: `pending_status` = first 4 key bytes (fw: :1640), while SENT carries the REQ tag.
   */
  SEND_STATUS_REQ: (cmd, ctx) => {
    const recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1632
    if (!recipient) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1647-1648
      return;
    }
    const { pkt, tag } = shortRequest(ctx, recipient, REQ_TYPE.GET_STATUS); // fw: :1635
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1636-1637
      return;
    }
    const r = sendToRecipient(ctx, recipient, pkt);
    ctx.state.clearPendingReqs(); // fw: :1638
    ctx.state.pending.status = readU32(recipient.publicKey); // fw: :1640 (legacy matching scheme)
    replySent(ctx, r, tag); // fw: :1641-1645
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1651-1678. "Path discovery" = a GET_TELEMETRY_DATA request asking for BASE only
   * (`req_data[1] = ~TELEM_PERM_BASE`, 3 reserved zeros, 4 random bytes) forced to FLOOD by temporarily clearing the
   * out-path; `pending_discovery = tag`. The answer is a PATH whose RESPONSE extra carries the tag → handled in
   * receive/path.ts (PATH_DISCOVERY_RESPONSE).
   */
  SEND_PATH_DISCOVERY_REQ: (cmd, ctx) => {
    const recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1653
    if (!recipient) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1676-1677
      return;
    }
    const reqData = new ByteWriter(9)
      .u8(REQ_TYPE.GET_TELEMETRY_DATA) // fw: :1658
      .u8(~TELEM_PERM.BASE & 0xff) // fw: :1659
      .bytes(new Uint8Array(3)) // fw: :1660 reserved
      .bytes(ctx.prng.bytes(4)) // fw: :1661 random blob
      .finish();
    // fw: :1662-1665 — out_path_len forced to OUT_PATH_UNKNOWN for the send, then restored.
    const flooded: ContactEntry = { ...recipient, outPathLen: OUT_PATH_UNKNOWN, outPath: new Uint8Array(0) };
    const { pkt, tag } = longRequest(ctx, recipient, reqData);
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1666-1667
      return;
    }
    const r = sendToRecipient(ctx, flooded, pkt);
    ctx.state.clearPendingReqs(); // fw: :1668
    ctx.state.pending.discovery = tag; // fw: :1669
    replySent(ctx, r, tag); // fw: :1670-1674
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1680-1719. With a key: `sendRequest(GET_TELEMETRY_DATA)` (13-byte REQ, reserved
   * bytes 0 = full permission mask), `pending_telemetry = tag`. Without (frame length 4): "self" telemetry —
   * TELEMETRY_RESPONSE written at once with the radio's own LPP (voltage, MCU temperature when the board has one,
   * then `sensors.querySensors(0xFF)`; the mock board has neither).
   */
  SEND_TELEMETRY_REQ: (cmd, ctx) => {
    if (cmd.publicKey === undefined) {
      // fw: :1700-1719
      ctx.reply({
        type: 'TELEMETRY_RESPONSE',
        pubKeyPrefix: ctx.identity.publicKey.slice(0, 6), // fw: :1713-1714 self_id.pub_key
        lpp: selfTelemetry(ctx, 0xff, 'self'), // fw: :1701-1710
      });
      return;
    }
    const recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1682
    if (!recipient) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1697-1698
      return;
    }
    const { pkt, tag } = shortRequest(ctx, recipient, REQ_TYPE.GET_TELEMETRY_DATA); // fw: :1685
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1686-1687
      return;
    }
    const r = sendToRecipient(ctx, recipient, pkt);
    ctx.state.clearPendingReqs(); // fw: :1689
    ctx.state.pending.telemetry = tag; // fw: :1690
    replySent(ctx, r, tag); // fw: :1691-1695
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1720-1740. `sendRequest(req_data, len)` (bcm:663-688): request bytes longer than
   * MAX_PACKET_PAYLOAD - 16 → MSG_SEND_FAILED → ERR TABLE_FULL. `pending_req = tag`.
   */
  SEND_BINARY_REQ: (cmd, ctx) => {
    const recipient = lookupContact(ctx.state, cmd.publicKey); // fw: :1722
    if (!recipient) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1738-1739
      return;
    }
    const { pkt, tag } = longRequest(ctx, recipient, cmd.data); // fw: :1726
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1727-1728
      return;
    }
    const r = sendToRecipient(ctx, recipient, pkt);
    ctx.state.clearPendingReqs(); // fw: :1730
    ctx.state.pending.req = tag; // fw: :1731
    replySent(ctx, r, tag); // fw: :1732-1736
  },

  /** fw: companion_radio-MyMesh.cpp:1748-1752 — free the server's connection slot (if any); always OK. */
  LOGOUT: (cmd, ctx) => {
    ctx.state.stopConnection(cmd.publicKey); // fw: :1750
    ctx.ok(); // fw: :1751
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1813-1838 (size checks → ILLEGAL_ARG done by the codec). `createTrace(tag, auth,
   * flags)` + `sendDirect(pkt, path, path_len)`, which appends the hop hashes to the payload and sends with an
   * empty path (fw: Mesh.cpp:698-704). est_timeout from the airtime of `payload_len + path_len + 2` AFTER the send
   * (path_len 0) and `path_len >> path_sz` hops; SENT {0, tag, est_timeout}. No pending tag is armed: TRACE_DATA is
   * pushed for any trace that ends here (fw: :855-881).
   */
  SEND_TRACE_PATH: (cmd, ctx) => {
    const pathSz = cmd.flags & 0x03; // fw: :1816
    const pkt = createTrace(cmd.tag, cmd.authCode, cmd.flags); // fw: :1824
    ctx.transmit(pkt, { route: 'direct', outPath: cmd.path, outPathLen: cmd.path.length }); // fw: :1826
    const t = ctx.airtimeMs(pkt.payload.length + cmd.path.length + 0 + 2); // fw: :1828
    const estTimeout = calcDirectTimeoutMillis(t, cmd.path.length >> pathSz); // fw: :1829
    ctx.reply({ type: 'SENT', isFlood: false, expectedAck: cmd.tag >>> 0, estTimeoutMs: estTimeout }); // fw: :1831-1835
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1557-1576 (path validity and the 4-byte minimum are codec checks →
   * UNSUPPORTED_CMD / ILLEGAL_ARG). `createRawData` + `sendDirect(pkt, path, path_len)`; too long → TABLE_FULL.
   */
  SEND_RAW_DATA: (cmd, ctx) => {
    const pkt = createRawData(cmd.payload); // fw: :1566
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1570-1571
      return;
    }
    ctx.transmit(pkt, { route: 'direct', outPath: cmd.path, outPathLen: cmd.pathLen }); // fw: :1568
    ctx.ok(); // fw: :1569
  },

  /**
   * fw: companion_radio-MyMesh.cpp:2015-2022 (len ≥ 2 and the 0x80 zero-hop bit are codec checks). `createControlData`
   * + `sendZeroHop`; too long → TABLE_FULL.
   */
  SEND_CONTROL_DATA: (cmd, ctx) => {
    const pkt = createControlData(cmd.payload); // fw: :2016
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :2021
      return;
    }
    ctx.transmit(pkt, { route: 'zero-hop' }); // fw: :2018
    ctx.ok(); // fw: :2019
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1198-1237 (len < 4 / invalid path_len → ILLEGAL_ARG in the codec). Order of the
   * remaining checks: bad channel index → NOT_FOUND; data type RESERVED → ILLEGAL_ARG; payload > MAX_GROUP_DATA_LENGTH
   * → ILLEGAL_ARG; then `sendGroupData` (bcm:538-567): GRP_DATA plaintext `type u16 LE, len u8, data`, flood
   * (`sendFloodScoped(channel)`) when path_len is 0xFF else direct along the given path; failure → TABLE_FULL.
   * Like `getChannel`, any index below MAX_GROUP_CHANNELS is usable, configured or not.
   */
  SEND_CHANNEL_DATA: (cmd, ctx) => {
    const channel = ctx.state.channels[cmd.channelIdx]; // fw: :1226 getChannel
    if (!channel) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1227
      return;
    }
    if (cmd.dataType === DATA_TYPE.RESERVED) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1228-1229
      return;
    }
    // fw-1.18 checks MAX_CHANNEL_DATA_LENGTH 165 here; fw-1.17 checked 167 (upstream companion-v1.17.1
    // MyMesh.cpp:1183-1185), so 166-167 bytes then failed in sendGroupData → TABLE_FULL (upstream
    // companion-v1.17.1 BaseChatMesh.cpp:513-516, MyMesh.cpp:1188-1189).
    if (cmd.payload.length > companionFeatures(ctx.profile).maxChannelDataLength) {
      ctx.err(ERR_CODE.ILLEGAL_ARG); // fw: :1230-1232
      return;
    }
    if (cmd.payload.length > MAX_GROUP_DATA_LENGTH) {
      ctx.err(ERR_CODE.TABLE_FULL); // bcm:544-547 sendGroupData → false (reachable on fw-1.17 only)
      return;
    }
    const plain = new ByteWriter(3 + cmd.payload.length)
      .u8(cmd.dataType & 0xff) // bcm:550
      .u8((cmd.dataType >> 8) & 0xff) // bcm:551
      .u8(cmd.payload.length) // bcm:552
      .bytes(cmd.payload) // bcm:553
      .finish();
    const pkt = createGroupDatagram(PAYLOAD_TYPE.GRP_DATA, channel, plain); // bcm:555
    if (!pkt) {
      ctx.err(ERR_CODE.TABLE_FULL); // fw: :1235-1236 (sendGroupData false)
      return;
    }
    if (cmd.pathLen === OUT_PATH_UNKNOWN) {
      ctx.transmit(pkt, { route: 'flood' }); // bcm:561 sendFloodScoped(channel, pkt)
    } else {
      ctx.transmit(pkt, { route: 'direct', outPath: cmd.path, outPathLen: cmd.pathLen }); // bcm:563
    }
    ctx.ok(); // fw: :1234
  },

  /**
   * fw: companion_radio-MyMesh.cpp:2045-2057 (`tryParsePacket` failure → ILLEGAL_ARG in the codec). The parsed packet
   * goes on air as given (`sendPacket(pkt, priority, 0)` — no route change, not marked seen). Deviations: the mock has
   * no transmit priorities, and the packet goes through `world.transmit` directly, so it is not counted in the
   * radio's Dispatcher stats / air time (the router has no raw-send primitive).
   */
  SEND_RAW_PACKET: (cmd, ctx) => {
    const self = ctx.world.nodes.find((n) => n.identity === ctx.identity);
    if (self) ctx.world.transmit(self, cmd.packet); // fw: :2051
    ctx.ok(); // fw: :2052
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1118-1131 (fw-1.18; FIRMWARE_VER_CODE ≥ 14 is checked by the codec). Run the
   * companion CLI; not handled → "Unknown command" appended to the (possibly prefix-reflected) reply; RESP CLI_REPLY.
   * `reboot` reboots before any reply is written (`board.reboot()` does not return).
   */
  RUN_CLI_COMMAND: (cmd, ctx) => {
    const r = runCompanionCli(ctx, cmd.command, 0, cmd.commandBytes); // fw: :1125 handleCommand(text, 0, reply_buf)
    if (r.rebooted) return;
    const reply = r.handled ? r.reply : `${r.reply}Unknown command`; // fw: :1126
    if (r.replyBytes) {
      // raw reply_buf bytes (e.g. `get name` of a non-UTF-8 node name), fw: :1128-1130 memcpy
      const replyBytes = r.handled ? r.replyBytes : concatBytes(r.replyBytes, enc.encode('Unknown command'));
      ctx.reply({ type: 'CLI_REPLY', reply, replyBytes });
    } else {
      ctx.reply({ type: 'CLI_REPLY', reply }); // fw: :1128-1130
    }
  },
};

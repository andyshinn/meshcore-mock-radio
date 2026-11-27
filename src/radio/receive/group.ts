/**
 * GRP_TXT / GRP_DATA receivers: `BaseChatMesh::onGroupDataRecv` (fw: helpers-BaseChatMesh.cpp:410-449) and companion
 * `onChannelMessageRecv` / `onChannelDataRecv` (fw: companion_radio-MyMesh.cpp:558-637).
 *
 * Only channels configured on the radio reach these (the router's `searchChannelsByHash` skips empty slots,
 * fw: helpers-BaseChatMesh.cpp:393-406); posts on unknown channels appear only in the RX log.
 */
import { APP_TARGET_VER_V3, COMPANION_LIMITS } from '../../constants/companion.js';
import { TXT_TYPE } from '../../constants/packet.js';
import type { InboundPacket } from '../../mesh/types.js';
import { isRouteFlood, packetPathLen } from '../../packet/packet.js';
import { cString, cStringBytes } from '../../packet/text.js';
import type { RadioCoreContext } from '../context.js';
import type { ChannelEntry, RadioReceivers } from '../types.js';
import { readU32 } from './shared.js';

/** `findChannelIdx(channel)` as a uint8: first slot with the same secret, -1 → 0xFF (fw: companion_radio-MyMesh.cpp:570). */
function channelIdx(ctx: RadioCoreContext, channel: ChannelEntry): number {
  return ctx.state.findChannelIdx(channel.secret) & 0xff;
}

function onGrpTxt(ctx: RadioCoreContext, inbound: InboundPacket, channel: ChannelEntry, data: Uint8Array): void {
  if (data.length < 5) return; // fw: helpers-BaseChatMesh.cpp:412-415
  if ((data[4] as number) >> 2 !== 0) return; // fw: :417-421 — only TXT_TYPE_PLAIN
  const timestamp = readU32(data); // fw: :423-424
  // fw: :426-430 — a C string over the raw bytes; firmware memcpy's them into the frame (companion :577-582), so
  // the frame carries the bytes verbatim (`textBytes`) even when they are not valid UTF-8 (e.g. a sender's
  // bytewise truncation cut a character, fw: helpers-BaseChatMesh.cpp:527-528). `text` is the decoded view.
  const textBytes = cStringBytes(data.subarray(5)).slice();
  const text = cString(textBytes);
  const fields = {
    channelIdx: channelIdx(ctx, channel), // fw: companion_radio-MyMesh.cpp:570-571
    pathLen: isRouteFlood(inbound.packet.routeType) ? packetPathLen(inbound.packet) : 0xff, // fw: :572
    txtType: TXT_TYPE.PLAIN, // fw: :574
    timestamp, // fw: :575-576
    text, // "<sender>: <msg>"
    textBytes, // written verbatim, truncated by the codec (fw: :577-582)
  };
  if (ctx.state.appTargetVer >= APP_TARGET_VER_V3) {
    ctx.queueOffline({ type: 'CHANNEL_MSG_RECV_V3', snr: inbound.rx.snr, ...fields }); // fw: :561-565
  } else {
    ctx.queueOffline({ type: 'CHANNEL_MSG_RECV', ...fields }); // fw: :566-567
  }
}

function onGrpData(ctx: RadioCoreContext, inbound: InboundPacket, channel: ChannelEntry, data: Uint8Array): void {
  if (data.length < 3) return; // fw: helpers-BaseChatMesh.cpp:432-435
  const dataType = (data[0] as number) | ((data[1] as number) << 8); // fw: :437
  const dataLen = data[2] as number; // fw: :438
  if (dataLen > data.length - 3) return; // fw: :441-445
  if (dataLen > COMPANION_LIMITS.MAX_CHANNEL_DATA_LENGTH) return; // fw: companion_radio-MyMesh.cpp:603-607
  ctx.queueOffline({
    type: 'CHANNEL_DATA_RECV',
    snr: inbound.rx.snr, // fw: :611
    channelIdx: channelIdx(ctx, channel), // fw: :615-616
    pathLen: isRouteFlood(inbound.packet.routeType) ? packetPathLen(inbound.packet) : 0xff, // fw: :617
    dataType, // fw: :618-619
    data: data.slice(3, 3 + dataLen), // fw: :620-626
  });
}

export const receivers: RadioReceivers = {
  groupData: { GRP_TXT: onGrpTxt, GRP_DATA: onGrpData },
};

/**
 * Command handlers: channels group (docs/M2-CONTRACTS.md §3.8) — GET_CHANNEL, SET_CHANNEL.
 * The public channel is pre-configured in slot 0 at boot (fw: companion_radio-MyMesh.cpp:1002 `addChannel("Public",
 * PUBLIC_GROUP_PSK)`); MockRadio seeds it from `RadioOptions.channels` (default `['Public']`).
 */
import { COMPANION_LIMITS, ERR_CODE } from '../../constants/companion.js';
import { channelHash } from '../../crypto/channel.js';
import { currentBytes } from '../../packet/text.js';
import type { HandlerMap } from '../types.js';

/** `{ nameBytes }` (a copy) when set, else `{}`, so frames without raw bytes carry no `nameBytes` key. */
function nameBytesField(b: Uint8Array | undefined): { nameBytes?: Uint8Array } {
  return b ? { nameBytes: b.slice() } : {};
}

export const handlers: HandlerMap = {
  /**
   * fw: companion_radio-MyMesh.cpp:1752-1766 + getChannel (fw: helpers-BaseChatMesh.cpp:926-932): any index below
   * MAX_GROUP_CHANNELS answers — an unconfigured slot reports an empty name and a zero secret; only the first 16
   * secret bytes are sent ("only 128-bit supported").
   */
  GET_CHANNEL: (cmd, ctx) => {
    const ch = ctx.state.channels[cmd.channelIdx];
    if (!ch) {
      ctx.err(ERR_CODE.NOT_FOUND); // fw: :1765
      return;
    }
    ctx.reply({
      type: 'CHANNEL_INFO',
      channelIdx: cmd.channelIdx,
      name: ch.name,
      ...nameBytesField(currentBytes(ch.name, ch.nameBytes)), // strcpy of the raw bytes (fw: :1759)
      secret: ch.secret.slice(0, COMPANION_LIMITS.CHANNEL_SECRET_SIZE),
    });
  },

  /**
   * fw: companion_radio-MyMesh.cpp:1767-1780 + setChannel (fw: helpers-BaseChatMesh.cpp:933-946): 16-byte secret
   * zero-padded to 32, hash = sha256(secret[0..16])[0]; a bad index → ERR NOT_FOUND. A 256-bit frame (≥ 66 bytes) is
   * rejected by the codec with ERR UNSUPPORTED_CMD (fw: :1767-1768). An empty name clears the slot as far as
   * receiving goes (searchChannelsByHash skips nameless slots, fw: helpers-BaseChatMesh.cpp:401).
   */
  SET_CHANNEL: (cmd, ctx) => {
    const secret = new Uint8Array(32);
    secret.set(cmd.secret.subarray(0, COMPANION_LIMITS.CHANNEL_SECRET_SIZE)); // fw: :1773-1774
    // fw: :1772 — StrHelper::strncpy keeps the client's raw bytes (the codec carries them as `nameBytes`)
    const ok = ctx.state.setChannel(cmd.channelIdx, {
      name: cmd.name,
      nameBytes: cmd.nameBytes,
      secret,
      hash: channelHash(secret),
    });
    if (ok) ctx.ok();
    else ctx.err(ERR_CODE.NOT_FOUND); // fw: :1779
  },
};

/**
 * Channel name/secret resolution shared by MockRadio options and node models (docs/M2-CONTRACTS.md §3.2).
 */
import { channelHash, decodeChannelPsk, hashtagChannelSecret, PUBLIC_CHANNEL } from '../crypto/channel.js';
import { fromHex } from '../util/bytes.js';
import type { ChannelInput, ResolvedChannel } from './types.js';

const HEX_RE = /^(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{64})$/;

function secretFromName(name: string): Uint8Array {
  // fw: companion_radio-MyMesh.cpp:1002 — the built-in public channel `addChannel("Public", PUBLIC_GROUP_PSK)`.
  if (name === PUBLIC_CHANNEL.name) return PUBLIC_CHANNEL.secret.slice();
  // Hashtag channels: SHA-256('#name')[0..16] (crypto hashtagChannelSecret).
  if (name.startsWith('#') && name.length > 1) return hashtagChannelSecret(name);
  throw new TypeError(
    `channel '${name}': no secret given and none can be derived (use 'Public', '#name' or { name, secret })`,
  );
}

function secretFromValue(name: string, secret: Uint8Array | string): Uint8Array {
  if (typeof secret !== 'string') {
    if (secret.length !== 16 && secret.length !== 32) {
      throw new TypeError(`channel '${name}': secret must be 16 or 32 bytes (got ${secret.length})`);
    }
    return secret.slice();
  }
  const s = secret.trim();
  if (HEX_RE.test(s)) return fromHex(s);
  // fw: helpers-BaseChatMesh.cpp:911-925 addChannel — base64 PSK accepted only when it decodes to 16 or 32 bytes.
  const psk = /^[A-Za-z0-9+/]+={0,2}$/.test(s) ? decodeChannelPsk(s) : null;
  if (!psk) throw new TypeError(`channel '${name}': secret must be 32/64 hex chars or a 16/32-byte base64 PSK`);
  return psk;
}

/** Resolve a `ChannelInput` (see its doc). Throws TypeError when no secret can be derived. */
export function resolveChannel(input: ChannelInput): ResolvedChannel {
  const name = typeof input === 'string' ? input : input.name;
  const secret =
    typeof input === 'string' || input.secret === undefined ? secretFromName(name) : secretFromValue(name, input.secret);
  // fw: helpers-BaseChatMesh.cpp:933-945 setChannel — hash over 16 bytes when the upper half is zero, else 32.
  return { name, secret, hash: channelHash(secret) };
}

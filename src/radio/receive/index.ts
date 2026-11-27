/**
 * On-air receivers, merged (docs/M2-CONTRACTS.md §3.7).
 *
 * Each `src/radio/receive/<payload>.ts` exports `receivers: RadioReceivers` with only the members it owns; this
 * file merges them with `mergeReceivers` (a member — or a nested `peerData` / `groupData` entry — defined twice
 * throws at module load).
 */
import type { RadioReceivers } from '../types.js';
import { receivers as ackReceivers } from './ack.js';
import { receivers as advertReceivers } from './advert.js';
import { receivers as groupReceivers } from './group.js';
import { receivers as pathReceivers, setContactResponseReceiver } from './path.js';
import { receivers as remoteReceivers } from './remote.js';
import { receivers as txtMsgReceivers } from './txtMsg.js';

const NESTED = new Set(['peerData', 'groupData']);

/** Merge receiver groups; throws on a duplicate member (or duplicate nested payload entry). */
export function mergeReceivers(...groups: readonly RadioReceivers[]): RadioReceivers {
  const out: Record<string, unknown> = {};
  for (const g of groups) {
    for (const [key, value] of Object.entries(g)) {
      if (value === undefined) continue;
      if (NESTED.has(key)) {
        if (out[key] === undefined) out[key] = {};
        const into = out[key] as Record<string, unknown>;
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
          if (v === undefined) continue;
          if (k in into) throw new Error(`duplicate radio receiver ${key}.${k}`);
          into[k] = v;
        }
      } else {
        if (key in out) throw new Error(`duplicate radio receiver ${key}`);
        out[key] = value;
      }
    }
  }
  return out as RadioReceivers;
}

export const receivers: RadioReceivers = mergeReceivers(
  advertReceivers,
  txtMsgReceivers,
  pathReceivers,
  groupReceivers,
  ackReceivers,
  remoteReceivers,
);

setContactResponseReceiver(receivers.peerData?.RESPONSE);

export { processAdvert } from './advert.js';
export { queueMessage } from './txtMsg.js';

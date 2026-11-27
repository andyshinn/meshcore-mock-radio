/**
 * Crypto-related size constants (firmware `MeshCore.h`, v1.18.0). Re-exported from the single
 * source in `src/constants/packet.ts` so the package root exposes one binding per name.
 * fw: MeshCore.h:7-21
 */
export {
  CIPHER_BLOCK_SIZE,
  CIPHER_KEY_SIZE,
  CIPHER_MAC_SIZE,
  MAX_ADVERT_DATA_SIZE,
  MAX_GROUP_DATA_LENGTH,
  MAX_HASH_SIZE,
  MAX_PACKET_PAYLOAD,
  PATH_HASH_SIZE,
  PRV_KEY_SIZE,
  PUB_KEY_SIZE,
  SEED_SIZE,
  SIGNATURE_SIZE,
} from '../constants/packet.js';

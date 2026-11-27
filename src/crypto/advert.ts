/**
 * Advert signatures. The signed message is pub_key(32) || timestamp(u32 LE) || app_data(≤32).
 * fw: Mesh.cpp:404-437 (`createAdvert`), Mesh.cpp:252-288 (receive/verify).
 */
import { MAX_ADVERT_DATA_SIZE, PUB_KEY_SIZE } from './constants.js';
import { type Identity, verifySignature } from './identity.js';

/**
 * Build the signed message. `appData` beyond MAX_ADVERT_DATA_SIZE is truncated, matching the
 * receive path (fw: Mesh.cpp:269, 274-278); `signAdvert` rejects it instead (fw: Mesh.cpp:405).
 */
export function advertSignedMessage(publicKey: Uint8Array, timestamp: number, appData: Uint8Array): Uint8Array {
  if (publicKey.length !== PUB_KEY_SIZE) throw new RangeError(`public key must be ${PUB_KEY_SIZE} bytes`);
  const app = appData.subarray(0, MAX_ADVERT_DATA_SIZE);
  const msg = new Uint8Array(PUB_KEY_SIZE + 4 + app.length);
  msg.set(publicKey, 0);
  new DataView(msg.buffer).setUint32(PUB_KEY_SIZE, timestamp >>> 0, true); // fw: Mesh.cpp:431 (memcpy of uint32_t, LE)
  msg.set(app, PUB_KEY_SIZE + 4);
  return msg;
}

/**
 * Sign an advert as `Mesh::createAdvert` does (fw: Mesh.cpp:426-435).
 * Throws RangeError where firmware returns NULL (app data > MAX_ADVERT_DATA_SIZE, fw: Mesh.cpp:405).
 */
export function signAdvert(identity: Identity, timestamp: number, appData: Uint8Array): Uint8Array {
  if (appData.length > MAX_ADVERT_DATA_SIZE) {
    throw new RangeError(`advert app data too long: ${appData.length} > ${MAX_ADVERT_DATA_SIZE}`);
  }
  return identity.sign(advertSignedMessage(identity.publicKey, timestamp, appData));
}

/**
 * Verify an advert signature as `Mesh::onRecvPacket` does: app data truncated to
 * MAX_ADVERT_DATA_SIZE before verification (fw: Mesh.cpp:267-280).
 */
export function verifyAdvert(publicKey: Uint8Array, timestamp: number, signature: Uint8Array, appData: Uint8Array): boolean {
  if (publicKey.length !== PUB_KEY_SIZE) return false;
  return verifySignature(publicKey, advertSignedMessage(publicKey, timestamp, appData), signature);
}

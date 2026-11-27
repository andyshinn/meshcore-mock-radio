import { MAX_ADVERT_DATA_SIZE, MAX_PACKET_PAYLOAD, PUB_KEY_SIZE, SIGNATURE_SIZE } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';

/**
 * ADVERT payload. fw: Mesh.cpp:404-438 (createAdvert), Mesh.cpp:252-291 (receive)
 *   pub_key[32] | timestamp u32 LE | signature[64] | app_data
 * Originating nodes send at most MAX_ADVERT_DATA_SIZE bytes of app_data (fw: Mesh.cpp:405); a
 * received advert may carry more. Firmware clamps it only locally, for signature checking and
 * onAdvertRecv (fw: Mesh.cpp:267-269), and re-floods the packet unchanged (fw: Mesh.cpp:287), with
 * the dedup hash over the whole payload (fw: Packet.cpp:48). So the codec keeps all app_data bytes;
 * advertPayloadSignedMessage and decodeAdvertData apply the clamp. The 32-byte origination limit is
 * enforced by createAdvert (src/crypto/advert.ts).
 */
export interface AdvertPayload {
  publicKey: Uint8Array;
  timestamp: number;
  signature: Uint8Array;
  appData: Uint8Array;
}

/** Fixed part before app_data. */
export const ADVERT_HEADER_SIZE = PUB_KEY_SIZE + 4 + SIGNATURE_SIZE; // = 100

export function encodeAdvert(a: AdvertPayload): Uint8Array {
  check(a.publicKey.length === PUB_KEY_SIZE, `advert publicKey must be ${PUB_KEY_SIZE} bytes`);
  check(a.signature.length === SIGNATURE_SIZE, `advert signature must be ${SIGNATURE_SIZE} bytes`);
  const w = new ByteWriter(ADVERT_HEADER_SIZE + a.appData.length);
  w.bytes(a.publicKey); // fw: Mesh.cpp:416
  w.u32(a.timestamp); // fw: Mesh.cpp:419
  w.bytes(a.signature); // fw: Mesh.cpp:421
  w.bytes(a.appData); // fw: Mesh.cpp:423
  const out = w.finish();
  check(out.length <= MAX_PACKET_PAYLOAD, 'advert payload too long');
  return out;
}

/**
 * Decode an ADVERT payload. `appData` is the whole remainder, even past MAX_ADVERT_DATA_SIZE, so
 * that decode -> encode reproduces what firmware forwards (fw: Mesh.cpp:267-269, 287).
 */
export function decodeAdvert(payload: Uint8Array): AdvertPayload {
  check(payload.length >= ADVERT_HEADER_SIZE, `advert payload too short (${payload.length})`); // fw: Mesh.cpp:261
  const r = new ByteReader(payload);
  const publicKey = r.bytes(PUB_KEY_SIZE); // fw: Mesh.cpp:255
  const timestamp = r.u32(); // fw: Mesh.cpp:258
  const signature = r.bytes(SIGNATURE_SIZE); // fw: Mesh.cpp:259
  const appData = r.rest(); // fw: Mesh.cpp:267-268 (clamped only locally, :269)
  return { publicKey, timestamp, signature, appData };
}

/**
 * The message an advert signature covers: pub_key | timestamp u32 LE | app_data (first
 * MAX_ADVERT_DATA_SIZE bytes only, fw: Mesh.cpp:269).
 * fw: Mesh.cpp:428-434 (sign), Mesh.cpp:274-280 (verify)
 */
export function advertPayloadSignedMessage(a: Pick<AdvertPayload, 'publicKey' | 'timestamp' | 'appData'>): Uint8Array {
  check(a.publicKey.length === PUB_KEY_SIZE, `advert publicKey must be ${PUB_KEY_SIZE} bytes`);
  const appData = a.appData.length > MAX_ADVERT_DATA_SIZE ? a.appData.subarray(0, MAX_ADVERT_DATA_SIZE) : a.appData;
  return new ByteWriter(PUB_KEY_SIZE + 4 + appData.length).bytes(a.publicKey).u32(a.timestamp).bytes(appData).finish();
}

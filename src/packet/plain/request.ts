import { LEGACY_LOGIN_OK, RESP_SERVER_LOGIN_OK } from '../../constants/packet.js';
import { ByteReader, ByteWriter } from '../../util/bytes.js';
import { check } from '../errors.js';

/**
 * REQ plaintext. fw: helpers-BaseChatMesh.cpp:663-673 (sendRequest), helpers-BaseChatMesh.cpp:311-314 (receive)
 *   tag u32 LE (sender timestamp) | req_type u8 | data
 * Common bodies: GET_STATUS etc. via sendRequest(req_type) carry 4 reserved zero bytes + 4 random
 * (fw: helpers-BaseChatMesh.cpp:696-698); KEEP_ALIVE carries sync_since u32 (fw: helpers-BaseChatMesh.cpp:816-818).
 * Decrypted `data` keeps any AES zero padding — firmware passes the padded length on.
 */
export interface RequestPlain {
  tag: number;
  reqType: number;
  data: Uint8Array;
}

export function encodeRequestPlain(p: RequestPlain): Uint8Array {
  check(p.reqType >= 0 && p.reqType <= 0xff, 'reqType must be a byte');
  return new ByteWriter(5 + p.data.length)
    .u32(p.tag) // fw: helpers-BaseChatMesh.cpp:670
    .u8(p.reqType) // fw: helpers-BaseChatMesh.cpp:696 (temp[4] = req_type)
    .bytes(p.data) // fw: helpers-BaseChatMesh.cpp:671
    .finish();
}

export function decodeRequestPlain(data: Uint8Array): RequestPlain {
  check(data.length > 4, `REQ plaintext too short (${data.length})`); // fw: helpers-BaseChatMesh.cpp:311
  const r = new ByteReader(data);
  const tag = r.u32(); // fw: helpers-BaseChatMesh.cpp:313
  const reqType = r.u8(); // data[4] is the type, e.g. fw: companion_radio-MyMesh.cpp:641
  return { tag, reqType, data: r.rest() };
}

/**
 * RESPONSE plaintext. fw: simple_repeater-MyMesh.cpp:134 ("response packets always prefixed with timestamp"),
 * companion_radio-MyMesh.cpp:690-692 (receive: tag = first 4 bytes)
 *   tag u32 LE | data
 */
export interface ResponsePlain {
  tag: number;
  data: Uint8Array;
}

export function encodeResponsePlain(p: ResponsePlain): Uint8Array {
  return new ByteWriter(4 + p.data.length).u32(p.tag).bytes(p.data).finish();
}

export function decodeResponsePlain(data: Uint8Array): ResponsePlain {
  check(data.length >= 4, `RESPONSE plaintext too short (${data.length})`);
  const r = new ByteReader(data);
  return { tag: r.u32(), data: r.rest() };
}

/**
 * Login OK response (RESPONSE plaintext, 13 bytes).
 * fw: simple_repeater-MyMesh.cpp:135-144, simple_room_server-MyMesh.cpp:384-392, simple_sensor-SensorMesh.cpp:405-413
 *   server_time u32 | RESP_SERVER_LOGIN_OK u8 | keep_alive u8 (legacy, secs/16) | is_admin u8 | permissions u8
 *   | random[4] | FIRMWARE_VER_LEVEL u8
 */
export interface LoginOkResponse {
  /** Server clock (the response tag). */
  serverTime: number;
  /** Legacy recommended keep-alive interval / 16; firmware now sends 0. */
  keepAlive: number;
  /** Repeater/sensor: 1 admin, 0 otherwise. Room server: 1 admin, 2 guest (permissions 0), 0 otherwise. */
  isAdmin: number;
  /** ACL permissions byte (role in PERM_ACL.ROLE_MASK bits). */
  permissions: number;
  random: Uint8Array;
  firmwareVerLevel: number;
}

export const LOGIN_OK_RESPONSE_SIZE = 13; // fw: simple_repeater-MyMesh.cpp:144

export function encodeLoginOkResponse(r: LoginOkResponse): Uint8Array {
  check(r.random.length === 4, 'login response random must be 4 bytes');
  return new ByteWriter(LOGIN_OK_RESPONSE_SIZE)
    .u32(r.serverTime) // fw: simple_repeater-MyMesh.cpp:136
    .u8(RESP_SERVER_LOGIN_OK) // fw: simple_repeater-MyMesh.cpp:137
    .u8(r.keepAlive) // fw: simple_repeater-MyMesh.cpp:138
    .u8(r.isAdmin) // fw: simple_repeater-MyMesh.cpp:139
    .u8(r.permissions) // fw: simple_repeater-MyMesh.cpp:140
    .bytes(r.random) // fw: simple_repeater-MyMesh.cpp:141
    .u8(r.firmwareVerLevel) // fw: simple_repeater-MyMesh.cpp:142
    .finish();
}

export type LoginResponse =
  | ({ type: 'OK' } & LoginOkResponse)
  /** Pre-RESP_SERVER_LOGIN_OK repeaters replied "OK" (fw: companion_radio-MyMesh.cpp:699). */
  | { type: 'LEGACY_OK'; serverTime: number }
  /** Anything else is treated as a failed login by the companion (fw: companion_radio-MyMesh.cpp:717). */
  | { type: 'FAIL'; serverTime: number };

/**
 * Classify a RESPONSE plaintext that answers a login, the way the companion does
 * (fw: companion_radio-MyMesh.cpp:698-721). Missing trailing bytes read as 0.
 */
export function decodeLoginResponse(data: Uint8Array): LoginResponse {
  check(data.length >= 5, `login response too short (${data.length})`);
  const serverTime = new ByteReader(data).u32(); // fw: companion_radio-MyMesh.cpp:692
  const at = (i: number) => data[i] ?? 0;
  if (at(4) === LEGACY_LOGIN_OK.charCodeAt(0) && at(5) === LEGACY_LOGIN_OK.charCodeAt(1)) {
    return { type: 'LEGACY_OK', serverTime }; // fw: companion_radio-MyMesh.cpp:699
  }
  if (at(4) === RESP_SERVER_LOGIN_OK) {
    return {
      type: 'OK',
      serverTime,
      keepAlive: at(5), // fw: companion_radio-MyMesh.cpp:705
      isAdmin: at(6), // fw: companion_radio-MyMesh.cpp:710
      permissions: at(7), // fw: companion_radio-MyMesh.cpp:715
      random: Uint8Array.from([at(8), at(9), at(10), at(11)]),
      firmwareVerLevel: at(12), // fw: companion_radio-MyMesh.cpp:716
    };
  }
  return { type: 'FAIL', serverTime };
}

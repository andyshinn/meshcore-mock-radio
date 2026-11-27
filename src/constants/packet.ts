/**
 * On-air packet constants. Every value is copied from firmware v1.18.0 (see
 * docs/firmware/PROVENANCE.md) and cited `// fw: <vendored-file>:<line>`.
 */

// ---------------------------------------------------------------------------
// Sizes
// ---------------------------------------------------------------------------

export const MAX_HASH_SIZE = 8; // fw: MeshCore.h:7
export const PUB_KEY_SIZE = 32; // fw: MeshCore.h:8
export const PRV_KEY_SIZE = 64; // fw: MeshCore.h:9
export const SEED_SIZE = 32; // fw: MeshCore.h:10
export const SIGNATURE_SIZE = 64; // fw: MeshCore.h:11
export const MAX_ADVERT_DATA_SIZE = 32; // fw: MeshCore.h:12
export const CIPHER_KEY_SIZE = 16; // fw: MeshCore.h:13
export const CIPHER_BLOCK_SIZE = 16; // fw: MeshCore.h:14
export const CIPHER_MAC_SIZE = 2; // fw: MeshCore.h:17 (V1)
/** Size of dest/src/channel hashes inside payloads (always 1 byte in V1, regardless of path hash mode). */
export const PATH_HASH_SIZE = 1; // fw: MeshCore.h:18 (V1)
export const MAX_PACKET_PAYLOAD = 184; // fw: MeshCore.h:20
export const MAX_GROUP_DATA_LENGTH = MAX_PACKET_PAYLOAD - CIPHER_BLOCK_SIZE - 3; // fw: MeshCore.h:21 (= 165)
/** Max bytes of path (hop count × hash size). */
export const MAX_PATH_SIZE = 64; // fw: MeshCore.h:22
export const MAX_TRANS_UNIT = 255; // fw: MeshCore.h:23
/** Max text length for TXT_MSG / GRP_TXT composed by chat firmware. */
export const MAX_TEXT_LEN = 10 * CIPHER_BLOCK_SIZE; // fw: helpers-BaseChatMesh.h:8 (= 160)
/** Max hops encodable in a path_len byte (lower 6 bits). */
export const MAX_PATH_HASH_COUNT = 63; // fw: Packet.h:80 (path_len & 63)
/** `out_path_len` sentinel meaning "no known path, use flood". */
export const OUT_PATH_UNKNOWN = 0xff; // fw: helpers-ClientACL.h:13, helpers-ContactInfo.h:6

// ---------------------------------------------------------------------------
// Header bits
// ---------------------------------------------------------------------------

export const PH = {
  ROUTE_MASK: 0x03, // fw: Packet.h:8
  TYPE_SHIFT: 2, // fw: Packet.h:9
  TYPE_MASK: 0x0f, // fw: Packet.h:10
  VER_SHIFT: 6, // fw: Packet.h:11
  VER_MASK: 0x03, // fw: Packet.h:12
} as const;

export const ROUTE_TYPE = {
  TRANSPORT_FLOOD: 0x00, // fw: Packet.h:14
  FLOOD: 0x01, // fw: Packet.h:15
  DIRECT: 0x02, // fw: Packet.h:16
  TRANSPORT_DIRECT: 0x03, // fw: Packet.h:17
} as const;
export type RouteTypeName = keyof typeof ROUTE_TYPE;
export type RouteType = (typeof ROUTE_TYPE)[RouteTypeName];

export const PAYLOAD_TYPE = {
  REQ: 0x00, // fw: Packet.h:19
  RESPONSE: 0x01, // fw: Packet.h:20
  TXT_MSG: 0x02, // fw: Packet.h:21
  ACK: 0x03, // fw: Packet.h:22
  ADVERT: 0x04, // fw: Packet.h:23
  GRP_TXT: 0x05, // fw: Packet.h:24
  GRP_DATA: 0x06, // fw: Packet.h:25
  ANON_REQ: 0x07, // fw: Packet.h:26
  PATH: 0x08, // fw: Packet.h:27
  TRACE: 0x09, // fw: Packet.h:28
  MULTIPART: 0x0a, // fw: Packet.h:29
  CONTROL: 0x0b, // fw: Packet.h:30
  RAW_CUSTOM: 0x0f, // fw: Packet.h:32
} as const;
export type PayloadTypeName = keyof typeof PAYLOAD_TYPE;
/** Any 4-bit payload type (0x0C–0x0E are unassigned but still decodable). */
export type PayloadType = number;

export const PAYLOAD_VER = {
  V1: 0x00, // fw: Packet.h:34 (1-byte src/dest hashes, 2-byte MAC)
  V2: 0x01, // fw: Packet.h:35 (FUTURE)
  V3: 0x02, // fw: Packet.h:36 (FUTURE)
  V4: 0x03, // fw: Packet.h:37 (FUTURE)
} as const;
export type PayloadVersion = (typeof PAYLOAD_VER)[keyof typeof PAYLOAD_VER];

/** Reverse lookup: numeric payload type → constant key, or undefined if unassigned. */
export function payloadTypeName(t: number): PayloadTypeName | undefined {
  for (const [k, v] of Object.entries(PAYLOAD_TYPE)) if (v === t) return k as PayloadTypeName;
  return undefined;
}

/** Reverse lookup: numeric route type → constant key. */
export function routeTypeName(t: number): RouteTypeName | undefined {
  for (const [k, v] of Object.entries(ROUTE_TYPE)) if (v === t) return k as RouteTypeName;
  return undefined;
}

// ---------------------------------------------------------------------------
// Inner (encrypted) content types
// ---------------------------------------------------------------------------

/**
 * Request types (first byte after the 4-byte tag in REQ plaintext). The union of
 * every firmware's table; values agree wherever they overlap.
 */
export const REQ_TYPE = {
  LOGIN: 0x00, // fw: simple_sensor-SensorMesh.cpp:53 (legacy; logins now go via ANON_REQ)
  GET_STATUS: 0x01, // fw: simple_repeater-MyMesh.cpp:46, helpers-BaseChatMesh.h:18
  KEEP_ALIVE: 0x02, // fw: simple_repeater-MyMesh.cpp:47, helpers-BaseChatMesh.h:19
  GET_TELEMETRY_DATA: 0x03, // fw: simple_repeater-MyMesh.cpp:48
  GET_AVG_MIN_MAX: 0x04, // fw: simple_sensor-SensorMesh.cpp:57
  GET_ACCESS_LIST: 0x05, // fw: simple_repeater-MyMesh.cpp:49
  GET_NEIGHBOURS: 0x06, // fw: simple_repeater-MyMesh.cpp:50
  GET_OWNER_INFO: 0x07, // fw: simple_repeater-MyMesh.cpp:51 (FIRMWARE_VER_LEVEL >= 2)
  SUBSCRIBE: 0x08, // fw: simple_sensor-SensorMesh.cpp:61
  UNSUBSCRIBE: 0x09, // fw: simple_sensor-SensorMesh.cpp:62
} as const;
export type ReqTypeName = keyof typeof REQ_TYPE;

/**
 * ANON_REQ typed requests: plaintext byte 4. Values below 0x20 (other than 0) are
 * request types; 0 or >= ' ' means the rest is a login password.
 */
export const ANON_REQ_TYPE = {
  REGIONS: 0x01, // fw: simple_repeater-MyMesh.cpp:55
  OWNER: 0x02, // fw: simple_repeater-MyMesh.cpp:56
  BASIC: 0x03, // fw: simple_repeater-MyMesh.cpp:57 (just remote clock)
} as const;
export type AnonReqTypeName = keyof typeof ANON_REQ_TYPE;

/** Feature bits in the ANON_REQ BASIC reply (byte 8). */
export const ANON_BASIC_FEATURE = {
  BRIDGE_UART: 0x01, // fw: simple_repeater-MyMesh.cpp:198
  BRIDGE_ESPNOW: 0x03, // fw: simple_repeater-MyMesh.cpp:200
  DISABLED: 0x80, // fw: simple_repeater-MyMesh.cpp:203
} as const;

/** TXT_MSG text type: upper 6 bits of plaintext byte 4 (`flags >> 2`). */
export const TXT_TYPE = {
  PLAIN: 0, // fw: helpers-TxtDataHelpers.h:6
  CLI_DATA: 1, // fw: helpers-TxtDataHelpers.h:7
  SIGNED_PLAIN: 2, // fw: helpers-TxtDataHelpers.h:8
  CLI_COMMAND: 3, // fw: helpers-TxtDataHelpers.h:9
} as const;
export type TxtTypeName = keyof typeof TXT_TYPE;

/** GRP_DATA data_type namespace. */
export const DATA_TYPE = {
  RESERVED: 0x0000, // fw: helpers-TxtDataHelpers.h:11
  DEV: 0xffff, // fw: helpers-TxtDataHelpers.h:12
} as const;

/** Response code byte (RESPONSE plaintext byte 4) for a successful login. */
export const RESP_SERVER_LOGIN_OK = 0; // fw: simple_repeater-MyMesh.cpp:53, helpers-BaseChatMesh.h:21
/** Legacy repeater login success marker: the ASCII "OK" at RESPONSE plaintext byte 4. */
export const LEGACY_LOGIN_OK = 'OK'; // fw: companion_radio-MyMesh.cpp:699

/** FIRMWARE_VER_LEVEL reported in login responses (byte 12). */
export const FIRMWARE_VER_LEVEL = {
  REPEATER: 2, // fw: simple_repeater-MyMesh.cpp:44
  ROOM_SERVER: 1, // fw: simple_room_server-MyMesh.cpp:13
  SENSOR: 1, // fw: simple_sensor-SensorMesh.cpp:51
} as const;

// ---------------------------------------------------------------------------
// Adverts
// ---------------------------------------------------------------------------

export const ADV_TYPE = {
  NONE: 0, // fw: helpers-AdvertDataHelpers.h:7
  CHAT: 1, // fw: helpers-AdvertDataHelpers.h:8
  REPEATER: 2, // fw: helpers-AdvertDataHelpers.h:9
  ROOM: 3, // fw: helpers-AdvertDataHelpers.h:10
  SENSOR: 4, // fw: helpers-AdvertDataHelpers.h:11
} as const;
export type AdvTypeName = keyof typeof ADV_TYPE;

/** Advert app_data flag byte bits. The low nibble is the ADV_TYPE. */
export const ADV_FLAG = {
  TYPE_MASK: 0x0f, // fw: helpers-AdvertDataHelpers.h:56 (getType: _flags & 0x0F)
  HAS_LOCATION: 0x10, // fw: helpers-AdvertDataHelpers.h:14 (ADV_LATLON_MASK)
  HAS_FEATURE1: 0x20, // fw: helpers-AdvertDataHelpers.h:15 (ADV_FEAT1_MASK)
  HAS_FEATURE2: 0x40, // fw: helpers-AdvertDataHelpers.h:16 (ADV_FEAT2_MASK)
  HAS_NAME: 0x80, // fw: helpers-AdvertDataHelpers.h:17 (ADV_NAME_MASK)
} as const;

// ---------------------------------------------------------------------------
// CONTROL
// ---------------------------------------------------------------------------

/** CONTROL sub-types: upper nibble of payload byte 0. */
export const CTL_TYPE = {
  NODE_DISCOVER_REQ: 0x80, // fw: simple_repeater-MyMesh.cpp:786, companion_radio-MyMesh.h:79
  NODE_DISCOVER_RESP: 0x90, // fw: simple_repeater-MyMesh.cpp:787, companion_radio-MyMesh.h:80
} as const;
export type CtlTypeName = keyof typeof CTL_TYPE;
/** CONTROL payload byte 0: upper nibble is the sub-type. */
export const CTL_TYPE_MASK = 0xf0; // fw: simple_repeater-MyMesh.cpp:790
/** NODE_DISCOVER_REQ flag bit 0: reply with an 8-byte pubkey prefix only. */
export const CTL_DISCOVER_PREFIX_ONLY = 0x01; // fw: simple_repeater-MyMesh.cpp:807
/** CONTROL payloads with bit 7 set are zero-hop-only (DIRECT, path_len 0). */
export const CTL_ZERO_HOP_BIT = 0x80; // fw: Mesh.cpp:70

// ---------------------------------------------------------------------------
// Permissions carried on air (login responses, ACL lists, telemetry requests)
// ---------------------------------------------------------------------------

export const PERM_ACL = {
  ROLE_MASK: 3, // fw: helpers-ClientACL.h:7 (lower 2 bits)
  GUEST: 0, // fw: helpers-ClientACL.h:8
  READ_ONLY: 1, // fw: helpers-ClientACL.h:9
  READ_WRITE: 2, // fw: helpers-ClientACL.h:10
  ADMIN: 3, // fw: helpers-ClientACL.h:11
} as const;

/** Telemetry permission bits (GET_TELEMETRY_DATA request sends the inverse mask). */
export const TELEM_PERM = {
  BASE: 0x01, // fw: helpers-SensorManager.h:6
  LOCATION: 0x02, // fw: helpers-SensorManager.h:7
  ENVIRONMENT: 0x04, // fw: helpers-SensorManager.h:8
} as const;

// ---------------------------------------------------------------------------
// TRACE / PATH
// ---------------------------------------------------------------------------

/** TRACE flags: lower 2 bits select the per-hop hash size as `1 << (flags & 3)`. */
export const TRACE_FLAG_PATH_SZ_MASK = 0x03; // fw: Mesh.cpp:50
/** PATH plaintext: only the low 4 bits of extra_type are meaningful. */
export const PATH_EXTRA_TYPE_MASK = 0x0f; // fw: Mesh.cpp:170
/** PATH plaintext extra_type written when there is no extra payload (followed by 4 random bytes). */
export const PATH_EXTRA_TYPE_NONE = 0xff; // fw: Mesh.cpp:476

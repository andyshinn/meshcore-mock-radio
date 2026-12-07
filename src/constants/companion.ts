/**
 * Companion-protocol constants (client ⇄ companion radio frames).
 *
 * Authority: firmware companion-v1.18.0 (FIRMWARE_VER_CODE 14), fetched into docs/firmware/ (docs/firmware/PROVENANCE.md).
 * Names mirror firmware with the `CMD_` / `RESP_CODE_` / `PUSH_CODE_` / `ERR_CODE_` prefix dropped.
 * Where meshcore-ts uses a different name for the same code, see {@link CMD_ALIASES}.
 *
 * On-air packet constants (PAYLOAD_TYPE, ROUTE_TYPE, REQ_TYPE, TXT_TYPE, ADV_TYPE, …) live in ./packet.
 */

// ---------------------------------------------------------------------------------------------
// Commands (client → radio), first byte of a command frame
// ---------------------------------------------------------------------------------------------

export const CMD = {
  APP_START: 1, // fw: companion_radio-MyMesh.cpp:9
  SEND_TXT_MSG: 2, // fw: companion_radio-MyMesh.cpp:10
  SEND_CHANNEL_TXT_MSG: 3, // fw: companion_radio-MyMesh.cpp:11 (meshcore-ts: SEND_CHAN_TXT_MSG)
  GET_CONTACTS: 4, // fw: companion_radio-MyMesh.cpp:12 — optional 'since'
  GET_DEVICE_TIME: 5, // fw: companion_radio-MyMesh.cpp:13
  SET_DEVICE_TIME: 6, // fw: companion_radio-MyMesh.cpp:14
  SEND_SELF_ADVERT: 7, // fw: companion_radio-MyMesh.cpp:15
  SET_ADVERT_NAME: 8, // fw: companion_radio-MyMesh.cpp:16
  ADD_UPDATE_CONTACT: 9, // fw: companion_radio-MyMesh.cpp:17
  SYNC_NEXT_MESSAGE: 10, // fw: companion_radio-MyMesh.cpp:18 (meshcore-ts: GET_NEXT_MSG)
  SET_RADIO_PARAMS: 11, // fw: companion_radio-MyMesh.cpp:19
  SET_RADIO_TX_POWER: 12, // fw: companion_radio-MyMesh.cpp:20
  RESET_PATH: 13, // fw: companion_radio-MyMesh.cpp:21
  SET_ADVERT_LATLON: 14, // fw: companion_radio-MyMesh.cpp:22
  REMOVE_CONTACT: 15, // fw: companion_radio-MyMesh.cpp:23
  SHARE_CONTACT: 16, // fw: companion_radio-MyMesh.cpp:24
  EXPORT_CONTACT: 17, // fw: companion_radio-MyMesh.cpp:25
  IMPORT_CONTACT: 18, // fw: companion_radio-MyMesh.cpp:26
  REBOOT: 19, // fw: companion_radio-MyMesh.cpp:27
  GET_BATT_AND_STORAGE: 20, // fw: companion_radio-MyMesh.cpp:28 — was CMD_GET_BATTERY_VOLTAGE
  SET_TUNING_PARAMS: 21, // fw: companion_radio-MyMesh.cpp:29
  DEVICE_QUERY: 22, // fw: companion_radio-MyMesh.cpp:30
  EXPORT_PRIVATE_KEY: 23, // fw: companion_radio-MyMesh.cpp:31
  IMPORT_PRIVATE_KEY: 24, // fw: companion_radio-MyMesh.cpp:32
  SEND_RAW_DATA: 25, // fw: companion_radio-MyMesh.cpp:33
  SEND_LOGIN: 26, // fw: companion_radio-MyMesh.cpp:34
  SEND_STATUS_REQ: 27, // fw: companion_radio-MyMesh.cpp:35
  HAS_CONNECTION: 28, // fw: companion_radio-MyMesh.cpp:36
  LOGOUT: 29, // fw: companion_radio-MyMesh.cpp:37 — 'Disconnect'
  GET_CONTACT_BY_KEY: 30, // fw: companion_radio-MyMesh.cpp:38
  GET_CHANNEL: 31, // fw: companion_radio-MyMesh.cpp:39
  SET_CHANNEL: 32, // fw: companion_radio-MyMesh.cpp:40
  SIGN_START: 33, // fw: companion_radio-MyMesh.cpp:41
  SIGN_DATA: 34, // fw: companion_radio-MyMesh.cpp:42
  SIGN_FINISH: 35, // fw: companion_radio-MyMesh.cpp:43
  SEND_TRACE_PATH: 36, // fw: companion_radio-MyMesh.cpp:44
  SET_DEVICE_PIN: 37, // fw: companion_radio-MyMesh.cpp:45
  SET_OTHER_PARAMS: 38, // fw: companion_radio-MyMesh.cpp:46
  SEND_TELEMETRY_REQ: 39, // fw: companion_radio-MyMesh.cpp:47
  GET_CUSTOM_VARS: 40, // fw: companion_radio-MyMesh.cpp:48 (meshcore-ts: GET_CUSTOM_VAR)
  SET_CUSTOM_VAR: 41, // fw: companion_radio-MyMesh.cpp:49
  GET_ADVERT_PATH: 42, // fw: companion_radio-MyMesh.cpp:50
  GET_TUNING_PARAMS: 43, // fw: companion_radio-MyMesh.cpp:51
  // 44..49 unassigned in firmware
  SEND_BINARY_REQ: 50, // fw: companion_radio-MyMesh.cpp:53
  FACTORY_RESET: 51, // fw: companion_radio-MyMesh.cpp:54
  SEND_PATH_DISCOVERY_REQ: 52, // fw: companion_radio-MyMesh.cpp:55
  // 53 unassigned in firmware
  SET_FLOOD_SCOPE_KEY: 54, // fw: companion_radio-MyMesh.cpp:56 — v8+
  SEND_CONTROL_DATA: 55, // fw: companion_radio-MyMesh.cpp:57 — v8+
  GET_STATS: 56, // fw: companion_radio-MyMesh.cpp:58 — v8+, second byte is STATS_TYPE
  SEND_ANON_REQ: 57, // fw: companion_radio-MyMesh.cpp:59
  SET_AUTOADD_CONFIG: 58, // fw: companion_radio-MyMesh.cpp:60 (meshcore-ts: SET_AUTO_ADD_CONFIG)
  GET_AUTOADD_CONFIG: 59, // fw: companion_radio-MyMesh.cpp:61 (meshcore-ts: GET_AUTO_ADD_CONFIG)
  GET_ALLOWED_REPEAT_FREQ: 60, // fw: companion_radio-MyMesh.cpp:62
  SET_PATH_HASH_MODE: 61, // fw: companion_radio-MyMesh.cpp:63
  SEND_CHANNEL_DATA: 62, // fw: companion_radio-MyMesh.cpp:64
  SET_DEFAULT_FLOOD_SCOPE: 63, // fw: companion_radio-MyMesh.cpp:65
  GET_DEFAULT_FLOOD_SCOPE: 64, // fw: companion_radio-MyMesh.cpp:66
  SEND_RAW_PACKET: 65, // fw: companion_radio-MyMesh.cpp:67
  RUN_CLI_COMMAND: 66, // fw: companion_radio-MyMesh.cpp:68 — v14+ (not in companion-v1.17.1)
} as const;

export type CmdName = keyof typeof CMD;
export type CmdCode = (typeof CMD)[CmdName];

// ---------------------------------------------------------------------------------------------
// Responses (radio → client, reply to a command), first byte of a frame, < 0x80
// ---------------------------------------------------------------------------------------------

export const RESP = {
  OK: 0, // fw: companion_radio-MyMesh.cpp:75
  ERR: 1, // fw: companion_radio-MyMesh.cpp:76
  CONTACTS_START: 2, // fw: companion_radio-MyMesh.cpp:77 — first reply to GET_CONTACTS
  CONTACT: 3, // fw: companion_radio-MyMesh.cpp:78
  END_OF_CONTACTS: 4, // fw: companion_radio-MyMesh.cpp:79
  SELF_INFO: 5, // fw: companion_radio-MyMesh.cpp:80 — reply to APP_START
  SENT: 6, // fw: companion_radio-MyMesh.cpp:81
  CONTACT_MSG_RECV: 7, // fw: companion_radio-MyMesh.cpp:82 — app_target_ver < 3
  CHANNEL_MSG_RECV: 8, // fw: companion_radio-MyMesh.cpp:83 — app_target_ver < 3
  CURR_TIME: 9, // fw: companion_radio-MyMesh.cpp:84
  NO_MORE_MESSAGES: 10, // fw: companion_radio-MyMesh.cpp:85
  EXPORT_CONTACT: 11, // fw: companion_radio-MyMesh.cpp:86
  BATT_AND_STORAGE: 12, // fw: companion_radio-MyMesh.cpp:87
  DEVICE_INFO: 13, // fw: companion_radio-MyMesh.cpp:88 — reply to DEVICE_QUERY
  PRIVATE_KEY: 14, // fw: companion_radio-MyMesh.cpp:89
  DISABLED: 15, // fw: companion_radio-MyMesh.cpp:90
  CONTACT_MSG_RECV_V3: 16, // fw: companion_radio-MyMesh.cpp:91 — app_target_ver >= 3
  CHANNEL_MSG_RECV_V3: 17, // fw: companion_radio-MyMesh.cpp:92 — app_target_ver >= 3
  CHANNEL_INFO: 18, // fw: companion_radio-MyMesh.cpp:93 — reply to GET_CHANNEL
  SIGN_START: 19, // fw: companion_radio-MyMesh.cpp:94
  SIGNATURE: 20, // fw: companion_radio-MyMesh.cpp:95
  CUSTOM_VARS: 21, // fw: companion_radio-MyMesh.cpp:96
  ADVERT_PATH: 22, // fw: companion_radio-MyMesh.cpp:97
  TUNING_PARAMS: 23, // fw: companion_radio-MyMesh.cpp:98
  STATS: 24, // fw: companion_radio-MyMesh.cpp:99 — v8+, second byte is STATS_TYPE
  AUTOADD_CONFIG: 25, // fw: companion_radio-MyMesh.cpp:100
  ALLOWED_REPEAT_FREQ: 26, // fw: companion_radio-MyMesh.cpp:101 (firmware name lacks _CODE_: RESP_ALLOWED_REPEAT_FREQ)
  CHANNEL_DATA_RECV: 27, // fw: companion_radio-MyMesh.cpp:102
  DEFAULT_FLOOD_SCOPE: 28, // fw: companion_radio-MyMesh.cpp:103
  CLI_REPLY: 29, // fw: companion_radio-MyMesh.cpp:104 — v14+, reply to RUN_CLI_COMMAND
} as const;

export type RespName = keyof typeof RESP;
export type RespCode = (typeof RESP)[RespName];

// ---------------------------------------------------------------------------------------------
// Pushes (radio → client, unsolicited), first byte of a frame, >= 0x80
// ---------------------------------------------------------------------------------------------

export const PUSH = {
  ADVERT: 0x80, // fw: companion_radio-MyMesh.cpp:117
  PATH_UPDATED: 0x81, // fw: companion_radio-MyMesh.cpp:118
  SEND_CONFIRMED: 0x82, // fw: companion_radio-MyMesh.cpp:119
  MSG_WAITING: 0x83, // fw: companion_radio-MyMesh.cpp:120
  RAW_DATA: 0x84, // fw: companion_radio-MyMesh.cpp:121
  LOGIN_SUCCESS: 0x85, // fw: companion_radio-MyMesh.cpp:122
  LOGIN_FAIL: 0x86, // fw: companion_radio-MyMesh.cpp:123
  STATUS_RESPONSE: 0x87, // fw: companion_radio-MyMesh.cpp:124
  LOG_RX_DATA: 0x88, // fw: companion_radio-MyMesh.cpp:125
  TRACE_DATA: 0x89, // fw: companion_radio-MyMesh.cpp:126
  NEW_ADVERT: 0x8a, // fw: companion_radio-MyMesh.cpp:127
  TELEMETRY_RESPONSE: 0x8b, // fw: companion_radio-MyMesh.cpp:128
  BINARY_RESPONSE: 0x8c, // fw: companion_radio-MyMesh.cpp:129
  PATH_DISCOVERY_RESPONSE: 0x8d, // fw: companion_radio-MyMesh.cpp:130
  CONTROL_DATA: 0x8e, // fw: companion_radio-MyMesh.cpp:131 — v8+
  CONTACT_DELETED: 0x8f, // fw: companion_radio-MyMesh.cpp:132 — oldest contact overwritten
  CONTACTS_FULL: 0x90, // fw: companion_radio-MyMesh.cpp:133
} as const;

export type PushName = keyof typeof PUSH;
export type PushCode = (typeof PUSH)[PushName];

/** First-byte values >= this are pushes; below are responses. fw: companion_radio-MyMesh.cpp:117 */
export const PUSH_CODE_MIN = 0x80;

// ---------------------------------------------------------------------------------------------
// Error codes (second byte of RESP.ERR)
// ---------------------------------------------------------------------------------------------

export const ERR_CODE = {
  UNSUPPORTED_CMD: 1, // fw: companion_radio-MyMesh.cpp:135
  NOT_FOUND: 2, // fw: companion_radio-MyMesh.cpp:136
  TABLE_FULL: 3, // fw: companion_radio-MyMesh.cpp:137
  BAD_STATE: 4, // fw: companion_radio-MyMesh.cpp:138
  FILE_IO_ERROR: 5, // fw: companion_radio-MyMesh.cpp:139
  ILLEGAL_ARG: 6, // fw: companion_radio-MyMesh.cpp:140
} as const;

export type ErrCodeName = keyof typeof ERR_CODE;
export type ErrCodeValue = (typeof ERR_CODE)[ErrCodeName];

// ---------------------------------------------------------------------------------------------
// Companion enums used inside frames
// ---------------------------------------------------------------------------------------------

/** GET_STATS sub-type (cmd byte 1) and RESP.STATS byte 1. */
export const STATS_TYPE = {
  CORE: 0, // fw: companion_radio-MyMesh.cpp:71
  RADIO: 1, // fw: companion_radio-MyMesh.cpp:72
  PACKETS: 2, // fw: companion_radio-MyMesh.cpp:73
} as const;

/**
 * SET/GET_AUTOADD_CONFIG bitmask (`prefs.autoadd_config`). Type bits only apply when
 * `manual_add_contacts & 1` is set. fw: companion_radio-MyMesh.cpp:144-151, :308-336
 */
export const AUTO_ADD = {
  OVERWRITE_OLDEST: 1 << 0, // fw: companion_radio-MyMesh.cpp:147
  CHAT: 1 << 1, // fw: companion_radio-MyMesh.cpp:148
  REPEATER: 1 << 2, // fw: companion_radio-MyMesh.cpp:149
  ROOM_SERVER: 1 << 3, // fw: companion_radio-MyMesh.cpp:150
  SENSOR: 1 << 4, // fw: companion_radio-MyMesh.cpp:151
} as const;

/** `prefs.manual_add_contacts` bit 0: set = manual add (auto-add only per AUTO_ADD type bits). fw: companion_radio-MyMesh.cpp:305, :309 */
export const MANUAL_ADD_CONTACTS_BIT = 0x01;

/** `prefs.advert_loc_policy` (SELF_INFO byte, SET_OTHER_PARAMS byte 3). fw: companion_radio-NodePrefs.h:11-12 */
export const ADVERT_LOC = {
  NONE: 0, // fw: companion_radio-NodePrefs.h:11
  SHARE: 1, // fw: companion_radio-NodePrefs.h:12
} as const;

/**
 * Telemetry permission modes (`prefs.telemetry_mode_{base,loc,env}`), each 2 bits, packed into one
 * byte as `env << 4 | loc << 2 | base`. fw: companion_radio-NodePrefs.h:7-9, companion_radio-MyMesh.cpp:1101-1102, :1491-1493
 */
export const TELEM_MODE = {
  DENY: 0, // fw: companion_radio-NodePrefs.h:7
  ALLOW_FLAGS: 1, // fw: companion_radio-NodePrefs.h:8 — use contact.flags
  ALLOW_ALL: 2, // fw: companion_radio-NodePrefs.h:9
} as const;

// TELEM_PERM (helpers-SensorManager.h:6-8) and OUT_PATH_UNKNOWN (helpers-ContactInfo.h:6) are exported
// from ./packet; both are also used by companion frames (contact flags >> 1, path_len 0xFF = flood).

/** ContactInfo.flags bits (CONTACT frame / ADD_UPDATE_CONTACT `flags` byte). fw: helpers-ContactInfo.h:29-33 */
export const CONTACT_FLAG = {
  FAVOURITE: 0x01, // fw: helpers-ContactInfo.h:29
  TELEM_BASE: 0x02, // fw: helpers-ContactInfo.h:30
  TELEM_LOCATION: 0x04, // fw: helpers-ContactInfo.h:31
  TELEM_ENVIRONMENT: 0x08, // fw: helpers-ContactInfo.h:32
  REMOTE_CLI: 0x10, // fw: helpers-ContactInfo.h:33
} as const;

/**
 * SET_PATH_HASH_MODE value (`prefs.path_hash_mode`); flood path hash size in bytes = mode + 1.
 * Values >= 3 are rejected with ILLEGAL_ARG. fw: companion_radio-MyMesh.cpp:493, :1504-1506
 * (key names are ours; firmware uses bare numbers)
 */
export const PATH_HASH_MODE = {
  BYTES_1: 0,
  BYTES_2: 1,
  BYTES_3: 2,
} as const;

/** SEND_SELF_ADVERT optional byte 1. fw: companion_radio-MyMesh.cpp:1305 (key names are ours) */
export const SELF_ADVERT_MODE = {
  ZERO_HOP: 0,
  FLOOD: 1,
} as const;

/** SET_FLOOD_SCOPE_KEY byte 1 sub-op. fw: companion_radio-MyMesh.cpp:1978, :1986 (key names are ours) */
export const FLOOD_SCOPE_OP = {
  /** byte 1 = 0: set scope key (bytes 2..17) or, if absent, reset to default scope. */
  SET_KEY: 0,
  /** byte 1 = 1: force un-scoped floods. ver 12+ */
  UNSCOPED: 1,
} as const;

/** Magic argument bytes required after CMD.REBOOT. fw: companion_radio-MyMesh.cpp:1512 */
export const REBOOT_MAGIC = 'reboot';
/** Magic argument bytes required after CMD.FACTORY_RESET. fw: companion_radio-MyMesh.cpp:1965 */
export const FACTORY_RESET_MAGIC = 'reset';

/** Client protocol version (DEVICE_QUERY byte 1) from which V3 message frames are used. fw: companion_radio-MyMesh.cpp:443, :561 */
export const APP_TARGET_VER_V3 = 3;

// ---------------------------------------------------------------------------------------------
// Limits and field sizes
// ---------------------------------------------------------------------------------------------

export const COMPANION_LIMITS = {
  /** Max companion frame length. Not in the fetched set: upstream src/helpers/BaseSerialInterface.h:5 @ companion-v1.18.0 */
  MAX_FRAME_SIZE: 176,
  /** Source default; most companion builds set -D MAX_CONTACTS=350. fw: companion_radio-MyMesh.h:58 */
  MAX_CONTACTS: 100,
  /** Typical companion build value (e.g. upstream variants/heltec_v3/platformio.ini:144 @ companion-v1.18.0). */
  MAX_CONTACTS_TYPICAL_BUILD: 350,
  /**
   * Build flag only (no source default). 40 in most companion builds
   * (upstream variants/heltec_v3/platformio.ini:145 @ companion-v1.18.0), 8 on some small targets.
   */
  MAX_GROUP_CHANNELS: 40,
  /** Source default; BLE/WiFi builds commonly use 256. fw: companion_radio-MyMesh.h:62 */
  OFFLINE_QUEUE_SIZE: 16,
  /** Reserved anon-request slots at the start of the contacts table. fw: helpers-BaseChatMesh.h:41 */
  MAX_ANON_CONTACTS: 8,
  /** fw: helpers-BaseChatMesh.h:44 */
  MAX_CONNECTIONS: 16,
  /** fw: companion_radio-MyMesh.h:285 */
  EXPECTED_ACK_TABLE_SIZE: 8,
  /** fw: companion_radio-MyMesh.h:289 */
  ADVERT_PATH_TABLE_SIZE: 16,
  /** fw: companion_radio-MyMesh.cpp:142 */
  MAX_SIGN_DATA_LEN: 8 * 1024,
  /** MAX_FRAME_SIZE - 9 = 167. fw: companion_radio-MyMesh.cpp:106 */
  MAX_CHANNEL_DATA_LENGTH: 176 - 9,
  /** MAX_PACKET_PAYLOAD - CIPHER_BLOCK_SIZE - 3 = 165. fw: MeshCore.h:21 */
  MAX_GROUP_DATA_LENGTH: 184 - 16 - 3,
  /** fw: MeshCore.h:22 — CONTACT frame always carries this many out_path bytes (fw: companion_radio-MyMesh.cpp:179-180) */
  MAX_PATH_SIZE: 64,
  /** fw: MeshCore.h:8 */
  PUB_KEY_SIZE: 32,
  /** Expanded Ed25519 private key (EXPORT/IMPORT_PRIVATE_KEY). fw: MeshCore.h:9 */
  PRV_KEY_SIZE: 64,
  /** fw: MeshCore.h:11 */
  SIGNATURE_SIZE: 64,
  /** Pubkey prefix in SEND_TXT_MSG / message frames / LOGIN/STATUS pushes. fw: companion_radio-MyMesh.cpp:1139, :451 */
  PUB_KEY_PREFIX_SIZE: 6,
  /** AdvertPath.pubkey_prefix length used by GET_ADVERT_PATH matching. fw: companion_radio-MyMesh.h:83 */
  ADVERT_PATH_PREFIX_SIZE: 7,
  /** Contact name field (CONTACT frame, ADD_UPDATE_CONTACT). fw: companion_radio-MyMesh.cpp:182-183 */
  CONTACT_NAME_SIZE: 32,
  /** char node_name[32] → SET_ADVERT_NAME keeps at most 31 bytes. fw: companion_radio-NodePrefs.h:17, companion_radio-MyMesh.cpp:1261 */
  NODE_NAME_SIZE: 32,
  /** CHANNEL_INFO / SET_CHANNEL name field. fw: companion_radio-MyMesh.cpp:1759-1760, :1772 */
  CHANNEL_NAME_SIZE: 32,
  /** Only 128-bit channel secrets supported. fw: companion_radio-MyMesh.cpp:1761-1762, :1774 */
  CHANNEL_SECRET_SIZE: 16,
  /** DEVICE_INFO build-date field. fw: companion_radio-MyMesh.cpp:1066-1068 */
  BUILD_DATE_SIZE: 12,
  /** DEVICE_INFO manufacturer field. fw: companion_radio-MyMesh.cpp:1069-1070 */
  MANUFACTURER_NAME_SIZE: 40,
  /** DEVICE_INFO firmware-version field. fw: companion_radio-MyMesh.cpp:1071-1072 */
  FIRMWARE_VERSION_SIZE: 20,
  /** char default_scope_name[31]. fw: companion_radio-NodePrefs.h:48, companion_radio-MyMesh.cpp:1990-1993 */
  DEFAULT_SCOPE_NAME_SIZE: 31,
  /** fw: companion_radio-NodePrefs.h:49 */
  FLOOD_SCOPE_KEY_SIZE: 16,
  /** CUSTOM_VARS text stops being appended once it reaches this many bytes. fw: companion_radio-MyMesh.cpp:1856 */
  CUSTOM_VARS_SOFT_LIMIT: 140,
  /** SET_AUTOADD_CONFIG max_hops clamp. fw: companion_radio-MyMesh.cpp:2026 */
  AUTOADD_MAX_HOPS: 64,
  /** fw: companion_radio-MyMesh.cpp:1462 */
  TX_POWER_MIN_DBM: -9,
  /** MAX_LORA_TX_POWER defaults to LORA_TX_POWER. fw: companion_radio-MyMesh.h:51-54 */
  TX_POWER_MAX_DBM: 20,
  /** SET_RADIO_PARAMS accepted ranges (freq kHz, bw Hz). fw: companion_radio-MyMesh.cpp:1441-1442 */
  RADIO_FREQ_MIN_KHZ: 150_000,
  RADIO_FREQ_MAX_KHZ: 2_500_000,
  RADIO_BW_MIN_HZ: 7_000,
  RADIO_BW_MAX_HZ: 500_000,
  RADIO_SF_MIN: 5,
  RADIO_SF_MAX: 12,
  RADIO_CR_MIN: 5,
  RADIO_CR_MAX: 8,
  /** SET_DEVICE_PIN: 0 or a 6-digit pin. fw: companion_radio-MyMesh.cpp:1846 */
  DEVICE_PIN_MIN: 100_000,
  DEVICE_PIN_MAX: 999_999,
  /** SET_ADVERT_LATLON bounds, in 1e-6 degrees. fw: companion_radio-MyMesh.cpp:1273 */
  LAT_MAX_E6: 90_000_000,
  LON_MAX_E6: 180_000_000,
  /** Max path hash mode accepted by SET_PATH_HASH_MODE. fw: companion_radio-MyMesh.cpp:1505 */
  PATH_HASH_MODE_MAX: 2,
} as const;

/** Send-timeout constants used for RESP.SENT est_timeout. fw: companion_radio-MyMesh.cpp:108-111, :888-896 */
export const COMPANION_TIMING = {
  SEND_TIMEOUT_BASE_MILLIS: 500, // fw: companion_radio-MyMesh.cpp:108
  FLOOD_SEND_TIMEOUT_FACTOR: 16.0, // fw: companion_radio-MyMesh.cpp:109
  DIRECT_SEND_PERHOP_FACTOR: 6.0, // fw: companion_radio-MyMesh.cpp:110
  DIRECT_SEND_PERHOP_EXTRA_MILLIS: 250, // fw: companion_radio-MyMesh.cpp:111
  LAZY_CONTACTS_WRITE_DELAY: 5000, // fw: companion_radio-MyMesh.cpp:112
} as const;

/** Firmware defaults for the default profile (fw-1.19). */
export const COMPANION_DEFAULTS = {
  FIRMWARE_VER_CODE: 14, // fw: companion_radio-MyMesh.h:7
  FIRMWARE_BUILD_DATE: '3 Dec 2026', // fw-1.19: companion_radio-MyMesh.h:10 (fw-1.18: '15 Oct 2026')
  FIRMWARE_VERSION: 'v1.19.0', // fw-1.19: companion_radio-MyMesh.h:14 (fw-1.18: 'v1.18.0')
  LORA_FREQ_MHZ: 915.0, // fw: companion_radio-MyMesh.h:39
  LORA_BW_KHZ: 250, // fw: companion_radio-MyMesh.h:42
  LORA_SF: 10, // fw: companion_radio-MyMesh.h:45
  LORA_CR: 5, // fw: companion_radio-MyMesh.h:48
  LORA_TX_POWER_DBM: 20, // fw: companion_radio-MyMesh.h:51
  AIRTIME_FACTOR: 1.0, // fw: companion_radio-MyMesh.cpp:917
  TX_DELAY_FACTOR: 0.5, // fw: companion_radio-MyMesh.cpp:918
  DIRECT_TX_DELAY_FACTOR: 0.2, // fw: companion_radio-MyMesh.cpp:919
  BLE_NAME_PREFIX: 'MeshCore-', // fw: companion_radio-MyMesh.h:66
  /** Pre-configured channel 0. fw: companion_radio-MyMesh.cpp:114, :1002 */
  PUBLIC_CHANNEL_NAME: 'Public',
  PUBLIC_GROUP_PSK_BASE64: 'izOH6cXN6mrJ5e26oRXNcg==', // fw: companion_radio-MyMesh.cpp:114
  /** Default allowed client-repeat frequency ranges [lower, upper] in kHz. fw: companion_radio-MyMesh.cpp:1032-1040 */
  ALLOWED_REPEAT_FREQ_RANGES_KHZ: [
    [433_000, 433_000],
    [869_495, 869_495],
    [918_000, 918_000],
  ] as readonly (readonly [number, number])[],
} as const;

// ---------------------------------------------------------------------------------------------
// meshcore-ts naming differences (alias → firmware-derived canonical key)
// ---------------------------------------------------------------------------------------------

/**
 * meshcore-ts / DESIGN.md names that differ from the firmware-derived keys used here.
 * Canonical (frame `type`) names are always the firmware ones; aliases exist for lookups only.
 */
export const CMD_ALIASES = {
  SEND_CHAN_TXT_MSG: 'SEND_CHANNEL_TXT_MSG',
  GET_NEXT_MSG: 'SYNC_NEXT_MESSAGE',
  GET_CUSTOM_VAR: 'GET_CUSTOM_VARS',
  SET_AUTO_ADD_CONFIG: 'SET_AUTOADD_CONFIG',
  GET_AUTO_ADD_CONFIG: 'GET_AUTOADD_CONFIG',
} as const satisfies Record<string, CmdName>;

export type CmdAlias = keyof typeof CMD_ALIASES;

/** Resolve a canonical command name or a known alias to the canonical name. */
export function canonicalCmdName(name: string): CmdName | undefined {
  if (Object.hasOwn(CMD, name)) return name as CmdName;
  if (Object.hasOwn(CMD_ALIASES, name)) return CMD_ALIASES[name as CmdAlias];
  return undefined;
}

// ---------------------------------------------------------------------------------------------
// Reverse lookups
// ---------------------------------------------------------------------------------------------

function invert<T extends Record<string, number>>(table: T): ReadonlyMap<number, keyof T & string> {
  const m = new Map<number, keyof T & string>();
  for (const [k, v] of Object.entries(table)) {
    if (m.has(v)) throw new Error(`duplicate code ${v} for ${k} and ${String(m.get(v))}`);
    m.set(v, k as keyof T & string);
  }
  return m;
}

const CMD_BY_CODE = invert(CMD);
const RESP_BY_CODE = invert(RESP);
const PUSH_BY_CODE = invert(PUSH);
const ERR_CODE_BY_CODE = invert(ERR_CODE);

/** Command name for a first-byte code, or undefined when firmware has no such command. */
export function cmdName(code: number): CmdName | undefined {
  return CMD_BY_CODE.get(code);
}

/** Response name for a first-byte code (< 0x80), or undefined. */
export function respName(code: number): RespName | undefined {
  return RESP_BY_CODE.get(code);
}

/** Push name for a first-byte code (>= 0x80), or undefined. */
export function pushName(code: number): PushName | undefined {
  return PUSH_BY_CODE.get(code);
}

/** Error-code name for the second byte of RESP.ERR, or undefined. */
export function errCodeName(code: number): ErrCodeName | undefined {
  return ERR_CODE_BY_CODE.get(code);
}

/** Name of a radio → client frame code: a push when code >= 0x80, otherwise a response. */
export function frameName(code: number): RespName | PushName | undefined {
  return code >= PUSH_CODE_MIN ? pushName(code) : respName(code);
}

/** True when a radio → client first byte denotes a push. fw: companion_radio-MyMesh.cpp:117 */
export function isPushCode(code: number): boolean {
  return code >= PUSH_CODE_MIN;
}

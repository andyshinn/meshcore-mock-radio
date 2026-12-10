/**
 * Firmware v1.17.1 (companion FIRMWARE_VER_CODE 13) — the older profile (DESIGN §10).
 *
 * Every value was checked with `git -C …/MeshCore diff companion-v1.17.1 companion-v1.18.0` and
 * `… diff repeater-v1.17.1 repeater-v1.18.0` (docs/M3-CONTRACTS.md §6.2). Each difference cites both releases:
 * `fw:` = the fetched v1.18.0 copy (docs/firmware/), `upstream <path>:<line> @ <tag>` = the v1.17.1 source.
 *
 * Unchanged between the two releases (so not switches): DEVICE_INFO / SELF_INFO layouts (fw:
 * companion_radio-MyMesh.cpp:1056-1075 vs upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1023-1042),
 * SET_PATH_HASH_MODE range 0..2, the repeater / sensor login reply (RESP_SERVER_LOGIN_OK + FIRMWARE_VER_LEVEL at
 * byte 12), FIRMWARE_VER_LEVEL values (repeater 2, sensor 1), OFFLINE_QUEUE_SIZE 16, private-key build flags.
 *
 * Not modelled (no observable effect in the mock or out of scope): tx / direct-tx delay factors and the multi-ACK
 * delay order (delays are 0; also the boot-time constrain of both factors, absent at upstream companion-v1.17.1
 * examples/companion_radio/MyMesh.cpp:940-949 vs fw: companion_radio-MyMesh.cpp:986-987 — see `sanitisePrefs`),
 * CAD / interference prefs (no RF), `Utils::MACThenDecrypt` rejecting non-block-aligned
 * ciphertext (fw: Utils.cpp:150-151; upstream companion-v1.17.1 src/Utils.cpp:147-171 accepted it — src/crypto is
 * shared and has no profile hook), and the repeater CLI's CommonRadioPrefs refactor (fw-1.17 repeaters answer with
 * the 1.18 CLI text; docs/M3-CONTRACTS.md §9).
 */
import { type CommandType, commandCodecs } from '../codec/index.js';
import { COMPANION_LIMITS } from '../constants/companion.js';
import { FIRMWARE_VER_LEVEL } from '../constants/packet.js';
import type { CompanionFeatures, RadioProfile, RepeaterProfile, SensorProfile } from './types.js';

/** fw-1.17 companion behaviour switches (each differs from fw-1.18; see `CompanionFeatures`). */
export const FW_1_17_FEATURES: CompanionFeatures = Object.freeze({
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1095 (PLAIN | CLI_DATA) vs fw: companion_radio-MyMesh.cpp:1142
  cliCommandTxtType: false,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:256-264 (flooded CLI_DATA → PATH return) vs
  // fw: helpers-BaseChatMesh.cpp:258-261 (none)
  cliDataPathReturn: true,
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:737-748 (no final else) vs fw: companion_radio-MyMesh.cpp:761-775
  unhandledResponsePush: false,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.h:12 (8) vs fw: helpers-BaseChatMesh.h:12 (24)
  maxSearchResults: 8,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:368-376 (no empty-slot skip) vs fw: helpers-BaseChatMesh.cpp:396-401
  channelSearchSkipsEmpty: false,
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:101, :1183-1185 (MAX_CHANNEL_DATA_LENGTH 167) vs
  // fw: companion_radio-MyMesh.cpp:1230-1232 (MAX_GROUP_DATA_LENGTH 165)
  maxChannelDataLength: COMPANION_LIMITS.MAX_CHANNEL_DATA_LENGTH,
  // fw-1.19 changes: fw-1.17 behaves like fw-1.18 (see FW_1_18_FEATURES for the fw / fw-1.19 cites).
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1131 (no len guard)
  channelTxtLengthGuard: false,
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:199 (memcpy 32, no terminator)
  contactNameTerminated: false,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:220-240 (no UTF-8 check)
  txtMsgUtf8Validation: false,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:120-130, :201-210, :843-849, :861-864 (no empty-slot skip)
  skipEmptyContactSlots: false,
  // upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:347-358 (mark before the route test)
  ackReturnPathRetry: false,
  // no companion CLI in fw-1.17 (no RUN_CLI_COMMAND, no CLI_COMMAND text type): set like fw-1.18
  cliTzOffsetFloat: false,
  cliBleName: false,
  cliAdcMultiplier: false,
  cliBuzzer: false,
  cliGpsCommands: false,
  cliNumericRadioArgs: false,
  cliSignedTxPower: false,
  cliReplyMaxBytes: 160,
});

/**
 * Every command the codec knows except CMD_RUN_CLI_COMMAND (66, "v14+"): added in 1.18 (fw:
 * companion_radio-MyMesh.cpp:68, :1118-1131); absent at upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:
 * 64 (last CMD is SEND_RAW_PACKET 65), so it falls to the final `else` → ERR_CODE_UNSUPPORTED_CMD (:2010-2011).
 */
export const FW_1_17_COMMANDS: ReadonlySet<CommandType> = new Set(
  [...commandCodecs.values()].map((c) => c.type).filter((t) => t !== 'RUN_CLI_COMMAND'),
);

/** simple_repeater @ repeater-v1.17.1. */
export const FW_1_17_REPEATER: RepeaterProfile = Object.freeze({
  fwVersion: 'v1.17.1', // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.h:77-79 vs fw: simple_repeater-MyMesh.h:73-75
  buildDate: '14 Aug 2026', // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.h:73-75 vs fw: simple_repeater-MyMesh.h:69-71
  // same in both: upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:44, :142 = fw: simple_repeater-MyMesh.cpp:44, :142
  fwLevel: FIRMWARE_VER_LEVEL.REPEATER,
  role: 'repeater', // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.h:81 = fw: simple_repeater-MyMesh.h:77
  // upstream repeater-v1.17.1 src/helpers/ClientACL.h:36-37 (20; included before MyMesh.h:62-63's 32, so 20 wins) vs
  // fw: helpers-ClientACL.h:44-45 (32)
  maxClients: 20,
  maxNeighbours: 50, // build flag, unchanged
  // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:895-909 (ctor leaves loop_detect at 0 = OFF) vs
  // fw: simple_repeater-MyMesh.cpp:911 (LOOP_DETECT_MINIMAL)
  loopDetectDefault: 0,
  // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:707 (PLAIN | CLI_DATA) vs fw: simple_repeater-MyMesh.cpp:707
  cliCommandTxtType: false,
  // same in both: upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:134-144 = fw: simple_repeater-MyMesh.cpp:134-144
  loginResponse: 'server-login-ok',
  manufacturer: 'Mock Repeater',
  // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:791-793 (no hidden check) vs fw: simple_repeater-MyMesh.cpp:793
  discoverWhenHidden: true,
  // upstream companion-v1.17.1 src/helpers/RegionMap.cpp:190-205 (no code-0 wildcard; TransportKeyStore.cpp:12-16
  // reserves code 0) vs fw: helpers-RegionMap.cpp:191 → a code-0 TRANSPORT_FLOOD is not forwarded (rpt:440-443)
  transportCodeZeroWildcard: false,
  // upstream repeater-v1.17.1 src/helpers/CommonCLI.cpp:272-276 (`ver`, `board`, no `power`) → "Unknown command" (:444)
  // vs fw: helpers-CommonCLI.cpp:287-299
  powerCommand: false,
  // fw-1.19 additions: fw-1.17 behaves like fw-1.18 (FW_1_18_REPEATER; same code at repeater-v1.17.1 — no ro_password,
  // no shared_login / last_req_timestamp in src/helpers/ClientACL.h, no SUBSCRIBE in examples/simple_repeater/MyMesh.cpp,
  // no CommonGpsPrefs / advert.loc / looksLikeANumber). `scopeZeroUnscoped` has no effect here: code 0 matches no
  // region (`transportCodeZeroWildcard: false`) and upstream repeater-v1.17.1 src/helpers/RoutingPolicy.h has no scope-0 rule.
  readOnlyPassword: false,
  aclKeepsAdmins: false,
  separateReqTimestamp: false,
  subscribeRequests: false,
  statusDupsSaturate: false,
  textPayloadValidation: false,
  replyEchoGuard: false,
  cliReplyMaxBytes: 160, // upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp temp[166]
  gpsPrefsCli: false,
  advertLocCommands: false,
  sensorListPaging: false,
  numericRadioArgs: false,
  signedTxPower: false,
  scopeZeroUnscoped: false,
});

/** simple_sensor @ repeater-v1.17.1. */
export const FW_1_17_SENSOR: SensorProfile = Object.freeze({
  fwVersion: 'v1.17.1', // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.h:40-42 vs fw: simple_sensor-SensorMesh.h:40-42
  buildDate: '14 Aug 2026', // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.h:36-38 vs fw: simple_sensor-SensorMesh.h:36-38
  // same in both: upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:49 = fw: simple_sensor-SensorMesh.cpp:51
  fwLevel: FIRMWARE_VER_LEVEL.SENSOR,
  role: 'sensor', // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.h:44 = fw: simple_sensor-SensorMesh.h:44
  maxClients: 20, // upstream repeater-v1.17.1 src/helpers/ClientACL.h:36-37 vs fw: helpers-ClientACL.h:44-45
  manufacturer: 'Mock Sensor',
  maxSearchResults: 8, // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.h:46 vs fw: simple_sensor-SensorMesh.h:46
  // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:579 (CLI_DATA only) vs fw: simple_sensor-SensorMesh.cpp:663
  cliCommandTxtType: false,
  // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:174-237 (no SUBSCRIBE / UNSUBSCRIBE) vs
  // fw: simple_sensor-SensorMesh.cpp:213-252
  subscribeRequests: false,
  // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:176-187 (no MCU temperature) vs
  // fw: simple_sensor-SensorMesh.cpp:155-158
  mcuTemperatureTelemetry: false,
  // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:475, :478, :544, :551, :574, :604, :827 (plain sendFlood)
  // vs fw: simple_sensor-SensorMesh.cpp:555-563, :625-636, :658, :688 (sendFloodReply, :920-939)
  scopedFloodReplies: false,
  // ---- fw-1.19 switches: 1.17 behaves like 1.18 (see `SensorProfile`) ----
  // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:333-361 (admin password only)
  sharedPasswordLogins: false,
  aclKeepsAdmins: false, // upstream repeater-v1.17.1 src/helpers/ClientACL.cpp:99, :112 (last slot overwritten)
  telemetryPermsByRole: false, // allow all, as fw: simple_sensor-SensorMesh.cpp:149-154
  gpsMovementDeltas: false, // no subscriptions at all (subscribeRequests false)
  textPayloadValidation: false,
  replyEchoGuard: false,
  cliReplyMaxBytes: 160, // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:586 temp[166]
  strictIoCommand: false, // upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:430 memcmp(command, "io ", 2)
});

/**
 * Companion firmware v1.17.1: FIRMWARE_VER_CODE 13, "v1.17.1", "14 Aug 2026" (upstream companion-v1.17.1
 * examples/companion_radio/MyMesh.h:8, :11, :15 vs fw: companion_radio-MyMesh.h:7, :10, :14). Build-flag limits as
 * fw-1.18 (same build envs).
 */
export const FW_1_17_PROFILE: RadioProfile = Object.freeze({
  id: 'fw-1.17',
  fwVerCode: 13,
  fwVersion: 'v1.17.1',
  buildDate: '14 Aug 2026',
  manufacturer: 'Mock Radio',
  maxContacts: COMPANION_LIMITS.MAX_CONTACTS_TYPICAL_BUILD,
  maxGroupChannels: COMPANION_LIMITS.MAX_GROUP_CHANNELS,
  offlineQueueSize: COMPANION_LIMITS.OFFLINE_QUEUE_SIZE, // upstream companion-v1.17.1 examples/companion_radio/MyMesh.h:62-63
  maxTxPowerDbm: COMPANION_LIMITS.TX_POWER_MAX_DBM,
  commands: FW_1_17_COMMANDS,
  privateKeyExport: true, // upstream platformio.ini:33-34 @ companion-v1.17.1 (same as 1.18)
  privateKeyImport: true,
  // upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1459-1466 = fw: companion_radio-MyMesh.cpp:1504-1510
  pathHashModes: Object.freeze([0, 1, 2]),
  features: FW_1_17_FEATURES,
  repeater: FW_1_17_REPEATER,
  sensor: FW_1_17_SENSOR,
});

/**
 * Firmware v1.18.0 (companion FIRMWARE_VER_CODE 14) — the previous release; the default profile is fw-1.19.
 *
 * Authority: the v1.18.0 sources (fetched into docs/firmware/, tag companion-v1.18.0 = repeater-v1.18.0). Every value
 * that differs in fw-1.17 is listed in src/profiles/fw-1.17.ts with both cites; every value that differs in fw-1.19 is a
 * switch set here to the 1.18 behaviour, citing both releases (`fw-1.19:` = docs/firmware/v1.19.0/).
 */
import { type CommandType, commandCodecs } from '../codec/index.js';
import { COMPANION_DEFAULTS, COMPANION_LIMITS } from '../constants/companion.js';
import { FIRMWARE_VER_LEVEL } from '../constants/packet.js';
import type { CompanionFeatures, RadioProfile, RepeaterProfile, SensorProfile } from './types.js';

/** fw-1.18 companion behaviour switches (see `CompanionFeatures` for the cites). */
export const FW_1_18_FEATURES: CompanionFeatures = Object.freeze({
  cliCommandTxtType: true, // fw: companion_radio-MyMesh.cpp:1142, helpers-BaseChatMesh.cpp:262-289
  cliDataPathReturn: false, // fw: helpers-BaseChatMesh.cpp:258-261 (CLI_DATA: no PATH return)
  unhandledResponsePush: true, // fw: companion_radio-MyMesh.cpp:761-775
  maxSearchResults: 24, // fw: helpers-BaseChatMesh.h:12
  channelSearchSkipsEmpty: true, // fw: helpers-BaseChatMesh.cpp:396-401
  maxChannelDataLength: COMPANION_LIMITS.MAX_GROUP_DATA_LENGTH, // fw: companion_radio-MyMesh.cpp:1230-1232 (165)
  // fw: companion_radio-MyMesh.cpp:1178 (no len guard) vs fw-1.19: companion_radio-MyMesh.cpp:1167 (len >= 7)
  channelTxtLengthGuard: false,
  // fw: companion_radio-MyMesh.cpp:204 (32 bytes kept) vs fw-1.19: companion_radio-MyMesh.cpp:205 (name[31] = 0)
  contactNameTerminated: false,
  // fw: helpers-BaseChatMesh.cpp:236-239 (no check) vs fw-1.19: helpers-BaseChatMesh.cpp:246-249
  txtMsgUtf8Validation: false,
  // fw: helpers-BaseChatMesh.cpp:129-131, :203-211, :874-880, :892-895 vs fw-1.19: helpers-BaseChatMesh.cpp:132, :212, :895, :913
  skipEmptyContactSlots: false,
  // fw: helpers-BaseChatMesh.cpp:376-381 (mark before the route test: branch dead) vs fw-1.19: helpers-BaseChatMesh.cpp:388-393
  ackReturnPathRetry: false,
  // fw: companion_radio-MyMesh.cpp:2194-2208 (int8_t, "%d") vs fw-1.19: companion_radio-MyMesh.cpp:2258-2273 (float)
  cliTzOffsetFloat: false,
  // fw: companion_radio-MyMesh.cpp:2079-2211 (no ble.name / adc.multiplier / gps) vs fw-1.19: companion_radio-MyMesh.cpp:2144-2167
  cliBleName: false,
  cliAdcMultiplier: false, // vs fw-1.19: companion_radio-MyMesh.cpp:2231-2256
  cliBuzzer: false, // vs fw-1.19: companion_radio-MyMesh.cpp:2121-2136
  cliGpsCommands: false, // vs fw-1.19: companion_radio-MyMesh.cpp:2085-2088
  // upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:72, :90 (no looksLikeANumber) vs fw-1.19: helpers-CommonRadioPrefs.cpp:88, :106
  cliNumericRadioArgs: false,
  // fw: companion_radio-NodePrefs.h:105 (uint8_t getTxPower) vs fw-1.19: helpers-CompanionNodePrefs.h:145 (int8_t)
  cliSignedTxPower: false,
  cliReplyMaxBytes: 160, // fw: helpers-BaseChatMesh.cpp:263 temp[166] vs fw-1.19: helpers-BaseChatMesh.cpp:274 temp[169]
});

/**
 * Every command the codec knows: fw-1.18 has them all, up to CMD_RUN_CLI_COMMAND (66, fw: companion_radio-MyMesh.cpp:68).
 * `FW_1_18_PROFILE.commands` stays undefined (same meaning); this set is the base for `withoutCommands`.
 */
export const FW_1_18_COMMANDS: ReadonlySet<CommandType> = new Set([...commandCodecs.values()].map((c) => c.type));

/** simple_repeater @ repeater-v1.18.0. */
export const FW_1_18_REPEATER: RepeaterProfile = Object.freeze({
  fwVersion: 'v1.18.0', // fw: simple_repeater-MyMesh.h:73-75
  buildDate: '15 Oct 2026', // fw: simple_repeater-MyMesh.h:69-71
  fwLevel: FIRMWARE_VER_LEVEL.REPEATER, // fw: simple_repeater-MyMesh.cpp:44 (= 2), login reply byte 12 at :142
  role: 'repeater', // fw: simple_repeater-MyMesh.h:77
  maxClients: 32, // fw: helpers-ClientACL.h:44-46
  maxNeighbours: 50, // upstream variants/*/platformio.ini -D MAX_NEIGHBOURS=50 @ repeater-v1.18.0
  loopDetectDefault: 1, // fw: simple_repeater-MyMesh.cpp:911 LOOP_DETECT_MINIMAL
  cliCommandTxtType: true, // fw: simple_repeater-MyMesh.cpp:707
  loginResponse: 'server-login-ok', // fw: simple_repeater-MyMesh.cpp:134-144
  manufacturer: 'Mock Repeater',
  discoverWhenHidden: false, // fw: simple_repeater-MyMesh.cpp:793 `!isHiddenNode()`, MyMesh.h:190-192
  transportCodeZeroWildcard: true, // fw: helpers-RegionMap.cpp:191
  powerCommand: true, // fw: helpers-CommonCLI.cpp:287-299
  // ---- fw-1.19 switches set to the 1.18 behaviour (see `RepeaterProfile` for both cites) ----
  readOnlyPassword: false, // fw: simple_repeater-MyMesh.cpp:101-124 vs fw-1.19: simple_repeater-MyMesh.cpp:117-149
  aclKeepsAdmins: false, // fw: helpers-ClientACL.cpp:99, :112 vs fw-1.19: helpers-ClientACL.cpp:118-119
  separateReqTimestamp: false, // fw: simple_repeater-MyMesh.cpp:676, :680 vs fw-1.19: simple_repeater-MyMesh.cpp:804, :808
  subscribeRequests: false, // fw: simple_repeater-MyMesh.cpp:376 vs fw-1.19: simple_repeater-MyMesh.cpp:461-503
  statusDupsSaturate: false, // fw: simple_repeater-MyMesh.cpp:232-233 vs fw-1.19: simple_repeater-MyMesh.cpp:313-314
  textPayloadValidation: false, // fw: simple_repeater-MyMesh.cpp:707-709 vs fw-1.19: simple_repeater-MyMesh.cpp:837-839
  replyEchoGuard: false, // fw: simple_repeater-MyMesh.cpp:707-709 vs fw-1.19: simple_repeater-MyMesh.cpp:840-841
  cliReplyMaxBytes: 160, // fw: simple_repeater-MyMesh.cpp:733 temp[166] vs fw-1.19: simple_repeater-MyMesh.cpp:867 temp[169]
  gpsPrefsCli: false, // fw: helpers-CommonCLI.cpp:346-437 (ENV_INCLUDE_GPS) vs fw-1.19: helpers-CommonCLI.cpp:360-361
  advertLocCommands: false, // fw: helpers-CommonCLI.cpp:695-698, :832-834 vs fw-1.19: helpers-CommonCLI.cpp:476-491, :706-719
  sensorListPaging: false, // fw: helpers-CommonCLI.cpp:319-343 vs fw-1.19: helpers-CommonCLI.cpp:327-359
  // upstream src/helpers/CommonRadioPrefs.cpp:72, :90 @ repeater-v1.18.0 vs fw-1.19: helpers-CommonRadioPrefs.cpp:88, :106
  numericRadioArgs: false,
  signedTxPower: false, // fw: helpers-CommonCLI.h:118-119 (uint8_t) vs fw-1.19: helpers-CommonRadioPrefs.h:33-34 (int8_t)
  // fw: helpers-RegionMap.cpp:191, upstream src/helpers/RoutingPolicy.h:15-22 @ repeater-v1.18.0 vs
  // fw-1.19: helpers-RegionMap.cpp:191, helpers-RoutingPolicy.h:20
  scopeZeroUnscoped: false,
});

/** simple_sensor @ repeater-v1.18.0 (same tag family). */
export const FW_1_18_SENSOR: SensorProfile = Object.freeze({
  fwVersion: 'v1.18.0', // fw: simple_sensor-SensorMesh.h:40-42
  buildDate: '15 Oct 2026', // fw: simple_sensor-SensorMesh.h:36-38
  fwLevel: FIRMWARE_VER_LEVEL.SENSOR, // fw: simple_sensor-SensorMesh.cpp:51 (= 1), login reply byte 12 at :411
  role: 'sensor', // fw: simple_sensor-SensorMesh.h:44
  maxClients: 32, // fw: helpers-ClientACL.h:44-46
  manufacturer: 'Mock Sensor',
  maxSearchResults: 24, // fw: simple_sensor-SensorMesh.h:46
  cliCommandTxtType: true, // fw: simple_sensor-SensorMesh.cpp:663
  subscribeRequests: true, // fw: simple_sensor-SensorMesh.cpp:213-252
  mcuTemperatureTelemetry: true, // fw: simple_sensor-SensorMesh.cpp:155-158
  scopedFloodReplies: true, // fw: simple_sensor-SensorMesh.cpp:920-939 sendFloodReply
  // ---- fw-1.19 switches set to the 1.18 behaviour (see `SensorProfile` for both cites) ----
  sharedPasswordLogins: false, // fw: simple_sensor-SensorMesh.cpp:377-397 vs fw-1.19: simple_sensor-SensorMesh.cpp:446-482
  aclKeepsAdmins: false, // fw: helpers-ClientACL.cpp:99, :112 vs fw-1.19: helpers-ClientACL.cpp:118-119
  telemetryPermsByRole: false, // fw: simple_sensor-SensorMesh.cpp:149-154 vs fw-1.19: simple_sensor-SensorMesh.cpp:216-221
  gpsMovementDeltas: false, // fw: simple_sensor-SensorMesh.cpp:110-131 vs fw-1.19: simple_sensor-SensorMesh.cpp:152-194
  textPayloadValidation: false, // fw: simple_sensor-SensorMesh.cpp:647 vs fw-1.19: simple_sensor-SensorMesh.cpp:736-738
  replyEchoGuard: false, // fw: simple_sensor-SensorMesh.cpp:647 vs fw-1.19: simple_sensor-SensorMesh.cpp:739-740
  cliReplyMaxBytes: 160, // fw: simple_sensor-SensorMesh.cpp:670 temp[166] vs fw-1.19: simple_sensor-SensorMesh.cpp:765 temp[169]
  strictIoCommand: false, // fw: simple_sensor-SensorMesh.cpp:499-517 vs fw-1.19: simple_sensor-SensorMesh.cpp:583-603
});

/**
 * Companion firmware v1.18.0 (FIRMWARE_VER_CODE 14). Build-flag limits use the typical companion build
 * values (MAX_CONTACTS 350, MAX_GROUP_CHANNELS 40) since the source has no default for the latter; the offline
 * queue uses the source default 16 (fw: companion_radio-MyMesh.h:61-63).
 */
export const FW_1_18_PROFILE: RadioProfile = Object.freeze({
  id: 'fw-1.18',
  fwVerCode: COMPANION_DEFAULTS.FIRMWARE_VER_CODE, // fw: companion_radio-MyMesh.h:7 (14)
  fwVersion: 'v1.18.0', // fw: companion_radio-MyMesh.h:14
  buildDate: '15 Oct 2026', // fw: companion_radio-MyMesh.h:10
  manufacturer: 'Mock Radio',
  maxContacts: COMPANION_LIMITS.MAX_CONTACTS_TYPICAL_BUILD,
  maxGroupChannels: COMPANION_LIMITS.MAX_GROUP_CHANNELS,
  offlineQueueSize: COMPANION_LIMITS.OFFLINE_QUEUE_SIZE,
  maxTxPowerDbm: COMPANION_LIMITS.TX_POWER_MAX_DBM,
  // commands: undefined = every command the codec knows (incl. RUN_CLI_COMMAND, fw: companion_radio-MyMesh.cpp:68)
  // -D ENABLE_PRIVATE_KEY_IMPORT=1 / EXPORT=1 in the shared build env (upstream platformio.ini:33-34 @ companion-v1.18.0)
  privateKeyExport: true,
  privateKeyImport: true,
  pathHashModes: Object.freeze([0, 1, 2]), // fw: companion_radio-MyMesh.cpp:1504-1510 (mode >= 3 → ILLEGAL_ARG)
  features: FW_1_18_FEATURES,
  repeater: FW_1_18_REPEATER,
  sensor: FW_1_18_SENSOR,
});

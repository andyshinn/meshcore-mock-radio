/**
 * Firmware v1.19.0 (companion FIRMWARE_VER_CODE 14, unchanged from 1.18) — the default profile (docs/IMPLEMENTATION.md).
 *
 * Authority: the vendored v1.19.0 sources (docs/firmware/v1.19.0/, tag companion-v1.19.0 = repeater-v1.19.0 =
 * room-server-v1.19.0), cited as `fw-1.19: <file>:<line>`. Every value that differs in fw-1.18 is listed in
 * src/profiles/fw-1.18.ts with both cites (`fw:` = the vendored v1.18.0 copy in docs/firmware/).
 *
 * 1.19 adds no companion command, response or push code and changes no frame layout
 * (`git diff companion-v1.18.0 companion-v1.19.0 -- examples/companion_radio/MyMesh.cpp`); the differences are
 * behaviour switches, the CLI command tables and the version strings.
 */
import { type CommandType, commandCodecs } from '../codec/index.js';
import { COMPANION_DEFAULTS, COMPANION_LIMITS } from '../constants/companion.js';
import { FIRMWARE_VER_LEVEL } from '../constants/packet.js';
import type { CompanionFeatures, RadioProfile, RepeaterProfile, SensorProfile } from './types.js';

/** fw-1.19 companion behaviour switches (see `CompanionFeatures` for the cites). */
export const FW_1_19_FEATURES: CompanionFeatures = Object.freeze({
  cliCommandTxtType: true, // unchanged from fw-1.18
  cliDataPathReturn: false, // unchanged from fw-1.18
  unhandledResponsePush: true, // unchanged from fw-1.18
  maxSearchResults: 24, // unchanged from fw-1.18
  channelSearchSkipsEmpty: true, // unchanged from fw-1.18
  maxChannelDataLength: COMPANION_LIMITS.MAX_GROUP_DATA_LENGTH, // unchanged from fw-1.18 (165)
  channelTxtLengthGuard: true, // fw-1.19: companion_radio-MyMesh.cpp:1167 (len >= 7)
  contactNameTerminated: true, // fw-1.19: companion_radio-MyMesh.cpp:205 (name[31] = 0)
  txtMsgUtf8Validation: true, // fw-1.19: helpers-BaseChatMesh.cpp:246-249, helpers-UTF8Helpers.h:56-100
  skipEmptyContactSlots: true, // fw-1.19: helpers-BaseChatMesh.cpp:132, :212, :895, :913
  ackReturnPathRetry: true, // fw-1.19: helpers-BaseChatMesh.cpp:388-393 (mark after the route test)
  cliTzOffsetFloat: true, // fw-1.19: companion_radio-MyMesh.cpp:2258-2273
  cliBleName: true, // fw-1.19: companion_radio-MyMesh.cpp:2144-2167
  cliAdcMultiplier: true, // fw-1.19: companion_radio-MyMesh.cpp:2231-2256
  cliGpsCommands: true, // fw-1.19: companion_radio-MyMesh.cpp:2085-2088, helpers-CommonGpsPrefs.cpp:81-319
  cliNumericRadioArgs: true, // fw-1.19: helpers-CommonRadioPrefs.cpp:88, :106
  cliSignedTxPower: true, // fw-1.19: helpers-CommonRadioPrefs.cpp:153-155, helpers-CompanionNodePrefs.h:145
});

/*
 * Companion changes in 1.19 that are not modelled (no observable effect through the mock):
 * - `begin()` clamps `adc_multiplier` to 0..10 and resets it to 0 when the board refuses it
 *   (fw-1.19: companion_radio-MyMesh.cpp:983-984): prefs are never loaded from flash in the mock and the mock board
 *   refuses every multiplier, so it is always 0.
 * - `sendGroupMessage` refuses a negative `text_len` (fw-1.19: helpers-BaseChatMesh.cpp:531-534): its only caller,
 *   SEND_CHANNEL_TXT_MSG, now guards `len >= 7` (`channelTxtLengthGuard`).
 * - `_serial` null checks in `onContactOverwrite` / `onContactsFull` (fw-1.19: companion_radio-MyMesh.cpp:345, :353):
 *   the mock always has its serial interface.
 * - The CLI_COMMAND reply buffer grew 166 → 169 bytes (fw-1.19: helpers-BaseChatMesh.cpp:272-274): the 1.18 buffer
 *   already held every reply the companion CLI can produce (the longest are well under 160 bytes), so the mock's
 *   160-byte cap is never reached.
 * - `get/set buzzer` (PIN_BUZZER, fw-1.19: companion_radio-MyMesh.cpp:2121-2136) and `get/set ui.*` (DISPLAY_CLASS,
 *   fw-1.19: :2274-2387): build-flag gated like the ENABLE_WIFI_INTERFACE commands; the mock models a build without
 *   a buzzer or display, so they answer "Unknown command" as on such a build.
 * - `gps guard` / `gps fence` / `gps ref` (GPS_GUARD build flag, fw-1.19: helpers-CommonGpsPrefs.cpp:261-307).
 * - The BLE advertising name (`ble.name`, fw-1.19: companion_radio-main.cpp:213-219) and the ESP mDNS service
 *   (fw-1.19: companion_radio-main.cpp:279-307): no BLE or Wi-Fi transport in the mock; `ble.name` is CLI state only.
 * - MeshEventListener / UI task / e-ink refresh loop refactors, CC310 verify mutex workaround (fw-1.19: Identity.cpp:38-42),
 *   `getRecentlyHeard` / `advert()` removal (dead code in the companion).
 */

/** Every command the codec knows: fw-1.19 has the same command set as fw-1.18 (last is CMD_RUN_CLI_COMMAND, 66). */
export const FW_1_19_COMMANDS: ReadonlySet<CommandType> = new Set([...commandCodecs.values()].map((c) => c.type));

/**
 * simple_repeater @ repeater-v1.19.0.
 *
 * Not modelled (no observable effect on the mock, or no model to hang it on):
 * - GPS_GUARD builds (`gps guard` / `gps fence` / `gps ref`, `onClockSetManually`, `applyGuardReference`) — the
 *   default repeater build has no GPS_GUARD; those commands fall through to "Unknown command".
 * - A LocationProvider: `gps …` answers as a board without one; `applyGpsPrefs` and the gps prefs serialization
 *   (period, firstfix, fence, guard) have nothing to drive. `gps setloc` stays not implemented (SensorManager location).
 * - `LPPData::readGPS` and firmware's uint32 overflow in `getFloat` for LPP fields over 4 bytes (GPS min deltas):
 *   decoded in double precision instead.
 * - UITask / display changes and the FIRMWARE_ROLE removal (the role string is unchanged).
 * - The 60 s sensor read runs only while a subscription is active (no effect without a subscriber).
 * - simple_room_server (`room.post`, its echo guard and text checks): there is no room server node.
 */
export const FW_1_19_REPEATER: RepeaterProfile = Object.freeze({
  fwVersion: 'v1.19.0', // fw-1.19: simple_repeater-MyMesh.h:74-76
  buildDate: '3 Dec 2026', // fw-1.19: simple_repeater-MyMesh.h:70-72
  fwLevel: FIRMWARE_VER_LEVEL.REPEATER, // unchanged (= 2)
  role: 'repeater', // fw-1.19: simple_repeater-MyMesh.h:195 (`getRole()` literal; FIRMWARE_ROLE is gone)
  maxClients: 32,
  maxNeighbours: 50,
  loopDetectDefault: 1,
  cliCommandTxtType: true,
  loginResponse: 'server-login-ok',
  manufacturer: 'Mock Repeater',
  discoverWhenHidden: false,
  transportCodeZeroWildcard: true,
  powerCommand: true,
  readOnlyPassword: true, // fw-1.19: simple_repeater-MyMesh.cpp:117-149, helpers-ClientACL.cpp:97-124
  aclKeepsAdmins: true, // fw-1.19: helpers-ClientACL.cpp:118-119
  separateReqTimestamp: true, // fw-1.19: simple_repeater-MyMesh.cpp:804, :808
  subscribeRequests: true, // fw-1.19: simple_repeater-MyMesh.cpp:461-503, :1458-1499
  statusDupsSaturate: true, // fw-1.19: simple_repeater-MyMesh.cpp:313-314
  textPayloadValidation: true, // fw-1.19: simple_repeater-MyMesh.cpp:837-839
  replyEchoGuard: true, // fw-1.19: simple_repeater-MyMesh.cpp:840-841, :884
  cliReplyMaxBytes: 163, // fw-1.19: simple_repeater-MyMesh.cpp:866-867 temp[169]
  gpsPrefsCli: true, // fw-1.19: helpers-CommonCLI.cpp:360-361
  advertLocCommands: true, // fw-1.19: helpers-CommonCLI.cpp:476-491, :706-719
  sensorListPaging: true, // fw-1.19: helpers-CommonCLI.cpp:327-359
  numericRadioArgs: true, // fw-1.19: helpers-CommonRadioPrefs.cpp:88, :106
  signedTxPower: true, // fw-1.19: helpers-CommonRadioPrefs.cpp:153-155
  scopeZeroUnscoped: true, // fw-1.19: helpers-RegionMap.cpp:191, helpers-RoutingPolicy.h:20
});

/**
 * simple_sensor @ repeater-v1.19.0 (same tag family).
 *
 * Not modelled for the sensor (no observable effect in the mock, or the sensor CLI is not modelled): the UITask move
 * to a shared helper and the `getRole()` / FIRMWARE_ROLE tidy-up (fw-1.19: simple_sensor-SensorMesh.h:58, main.cpp —
 * UI only, the role string is unchanged); `applyGpsPrefs` / `gps_interval` (fw-1.19: simple_sensor-SensorMesh.h:175-182,
 * GPS hardware); `ClientACL::save` skipping shared logins (fw-1.19: helpers-ClientACL.cpp:64 — the sensor has no
 * reboot / persistence model); the CommonCLI changes (`ro.password`, `guest.password` checks, `gps …`, `advert.loc`,
 * fw-1.19: helpers-CommonCLI.cpp) — the sensor's CommonCLI is not modelled (lines go to `cliHandler`, else "mock: not
 * implemented"); set the passwords with the `guestPassword` / `roPassword` options or fields instead; `_err_flags` is
 * kept (`SensorNode.errFlags`) but the `stats-core` CLI that reports it (fw-1.19: :1070) is not modelled.
 */
export const FW_1_19_SENSOR: SensorProfile = Object.freeze({
  fwVersion: 'v1.19.0', // fw-1.19: simple_sensor-SensorMesh.h:41-43
  buildDate: '3 Dec 2026', // fw-1.19: simple_sensor-SensorMesh.h:37-39
  fwLevel: FIRMWARE_VER_LEVEL.SENSOR, // unchanged (= 1)
  role: 'sensor',
  maxClients: 32,
  manufacturer: 'Mock Sensor',
  maxSearchResults: 24,
  cliCommandTxtType: true,
  subscribeRequests: true,
  mcuTemperatureTelemetry: true,
  scopedFloodReplies: true,
  sharedPasswordLogins: true, // fw-1.19: simple_sensor-SensorMesh.cpp:446-482
  aclKeepsAdmins: true, // fw-1.19: helpers-ClientACL.cpp:118-119, simple_sensor-SensorMesh.cpp:462
  telemetryPermsByRole: true, // fw-1.19: simple_sensor-SensorMesh.cpp:216-221
  gpsMovementDeltas: true, // fw-1.19: simple_sensor-SensorMesh.cpp:152-167, :188-194 (#3936)
  textPayloadValidation: true, // fw-1.19: simple_sensor-SensorMesh.cpp:736-738
  replyEchoGuard: true, // fw-1.19: simple_sensor-SensorMesh.cpp:739-740, :779
  cliReplyMaxBytes: 163, // fw-1.19: simple_sensor-SensorMesh.cpp:764-765 temp[169]
  strictIoCommand: true, // fw-1.19: simple_sensor-SensorMesh.cpp:583-603 (#3974)
});

/** Companion firmware v1.19.0 (FIRMWARE_VER_CODE 14). Build-flag limits as in fw-1.18. */
export const FW_1_19_PROFILE: RadioProfile = Object.freeze({
  id: 'fw-1.19',
  fwVerCode: COMPANION_DEFAULTS.FIRMWARE_VER_CODE, // fw-1.19: companion_radio-MyMesh.h:7 (14)
  fwVersion: COMPANION_DEFAULTS.FIRMWARE_VERSION, // fw-1.19: companion_radio-MyMesh.h:14
  buildDate: COMPANION_DEFAULTS.FIRMWARE_BUILD_DATE, // fw-1.19: companion_radio-MyMesh.h:10
  manufacturer: 'Mock Radio',
  maxContacts: COMPANION_LIMITS.MAX_CONTACTS_TYPICAL_BUILD,
  maxGroupChannels: COMPANION_LIMITS.MAX_GROUP_CHANNELS,
  offlineQueueSize: COMPANION_LIMITS.OFFLINE_QUEUE_SIZE,
  maxTxPowerDbm: COMPANION_LIMITS.TX_POWER_MAX_DBM,
  privateKeyExport: true,
  privateKeyImport: true,
  pathHashModes: Object.freeze([0, 1, 2]),
  features: FW_1_19_FEATURES,
  repeater: FW_1_19_REPEATER,
  sensor: FW_1_19_SENSOR,
});

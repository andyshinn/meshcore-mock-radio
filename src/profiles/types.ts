/**
 * Firmware profile contracts (DESIGN §10, docs/M3-CONTRACTS.md §6).
 *
 * A profile is plain data: what one firmware release looks like to a client (companion section) and what the
 * remote node models of that release report (repeater / sensor sections). The world has one profile
 * (`createWorld({ profile })`); node options may override the per-node fields.
 *
 * Type-only module: no runtime code. Architect-owned; additive changes only.
 */
import type { CommandType } from '../codec/index.js';

// ---------------------------------------------------------------------------------------------
// Companion behaviour switches that differ between releases (docs/M3-CONTRACTS.md §6.3)
// ---------------------------------------------------------------------------------------------

/**
 * Companion-firmware behaviour that changed between releases. Every field defaults to the fw-1.19 behaviour
 * (see `companionFeatures`), so a hand-written profile only lists what differs.
 */
export interface CompanionFeatures {
  /**
   * TXT_TYPE_CLI_COMMAND (3) is a known text type: SEND_TXT_MSG accepts it and an inbound CLI_COMMAND DM goes to
   * `onCLICommandRecv` (fw: companion_radio-MyMesh.cpp:1132-1177, :538-548; helpers-BaseChatMesh.cpp:262-289).
   * fw-1.17: false (SEND_TXT_MSG → ERR UNSUPPORTED_CMD; inbound type 3 is ignored as unsupported).
   */
  readonly cliCommandTxtType: boolean;
  /**
   * fw-1.17 only: an inbound CLI_DATA DM that arrived by flood is answered with a reciprocal PATH return (no extra)
   * (upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:256-264). fw-1.18: false.
   */
  readonly cliDataPathReturn: boolean;
  /**
   * An unmatched RESPONSE is pushed as BINARY_RESPONSE with the whole data incl. tag
   * (fw: companion_radio-MyMesh.cpp:761-775). fw-1.17: false (silently dropped; upstream companion-v1.17.1
   * examples/companion_radio/MyMesh.cpp:737-748 has no final else).
   */
  readonly unhandledResponsePush: boolean;
  /**
   * MAX_SEARCH_RESULTS for `searchPeersByHash` (fw: helpers-BaseChatMesh.h:12 = 24; upstream companion-v1.17.1
   * src/helpers/BaseChatMesh.h:12 = 8).
   */
  readonly maxSearchResults: number;
  /**
   * `searchChannelsByHash` skips unnamed (empty) slots (fw: helpers-BaseChatMesh.cpp:396-401). fw-1.17: false —
   * an empty slot's zero secret matches null-key group traffic.
   */
  readonly channelSearchSkipsEmpty: boolean;
  /**
   * CMD_SEND_CHANNEL_DATA payload pre-check: a payload longer than this → ERR ILLEGAL_ARG. fw-1.18 checks
   * MAX_GROUP_DATA_LENGTH (165; fw: companion_radio-MyMesh.cpp:1230-1232, MeshCore.h:21). fw-1.17 checked
   * MAX_CHANNEL_DATA_LENGTH (MAX_FRAME_SIZE − 9 = 167; upstream companion-v1.17.1
   * examples/companion_radio/MyMesh.cpp:101, :1183-1185), so a 166–167-byte payload passed the check, was refused by
   * `sendGroupData` (> MAX_GROUP_DATA_LENGTH; upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:513-516) and
   * answered ERR TABLE_FULL (upstream companion-v1.17.1 MyMesh.cpp:1188-1189). Read by the SEND_CHANNEL_DATA handler
   * (radio-remote); payloads ≤ this value that the group builder still refuses answer TABLE_FULL.
   */
  readonly maxChannelDataLength: number;

  // ---- fw-1.19 changes (fw-1.18 and fw-1.17 set the old behaviour explicitly) ----------------------------

  /**
   * CMD_SEND_CHANNEL_TXT_MSG needs `len >= 7` (code, txt_type, channel_idx, timestamp; the text may be empty): a
   * shorter frame falls through the else-if chain to ERR UNSUPPORTED_CMD (fw-1.19: companion_radio-MyMesh.cpp:1167,
   * :2052-2054). fw-1.18: false — no guard (fw: companion_radio-MyMesh.cpp:1178): the header is read past `len`
   * (stale bytes, zero-filled by the mock) and the text length `len - 7` goes negative (firmware memcpy's it as a
   * size_t; the mock sends an empty text). Same at upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:1131.
   */
  readonly channelTxtLengthGuard: boolean;
  /**
   * ADD_UPDATE_CONTACT forces `contact.name[31] = 0`, so a 32-byte un-terminated name is stored as its first 31 bytes
   * (fw-1.19: companion_radio-MyMesh.cpp:204-205). fw-1.18: false — the 32 bytes are memcpy'd as sent
   * (fw: companion_radio-MyMesh.cpp:204; upstream companion-v1.17.1 examples/companion_radio/MyMesh.cpp:199). The CONTACT
   * record is unaffected either way (`strzcpy(…, 32)` writes at most 31 bytes, fw: :181); the stored name differs.
   */
  readonly contactNameTerminated: boolean;
  /**
   * An inbound TXT_MSG whose text (from byte 5, or 9 for SIGNED_PLAIN) fails `isValidUtf8TextAndPadding` is dropped:
   * no push, no ACK, no CLI handling, `lastmod` untouched (fw-1.19: helpers-BaseChatMesh.cpp:246-249,
   * helpers-UTF8Helpers.h:56-100). fw-1.18: false — every text is accepted (fw: helpers-BaseChatMesh.cpp:236-239;
   * upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:220-240).
   */
  readonly txtMsgUtf8Validation: boolean;
  /**
   * Contact slots with an all-zero pub_key (`ContactInfo::isEmptySlot`, fw-1.19: helpers-ContactInfo.h:34-39) — the 8
   * free reserved anon slots — are skipped by `lookupContactByPubKey`, `searchPeersByHash`, `onAdvertRecv` and
   * `removeContact` (fw-1.19: helpers-BaseChatMesh.cpp:132, :212, :895, :913). fw-1.18: false — they match like any
   * other entry: an all-zero key / prefix finds a reserved slot (GET_CONTACT_BY_KEY, REMOVE_CONTACT, SEND_TXT_MSG …)
   * and src hash 0x00 tries them first (fw: helpers-BaseChatMesh.cpp:129-131, :203-211, :874-880, :892-895; same at
   * upstream companion-v1.17.1 src/helpers/BaseChatMesh.cpp:120-130, :201-210, :843-849, :861-864).
   */
  readonly skipEmptyContactSlots: boolean;
  /**
   * A flooded ACK that matches one of ours, from a contact with a known out-path, triggers `handleReturnPathRetry`
   * (a reciprocal PATH sent direct after 3 s): `markDoNotRetransmit()` now runs after the `isRouteFlood()` test
   * (fw-1.19: helpers-BaseChatMesh.cpp:383-395). fw-1.18: false — the mark overwrites the header first, so the route
   * test always fails and no retry is sent (fw: helpers-BaseChatMesh.cpp:372-383, Packet.h:89; same at upstream
   * companion-v1.17.1 src/helpers/BaseChatMesh.cpp:347-358).
   */
  readonly ackReturnPathRetry: boolean;
  /**
   * Companion CLI `tz.offset` is a float: `set tz.offset` keeps fractions and `get tz.offset` prints "%.2f" for odd
   * quarter hours, else "%.1f" (fw-1.19: companion_radio-MyMesh.cpp:2258-2273, helpers-CompanionNodePrefs.h:56).
   * fw-1.18: false — `int8_t`: the value is truncated toward zero and printed with "%d"
   * (fw: companion_radio-MyMesh.cpp:2194-2208). fw-1.17 has no companion CLI (`cliCommandTxtType` false, no
   * RUN_CLI_COMMAND), so it is set like fw-1.18.
   */
  readonly cliTzOffsetFloat: boolean;
  /**
   * Companion CLI `get ble.name`, `set ble.name [<name>]` (fw-1.19: companion_radio-MyMesh.cpp:2144-2167). fw-1.18:
   * false — "Unknown command" (fw: companion_radio-MyMesh.cpp:2079-2211 has no such branch).
   */
  readonly cliBleName: boolean;
  /**
   * Companion CLI `get adc.multiplier`, `set adc.multiplier <v>` (fw-1.19: companion_radio-MyMesh.cpp:2231-2256); by
   * default the mock's board has no adjustable ADC (`MainBoard::setAdcMultiplier` → false, fw-1.19: MeshCore.h:49-50),
   * `RadioOptions.board.adcMultiplier` gives it one. fw-1.18: false — "Unknown command".
   */
  readonly cliAdcMultiplier: boolean;
  /**
   * Companion CLI `get buzzer`, `set buzzer on|off` exist (fw-1.19: companion_radio-MyMesh.cpp:2121-2136), on a
   * PIN_BUZZER build only: the mock board needs `RadioOptions.board.buzzer` too. fw-1.18: false — no buzzer command
   * (fw: companion_radio-MyMesh.cpp:2079-2211), "Unknown command" whatever the board.
   */
  readonly cliBuzzer: boolean;
  /**
   * Companion CLI `gps …` family from CommonGpsPrefs (fw-1.19: companion_radio-MyMesh.cpp:2085-2088,
   * helpers-CommonGpsPrefs.cpp:81-319), over the board's GPS (`RadioOptions.gps`; by default none: "Error, gps
   * provider not found"). fw-1.18: false —
   * "Unknown command" (fw: companion_radio-MyMesh.cpp:2089-2098 goes from radio prefs to the board hook).
   */
  readonly cliGpsCommands: boolean;
  /**
   * Companion CLI `set af` / `set dutycycle` refuse a value that does not start (after spaces and a sign) with a digit
   * or '.', e.g. "nan" / "inf" (`looksLikeANumber`, fw-1.19: helpers-CommonRadioPrefs.cpp:14-18, :88, :106; reached
   * through fw-1.19: companion_radio-MyMesh.cpp:2080). fw-1.18: false — the companion runs the same CommonRadioPrefs
   * (fw: companion_radio-MyMesh.cpp:2089, companion_radio-NodePrefs.h:222) without the guard, so "nan" passes the range
   * checks (upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:69-72, :88-90). Kept apart from the
   * repeater's `numericRadioArgs` because the companion and repeater sections can come from different releases.
   * fw-1.17 has no companion CLI: set like fw-1.18.
   */
  readonly cliNumericRadioArgs: boolean;
  /**
   * Companion CLI `get tx` prints the int8 tx power signed (fw-1.19: helpers-CommonRadioPrefs.cpp:153-155,
   * helpers-CompanionNodePrefs.h:145). fw-1.18: false — `uint8_t getTxPower()` (fw: companion_radio-NodePrefs.h:105),
   * so -9 dBm reads "> 247" (upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:137-139). fw-1.17: as fw-1.18.
   */
  readonly cliSignedTxPower: boolean;
  /**
   * Longest reply text (incl. a reflected `XX|` prefix) the remote CLI_COMMAND reply buffer holds: `temp[169]` = header
   * 5 + 163 + NUL (fw-1.19: helpers-BaseChatMesh.cpp:272-274) = 163. Only 162 fit a datagram (Mesh.cpp:488-490), so a
   * 163-byte reply is refused by `createDatagram` and nothing is sent. fw-1.18: 160 (`temp[166]`,
   * fw: helpers-BaseChatMesh.cpp:263). A longer reply overflows the firmware buffer; the mock cuts it to this length and
   * warns. fw-1.17 has no companion CLI: set like fw-1.18.
   */
  readonly cliReplyMaxBytes: number;
}

// ---------------------------------------------------------------------------------------------
// Remote node sections
// ---------------------------------------------------------------------------------------------

/** How a repeater answers a successful login (DESIGN §10 "login-response shape"). */
export type LoginResponseShape =
  /** `RESP_SERVER_LOGIN_OK` 13-byte reply (fw: simple_repeater-MyMesh.cpp:134-144; upstream
   * repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:134-144 identical) — every 1.17/1.18 build. */
  | 'server-login-ok'
  /** Test-only: the ASCII "OK" at byte 4 that the companion's legacy branch parses (fw: companion_radio-MyMesh.cpp:699-703).
   * No tagged repeater sent it (the "OK" memcpy is under `#if 0` in every repeater-v* tag). */
  | 'legacy-ok';

/** What a simple_repeater build of this release reports (fw: simple_repeater-MyMesh.h:69-77, MyMesh.cpp:44). */
export interface RepeaterProfile {
  /** FIRMWARE_VERSION — CLI `ver`, GET_OWNER_INFO. */
  readonly fwVersion: string;
  /** FIRMWARE_BUILD_DATE — CLI `ver`. */
  readonly buildDate: string;
  /** FIRMWARE_VER_LEVEL — login reply byte 12 (fw: simple_repeater-MyMesh.cpp:44, :142). */
  readonly fwLevel: number;
  /** FIRMWARE_ROLE — CLI `get role` (fw: simple_repeater-MyMesh.h:77). */
  readonly role: string;
  /** MAX_CLIENTS (fw: helpers-ClientACL.h:44-45 = 32; repeater-v1.17.1 src/helpers/ClientACL.h:36-37 = 20). */
  readonly maxClients: number;
  /** MAX_NEIGHBOURS build flag (50 in almost every upstream variant). */
  readonly maxNeighbours: number;
  /** NodePrefs.loop_detect default (fw: simple_repeater-MyMesh.cpp:911 MINIMAL = 1; repeater-v1.17.1: 0 = off). */
  readonly loopDetectDefault: number;
  /**
   * Accepts TXT_TYPE_CLI_COMMAND as a CLI text type (fw: simple_repeater-MyMesh.cpp:707; upstream
   * repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:707: PLAIN | CLI_DATA only → false).
   */
  readonly cliCommandTxtType: boolean;
  readonly loginResponse: LoginResponseShape;
  /** `board.getManufacturerName()` — CLI `board`. A neutral mock string. */
  readonly manufacturer: string;
  /**
   * A hidden node (`advert.interval` 0 and `flood.advert.interval` 0) still answers NODE_DISCOVER_REQ.
   * fw-1.18: false — `!isHiddenNode()` gates discovery (fw: simple_repeater-MyMesh.cpp:793, MyMesh.h:190-192).
   * fw-1.17: true (no such check; upstream repeater-v1.17.1 examples/simple_repeater/MyMesh.cpp:791-793).
   * Undefined = false (fw-1.18). Read by repeater-core (`control.ts`).
   */
  readonly discoverWhenHidden?: boolean;
  /**
   * `RegionMap::findMatch` returns the wildcard for a TRANSPORT_FLOOD whose `transport_codes[0] == 0`
   * (fw: helpers-RegionMap.cpp:191, added in 1.18). fw-1.17: false — no region key ever yields code 0
   * (`calcTransportCode` reserves it, upstream companion-v1.17.1 src/helpers/TransportKeyStore.cpp:12-16), so
   * `findMatch` returns NULL, `recv_pkt_region` is NULL and the flood is not forwarded
   * (fw: simple_repeater-MyMesh.cpp:440-443, :557-558; same lines at repeater-v1.17.1). Undefined = true (fw-1.18).
   * Read by `RepeaterNode.regionOf` → `RegionMap.findMatch`.
   */
  readonly transportCodeZeroWildcard?: boolean;
  /**
   * The CommonCLI `power` command exists (fw: helpers-CommonCLI.cpp:287-299, added in 1.18). fw-1.17: false — there is
   * no such branch (upstream repeater-v1.17.1 src/helpers/CommonCLI.cpp:272-276), so `power` falls through to
   * "Unknown command" (:444). Undefined = true (fw-1.18). Read by the repeater CLI table (`cli/commands.ts`).
   */
  readonly powerCommand?: boolean;

  // ---- fw-1.19 additions (optional; undefined = the fw-1.19 behaviour, fw-1.18 / fw-1.17 set false) ----

  /**
   * `ro.password` (#4014): `NodePrefs.ro_password` (fw-1.19: helpers-CommonCLI.h:41, default blank); a login with it
   * gets PERM_ACL_READ_ONLY (fw-1.19: simple_repeater-MyMesh.cpp:117-118, checked between admin and guest); guest and
   * read-only logins are `shared_login` entries — RAM only, never saved (fw-1.19: helpers-ClientACL.cpp:64), evicted
   * before saved entries and never evicting one (fw-1.19: helpers-ClientACL.cpp:97-121), never changing a saved
   * entry's permissions (fw-1.19: simple_repeater-MyMesh.cpp:128-142); `last_activity` is updated for every successful
   * login (fw-1.19: :149); CLI `get/set ro.password` and the "must differ" checks on `password`, `set guest.password`
   * and `set ro.password` (fw-1.19: helpers-CommonCLI.cpp:269-280, :492-511, :722-723). fw-1.18: false — admin or
   * guest only, the login overwrites the role bits of any entry, `last_activity` only on a password login, no
   * `ro.password` key (fw: simple_repeater-MyMesh.cpp:101-124, helpers-CommonCLI.cpp:267-272, :513-516, :709-710).
   * Read by `login.ts`, `ClientAcl` and the CLI table.
   */
  readonly readOnlyPassword?: boolean;
  /**
   * A full ACL whose entries are all admins (or, for a shared-password login, all saved) is not overwritten:
   * `putClient` returns NULL, the login gets no reply and `setperm` answers "Err - invalid params"
   * (fw-1.19: helpers-ClientACL.cpp:99, :118-119, :145-146; simple_repeater-MyMesh.cpp:130). fw-1.18: false — the last slot
   * is overwritten even when it is an admin (fw: helpers-ClientACL.cpp:99, :112). Read by `ClientAcl`.
   */
  readonly aclKeepsAdmins?: boolean;
  /**
   * REQ replay protection uses its own `last_req_timestamp`, so a REQ and a CLI line / login no longer share one
   * counter (fw-1.19: simple_repeater-MyMesh.cpp:804, :808; helpers-ClientACL.h:22). fw-1.18: false — `last_timestamp`
   * for everything (fw: simple_repeater-MyMesh.cpp:676, :680). Read by `requests.ts`.
   */
  readonly separateReqTimestamp?: boolean;
  /**
   * REQ_TYPE_SUBSCRIBE (8) / REQ_TYPE_UNSUBSCRIBE (9) for clients with role ≥ READ_ONLY and the 60 s telemetry push to
   * subscribers whose monitored values moved more than their min deltas (fw-1.19: simple_repeater-MyMesh.cpp:461-503,
   * :1458-1499; #3892). fw-1.18: false — unknown request types, no reply (fw: simple_repeater-MyMesh.cpp:376).
   * Read by `requests.ts` / `telemetry.ts`.
   */
  readonly subscribeRequests?: boolean;
  /**
   * GET_STATUS `n_direct_dups` / `n_flood_dups` saturate at 0xFFFF (fw-1.19: simple_repeater-MyMesh.cpp:313-314).
   * fw-1.18: false — the uint32 counters wrap into the uint16 fields (fw: simple_repeater-MyMesh.cpp:232-233).
   */
  readonly statusDupsSaturate?: boolean;
  /**
   * A CLI text whose bytes after the header are not valid UTF-8 text plus zero padding is dropped and sets
   * ERR_EVENT_DIAG1 (1 << 8) in `err_events` (fw-1.19: simple_repeater-MyMesh.cpp:837-839, helpers-UTF8Helpers.h:56-100,
   * Dispatcher.h:113). fw-1.18: false — any bytes run as a command (fw: simple_repeater-MyMesh.cpp:707-709).
   */
  readonly textPayloadValidation?: boolean;
  /**
   * `ReplyEchoGuard`: a CLI text equal to one of the last 16 CLI replies this node sent (FNV-1a of timestamp + flags +
   * text) is dropped (fw-1.19: simple_repeater-MyMesh.cpp:840-841, :884; helpers-ReplyEchoGuard.h). fw-1.18: false.
   */
  readonly replyEchoGuard?: boolean;
  /**
   * Longest CLI reply (incl. a reflected `XX|` prefix) the reply buffer holds: `temp[169]` = header 5 + prefix 3 +
   * 160 + NUL (fw-1.19: simple_repeater-MyMesh.cpp:866-867) = 163. fw-1.18: 160 (`temp[166]`, fw:
   * simple_repeater-MyMesh.cpp:733). Longer replies are cut with a warning (mock). Undefined = 163.
   */
  readonly cliReplyMaxBytes?: number;
  /**
   * The `gps …` commands go through `CommonGpsPrefs::handleCommand`, compiled into every build, before `region`
   * (fw-1.19: helpers-CommonCLI.cpp:360-361, helpers-CommonGpsPrefs.cpp:81-319): the mock has no LocationProvider,
   * so they answer "Error, gps provider not found" / "Error, gps toggle not found" (`gps period` reads the saved
   * period), and `gps advert` answers "OK" / "Error, invalid policy" (fw-1.19: helpers-CommonCLI.cpp:371-400).
   * fw-1.18: false — the ENV_INCLUDE_GPS-only branches (fw: helpers-CommonCLI.cpp:346-437), flagged not implemented.
   */
  readonly gpsPrefsCli?: boolean;
  /**
   * `get advert.loc` / `set advert.loc none|share|prefs` (fw-1.19: helpers-CommonCLI.cpp:476-491, :706-719).
   * fw-1.18: false — "??: advert.loc" / "unknown config: …" (fw: helpers-CommonCLI.cpp:832-834, :695-698).
   */
  readonly advertLocCommands?: boolean;
  /**
   * `sensor list` pages within a 160-byte reply (16 bytes kept for "... next:N"; one oversized entry is cut;
   * fw-1.19: helpers-CommonCLI.cpp:327-359). fw-1.18: false — entries are added while fewer than 134 bytes were
   * written (fw: helpers-CommonCLI.cpp:319-343).
   */
  readonly sensorListPaging?: boolean;
  /**
   * `set af` / `set dutycycle` refuse a value that does not start (after spaces and a sign) with a digit or '.',
   * e.g. "nan" / "inf" (`looksLikeANumber`, fw-1.19: helpers-CommonRadioPrefs.cpp:14-18, :88, :106). fw-1.18: false
   * (upstream src/helpers/CommonRadioPrefs.cpp:72, :90 @ repeater-v1.18.0).
   */
  readonly numericRadioArgs?: boolean;
  /**
   * `get tx` prints the int8 tx power signed (#3615; fw-1.19: helpers-CommonRadioPrefs.h:33-34,
   * helpers-CommonRadioPrefs.cpp:153-155). fw-1.18: false — through `uint8_t getTxPower()`, so -9 reads 247
   * (fw: helpers-CommonCLI.h:118-119).
   */
  readonly signedTxPower?: boolean;
  /**
   * Scope 0 rule (#3682): a TRANSPORT_FLOOD with `transport_codes[0] == 0` maps to the wildcard only when the wildcard
   * allows flood (fw-1.19: helpers-RegionMap.cpp:191) and counts as unscoped for `flood.max.unscoped`
   * (fw-1.19: helpers-RoutingPolicy.h:20). fw-1.18: false — always the wildcard, only `flood.max` applies
   * (fw: helpers-RegionMap.cpp:191; upstream src/helpers/RoutingPolicy.h:15-22 @ repeater-v1.18.0).
   */
  readonly scopeZeroUnscoped?: boolean;
}

/** What a simple_sensor build of this release reports (fw: simple_sensor-SensorMesh.cpp:51). */
export interface SensorProfile {
  readonly fwVersion: string;
  readonly buildDate: string;
  /** FIRMWARE_VER_LEVEL (fw: simple_sensor-SensorMesh.cpp:51 = 1). */
  readonly fwLevel: number;
  readonly role: string;
  readonly maxClients: number;
  readonly manufacturer: string;

  // ---- release differences (optional; undefined = the fw-1.18 behaviour). Read by the sensor implementer. ----

  /**
   * MAX_SEARCH_RESULTS for the sensor's `searchPeersByHash` (fw: simple_sensor-SensorMesh.h:46 = 24;
   * upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.h:46 = 8). Undefined = 24.
   */
  readonly maxSearchResults?: number;
  /**
   * TXT_TYPE_CLI_COMMAND is a CLI text type like CLI_DATA (fw: simple_sensor-SensorMesh.cpp:663). fw-1.17: false —
   * only CLI_DATA (upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:579). Undefined = true.
   */
  readonly cliCommandTxtType?: boolean;
  /**
   * REQ_TYPE_SUBSCRIBE (8) / REQ_TYPE_UNSUBSCRIBE (9) are handled (fw: simple_sensor-SensorMesh.cpp:61-62, :213-252).
   * fw-1.17: false — unknown request types, `handleRequest` returns 0 and nothing is sent (upstream
   * repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:174-237 has no such branch). Undefined = true.
   */
  readonly subscribeRequests?: boolean;
  /**
   * GET_TELEMETRY_DATA adds the MCU temperature on TELEM_CHANNEL_SELF when the board reports one
   * (fw: simple_sensor-SensorMesh.cpp:155-158). fw-1.17: false — voltage + sensors only (upstream repeater-v1.17.1
   * examples/simple_sensor/SensorMesh.cpp:176-187). Undefined = true.
   */
  readonly mcuTemperatureTelemetry?: boolean;
  /**
   * Flood replies (login / request / CLI replies and their PATH returns) go through `sendFloodReply` →
   * `chooseReplyScope`, so they carry the request's or the default region's transport codes
   * (fw: simple_sensor-SensorMesh.cpp:555-563, :625-636, :658, :688, defined at :920-939), and the flood self advert
   * is `sendFloodScoped(default_scope, …)` (fw: simple_sensor-SensorMesh.cpp:945). fw-1.17: false — every reply and
   * the flood advert are plain unscoped `sendFlood`s and `default_scope` is computed but never read (upstream
   * repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:475, :478, :544, :551, :574, :604, :827; default_scope at
   * :740-766).
   * Undefined = true (fw-1.18).
   */
  readonly scopedFloodReplies?: boolean;

  // ---- fw-1.19 additions (optional; undefined = the fw-1.19 behaviour, fw-1.18 / fw-1.17 set false) ----

  /**
   * Shared-password logins: besides the admin password, a non-blank `ro.password` logs in as PERM_ACL_READ_ONLY and a
   * non-blank `guest.password` as PERM_ACL_GUEST (fw-1.19: simple_sensor-SensorMesh.cpp:446-458). They are
   * `shared_login` ACL entries put with no alert bits (fw-1.19: :460-461) — RAM only, evicted first, never evicting a
   * saved entry (fw-1.19: helpers-ClientACL.cpp:64, :97-124) — and never change a saved entry (fw-1.19: :470, :476-479);
   * an admin login adds the alert defaults only to an unsaved entry (fw-1.19: :471-475); `last_activity` is updated on
   * every successful login, blank-password ones included (fw-1.19: :482). fw-1.18: false — admin password only, the
   * entry is put with both alert bits and only gains ADMIN, `last_activity` only on a password login
   * (fw: simple_sensor-SensorMesh.cpp:377-397). Same in fw-1.17 (upstream repeater-v1.17.1
   * examples/simple_sensor/SensorMesh.cpp:333-361). Also selects the sensor's CommonCLI password commands: fw-1.19
   * has `get|set ro.password` and the must-differ checks (fw-1.19: helpers-CommonCLI.cpp:269-280, :492-511, :720-723);
   * false — `password` and `get|set guest.password` only, unchecked (fw: helpers-CommonCLI.cpp:267-272, :513-516,
   * :709-710).
   */
  readonly sharedPasswordLogins?: boolean;
  /**
   * A full ACL whose entries are all admins (or, for a shared-password login, all saved) is not overwritten:
   * `putClient` returns NULL and the login gets no reply (fw-1.19: helpers-ClientACL.cpp:118-119;
   * simple_sensor-SensorMesh.cpp:462). fw-1.18: false — the last slot is overwritten even when it is an admin
   * (fw: helpers-ClientACL.cpp:99, :112).
   */
  readonly aclKeepsAdmins?: boolean;
  /**
   * GET_TELEMETRY_DATA filters by the requester: a guest role gets base telemetry only (`perm_mask = 0`), a shared
   * (read-only password) login loses TELEM_PERM_LOCATION (fw-1.19: simple_sensor-SensorMesh.cpp:216-221). fw-1.18:
   * false — every requester gets `0xFF & ~payload[0]` (fw: simple_sensor-SensorMesh.cpp:149-154).
   */
  readonly telemetryPermsByRole?: boolean;
  /**
   * GPS movement deltas (#3936): a subscribed LPP_GPS entry is a movement threshold — its min delta is read as an
   * LPP_DISTANCE (4 bytes, unsigned, metres × 1000), the change is `GPSLocHelper::calcGreatArcMeters(prev, curr)`, and
   * the snapshot keeps the raw 9-byte GPS value (fw-1.19: simple_sensor-SensorMesh.cpp:152-167, :188-194,
   * helpers-GPSLocHelper.h). fw-1.18: false — GPS compared like any value with its 9-byte size
   * (fw: simple_sensor-SensorMesh.cpp:110-131). (The shared-login GPS rules — SUBSCRIBE with a GPS delta refused,
   * pushes without GPS records, fw-1.19: :293-294, :1152-1157 — need a shared login, so they follow
   * `sharedPasswordLogins`.)
   */
  readonly gpsMovementDeltas?: boolean;
  /**
   * An admin CLI text whose bytes after the header are not valid UTF-8 text plus zero padding is dropped and sets
   * ERR_EVENT_DIAG1 in `_err_flags` (fw-1.19: simple_sensor-SensorMesh.cpp:736-738, helpers-UTF8Helpers.h:56-100).
   * fw-1.18: false (fw: simple_sensor-SensorMesh.cpp:647).
   */
  readonly textPayloadValidation?: boolean;
  /**
   * `ReplyEchoGuard`: an admin text equal to one of the last 16 CLI replies this node sent is dropped
   * (fw-1.19: simple_sensor-SensorMesh.cpp:739-740, :779; helpers-ReplyEchoGuard.h). fw-1.18: false.
   */
  readonly replyEchoGuard?: boolean;
  /**
   * Longest CLI reply (incl. a reflected `XX|` prefix) the reply buffer holds: `temp[169]` = header 5 + prefix 3 +
   * 160 + NUL (fw-1.19: simple_sensor-SensorMesh.cpp:764-765) = 163 (only 162 fit a datagram, Mesh.cpp:490).
   * fw-1.18: 160 (`temp[166]`, fw: simple_sensor-SensorMesh.cpp:670). Longer replies are cut with a warning (mock).
   * Undefined = 163.
   */
  readonly cliReplyMaxBytes?: number;
  /**
   * The `io` command matches only `io` or `io …` and a write whose value is not hex answers "Err - bad params"
   * (#3974; fw-1.19: simple_sensor-SensorMesh.cpp:583-603). fw-1.18: false — `memcmp(command, "io ", 2)` matches any
   * command starting with "io", and an unparsable value writes an uninitialised `val` (fw:
   * simple_sensor-SensorMesh.cpp:499-517; same in upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:430).
   */
  readonly strictIoCommand?: boolean;
}

// ---------------------------------------------------------------------------------------------
// The profile
// ---------------------------------------------------------------------------------------------

export interface RadioProfile {
  /** e.g. `'fw-1.18'`. */
  readonly id: string;
  /** FIRMWARE_VER_CODE (fw: companion_radio-MyMesh.h:7). Drives `CodecContext.fwVerCode`. */
  readonly fwVerCode: number;
  /** DEVICE_INFO version string, e.g. `'v1.18.0'` (fw: companion_radio-MyMesh.h:14). */
  readonly fwVersion: string;
  /** DEVICE_INFO build date (fw: companion_radio-MyMesh.h:10). */
  readonly buildDate: string;
  /** DEVICE_INFO manufacturer (`board.getManufacturerName()`); a neutral mock string by default. */
  readonly manufacturer: string;
  /** MAX_CONTACTS build flag (DEVICE_INFO reports /2). */
  readonly maxContacts: number;
  /** MAX_GROUP_CHANNELS build flag. */
  readonly maxGroupChannels: number;
  /** OFFLINE_QUEUE_SIZE (fw: companion_radio-MyMesh.h:61-63, default 16). */
  readonly offlineQueueSize: number;
  /** MAX_LORA_TX_POWER (SELF_INFO byte 3, SET_RADIO_TX_POWER upper bound). */
  readonly maxTxPowerDbm: number;
  /** Commands this firmware has; others → ERR UNSUPPORTED_CMD. Undefined = every command the codec knows. */
  readonly commands?: ReadonlySet<CommandType>;
  /**
   * `ENABLE_PRIVATE_KEY_EXPORT` build flag (fw: companion_radio-MyMesh.cpp:1529-1535): false → EXPORT_PRIVATE_KEY
   * replies DISABLED. Undefined = enabled (the shared companion build env sets it, upstream platformio.ini:34).
   */
  readonly privateKeyExport?: boolean;
  /** `ENABLE_PRIVATE_KEY_IMPORT` build flag (fw: companion_radio-MyMesh.cpp:1538-1554). Undefined = enabled. */
  readonly privateKeyImport?: boolean;
  /**
   * `ALLOWED_REPEAT_FREQ_RANGE` build flag as `[lower, upper]` kHz pairs (fw: companion_radio-MyMesh.cpp:1032-1048).
   * Undefined = the source defaults (`COMPANION_DEFAULTS.ALLOWED_REPEAT_FREQ_RANGES_KHZ`).
   */
  readonly repeatFreqRangesKhz?: readonly (readonly [number, number])[];

  // ---- M3 additions (docs/M3-CONTRACTS.md §6) --------------------------------------------------

  /** SET_PATH_HASH_MODE values accepted (fw: companion_radio-MyMesh.cpp:1504-1510: 0..2). Undefined = [0, 1, 2]. */
  readonly pathHashModes?: readonly number[];
  /** Behaviour switches; missing fields = fw-1.19 behaviour (resolve with `companionFeatures`). */
  readonly features?: Partial<CompanionFeatures>;
  /** Repeater section; undefined = the fw-1.18 repeater (resolve with `repeaterProfile`). */
  readonly repeater?: RepeaterProfile;
  /** Sensor section; undefined = the fw-1.18 sensor (resolve with `sensorProfile`). */
  readonly sensor?: SensorProfile;
}

# Companion codec plan

Every companion-protocol frame in firmware **companion-v1.18.0** (FIRMWARE_VER_CODE 14), the byte layout
of its body, the firmware line it comes from, and the **one** feature file that owns its codec.
All line numbers refer to `docs/firmware/companion_radio-MyMesh.cpp` (v1.18.0, fetched by `pnpm firmware:fetch`) unless another file is named.

Contract: `src/codec/types.ts` (`CommandCodec`, `FrameCodec`, `CodecContext`) and `src/codec/errors.ts`
(`CodecError`). Constants: `src/constants/companion.ts` (`CMD`, `RESP`, `PUSH`, `ERR_CODE`, …) and
`src/constants/packet.ts` (`TXT_TYPE`, `ADV_TYPE`, `OUT_PATH_UNKNOWN`, `TELEM_PERM`, …).

| File | Scope |
|---|---|
| `src/codec/device.ts` | handshake, self/device info, time, prefs, radio, tuning, other params, auto-add, custom vars, flood scope, path-hash mode, repeat freqs, stats, battery, reboot/reset, pin, private key, signing, has-connection, local CLI, generic OK/ERR/DISABLED |
| `src/codec/contacts.ts` | contacts, channels, text messages in/out (V1 + V3), advert/contact pushes, path updated, export/import/share contact, advert path, msg waiting/sent/send confirmed/no more messages, raw data |
| `src/codec/remote.ts` | login/logout, status/telemetry/binary/anon requests, path discovery, trace, control data, channel data, raw packet, RX log, and all their responses/pushes |

## Conventions

- The dispatcher reads/writes the first (code) byte. Layouts below describe the **body** (from byte 1).
- Little-endian throughout. Notation: `u8 u16 u32 i8 i16 i32`; `b[n]` = n raw bytes; `cstr[n]` = fixed
  n-byte field, NUL-padded (decode up to first NUL); `text` = rest of frame, UTF-8, no terminator;
  `rest` = remaining raw bytes; `[…]` = optional trailing field; `snr4` = `i8` SNR × 4.
- `path` = `mesh::Packet::writePath` encoding: `path_len` byte has hash size − 1 in bits 6–7 and hash
  count in bits 0–5; path bytes = count × size (fw: Packet.h:79-81, Packet.cpp:20-30). `0xFF` = none/flood.
- `pk` = `b[32]` public key; `pk6` = `b[6]` pubkey prefix.
- **Malformed command input.** Each firmware branch is `cmd_frame[0] == CMD_X && <guard>`; a frame that
  fails its guard falls through to the final `else` and gets `ERR UNSUPPORTED_CMD` (L2059-2060). Decoders
  should therefore throw `CodecError.unsupported()` when the guard (column "guard") fails, and
  `CodecError.illegalArg()` only where firmware explicitly replies `ILLEGAL_ARG` from the decode stage.
  Several branches have **no** guard and read stale buffer bytes when short; those are flagged "no guard"
  and the decoder should zero-fill missing fixed fields rather than throw (closest observable behaviour).
- Semantic errors (unknown contact → `NOT_FOUND`, table full, bad channel index, out-of-range radio
  params) are **radio** behaviour (`src/radio/`), not codec errors.
- Response vs push: codes `< 0x80` are responses, `>= 0x80` pushes (`isPushCode`). `kind` in the
  `FrameCodec` follows that rule.

## Profile / context-dependent layouts

| Where | Dependency | Detail |
|---|---|---|
| Inbound messages | `ctx.appTargetVer` | `>= 3` → `CONTACT_MSG_RECV_V3`/`CHANNEL_MSG_RECV_V3` (adds `snr4`, 2 reserved); else V1 codes 7/8 (L443-450, L561-568). `CHANNEL_DATA_RECV` always has the V3-style header (L610-613). Radio picks the code; each codec has a fixed layout. |
| `DEVICE_INFO` | `ctx.fwVerCode` | `max_contacts/2`, `max_channels` are `// v3+`; `client_repeat` `// v9+`; `path_hash_mode` `// v10+` (L1062-1074). Encoder omits trailing fields below those versions; decoder treats them as optional. Identical in v1.17.1. |
| `SELF_INFO` | `ctx.fwVerCode` | `multi_acks` `// new v7+`, telemetry-mode byte `// v5+` (L1099-1102). |
| `SET_RADIO_PARAMS` | optional | `repeat` byte `// FIRMWARE_VER_CODE 9+` (L1435-1437). |
| `SET_OTHER_PARAMS` | optional | telemetry byte `// v5+`, then advert_loc_policy, multi_acks (L1489-1501). |
| `SET_FLOOD_SCOPE_KEY` op 1 | fw ≥ 12 | "ver 12+" (L1986). |
| `RUN_CLI_COMMAND` / `CLI_REPLY` | fw ≥ 14 | Not in companion-v1.17.1: there code 66 falls through to `UNSUPPORTED_CMD`. |
| `SEND_TXT_MSG` txt_type 3 (`CLI_COMMAND`) | fw ≥ 14 | v1.17.1 accepts only PLAIN/CLI_DATA (radio behaviour, not layout). |
| `SEND_RAW_DATA` | fw ≥ 14 | v1.18: `path_len` is path-hash encoded and validated (`isValidPathLen`, else `UNSUPPORTED_CMD`) and bytes = `writePath` length (L1559-1562). v1.17.1: `path_len` is a plain `int8` byte count (`upstream companion-v1.17.1 MyMesh.cpp:1514-1517`). |
| `SEND_CHANNEL_DATA` max payload | fw ≥ 14 | v1.18 `MAX_GROUP_DATA_LENGTH` = 165 (L1230); v1.17.1 `MAX_CHANNEL_DATA_LENGTH` = 167. Radio check, not layout. |
| Text truncation | `ctx.maxFrameSize` | message text truncated so the frame ≤ `MAX_FRAME_SIZE` 176 (L462-463, L578-579). |

## Commands (client → radio): 59

| Code | Name | Guard (else `UNSUPPORTED_CMD`) | Body layout | fw | Reply | Owner |
|---|---|---|---|---|---|---|
| 1 | APP_START | len ≥ 8 | `reserved b[7]`, `app_name text` | L1076-1080 | SELF_INFO | device |
| 2 | SEND_TXT_MSG | len ≥ 14 | `txt_type u8`, `attempt u8`, `timestamp u32`, `pk6`, `text` | L1132-1143 | SENT / ERR | contacts |
| 3 | SEND_CHANNEL_TXT_MSG | no guard | `txt_type u8`, `channel_idx u8`, `timestamp u32`, `text`; txt_type ≠ PLAIN → ERR UNSUPPORTED_CMD | L1178-1188 | OK / ERR | contacts |
| 4 | GET_CONTACTS | — | `[since u32]` (len ≥ 5) | L1238-1245 | CONTACTS_START, CONTACT×n, END_OF_CONTACTS (or ERR BAD_STATE) | contacts |
| 5 | GET_DEVICE_TIME | — | empty | L1281 | CURR_TIME | device |
| 6 | SET_DEVICE_TIME | len ≥ 5 | `epoch_secs u32` | L1287-1289 | OK / ERR ILLEGAL_ARG (backwards) | device |
| 7 | SEND_SELF_ADVERT | — | `[mode u8]` 1 = flood, else zero-hop | L1297-1305 | OK / ERR | device |
| 8 | SET_ADVERT_NAME | len ≥ 2 | `name text` (radio keeps ≤ 31 bytes) | L1259-1263 | OK | device |
| 9 | ADD_UPDATE_CONTACT | len ≥ 36 (weak: full record is 136) | `pk`, `type u8`, `flags u8`, `out_path_len u8`, `out_path b[64]`, `name b[32]`, `last_advert u32`, `[gps_lat i32, gps_lon i32` if ≥ 8 more`]`, `[lastmod u32]` | L1328, L194-216 | OK / ERR TABLE_FULL | contacts |
| 10 | SYNC_NEXT_MESSAGE | — | empty | L1415 | queued frame / NO_MORE_MESSAGES | contacts |
| 11 | SET_RADIO_PARAMS | no guard | `freq_khz u32`, `bw_hz u32`, `sf u8`, `cr u8`, `[repeat u8]` | L1424-1437 | OK / ERR ILLEGAL_ARG | device |
| 12 | SET_RADIO_TX_POWER | no guard | `dbm i8` | L1460-1461 | OK / ERR ILLEGAL_ARG | device |
| 13 | RESET_PATH | len ≥ 33 | `pk` | L1317-1318 | OK / ERR NOT_FOUND | contacts |
| 14 | SET_ADVERT_LATLON | len ≥ 9 | `lat_e6 i32`, `lon_e6 i32`, `[alt i32]` (len ≥ 13, unused) | L1266-1271 | OK / ERR ILLEGAL_ARG | device |
| 15 | REMOVE_CONTACT | no guard | `pk` | L1349-1350 | OK / ERR NOT_FOUND | contacts |
| 16 | SHARE_CONTACT | no guard | `pk` | L1359-1360 | OK / ERR | contacts |
| 17 | EXPORT_CONTACT | — | `[pk]`; absent (len < 33) = export self | L1379-1404 | EXPORT_CONTACT / ERR | contacts |
| 18 | IMPORT_CONTACT | len > 98 | `advert_packet rest` (raw on-air ADVERT; fw: helpers-BaseChatMesh.cpp:588-600) | L1409-1410 | OK / ERR ILLEGAL_ARG | contacts |
| 19 | REBOOT | bytes 1..6 = `"reboot"` | `magic b[6]` | L1512 | none (reboots) | device |
| 20 | GET_BATT_AND_STORAGE | — | empty | L1517 | BATT_AND_STORAGE | device |
| 21 | SET_TUNING_PARAMS | no guard | `rx_delay_x1000 u32`, `airtime_factor_x1000 u32` | L1470-1477 | OK | device |
| 22 | DEVICE_QUERY | len ≥ 2 | `app_target_ver u8` | L1056-1057 | DEVICE_INFO | device |
| 23 | EXPORT_PRIVATE_KEY | — | empty | L1528 | PRIVATE_KEY / DISABLED | device |
| 24 | IMPORT_PRIVATE_KEY | len ≥ 65 | `prv_key b[64]` | L1537-1555 | OK / ERR / DISABLED | device |
| 25 | SEND_RAW_DATA | len ≥ 6 | `path_len u8`, `path`, `payload rest` (≥ 4 else ILLEGAL_ARG); invalid path_len → UNSUPPORTED_CMD | L1557-1575 | OK / ERR | contacts |
| 26 | SEND_LOGIN | len ≥ 33 | `pk`, `password text` | L1577-1580 | SENT / ERR | remote |
| 27 | SEND_STATUS_REQ | len ≥ 33 | `pk` | L1630-1631 | SENT / ERR | remote |
| 28 | HAS_CONNECTION | len ≥ 33 | `pk` | L1741-1746 | OK / ERR NOT_FOUND | device |
| 29 | LOGOUT | len ≥ 33 | `pk` | L1748-1751 | OK | remote |
| 30 | GET_CONTACT_BY_KEY | no guard | `pk` | L1371-1372 | CONTACT / ERR NOT_FOUND | contacts |
| 31 | GET_CHANNEL | len ≥ 2 | `channel_idx u8` | L1752-1753 | CHANNEL_INFO / ERR NOT_FOUND | contacts |
| 32 | SET_CHANNEL | len ≥ 50 | `channel_idx u8`, `name b[32]`, `secret b[16]`; len ≥ 66 (256-bit secret) → ERR UNSUPPORTED_CMD | L1767-1775 | OK / ERR | contacts |
| 33 | SIGN_START | — | empty | L1781 | SIGN_START | device |
| 34 | SIGN_DATA | len > 1 | `data rest` | L1793-1797 | OK / ERR BAD_STATE / TABLE_FULL | device |
| 35 | SIGN_FINISH | — | empty | L1801 | SIGNATURE / ERR BAD_STATE | device |
| 36 | SEND_TRACE_PATH | len > 10 and len − 10 < 179 | `tag u32`, `auth_code u32`, `flags u8` (bits 0–1 = path_sz), `path_hashes rest`; length not a multiple of `1 << path_sz` → ILLEGAL_ARG | L1813-1820 | SENT (flood byte 0) / ERR | remote |
| 37 | SET_DEVICE_PIN | len ≥ 5 | `pin u32` | L1839-1846 | OK / ERR ILLEGAL_ARG | device |
| 38 | SET_OTHER_PARAMS | no guard | `manual_add_contacts u8`, `[telemetry_modes u8 = env<<4 \| loc<<2 \| base]`, `[advert_loc_policy u8]`, `[multi_acks u8]` | L1488-1503 | OK | device |
| 39 | SEND_TELEMETRY_REQ | len ≥ 36, or len == 4 (self) | `reserved b[3]`, `[pk]` | L1680-1682, L1700 | SENT / ERR, or self → TELEMETRY_RESPONSE push | remote |
| 40 | GET_CUSTOM_VARS | — | empty | L1853 | CUSTOM_VARS | device |
| 41 | SET_CUSTOM_VAR | len ≥ 4 | `"name:value" text`; no `:` → ILLEGAL_ARG | L1867-1891 | OK / ERR ILLEGAL_ARG | device |
| 42 | GET_ADVERT_PATH | len ≥ 34 | `reserved u8`, `pk` (first 7 bytes matched) | L1893-1896 | ADVERT_PATH / ERR NOT_FOUND | contacts |
| 43 | GET_TUNING_PARAMS | — | empty | L1481 | TUNING_PARAMS | device |
| 50 | SEND_BINARY_REQ | len ≥ 34 | `pk`, `req_data rest` (byte 0 = REQ_TYPE) | L1720-1723 | SENT / ERR | remote |
| 51 | FACTORY_RESET | bytes 1..5 = `"reset"` | `magic b[5]` | L1965 | OK (then reboot) / ERR FILE_IO_ERROR — both written after `_serial->disable()`, so BLE/WiFi clients see neither (USB/UART still do) | device |
| 52 | SEND_PATH_DISCOVERY_REQ | byte 1 == 0 and len ≥ 34 | `reserved u8 (0)`, `pk` | L1651-1652 | SENT / ERR | remote |
| 54 | SET_FLOOD_SCOPE_KEY | len ≥ 2 and byte 1 ∈ {0,1} | `op u8`; op 0: `[key b[16]]` (absent = reset); op 1: un-scoped | L1978-1988 | OK | device |
| 55 | SEND_CONTROL_DATA | len ≥ 2 and byte 1 & 0x80 | `payload rest` (byte 0 = CTL_TYPE, zero-hop bit set) | L2015-2016 | OK / ERR TABLE_FULL | remote |
| 56 | GET_STATS | len ≥ 2 | `stats_type u8` (unknown → ILLEGAL_ARG) | L1914-1915, L1962-1963 | STATS / ERR | device |
| 57 | SEND_ANON_REQ | len > 33 | `pk`, `data rest` | L1599-1614 | SENT / ERR TABLE_FULL | remote |
| 58 | SET_AUTOADD_CONFIG | no guard | `config u8`, `[max_hops u8]` (clamped ≤ 64) | L2023-2027 | OK | device |
| 59 | GET_AUTOADD_CONFIG | — | empty | L2030 | AUTOADD_CONFIG | device |
| 60 | GET_ALLOWED_REPEAT_FREQ | — | empty | L2036 | ALLOWED_REPEAT_FREQ | device |
| 61 | SET_PATH_HASH_MODE | byte 1 == 0 and len ≥ 3 | `reserved u8 (0)`, `mode u8` (≥ 3 → ILLEGAL_ARG) | L1504-1506 | OK / ERR | device |
| 62 | SEND_CHANNEL_DATA | len ≥ 4 else **ILLEGAL_ARG** | `channel_idx u8`, `path_len u8` (0xFF = flood, else valid path or ILLEGAL_ARG), `[path]`, `data_type u16`, `payload rest` | L1198-1222 | OK / ERR | remote |
| 63 | SET_DEFAULT_FLOOD_SCOPE | len ≥ 1 | `name b[31]` (NUL-terminated, 1..30 chars) + `key b[16]` when len ≥ 48; shorter = clear | L1989-2005 | OK / ERR ILLEGAL_ARG | device |
| 64 | GET_DEFAULT_FLOOD_SCOPE | — | empty | L2006 | DEFAULT_FLOOD_SCOPE | device |
| 65 | SEND_RAW_PACKET | len ≥ 4 | `priority u8`, `packet rest` (on-air packet, `tryParsePacket`) | L2045-2049 | OK / ERR ILLEGAL_ARG / TABLE_FULL | remote |
| 66 | RUN_CLI_COMMAND | len ≥ 3 (fw ≥ 14) | `command text` | L1118-1122 | CLI_REPLY | device |

Codes 44–49 and 53 are unassigned (no firmware constant) and, like any unknown code, get `ERR UNSUPPORTED_CMD`.

## Responses (radio → client, code < 0x80): 30

| Code | Name | Body layout | fw | Owner |
|---|---|---|---|---|
| 0 | OK | empty | L153-156 | device |
| 1 | ERR | `err_code u8` | L158-162 | device |
| 2 | CONTACTS_START | `total_count u32` (unfiltered) | L1249-1252 | contacts |
| 3 | CONTACT | contact record (below) | L171-191, L1375, L2398 | contacts |
| 4 | END_OF_CONTACTS | `most_recent_lastmod u32` | L2404-2407 | contacts |
| 5 | SELF_INFO | `adv_type u8`, `tx_power_dbm i8`, `max_tx_power u8`, `pk`, `lat_e6 i32`, `lon_e6 i32`, `multi_acks u8`, `advert_loc_policy u8`, `telemetry_modes u8`, `manual_add_contacts u8`, `freq_khz u32` (MHz × 1000), `bw_hz u32` (kHz × 1000), `sf u8`, `cr u8`, `name text` | L1085-1116 | device |
| 6 | SENT | `is_flood u8`, `expected_ack_or_tag u32`, `est_timeout_ms u32` (login: tag = first 4 bytes of contact pubkey, L1588-1592) | L1167-1171 | contacts |
| 7 | CONTACT_MSG_RECV | `pk6`, `path_len u8` (0xFF = direct), `txt_type u8`, `sender_timestamp u32`, `[sender_prefix b[4]` when txt_type = SIGNED_PLAIN`]`, `text` | L449-466, L555 | contacts |
| 8 | CHANNEL_MSG_RECV | `channel_idx u8`, `path_len u8`, `txt_type u8` (PLAIN), `timestamp u32`, `text` ("sender: msg") | L567-582 | contacts |
| 9 | CURR_TIME | `epoch_secs u32` | L1283-1286 | device |
| 10 | NO_MORE_MESSAGES | empty | L1421-1422 | contacts |
| 11 | EXPORT_CONTACT | `advert_packet rest` (raw on-air packet; self export forces ROUTE_TYPE_FLOOD) | L1389-1393, L1400-1404 | contacts |
| 12 | BATT_AND_STORAGE | `battery_mv u16`, `storage_used_kb u32`, `storage_total_kb u32` | L1520-1527 | device |
| 13 | DEVICE_INFO | `fw_ver_code u8`, `max_contacts_div2 u8`, `max_group_channels u8`, `ble_pin u32`, `build_date cstr[12]`, `manufacturer cstr[40]`, `fw_version cstr[20]`, `client_repeat u8`, `path_hash_mode u8` (ctx-dependent tail) | L1060-1075 | device |
| 14 | PRIVATE_KEY | `prv_key b[64]` | L1531-1533 | device |
| 15 | DISABLED | empty | L165-169 | device |
| 16 | CONTACT_MSG_RECV_V3 | `snr4`, `reserved u8`, `reserved u8`, then CONTACT_MSG_RECV body | L444-447 | contacts |
| 17 | CHANNEL_MSG_RECV_V3 | `snr4`, `reserved u8`, `reserved u8`, then CHANNEL_MSG_RECV body | L562-565 | contacts |
| 18 | CHANNEL_INFO | `channel_idx u8`, `name cstr[32]` (strcpy: bytes after NUL unspecified, encode zero), `secret b[16]` | L1757-1763 | contacts |
| 19 | SIGN_START | `reserved u8`, `max_len u32` (8192) | L1782-1786 | device |
| 20 | SIGNATURE | `signature b[64]` | L1808-1809 | device |
| 21 | CUSTOM_VARS | `text` = `name:value` pairs joined by `,` (stops adding after 140 bytes) | L1854-1866 | device |
| 22 | ADVERT_PATH | `recv_timestamp u32`, `path_len u8`, `path` | L1906-1910 | contacts |
| 23 | TUNING_PARAMS | `rx_delay_x1000 u32`, `airtime_factor_x1000 u32` | L1484-1487 | device |
| 24 | STATS | `stats_type u8` then CORE: `battery_mv u16`, `uptime_secs u32`, `err_flags u16`, `queue_len u8` \| RADIO: `noise_floor i16`, `last_rssi i8`, `last_snr snr4`, `tx_air_secs u32`, `rx_air_secs u32` \| PACKETS: `recv u32`, `sent u32`, `sent_flood u32`, `sent_direct u32`, `recv_flood u32`, `recv_direct u32`, `recv_errors u32` | L1918-1960 | device |
| 25 | AUTOADD_CONFIG | `config u8`, `max_hops u8` | L2032-2035 | device |
| 26 | ALLOWED_REPEAT_FREQ | repeated `{ lower_khz u32, upper_khz u32 }` | L2038-2043 | device |
| 27 | CHANNEL_DATA_RECV | `snr4`, `reserved u8`, `reserved u8`, `channel_idx u8`, `path_len u8`, `data_type u16`, `data_len u8`, `data b[data_len]` | L610-627 | remote |
| 28 | DEFAULT_FLOOD_SCOPE | `name b[31]` + `key b[16]`, or empty when no default scope | L2007-2013 | device |
| 29 | CLI_REPLY | `reply text` (fw ≥ 14) | L1128-1130 | device |

Contact record (CONTACT, NEW_ADVERT; 147-byte body): `pk`, `type u8` (ADV_TYPE), `flags u8` (CONTACT_FLAG),
`out_path_len u8` (0xFF unknown), `out_path b[64]` (always 64), `name cstr[32]`, `last_advert_timestamp u32`,
`gps_lat i32`, `gps_lon i32`, `lastmod u32` (L171-191). contacts.ts exports this as a shared helper.

## Pushes (radio → client, code ≥ 0x80): 17

| Code | Name | Body layout | fw | Owner |
|---|---|---|---|---|
| 0x80 | ADVERT | `pk` (existing contact updated) | L363-365 | contacts |
| 0x81 | PATH_UPDATED | `pk` | L410-412 | contacts |
| 0x82 | SEND_CONFIRMED | `ack_code u32`, `round_trip_ms u32` | L426-430 | contacts |
| 0x83 | MSG_WAITING | empty | L471-472 | contacts |
| 0x84 | RAW_DATA | `snr4`, `rssi i8`, `reserved u8 (0xFF)`, `payload rest` | L838-843 | contacts |
| 0x85 | LOGIN_SUCCESS | legacy: `permissions u8 (0)`, `pk6`; new: `permissions u8`, `pk6`, `server_timestamp u32`, `acl_permissions u8`, `fw_ver_level u8` — decode by length (7 vs 13) | L700-716 | remote |
| 0x86 | LOGIN_FAIL | `reserved u8`, `pk6` | L718-721 | remote |
| 0x87 | STATUS_RESPONSE | `reserved u8`, `pk6`, `status rest` (remote stats struct, decoded elsewhere) | L732-737 | remote |
| 0x88 | LOG_RX_DATA | `snr4`, `rssi i8`, `raw_packet rest` | L291-301 | remote |
| 0x89 | TRACE_DATA | `reserved u8`, `path_len u8`, `flags u8`, `tag u32`, `auth_code u32`, `path_hashes b[path_len]`, `path_snrs b[path_len >> (flags & 3)]` (snr4 each), `final_snr snr4` | L855-876 | remote |
| 0x8A | NEW_ADVERT | contact record | L361 | contacts |
| 0x8B | TELEMETRY_RESPONSE | `reserved u8`, `pk6`, `lpp rest` (CayenneLPP; same shape for self request L1712-1718) | L743-748 | remote |
| 0x8C | BINARY_RESPONSE | `reserved u8`, `tag u32`, `data rest` (matched and unmatched forms are byte-identical: L754-759 vs L770-773) | L754-759 | remote |
| 0x8D | PATH_DISCOVERY_RESPONSE | `reserved u8`, `pk6`, `out_path_len u8`, `out_path`, `in_path_len u8`, `in_path` | L791-799 | remote |
| 0x8E | CONTROL_DATA | `snr4`, `rssi i8`, `path_len u8`, `payload rest` (node-discover responses arrive here) | L816-821 | remote |
| 0x8F | CONTACT_DELETED | `pk` (oldest non-favourite overwritten) | L345-347 | contacts |
| 0x90 | CONTACTS_FULL | empty | L353-354 | contacts |

## Totals by owner

| Owner | Commands | Responses | Pushes |
|---|---|---|---|
| device.ts | 33 | 17 | 0 |
| contacts.ts | 15 | 12 | 8 |
| remote.ts | 11 | 1 | 9 |
| **all** | **59** | **30** | **17** |

## Naming notes

Frame `type` strings are the constant key names from `src/constants/companion.ts`, which follow firmware.
meshcore-ts (and DESIGN.md's examples) differ for five commands; `CMD_ALIASES` / `canonicalCmdName()` map
them: `SEND_CHAN_TXT_MSG` → `SEND_CHANNEL_TXT_MSG`, `GET_NEXT_MSG` → `SYNC_NEXT_MESSAGE`,
`GET_CUSTOM_VAR` → `GET_CUSTOM_VARS`, `SET_AUTO_ADD_CONFIG` → `SET_AUTOADD_CONFIG`,
`GET_AUTO_ADD_CONFIG` → `GET_AUTOADD_CONFIG`. `RESP.ALLOWED_REPEAT_FREQ` is firmware's `RESP_ALLOWED_REPEAT_FREQ`.

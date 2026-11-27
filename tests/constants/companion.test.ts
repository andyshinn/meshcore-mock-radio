import { describe, expect, it } from 'vitest';
import {
  AUTO_ADD,
  CMD,
  CMD_ALIASES,
  COMPANION_LIMITS,
  canonicalCmdName,
  cmdName,
  ERR_CODE,
  errCodeName,
  frameName,
  isPushCode,
  PUSH,
  PUSH_CODE_MIN,
  pushName,
  RESP,
  respName,
} from '../../src/constants/companion.js';
import * as all from '../../src/constants/index.js';
import { MAX_GROUP_DATA_LENGTH, MAX_PATH_SIZE, PUB_KEY_SIZE } from '../../src/constants/packet.js';

const uniqueValues = (t: Record<string, number>) => new Set(Object.values(t)).size === Object.keys(t).length;

describe('companion constants', () => {
  it('codes are unique per table', () => {
    expect(uniqueValues(CMD)).toBe(true);
    expect(uniqueValues(RESP)).toBe(true);
    expect(uniqueValues(PUSH)).toBe(true);
    expect(uniqueValues(ERR_CODE)).toBe(true);
  });

  it('matches firmware spot values', () => {
    expect(CMD.APP_START).toBe(1); // fw: companion_radio-MyMesh.cpp:9
    expect(CMD.SYNC_NEXT_MESSAGE).toBe(10); // fw: companion_radio-MyMesh.cpp:18
    expect(CMD.SEND_BINARY_REQ).toBe(50); // fw: companion_radio-MyMesh.cpp:53
    expect(CMD.RUN_CLI_COMMAND).toBe(66); // fw: companion_radio-MyMesh.cpp:68
    expect(Object.keys(CMD)).toHaveLength(59); // fw: companion_radio-MyMesh.cpp:9-68 (44-49, 53 unassigned)
    expect(RESP.ALLOWED_REPEAT_FREQ).toBe(26); // fw: companion_radio-MyMesh.cpp:101
    expect(RESP.CLI_REPLY).toBe(29); // fw: companion_radio-MyMesh.cpp:104
    expect(Object.keys(RESP)).toHaveLength(30); // fw: companion_radio-MyMesh.cpp:75-104
    expect(PUSH.LOG_RX_DATA).toBe(0x88); // fw: companion_radio-MyMesh.cpp:125
    expect(PUSH.CONTACTS_FULL).toBe(0x90); // fw: companion_radio-MyMesh.cpp:133
    expect(ERR_CODE.ILLEGAL_ARG).toBe(6); // fw: companion_radio-MyMesh.cpp:140
    expect(AUTO_ADD.SENSOR).toBe(0x10); // fw: companion_radio-MyMesh.cpp:151
  });

  it('responses are all below the push range and pushes all within it', () => {
    for (const v of Object.values(RESP)) expect(v).toBeLessThan(PUSH_CODE_MIN);
    for (const v of Object.values(PUSH)) expect(v).toBeGreaterThanOrEqual(PUSH_CODE_MIN);
  });

  it('reverse lookups round-trip', () => {
    for (const [k, v] of Object.entries(CMD)) expect(cmdName(v)).toBe(k);
    for (const [k, v] of Object.entries(RESP)) expect(respName(v)).toBe(k);
    for (const [k, v] of Object.entries(PUSH)) expect(pushName(v)).toBe(k);
    for (const [k, v] of Object.entries(ERR_CODE)) expect(errCodeName(v)).toBe(k);
    expect(cmdName(44)).toBeUndefined();
    expect(cmdName(53)).toBeUndefined();
    expect(respName(0x80)).toBeUndefined();
    expect(pushName(0x91)).toBeUndefined();
    expect(frameName(0x83)).toBe('MSG_WAITING');
    expect(frameName(5)).toBe('SELF_INFO');
    expect(isPushCode(0x80)).toBe(true);
    expect(isPushCode(0x7f)).toBe(false);
  });

  it('aliases resolve to canonical names', () => {
    expect(canonicalCmdName('GET_NEXT_MSG')).toBe('SYNC_NEXT_MESSAGE');
    expect(canonicalCmdName('SEND_CHAN_TXT_MSG')).toBe('SEND_CHANNEL_TXT_MSG');
    expect(canonicalCmdName('APP_START')).toBe('APP_START');
    expect(canonicalCmdName('NOPE')).toBeUndefined();
    expect(canonicalCmdName('toString')).toBeUndefined();
    for (const target of Object.values(CMD_ALIASES)) expect(CMD[target]).toBeTypeOf('number');
  });

  it('limits agree with packet constants and derived firmware expressions', () => {
    expect(COMPANION_LIMITS.MAX_PATH_SIZE).toBe(MAX_PATH_SIZE);
    expect(COMPANION_LIMITS.PUB_KEY_SIZE).toBe(PUB_KEY_SIZE);
    expect(COMPANION_LIMITS.MAX_GROUP_DATA_LENGTH).toBe(MAX_GROUP_DATA_LENGTH);
    // fw: companion_radio-MyMesh.cpp:106 — MAX_CHANNEL_DATA_LENGTH = MAX_FRAME_SIZE - 9
    expect(COMPANION_LIMITS.MAX_CHANNEL_DATA_LENGTH).toBe(COMPANION_LIMITS.MAX_FRAME_SIZE - 9);
  });

  it('index re-exports companion and packet constants', () => {
    expect(all.CMD).toBe(CMD);
    expect(all.PAYLOAD_TYPE).toBeTypeOf('object');
  });
});

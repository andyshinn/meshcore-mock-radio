/**
 * Firmware profile data (DESIGN §10, docs/M3-CONTRACTS.md §6): registry / resolution, section defaults, and every
 * fw-1.17 vs fw-1.18 difference confirmed by `git diff companion-v1.17.1 companion-v1.18.0` and
 * `git diff repeater-v1.17.1 repeater-v1.18.0` (cites in src/profiles/fw-1.17.ts).
 */
import { describe, expect, it } from 'vitest';
import { VirtualClock } from '../../src/clock/virtual.js';
import { commandCodecs } from '../../src/codec/index.js';
import { COMPANION_LIMITS } from '../../src/constants/companion.js';
import { FIRMWARE_VER_LEVEL } from '../../src/constants/packet.js';
import {
  companionFeatures,
  DEFAULT_RADIO_PROFILE,
  FW_1_17_COMMANDS,
  FW_1_17_FEATURES,
  FW_1_17_PROFILE,
  FW_1_17_REPEATER,
  FW_1_17_SENSOR,
  FW_1_18_COMMANDS,
  FW_1_18_FEATURES,
  FW_1_18_PROFILE,
  FW_1_18_REPEATER,
  FW_1_18_SENSOR,
  FW_1_19_COMMANDS,
  FW_1_19_FEATURES,
  FW_1_19_PROFILE,
  FW_1_19_REPEATER,
  FW_1_19_SENSOR,
  pathHashModes,
  RADIO_PROFILES,
  type RadioProfile,
  repeaterProfile,
  resolveProfile,
  sensorProfile,
  withoutCommands,
} from '../../src/profiles/index.js';
import * as radioProfile from '../../src/radio/profile.js';
import { World } from '../../src/world/world.js';

describe('registry and resolution', () => {
  it('fw-1.19 is the default; names resolve; objects pass through; unknown names throw', () => {
    expect(DEFAULT_RADIO_PROFILE).toBe(FW_1_19_PROFILE);
    expect(resolveProfile(undefined)).toBe(FW_1_19_PROFILE);
    expect(resolveProfile('fw-1.19')).toBe(FW_1_19_PROFILE);
    expect(resolveProfile('fw-1.18')).toBe(FW_1_18_PROFILE);
    expect(resolveProfile('fw-1.17')).toBe(FW_1_17_PROFILE);
    const custom: RadioProfile = { ...FW_1_17_PROFILE, id: 'custom' };
    expect(resolveProfile(custom)).toBe(custom);
    expect(() => resolveProfile('fw-1.16')).toThrow(
      /unknown firmware profile "fw-1.16" \(known: fw-1.19, fw-1.18, fw-1.17\)/,
    );
    for (const [name, p] of Object.entries(RADIO_PROFILES)) expect(p.id).toBe(name);
  });

  it('src/radio/profile.ts re-exports the same bindings (M2 import path)', () => {
    expect(radioProfile.FW_1_17_PROFILE).toBe(FW_1_17_PROFILE);
    expect(radioProfile.companionFeatures).toBe(companionFeatures);
    expect(radioProfile.RADIO_PROFILES).toBe(RADIO_PROFILES);
  });

  it('profiles and their sections are frozen plain data', () => {
    for (const p of [FW_1_19_PROFILE, FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      expect(Object.isFrozen(p)).toBe(true);
      expect(Object.isFrozen(p.features)).toBe(true);
      expect(Object.isFrozen(p.repeater)).toBe(true);
      expect(Object.isFrozen(p.sensor)).toBe(true);
      expect(Object.isFrozen(p.pathHashModes)).toBe(true);
    }
  });

  it('missing sections / fields resolve to the fw-1.19 behaviour', () => {
    const bare: RadioProfile = {
      id: 'bare',
      fwVerCode: 14,
      fwVersion: 'v9',
      buildDate: 'x',
      manufacturer: 'm',
      maxContacts: 100,
      maxGroupChannels: 8,
      offlineQueueSize: 16,
      maxTxPowerDbm: 22,
    };
    expect(companionFeatures(bare)).toEqual(FW_1_19_FEATURES);
    expect(repeaterProfile(bare)).toBe(FW_1_19_REPEATER);
    expect(sensorProfile(bare)).toBe(FW_1_19_SENSOR);
    expect(pathHashModes(bare)).toEqual([0, 1, 2]);
    const partial: RadioProfile = { ...bare, features: { maxSearchResults: 8 } };
    expect(companionFeatures(partial)).toEqual({ ...FW_1_19_FEATURES, maxSearchResults: 8 });
    // An explicitly undefined override is "not set" (fw-1.19 default); explicit false is kept.
    const holes: RadioProfile = { ...bare, features: { channelTxtLengthGuard: undefined, txtMsgUtf8Validation: false } };
    const resolved = companionFeatures(holes);
    expect(resolved).toEqual({ ...FW_1_19_FEATURES, txtMsgUtf8Validation: false });
    expect(resolved.channelTxtLengthGuard).toBe(true);
  });

  it('repeater / sensor sections with explicitly undefined fw-1.19 switches behave like fw-1.19', () => {
    const repeater = { ...FW_1_19_REPEATER, readOnlyPassword: undefined, signedTxPower: undefined };
    const sensor = { ...FW_1_19_SENSOR, strictIoCommand: undefined };
    const world = new World({
      clock: new VirtualClock(),
      ownsClock: true,
      seed: 1,
      strict: false,
      hopLatencyMs: 0,
      profile: { ...FW_1_19_PROFILE, id: 'holes', repeater, sensor },
    });
    const rpt = world.repeater({ name: 'R', roPassword: 'ro' });
    expect(rpt.cli('get ro.password')).toBe('> ro'); // fw-1.19: helpers-CommonCLI.cpp:492-493
    rpt.cli('set tx -9');
    expect(rpt.cli('get tx')).toBe('> -9'); // fw-1.19: helpers-CommonRadioPrefs.cpp:153-155
    const sensorNode = world.sensor({ name: 'S' });
    expect(sensorNode.cli('io zz')).toBe('Err - bad params'); // fw-1.19: simple_sensor-SensorMesh.cpp:598-601
  });
});

describe('withoutCommands', () => {
  it('FW_1_18_COMMANDS is every command the codec knows, incl. RUN_CLI_COMMAND', () => {
    expect([...FW_1_18_COMMANDS].sort()).toEqual([...commandCodecs.values()].map((c) => c.type).sort());
    expect(FW_1_18_COMMANDS.has('RUN_CLI_COMMAND')).toBe(true);
    expect([...FW_1_19_COMMANDS].sort()).toEqual([...FW_1_18_COMMANDS].sort()); // 1.19 adds no companion command
    expect([...FW_1_18_COMMANDS].filter((t) => !FW_1_17_COMMANDS.has(t))).toEqual(['RUN_CLI_COMMAND']);
  });

  it('fw-1.18 minus one command keeps every other fw-1.18 command (RUN_CLI_COMMAND too) and field', () => {
    const p = withoutCommands('fw-1.18', ['GET_STATS']);
    expect(p.id).toBe('fw-1.18-GET_STATS');
    expect([...(p.commands ?? [])].sort()).toEqual([...FW_1_18_COMMANDS].filter((t) => t !== 'GET_STATS').sort());
    expect(p.commands?.has('RUN_CLI_COMMAND')).toBe(true);
    const { id: _id, commands: _commands, ...rest } = p;
    const { id: _baseId, commands: _baseCommands, ...baseRest } = FW_1_18_PROFILE;
    expect(rest).toEqual(baseRest);
    expect(Object.isFrozen(p)).toBe(true);
  });

  it("the base set is the profile's own: fw-1.17 (by name or object) stays without RUN_CLI_COMMAND", () => {
    const p = withoutCommands(FW_1_17_PROFILE, ['GET_AUTOADD_CONFIG', 'SET_AUTOADD_CONFIG']);
    expect(p.id).toBe('fw-1.17-GET_AUTOADD_CONFIG-SET_AUTOADD_CONFIG');
    expect(p.fwVerCode).toBe(13);
    expect(p.commands?.has('RUN_CLI_COMMAND')).toBe(false);
    expect(p.commands?.has('GET_AUTOADD_CONFIG')).toBe(false);
    expect(p.commands?.size).toBe(FW_1_17_COMMANDS.size - 2);
    expect(withoutCommands('fw-1.17', ['GET_STATS']).commands?.has('RUN_CLI_COMMAND')).toBe(false);
  });

  it('does not touch the input; stacks; a command the base already lacks changes nothing', () => {
    const once = withoutCommands('fw-1.18', ['GET_STATS']);
    const twice = withoutCommands(once, ['SEND_LOGIN', 'GET_STATS']);
    expect(twice.id).toBe('fw-1.18-GET_STATS-SEND_LOGIN');
    expect(twice.commands?.has('SEND_LOGIN')).toBe(false);
    expect(once.commands?.has('SEND_LOGIN')).toBe(true);
    expect(FW_1_18_PROFILE.commands).toBeUndefined();
    expect(FW_1_17_COMMANDS.has('GET_STATS')).toBe(true);
    const same = withoutCommands('fw-1.17', ['RUN_CLI_COMMAND']);
    expect(same.id).toBe('fw-1.17');
    expect([...(same.commands ?? [])]).toEqual([...FW_1_17_COMMANDS]);
  });

  it('throws for unknown profiles and command names', () => {
    expect(() => withoutCommands('fw-1.16', ['GET_STATS'])).toThrow(/unknown firmware profile "fw-1.16"/);
    expect(() => withoutCommands('fw-1.18', ['GET_STAT' as 'GET_STATS'])).toThrow(/unknown command type "GET_STAT"/);
  });
});

describe('fw-1.18 (companion-v1.18.0)', () => {
  it('companion identity: FIRMWARE_VER_CODE 14, "v1.18.0", "15 Oct 2026" (fw: companion_radio-MyMesh.h:7, :10, :14)', () => {
    expect(FW_1_18_PROFILE).toMatchObject({ fwVerCode: 14, fwVersion: 'v1.18.0', buildDate: '15 Oct 2026' });
    expect(FW_1_18_PROFILE.commands).toBeUndefined(); // every codec command incl. RUN_CLI_COMMAND (fw: :68)
    expect(pathHashModes(FW_1_18_PROFILE)).toEqual([0, 1, 2]); // fw: companion_radio-MyMesh.cpp:1504-1510
  });

  it('behaviour switches', () => {
    expect(companionFeatures(FW_1_18_PROFILE)).toEqual({
      cliCommandTxtType: true, // fw: companion_radio-MyMesh.cpp:1142
      cliDataPathReturn: false, // fw: helpers-BaseChatMesh.cpp:258-261
      unhandledResponsePush: true, // fw: companion_radio-MyMesh.cpp:761-775
      maxSearchResults: 24, // fw: helpers-BaseChatMesh.h:12
      channelSearchSkipsEmpty: true, // fw: helpers-BaseChatMesh.cpp:396-401
      maxChannelDataLength: 165, // fw: companion_radio-MyMesh.cpp:1230 MAX_GROUP_DATA_LENGTH (MeshCore.h:21)
      // fw-1.19 changes, off in fw-1.18 (tests/profiles/companion.test.ts covers each)
      channelTxtLengthGuard: false, // fw: companion_radio-MyMesh.cpp:1178
      contactNameTerminated: false, // fw: companion_radio-MyMesh.cpp:204
      txtMsgUtf8Validation: false, // fw: helpers-BaseChatMesh.cpp:236-239
      skipEmptyContactSlots: false, // fw: helpers-BaseChatMesh.cpp:874-880
      ackReturnPathRetry: false, // fw: helpers-BaseChatMesh.cpp:376-381
      cliTzOffsetFloat: false, // fw: companion_radio-MyMesh.cpp:2194-2208
      cliBleName: false,
      cliAdcMultiplier: false,
      cliBuzzer: false,
      cliGpsCommands: false,
      cliNumericRadioArgs: false, // upstream companion-v1.18.0 src/helpers/CommonRadioPrefs.cpp:72, :90
      cliSignedTxPower: false, // fw: companion_radio-NodePrefs.h:105
      cliReplyMaxBytes: 160, // fw: helpers-BaseChatMesh.cpp:263 temp[166]
    });
  });

  it('repeater and sensor sections', () => {
    expect(FW_1_18_REPEATER).toEqual({
      fwVersion: 'v1.18.0',
      buildDate: '15 Oct 2026',
      fwLevel: 2, // fw: simple_repeater-MyMesh.cpp:44
      role: 'repeater',
      maxClients: 32, // fw: helpers-ClientACL.h:44-45
      maxNeighbours: 50,
      loopDetectDefault: 1, // fw: simple_repeater-MyMesh.cpp:911
      cliCommandTxtType: true, // fw: simple_repeater-MyMesh.cpp:707
      loginResponse: 'server-login-ok', // fw: simple_repeater-MyMesh.cpp:134-144
      manufacturer: 'Mock Repeater',
      discoverWhenHidden: false, // fw: simple_repeater-MyMesh.cpp:793
      transportCodeZeroWildcard: true, // fw: helpers-RegionMap.cpp:191
      powerCommand: true, // fw: helpers-CommonCLI.cpp:287-299
      // fw-1.19 switches at their fw-1.18 values (see RepeaterProfile)
      readOnlyPassword: false,
      aclKeepsAdmins: false,
      separateReqTimestamp: false,
      subscribeRequests: false,
      statusDupsSaturate: false,
      textPayloadValidation: false,
      replyEchoGuard: false,
      cliReplyMaxBytes: 160, // fw: simple_repeater-MyMesh.cpp:733 temp[166]
      gpsPrefsCli: false,
      advertLocCommands: false,
      sensorListPaging: false,
      numericRadioArgs: false,
      signedTxPower: false,
      scopeZeroUnscoped: false,
    });
    expect(FW_1_18_SENSOR).toEqual({
      fwVersion: 'v1.18.0',
      buildDate: '15 Oct 2026',
      fwLevel: 1, // fw: simple_sensor-SensorMesh.cpp:51
      role: 'sensor',
      maxClients: 32,
      manufacturer: 'Mock Sensor',
      maxSearchResults: 24, // fw: simple_sensor-SensorMesh.h:46
      cliCommandTxtType: true, // fw: simple_sensor-SensorMesh.cpp:663
      subscribeRequests: true, // fw: simple_sensor-SensorMesh.cpp:213-252
      mcuTemperatureTelemetry: true, // fw: simple_sensor-SensorMesh.cpp:155-158
      scopedFloodReplies: true, // fw: simple_sensor-SensorMesh.cpp:920-939
      // fw-1.19 switches set to the 1.18 behaviour
      sharedPasswordLogins: false, // fw: simple_sensor-SensorMesh.cpp:377-397
      aclKeepsAdmins: false, // fw: helpers-ClientACL.cpp:99, :112
      telemetryPermsByRole: false, // fw: simple_sensor-SensorMesh.cpp:149-154
      gpsMovementDeltas: false, // fw: simple_sensor-SensorMesh.cpp:110-131
      textPayloadValidation: false, // fw: simple_sensor-SensorMesh.cpp:647
      replyEchoGuard: false,
      cliReplyMaxBytes: 160, // fw: simple_sensor-SensorMesh.cpp:670 temp[166]
      strictIoCommand: false, // fw: simple_sensor-SensorMesh.cpp:499
    });
  });
});

describe('fw-1.17 (upstream companion-v1.17.1 / repeater-v1.17.1)', () => {
  it('companion identity: FIRMWARE_VER_CODE 13, "v1.17.1", "14 Aug 2026" (upstream MyMesh.h:8, :11, :15)', () => {
    expect(FW_1_17_PROFILE).toMatchObject({ id: 'fw-1.17', fwVerCode: 13, fwVersion: 'v1.17.1', buildDate: '14 Aug 2026' });
  });

  it('same build limits, private-key flags and path-hash modes as fw-1.18 (unchanged in the diff)', () => {
    for (const k of [
      'manufacturer',
      'maxContacts',
      'maxGroupChannels',
      'offlineQueueSize',
      'maxTxPowerDbm',
      'privateKeyExport',
      'privateKeyImport',
      'pathHashModes',
    ] as const) {
      expect(FW_1_17_PROFILE[k], k).toEqual(FW_1_18_PROFILE[k]);
    }
  });

  it('commands: every codec command except RUN_CLI_COMMAND (66, "v14+")', () => {
    const all = [...commandCodecs.values()].map((c) => c.type);
    expect(FW_1_17_COMMANDS.size).toBe(all.length - 1);
    expect(FW_1_17_COMMANDS.has('RUN_CLI_COMMAND')).toBe(false);
    for (const t of all) if (t !== 'RUN_CLI_COMMAND') expect(FW_1_17_COMMANDS.has(t), t).toBe(true);
    expect(FW_1_17_PROFILE.commands).toBe(FW_1_17_COMMANDS);
  });

  it('behaviour switches: each differs from fw-1.18', () => {
    expect(companionFeatures(FW_1_17_PROFILE)).toEqual(FW_1_17_FEATURES);
    expect(FW_1_17_FEATURES).toEqual({
      cliCommandTxtType: false, // upstream companion-v1.17.1 MyMesh.cpp:1095
      cliDataPathReturn: true, // upstream companion-v1.17.1 BaseChatMesh.cpp:256-264
      unhandledResponsePush: false, // upstream companion-v1.17.1 MyMesh.cpp:737-748
      maxSearchResults: 8, // upstream companion-v1.17.1 BaseChatMesh.h:12
      channelSearchSkipsEmpty: false, // upstream companion-v1.17.1 BaseChatMesh.cpp:368-376
      maxChannelDataLength: COMPANION_LIMITS.MAX_CHANNEL_DATA_LENGTH, // upstream companion-v1.17.1 MyMesh.cpp:101, :1183
      // fw-1.19 changes: fw-1.17 behaves like fw-1.18
      channelTxtLengthGuard: false,
      contactNameTerminated: false,
      txtMsgUtf8Validation: false,
      skipEmptyContactSlots: false,
      ackReturnPathRetry: false,
      cliTzOffsetFloat: false,
      cliBleName: false,
      cliAdcMultiplier: false,
      cliBuzzer: false,
      cliGpsCommands: false,
      cliNumericRadioArgs: false,
      cliSignedTxPower: false,
      cliReplyMaxBytes: 160,
    });
    const v117 = [
      'cliCommandTxtType',
      'cliDataPathReturn',
      'unhandledResponsePush',
      'maxSearchResults',
      'channelSearchSkipsEmpty',
      'maxChannelDataLength',
    ] as const;
    for (const k of Object.keys(FW_1_18_FEATURES) as (keyof typeof FW_1_18_FEATURES)[]) {
      if ((v117 as readonly string[]).includes(k)) expect(FW_1_17_FEATURES[k], k).not.toEqual(FW_1_18_FEATURES[k]);
      else expect(FW_1_17_FEATURES[k], k).toEqual(FW_1_18_FEATURES[k]);
    }
  });

  it('repeater section: version strings, MAX_CLIENTS 20, loop detect off, no CLI_COMMAND, hidden still discoverable', () => {
    expect(FW_1_17_REPEATER).toEqual({
      ...FW_1_18_REPEATER,
      fwVersion: 'v1.17.1', // upstream repeater-v1.17.1 simple_repeater/MyMesh.h:78
      buildDate: '14 Aug 2026', // :74
      maxClients: 20, // upstream repeater-v1.17.1 src/helpers/ClientACL.h:36-37
      loopDetectDefault: 0, // ctor does not set loop_detect (upstream repeater-v1.17.1 MyMesh.cpp:895-909)
      cliCommandTxtType: false, // upstream repeater-v1.17.1 MyMesh.cpp:707
      discoverWhenHidden: true, // upstream repeater-v1.17.1 MyMesh.cpp:791-793
      transportCodeZeroWildcard: false, // upstream companion-v1.17.1 src/helpers/RegionMap.cpp:190-205 (no :191 line)
      powerCommand: false, // upstream repeater-v1.17.1 src/helpers/CommonCLI.cpp:272-276, :444
    });
    // unchanged: FIRMWARE_VER_LEVEL 2 and the RESP_SERVER_LOGIN_OK login reply
    expect(FW_1_17_REPEATER.fwLevel).toBe(FIRMWARE_VER_LEVEL.REPEATER);
    expect(FW_1_17_REPEATER.loginResponse).toBe('server-login-ok');
    expect(repeaterProfile(FW_1_17_PROFILE)).toBe(FW_1_17_REPEATER);
  });

  it('sensor section: version strings, MAX_CLIENTS 20, MAX_SEARCH_RESULTS 8, no CLI_COMMAND / subscribe / MCU temp', () => {
    expect(FW_1_17_SENSOR).toEqual({
      ...FW_1_18_SENSOR,
      fwVersion: 'v1.17.1', // upstream repeater-v1.17.1 simple_sensor/SensorMesh.h:41
      buildDate: '14 Aug 2026', // :37
      maxClients: 20,
      maxSearchResults: 8, // :46
      cliCommandTxtType: false, // upstream repeater-v1.17.1 SensorMesh.cpp:579
      subscribeRequests: false,
      mcuTemperatureTelemetry: false,
      scopedFloodReplies: false, // upstream repeater-v1.17.1 SensorMesh.cpp:475, :478, :544, :551, :574, :604
    });
    expect(FW_1_17_SENSOR.fwLevel).toBe(FIRMWARE_VER_LEVEL.SENSOR);
    expect(sensorProfile(FW_1_17_PROFILE)).toBe(FW_1_17_SENSOR);
  });
});

describe('fw-1.19 (companion-v1.19.0, docs/firmware/v1.19.0/)', () => {
  it('identity: FIRMWARE_VER_CODE 14 (unchanged), "v1.19.0", "3 Dec 2026" on companion, repeater and sensor', () => {
    expect(FW_1_19_PROFILE).toMatchObject({ id: 'fw-1.19', fwVerCode: 14, fwVersion: 'v1.19.0', buildDate: '3 Dec 2026' }); // fw-1.19: companion_radio-MyMesh.h:7, :10, :14
    expect(FW_1_19_REPEATER).toMatchObject({ fwVersion: 'v1.19.0', buildDate: '3 Dec 2026', fwLevel: 2 }); // fw-1.19: simple_repeater-MyMesh.h:70-76
    expect(FW_1_19_SENSOR).toMatchObject({ fwVersion: 'v1.19.0', buildDate: '3 Dec 2026', fwLevel: 1 }); // fw-1.19: simple_sensor-SensorMesh.h:37-43
    expect(FW_1_19_SENSOR).toMatchObject({
      sharedPasswordLogins: true, // fw-1.19: simple_sensor-SensorMesh.cpp:446-482
      aclKeepsAdmins: true, // fw-1.19: helpers-ClientACL.cpp:118-119
      telemetryPermsByRole: true, // fw-1.19: simple_sensor-SensorMesh.cpp:216-221
      gpsMovementDeltas: true, // fw-1.19: simple_sensor-SensorMesh.cpp:152-194
      textPayloadValidation: true, // fw-1.19: simple_sensor-SensorMesh.cpp:736-738
      replyEchoGuard: true, // fw-1.19: simple_sensor-SensorMesh.cpp:739-740
      cliReplyMaxBytes: 163, // fw-1.19: simple_sensor-SensorMesh.cpp:765 temp[169]
      strictIoCommand: true, // fw-1.19: simple_sensor-SensorMesh.cpp:583
    });
    expect(FW_1_19_PROFILE.commands).toBeUndefined();
    expect(pathHashModes(FW_1_19_PROFILE)).toEqual([0, 1, 2]);
  });

  it('same build limits and private-key flags as fw-1.18', () => {
    for (const k of [
      'maxContacts',
      'maxGroupChannels',
      'offlineQueueSize',
      'maxTxPowerDbm',
      'privateKeyExport',
      'privateKeyImport',
    ] as const) {
      expect(FW_1_19_PROFILE[k], k).toEqual(FW_1_18_PROFILE[k]);
    }
  });
});

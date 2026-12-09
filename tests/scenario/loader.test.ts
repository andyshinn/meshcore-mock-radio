/**
 * Loading scenario files (YAML / JSON) and building worlds from them (docs/M3-CONTRACTS.md §4.3-§4.4).
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { REQ_TYPE } from '../../src/constants/packet.js';
import { createWorldFromScenario, loadScenario, parseScenario, ScenarioValidationError } from '../../src/scenario/index.js';
import type { ScenarioFile, ScenarioWorld } from '../../src/scenario/types.js';
import { ByteWriter, toHex } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import { LPP } from '../../src/world/lpp.js';
import type { CompanionNode } from '../../src/world/nodes/companion.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { SensorNode } from '../../src/world/nodes/sensor.js';
import type { WorldPort } from '../../src/world/types.js';
import { Client } from '../world/sensorClient.js';

const worlds: ScenarioWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.world.stop();
});
function build(file: ScenarioFile, opts?: Parameters<typeof createWorldFromScenario>[1]): ScenarioWorld {
  const sw = createWorldFromScenario(file, opts);
  worlds.push(sw);
  return sw;
}

function caught(fn: () => unknown): ScenarioValidationError {
  try {
    fn();
  } catch (err) {
    if (err instanceof ScenarioValidationError) return err;
    throw err;
  }
  throw new Error('expected a ScenarioValidationError');
}

describe('parseScenario', () => {
  it('parses YAML and JSON into the same document', () => {
    const yaml =
      'seed: 7\nnodes:\n  - { id: a, type: companion }\nsteps:\n  - wait: 5s\n  - dm: { from: a, text: still there? }\n';
    const json = JSON.stringify({
      seed: 7,
      nodes: [{ id: 'a', type: 'companion' }],
      steps: [{ wait: '5s' }, { dm: { from: 'a', text: 'still there?' } }],
    });
    expect(parseScenario(yaml)).toEqual(JSON.parse(json));
    expect(parseScenario(json)).toEqual(JSON.parse(json));
  });

  it('a syntax error is one issue with line:col', () => {
    const err = caught(() => parseScenario('seed: 1\nnodes: [\n  { id: a\n', { filename: 'broken.yaml' }));
    expect(err.issues).toHaveLength(1);
    expect(err.issues[0]?.path).toBe('');
    expect(err.issues[0]?.message).toMatch(/^syntax error at \d+:\d+: /);
    expect(err.issues[0]?.line).toBeGreaterThan(1);
    expect(err.source).toBe('broken.yaml');
    expect(err.message).toMatch(/^broken\.yaml: invalid scenario \(1 issue\)/);
  });

  it('duplicate keys are a syntax error', () => {
    const err = caught(() => parseScenario('seed: 1\nseed: 2\n'));
    expect(err.issues[0]?.message).toMatch(/syntax error at 2:1/);
  });

  it('validation issues carry the JSON path, the step index and the source position', () => {
    const text = [
      'nodes:', //                                       1
      '  - { id: alice, type: companion }', //           2
      'steps:', //                                       3
      '  - wait: 5s', //                                 4
      '  - dm: { from: alice, text: hi, route: up }', // 5
      '  - reboot: alice', //                            6
    ].join('\n');
    const err = caught(() => parseScenario(text, { filename: 's.yaml' }));
    expect(err.issues).toEqual([
      {
        path: '/steps/1/dm/route',
        message: expect.stringMatching(/must be one of: "auto", "flood", "direct"/),
        stepIndex: 1,
        line: 5,
        column: 41,
      },
      {
        path: '/steps/2/reboot',
        message: 'reboot target "alice" must be a repeater (it is a companion)',
        stepIndex: 2,
        line: 6,
        column: 13,
      },
    ]);
    expect(err.message).toBe(
      `s.yaml: invalid scenario (2 issues): /steps/1/dm/route (step 2, line 5:41): ${err.issues[0]?.message}`,
    );
  });

  it('channel / region / channelPost mistakes are validation issues with a position, not build-time errors', () => {
    const text = [
      'radio: { channels: [{ name: Priv, secret: zz }] }', //                                1
      'nodes:', //                                                                             2
      '  - { id: a, type: companion, channels: [Secret] }', //                                 3
      '  - { id: r, type: repeater, regions: [us], defaultRegion: eu }', //                    4
      'steps:', //                                                                             5
      '  - channelPost: { from: a, channel: Nope, text: hi }', //                              6
    ].join('\n');
    const err = caught(() => parseScenario(text));
    expect(err.issues.map((i) => [i.path, i.line])).toEqual([
      ['/radio/channels/0/secret', 1],
      ['/nodes/0/channels/0', 3],
      ['/nodes/1/defaultRegion', 4],
      ['/steps/0/channelPost/channel', 6],
    ]);
    expect(err.issues[3]?.stepIndex).toBe(0);
    expect(err.issues[0]?.message).toBe('must be 32 or 64 hex characters, or base64 of a 16 or 32-byte key');
  });

  it('an empty document is not a scenario', () => {
    expect(caught(() => parseScenario('')).issues).toEqual([
      { path: '', message: expect.stringMatching(/must be an object/) },
    ]);
  });
});

describe('loadScenario', () => {
  it('reads a path or a file URL', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mmr-scenario-'));
    const p = join(dir, 'x.yaml');
    writeFileSync(p, 'name: x\nsteps: [{ wait: 1s }]\n');
    expect(await loadScenario(p)).toEqual({ name: 'x', steps: [{ wait: '1s' }] });
    expect(await loadScenario(pathToFileURL(p))).toEqual({ name: 'x', steps: [{ wait: '1s' }] });
    writeFileSync(p, 'steps: [{ wait: soon }]\n');
    await expect(loadScenario(p)).rejects.toMatchObject({
      name: 'ScenarioValidationError',
      source: p,
      issues: [{ path: '/steps/0/wait', stepIndex: 0 }],
    });
  });
});

describe('createWorldFromScenario', () => {
  it('radio board and gps options reach the radio (#74)', () => {
    const file = parseScenario(
      'radio:\n  board: { buzzer: true, adcMultiplier: 1.5 }\n  gps: { enabled: true, fix: true, sats: 6, lat: 1, lon: 2 }\nsteps: []\n',
    );
    const sw = build(file);
    expect(sw.radio.board).toEqual({ buzzer: true, adcMultiplier: 1.5 });
    expect(sw.radio.gps).toMatchObject({ on: true, fix: true, sats: 6, lat: 1, lon: 2 });
    expect(build({ radio: { id: 'r2', gps: true } }).radio.gps?.on).toBe(false);
    expect(() => parseScenario('radio:\n  gps: { sats: 1.5 }\n')).toThrow(ScenarioValidationError);
    expect(() => parseScenario('radio:\n  board: { beep: true }\n')).toThrow(ScenarioValidationError);
    expect(() => parseScenario('radio:\n  board: { adcMultiplier: 0 }\n')).toThrow(ScenarioValidationError);
    expect(() => parseScenario('radio:\n  gps: { sats: 2147483648 }\n')).toThrow(ScenarioValidationError);
  });

  it('builds the world, radio, nodes, links, knows, offline nodes and CLI overrides (steps not run)', () => {
    const sw = build({
      seed: 9,
      hopLatency: '100ms',
      radio: { name: 'Base', channels: ['Public', '#test'], knows: 'all', customVars: { gps: '0' } },
      nodes: [
        { id: 'alice', type: 'companion', name: 'Alice', autoReply: { text: 'pong' }, channels: ['#test'] },
        { id: 'hill', type: 'repeater', name: 'Hilltop', password: 'hunter2', cli: { ver: 'v9', neighbors: null } },
        { id: 'temp', type: 'sensor', offline: true },
      ],
      links: [
        ['radio', 'hill'],
        ['hill', 'alice', { snr: 4, rssi: -101, reverse: { snr: 3 } }],
      ],
      steps: [{ dm: { from: 'alice', text: 'x' } }],
    });
    expect(sw.world.seed).toBe(9);
    expect(sw.world.hopLatencyMs).toBe(100);
    expect(sw.world.clock.kind).toBe('virtual');
    expect(sw.radio.id).toBe('radio');
    expect(sw.radio.name).toBe('Base');
    expect(Object.keys(sw.nodes)).toEqual(['radio', 'alice', 'hill', 'temp']);
    expect(sw.world.nodes.map((n) => n.id)).toEqual(['radio', 'alice', 'hill', 'temp']);
    expect(sw.nodes.alice?.kind).toBe('companion');
    expect((sw.nodes.alice as CompanionNode).channels.map((c) => c.name)).toEqual(['#test']);
    expect((sw.nodes.hill as RepeaterNode).state.prefs.password).toBe('hunter2');
    expect([...(sw.nodes.hill as RepeaterNode).cliHandlers.keys()]).toEqual(['ver', 'neighbors']);
    expect(sw.nodes.temp?.isOnline).toBe(false);
    expect(sw.world.links().map((l) => [l.a, l.b, l.ab.snr, l.ab.rssi, l.ba.snr])).toEqual([
      ['radio', 'hill', 10, -70, 10],
      ['hill', 'alice', 4, -101, 3],
    ]);
    expect(sw.radio.state.contacts.map((c) => c.name)).toEqual(['Alice', 'Hilltop', 'temp']);
    expect(sw.steps).toEqual([{ dm: { from: 'alice', text: 'x' } }]);
    expect(sw.world.onAir).toEqual([]);
  });

  it('options override the file; the file clock is the default', () => {
    const sw = build(
      { seed: 1, clock: 'virtual', profile: 'fw-1.17', strict: false },
      { seed: 2, profile: 'fw-1.18', strict: true },
    );
    expect(sw.world.seed).toBe(2);
    expect(sw.world.profile.id).toBe('fw-1.18');
    expect(sw.world.strict).toBe(true);
    expect(build({ profile: 'fw-1.17' }).world.profile.id).toBe('fw-1.17');
    expect(build({ radio: { id: 'dut' } }).radio.id).toBe('dut');
  });

  it('ACL entries may name nodes defined later; identities equal a hand-built world', () => {
    const sw = build({
      seed: 5,
      nodes: [
        { id: 'temp', type: 'sensor', acl: [{ node: 'alice', role: 'read-only' }, { node: 'radio' }] },
        { id: 'hill', type: 'repeater', acl: [{ node: 'alice' }, { publicKey: 'cd'.repeat(32), permissions: 1 }] },
        { id: 'alice', type: 'companion' },
      ],
    });
    const alice = sw.nodes.alice as CompanionNode;
    const temp = sw.nodes.temp as SensorNode;
    const hill = sw.nodes.hill as RepeaterNode;
    expect(temp.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([
      [toHex(alice.publicKey), 1],
      [toHex(sw.radio.publicKey), 3],
    ]);
    expect(hill.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([
      [toHex(alice.publicKey), 3],
      ['cd'.repeat(32), 1],
    ]);
    const byHand = createWorld({ seed: 5 });
    byHand.radio();
    byHand.sensor({ id: 'temp' });
    byHand.repeater({ id: 'hill' });
    const a2 = byHand.companion({ id: 'alice' });
    expect(toHex(a2.publicKey)).toBe(toHex(alice.publicKey));
    void byHand.stop();
  });

  it('a sensor takes defaultRegion and gpio, so a scenario sensor accepts a telemetry subscription (fw-1.19: simple_sensor-SensorMesh.cpp:285-305)', async () => {
    const file = parseScenario(
      ['nodes:', '  - { id: temp, type: sensor, defaultRegion: metro, gpio: 1, password: pw }'].join('\n'),
    );
    const sw = createWorldFromScenario(file, { clock: 'virtual' });
    const temp = sw.nodes.temp as SensorNode;
    expect(temp.defaultRegion).toBe('metro');
    expect(temp.gpio).toBe(1);
    expect(temp.cli('io')).toBe('1');
    const client = new Client(sw.world as unknown as WorldPort, 'Sub');
    client.know(temp);
    sw.world.link(client, temp, { snr: 5, rssi: -80 });
    client.login(temp, 'pw', 1_750_000_000, 'direct');
    await sw.world.advance('2s');
    const deltas = Uint8Array.of(1, LPP.VOLTAGE, 0, 10);
    const req = new ByteWriter().u32(7).u16(600).u8(0).u8(deltas.length).bytes(deltas).finish();
    client.req(temp, 1_750_000_001, REQ_TYPE.SUBSCRIBE, req);
    await sw.world.advance('2s');
    const reply = client.got[1]?.data ?? new Uint8Array(8);
    expect(toHex(reply.subarray(4, 8))).toBe('58020000'); // accepted: 600 s, not the zero-expiry error
    expect(new TextDecoder().decode(reply.subarray(8, 13))).toBe('metro');
    await sw.world.stop();
  });

  it('what validates builds: channels, regions and channelPost accepted by the validator resolve', async () => {
    const file = parseScenario(
      [
        'radio: { channels: [Public, "#test", { name: B64, secret: "izOH6cXN6mrJ5e26oRXNcg==" }] }',
        'nodes:',
        '  - { id: a, type: companion, channels: [{ name: Priv, secret: "0123456789abcdef0123456789abcdef" }] }',
        '  - { id: r, type: repeater, regions: [us, "#eu"], defaultRegion: "#us", homeRegion: eu }',
        'links: [[radio, a]]',
        'steps:',
        '  - channelPost: { from: a, channel: Priv, text: x }',
        '  - channelPost: { from: a, channel: "#other", text: y }',
      ].join('\n'),
    );
    const sw = createWorldFromScenario(file);
    await expect(sw.play()).resolves.toMatchObject({ steps: 2 });
    await sw.world.stop();
  });

  it('rejects an invalid file with every issue', () => {
    const err = caught(() =>
      createWorldFromScenario({
        nodes: [{ id: 'a', type: 'companion' }],
        links: [['a', 'ghost']],
        steps: [{ wait: 'later' }],
      } as unknown as ScenarioFile),
    );
    expect(err.issues.map((i) => i.path)).toEqual(['/steps/0/wait', '/links/0/1']);
  });
});

/**
 * The scenario JSON Schema (docs/M3-CONTRACTS.md §4.3): the shipped file is generated and current, the TS-authored
 * schema matches the TS types at type level, and ajv (the reference implementation, devDependency) agrees with the
 * built-in validator — valid examples pass both, invalid documents fail both at the same JSON path.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { Ajv, type ErrorObject } from 'ajv';
import { describe, expect, expectTypeOf, it } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { renderSchema, SCHEMA_FILE } from '../../scripts/gen-schema.js';
import { SCENARIO_SCHEMA, SCENARIO_SCHEMA_ID, validateScenario } from '../../src/scenario/index.js';
import type {
  AdvertStep,
  ChannelPostStep,
  CliStep,
  DmStep,
  LinkSpec,
  ScenarioAclEntry,
  ScenarioCompanion,
  ScenarioFile,
  ScenarioNeighbour,
  ScenarioRadio,
  ScenarioRepeater,
  ScenarioSensor,
  ScenarioStep,
  ScenarioStepKind,
} from '../../src/scenario/types.js';
import type { LppReading } from '../../src/world/lpp.js';
import type { RepeaterPrefs } from '../../src/world/repeater/types.js';
import type { GeoLocation, RtcOptions } from '../../src/world/types.js';

const ROOT = new URL('../../', import.meta.url);
const EXAMPLES = new URL('examples/scenarios/', ROOT);
const exampleFiles = readdirSync(EXAMPLES).filter((f) => /\.ya?ml$/.test(f));

function makeAjv() {
  const ajv = new Ajv({ allErrors: true, strict: true, strictTuples: false });
  return ajv.compile(JSON.parse(readFileSync(SCHEMA_FILE, 'utf8')));
}

/** ajv error → the JSON pointer our validator would use (unknown keys point at the key). */
function ajvPath(e: ErrorObject): string {
  const extra = (e.params as { additionalProperty?: string }).additionalProperty;
  return extra === undefined ? e.instancePath : `${e.instancePath}/${extra}`;
}

describe('schema file', () => {
  it('is generated from SCENARIO_SCHEMA and current', () => {
    expect(readFileSync(SCHEMA_FILE, 'utf8')).toBe(renderSchema());
    const parsed = JSON.parse(readFileSync(SCHEMA_FILE, 'utf8'));
    expect(parsed.$id).toBe(SCENARIO_SCHEMA_ID);
    expect(parsed.$schema).toBe('http://json-schema.org/draft-07/schema#');
  });

  it('`gen-schema --check` exits 0 when current', () => {
    const out = execFileSync('pnpm', ['exec', 'tsx', 'scripts/gen-schema.ts', '--check'], {
      cwd: ROOT,
      encoding: 'utf8',
    });
    expect(out).toBe('');
  });

  it('is a valid draft-07 schema that ajv compiles in strict mode', () => {
    expect(() => makeAjv()).not.toThrow();
  });
});

describe('schema ↔ TS types (type level)', () => {
  type S = typeof SCENARIO_SCHEMA;
  type D = S['definitions'];
  type Keys<T> = keyof T & string;

  it('top-level properties are exactly the ScenarioFile keys', () => {
    expectTypeOf<Keys<S['properties']>>().toEqualTypeOf<Keys<ScenarioFile>>();
  });

  it('step kinds are exactly the ScenarioStep keys', () => {
    type SchemaKinds = D['step']['oneOf'][number]['required'][number];
    type UnionKeys<U> = U extends unknown ? keyof U : never;
    expectTypeOf<SchemaKinds>().toEqualTypeOf<ScenarioStepKind>();
    expectTypeOf<UnionKeys<ScenarioStep>>().toEqualTypeOf<ScenarioStepKind>();
  });

  it('node definitions match ScenarioCompanion / ScenarioRepeater / ScenarioSensor', () => {
    expectTypeOf<Keys<D['companion']['properties']>>().toEqualTypeOf<Keys<ScenarioCompanion>>();
    expectTypeOf<Keys<D['repeater']['properties']>>().toEqualTypeOf<Keys<ScenarioRepeater>>();
    expectTypeOf<Keys<D['sensor']['properties']>>().toEqualTypeOf<Keys<ScenarioSensor>>();
    expectTypeOf<D['companion']['properties']['type']['const']>().toEqualTypeOf<ScenarioCompanion['type']>();
    expectTypeOf<D['repeater']['properties']['type']['const']>().toEqualTypeOf<ScenarioRepeater['type']>();
    expectTypeOf<D['sensor']['properties']['type']['const']>().toEqualTypeOf<ScenarioSensor['type']>();
  });

  it('step bodies and nested objects match their TS types', () => {
    expectTypeOf<Keys<D['channelPostStep']['properties']>>().toEqualTypeOf<Keys<ChannelPostStep>>();
    expectTypeOf<Keys<D['dmStep']['properties']>>().toEqualTypeOf<Keys<DmStep>>();
    expectTypeOf<Keys<D['advertStep']['properties']>>().toEqualTypeOf<Keys<AdvertStep>>();
    expectTypeOf<Keys<D['cliStep']['properties']>>().toEqualTypeOf<Keys<CliStep>>();
    expectTypeOf<Keys<D['radio']['properties']>>().toEqualTypeOf<Keys<ScenarioRadio>>();
    expectTypeOf<Keys<D['radioPrefs']['properties']>>().toEqualTypeOf<Keys<NonNullable<ScenarioRadio['prefs']>>>();
    expectTypeOf<Keys<D['repeaterPrefs']['properties']>>().toEqualTypeOf<Keys<RepeaterPrefs>>();
    expectTypeOf<Keys<D['linkSpec']['properties']>>().toEqualTypeOf<Keys<LinkSpec>>();
    expectTypeOf<Keys<D['aclEntry']['properties']>>().toEqualTypeOf<Keys<ScenarioAclEntry>>();
    expectTypeOf<Keys<D['neighbour']['properties']>>().toEqualTypeOf<Keys<ScenarioNeighbour>>();
    expectTypeOf<Keys<D['rtc']['properties']>>().toEqualTypeOf<Keys<RtcOptions>>();
    expectTypeOf<Keys<D['location']['properties']>>().toEqualTypeOf<Keys<GeoLocation>>();
    expectTypeOf<Keys<D['lppReading']['properties']>>().toEqualTypeOf<Keys<LppReading>>();
  });

  it('the runtime oneOf lists agree with the type-level ones', () => {
    const kinds = SCENARIO_SCHEMA.definitions.step.oneOf.map((b) => b.required[0]);
    expect(kinds).toEqual([
      'channelPost',
      'dm',
      'advert',
      'wait',
      'offline',
      'online',
      'link',
      'unlink',
      'reboot',
      'cli',
      'log',
    ]);
    expect(SCENARIO_SCHEMA.definitions.node.oneOf.map((b) => b.$ref)).toEqual([
      '#/definitions/companion',
      '#/definitions/repeater',
      '#/definitions/sensor',
    ]);
  });
});

/** Valid beyond the examples: every step kind and option form. */
const VALID: Record<string, unknown> = {
  empty: {},
  // Channel secrets resolveChannel accepts (src/mesh/channels.ts; fw: helpers-BaseChatMesh.cpp:911-925), names that
  // derive one, channelPost channels that resolve for the sender, regions RepeaterNode.seedRegions can find.
  'channels, regions and channelPost that build': {
    radio: {
      channels: [
        'Public',
        '#test',
        { name: 'Hex16', secret: '0123456789abcdef0123456789ABCDEF' },
        { name: 'Hex32', secret: `${'ab'.repeat(32)}` },
        { name: 'B64-16', secret: 'izOH6cXN6mrJ5e26oRXNcg==' },
        { name: 'B64-32', secret: ' AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8= ' },
        { name: 'Public' },
      ],
    },
    nodes: [
      { id: 'a', type: 'companion', channels: [{ name: 'Priv', secret: 'izOH6cXN6mrJ5e26oRXNcg' }] },
      { id: 'r', type: 'repeater', regions: ['us', { name: '#eu' }], defaultRegion: '#us', homeRegion: 'eu' },
      { id: 'w', type: 'repeater', defaultRegion: '*' },
    ],
    steps: [
      { channelPost: { from: 'a', channel: 'Priv', text: 'own channel' } },
      { channelPost: { from: 'a', channel: '#elsewhere', text: 'hashtag' } },
      { channelPost: { from: 'a', channel: 'Public', text: 'always' } },
    ],
  },
  everything: {
    $schema: '../../schema/scenario.schema.json',
    name: 'all',
    description: 'every form',
    seed: 4294967295,
    profile: 'fw-1.17',
    clock: 'real',
    hopLatency: '250ms',
    strict: true,
    radio: {
      id: 'dut',
      name: 'Base',
      channels: ['Public', { name: '#test' }, { name: 'Private', secret: '00112233445566778899aabbccddeeff' }],
      prefs: { nodeName: 'B', txPowerDbm: 22, telemetryModes: { base: 2, loc: 0, env: 1 }, pathHashMode: 1 },
      location: { lat: -33.9, lon: 151.2 },
      rtc: { offset: '-1h', skew: 0.001 },
      knows: ['a'],
      customVars: { gps: '1' },
    },
    nodes: [
      {
        id: 'a',
        type: 'companion',
        name: 'A',
        pathHashSize: 2,
        rtc: { epoch: 1_700_000_000 },
        channels: ['Public'],
        ack: false,
        autoReply: 'echo',
        autoReplyDelay: 500,
        knowsAll: false,
      },
      { id: 'b', type: 'companion', autoReply: { text: 'busy' }, offline: true },
      {
        id: 'r',
        type: 'repeater',
        acl: [
          { node: 'a', role: 'read-write' },
          { publicKey: 'ab'.repeat(32), permissions: 3 },
        ],
        regions: ['us', { name: 'sea', parent: 'us', allowFlood: false }],
        defaultRegion: 'us',
        homeRegion: 'sea',
        neighbours: [{ node: 's', snr: -3.5, heardAgo: '90s', advertTimestamp: 1_700_000_000 }],
        loginResponse: 'legacy-ok',
        telemetry: [
          { channel: 2, type: 'ACCELEROMETER', value: [0.1, 0.2, 9.8] },
          { channel: 3, type: 136, value: { lat: 1, lon: 2, alt: 3 } },
        ],
        cli: { ver: 'v9', neighbors: null, 'get bootloader.ver': { reply: '> 0.9.1', delay: '45s' }, x: { reply: null } },
        prefs: { loopDetect: 2, disableFwd: true },
      },
      { id: 's', type: 'sensor', password: 'p', acl: [{ node: 'dut' }], telemetry: [] },
    ],
    links: [
      ['dut', 'r'],
      ['r', 'a', { snr: 1, rssi: -100, jitter: 0.5, drop: 0.1, latency: '1s', reverse: { snr: -1, jitter: { ms: 20 } } }],
    ],
    steps: [
      { channelPost: { from: 'a', channel: 'Public', text: 'hi', sentAt: '-90s', senderName: 'Al' } },
      { dm: { from: 'a', to: 'b', text: 'x', sentAt: 1_700_000_000, attempt: 2, route: 'flood' } },
      { advert: { from: 'r', flood: false, timestamp: '-1m' } },
      { wait: 1500 },
      { wait: '1h30m' },
      { offline: 'a' },
      { offline: { node: 'a', for: '10s' } },
      { online: 'a' },
      { link: ['a', 'b'] },
      { link: ['a', 'b', { snr: 3 }] },
      { unlink: ['a', 'b'] },
      { reboot: 'r' },
      { reboot: { node: 'r', delay: '2s' } },
      { cli: { node: 'r', command: 'get owner.info', reply: null } },
      { cli: { node: 'r', command: 'ver', reply: '> late', delay: '45s' } },
      { cli: { node: 'r', command: 'clock', reply: 'x', delay: 2500 } },
      { log: 'done' },
    ],
  },
};

/** Schema-level invalid documents → the JSON path both validators must report. */
const INVALID: Array<[string, unknown, string]> = [
  ['root not an object', [], ''],
  ['channel secret not hex / base64', { radio: { channels: [{ name: 'Priv', secret: 'zz' }] } }, '/radio/channels/0/secret'],
  [
    'channel secret of the wrong length',
    { nodes: [{ id: 'a', type: 'companion', channels: [{ name: 'P', secret: 'abcd'.repeat(5) }] }] },
    '/nodes/0/channels/0/secret',
  ],
  ['negative seed', { seed: -1 }, '/seed'],
  ['seed not integer', { seed: 1.5 }, '/seed'],
  ['unknown clock', { clock: 'fast' }, '/clock'],
  ['unknown profile', { profile: 'fw-9' }, '/profile'],
  ['unknown top-level key', { bogus: 1 }, '/bogus'],
  ['node without type', { nodes: [{ id: 'a' }] }, '/nodes/0'],
  ['unknown node type', { nodes: [{ id: 'a', type: 'robot' }] }, '/nodes/0/type'],
  ['repeater key on a companion', { nodes: [{ id: 'a', type: 'companion', password: 'x' }] }, '/nodes/0/password'],
  ['bad repeater pref', { nodes: [{ id: 'r', type: 'repeater', prefs: { floodMax: 'many' } }] }, '/nodes/0/prefs/floodMax'],
  ['unknown repeater pref', { nodes: [{ id: 'r', type: 'repeater', prefs: { turbo: true } }] }, '/nodes/0/prefs/turbo'],
  [
    'bad lpp type',
    { nodes: [{ id: 's', type: 'sensor', telemetry: [{ channel: 1, type: 'WARP', value: 1 }] }] },
    '/nodes/0/telemetry/0/type',
  ],
  ['short public key', { nodes: [{ id: 'r', type: 'repeater', acl: [{ publicKey: 'abcd' }] }] }, '/nodes/0/acl/0/publicKey'],
  ['cli override reply not a string', { nodes: [{ id: 'r', type: 'repeater', cli: { ver: 5 } }] }, '/nodes/0/cli/ver'],
  ['bad pathHashSize', { nodes: [{ id: 'a', type: 'companion', pathHashSize: 4 }] }, '/nodes/0/pathHashSize'],
  ['latitude out of range', { radio: { location: { lat: 100, lon: 0 } } }, '/radio/location/lat'],
  ['bad knows', { radio: { knows: 'some' } }, '/radio/knows'],
  ['radio prefs typo', { radio: { prefs: { txPower: 3 } } }, '/radio/prefs/txPower'],
  ['link too short', { links: [['a']] }, '/links/0'],
  ['link snr not a number', { links: [['a', 'b', { snr: 'x' }]] }, '/links/0/2/snr'],
  ['link drop > 1', { links: [['a', 'b', { drop: 2 }]] }, '/links/0/2/drop'],
  ['unparseable wait', { steps: [{ wait: '5 seconds' }] }, '/steps/0/wait'],
  ['negative wait', { steps: [{ wait: '-5s' }] }, '/steps/0/wait'],
  ['unknown step kind', { steps: [{ dance: {} }] }, '/steps/0'],
  ['two keys in a step', { steps: [{ wait: '1s', log: 'x' }] }, '/steps/0'],
  ['empty step', { steps: [{}] }, '/steps/0'],
  ['dm without text', { steps: [{ dm: { from: 'a' } }] }, '/steps/0/dm'],
  ['dm text not a string', { steps: [{ dm: { from: 'a', text: 1 } }] }, '/steps/0/dm/text'],
  ['dm bad route', { steps: [{ dm: { from: 'a', text: 'x', route: 'teleport' } }] }, '/steps/0/dm/route'],
  [
    'channelPost bad sentAt',
    { steps: [{ log: 'ok' }, { channelPost: { from: 'a', channel: 'Public', text: 'x', sentAt: 'yesterday' } }] },
    '/steps/1/channelPost/sentAt',
  ],
  ['cli without reply', { steps: [{ cli: { node: 'r', command: 'ver' } }] }, '/steps/0/cli'],
  [
    'cli negative delay',
    { steps: [{ cli: { node: 'r', command: 'ver', reply: 'x', delay: '-1s' } }] },
    '/steps/0/cli/delay',
  ],
  ['cli bad delay', { steps: [{ cli: { node: 'r', command: 'ver', reply: 'x', delay: 'soon' } }] }, '/steps/0/cli/delay'],
  [
    'cli override object without reply',
    { nodes: [{ id: 'r', type: 'repeater', cli: { ver: { delay: '1s' } } }] },
    '/nodes/0/cli/ver',
  ],
  [
    'cli override object bad delay',
    { nodes: [{ id: 'r', type: 'repeater', cli: { ver: { reply: 'x', delay: '-2s' } } }] },
    '/nodes/0/cli/ver/delay',
  ],
  [
    'cli override object unknown key',
    { nodes: [{ id: 'r', type: 'repeater', cli: { ver: { reply: 'x', after: '1s' } } }] },
    '/nodes/0/cli/ver/after',
  ],
  ['offline bad for', { steps: [{ offline: { node: 'a', for: 'soon' } }] }, '/steps/0/offline/for'],
  ['link step bad spec', { steps: [{ link: ['a', 'b', 'c'] }] }, '/steps/0/link/2'],
  ['unlink with spec', { steps: [{ unlink: ['a', 'b', {}] }] }, '/steps/0/unlink'],
  ['advert unknown key', { steps: [{ advert: { from: 'a', zeroHop: true } }] }, '/steps/0/advert/zeroHop'],
];

/** Valid for JSON Schema, invalid by cross-reference (the built-in validator only). */
const INVALID_REFS: Array<[string, unknown, string]> = [
  ['named channel without a secret', { radio: { channels: [{ name: 'Priv' }] } }, '/radio/channels/0/name'],
  [
    'channel name that derives no secret',
    { nodes: [{ id: 'a', type: 'companion', channels: ['Public', 'Priv'] }] },
    '/nodes/0/channels/1',
  ],
  ['bare # is not a hashtag channel', { radio: { channels: ['#'] } }, '/radio/channels/0'],
  [
    'defaultRegion not among regions',
    { nodes: [{ id: 'r', type: 'repeater', regions: ['us'], defaultRegion: 'eu' }] },
    '/nodes/0/defaultRegion',
  ],
  ['homeRegion with no regions', { nodes: [{ id: 'r', type: 'repeater', homeRegion: 'us' }] }, '/nodes/0/homeRegion'],
  [
    'channelPost on a channel the sender cannot resolve',
    { nodes: [{ id: 'a', type: 'companion' }], steps: [{ channelPost: { from: 'a', channel: 'Nope', text: 'x' } }] },
    '/steps/0/channelPost/channel',
  ],
  [
    'duplicate node id',
    {
      nodes: [
        { id: 'a', type: 'companion' },
        { id: 'a', type: 'sensor' },
      ],
    },
    '/nodes/1/id',
  ],
  ['node id = radio id', { nodes: [{ id: 'radio', type: 'companion' }] }, '/nodes/0/id'],
  ['unknown link endpoint', { links: [['radio', 'ghost']] }, '/links/0/1'],
  ['self link', { nodes: [{ id: 'a', type: 'companion' }], links: [['a', 'a']] }, '/links/0/1'],
  ['unknown knows', { radio: { knows: ['ghost'] } }, '/radio/knows/0'],
  ['acl entry without key', { nodes: [{ id: 'r', type: 'repeater', acl: [{ role: 'admin' }] }] }, '/nodes/0/acl/0'],
  ['acl unknown node', { nodes: [{ id: 'r', type: 'repeater', acl: [{ node: 'ghost' }] }] }, '/nodes/0/acl/0/node'],
  [
    'region parent unknown',
    { nodes: [{ id: 'r', type: 'repeater', regions: [{ name: 'sea', parent: 'us' }, 'us'] }] },
    '/nodes/0/regions/0/parent',
  ],
  [
    'dm from a repeater',
    { nodes: [{ id: 'r', type: 'repeater' }], steps: [{ dm: { from: 'r', text: 'x' } }] },
    '/steps/0/dm/from',
  ],
  [
    'dm to unknown',
    { nodes: [{ id: 'a', type: 'companion' }], steps: [{ dm: { from: 'a', to: 'b', text: 'x' } }] },
    '/steps/0/dm/to',
  ],
  [
    'channelPost from the radio',
    { steps: [{ channelPost: { from: 'radio', channel: 'Public', text: 'x' } }] },
    '/steps/0/channelPost/from',
  ],
  ['reboot a companion', { nodes: [{ id: 'a', type: 'companion' }], steps: [{ reboot: 'a' }] }, '/steps/0/reboot'],
  [
    'cli on a sensor',
    { nodes: [{ id: 's', type: 'sensor' }], steps: [{ cli: { node: 's', command: 'ver', reply: 'x' } }] },
    '/steps/0/cli/node',
  ],
  ['offline unknown', { steps: [{ log: 'a' }, { wait: 1 }, { offline: { node: 'ghost' } }] }, '/steps/2/offline/node'],
];

describe('ajv cross-check', () => {
  const validate = makeAjv();

  it.each(exampleFiles)('examples/scenarios/%s is valid for ajv and the built-in validator', (f) => {
    const doc = parseYaml(readFileSync(new URL(f, EXAMPLES), 'utf8'));
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    expect(validateScenario(doc)).toEqual([]);
  });

  it('there are example scenarios', () => {
    expect(exampleFiles).toEqual(expect.arrayContaining(['busy-channel.yaml', 'repeater-admin.yaml', 'sensor.yaml']));
  });

  it.each(Object.entries(VALID))('valid document %s passes both', (_name, doc) => {
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    expect(validateScenario(doc)).toEqual([]);
  });

  it.each(INVALID)('%s: both reject it at the same path', (_name, doc, path) => {
    expect(validate(doc)).toBe(false);
    expect((validate.errors ?? []).map(ajvPath)).toContain(path);
    const issues = validateScenario(doc);
    expect(issues.map((i) => i.path)).toContain(path);
    const step = /^\/steps\/(\d+)/.exec(path);
    for (const i of issues.filter((x) => x.path === path)) {
      expect(i.stepIndex).toBe(step ? Number(step[1]) : undefined);
      expect(i.message).not.toBe('');
    }
  });

  it.each(INVALID_REFS)('%s: schema-valid, rejected by the cross-reference checks', (_name, doc, path) => {
    expect(validate(doc), JSON.stringify(validate.errors)).toBe(true);
    const issues = validateScenario(doc);
    expect(issues.map((i) => i.path)).toEqual([path]);
    const step = /^\/steps\/(\d+)/.exec(path);
    expect(issues[0]?.stepIndex).toBe(step ? Number(step[1]) : undefined);
  });
});

import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as clock from '../../src/clock/index.js';
import * as codec from '../../src/codec/index.js';
import * as constants from '../../src/constants/index.js';
import * as crypto from '../../src/crypto/index.js';
import * as root from '../../src/index.js';
import * as mesh from '../../src/mesh/index.js';
import * as packet from '../../src/packet/index.js';
import * as profiles from '../../src/profiles/index.js';
import * as radio from '../../src/radio/index.js';
import * as scenario from '../../src/scenario/index.js';
import * as serve from '../../src/serve/index.js';
import * as testing from '../../src/testing/index.js';
import * as transports from '../../src/transports/index.js';
import * as bytes from '../../src/util/bytes.js';
import * as events from '../../src/util/events.js';
import * as prng from '../../src/util/prng.js';
import * as world from '../../src/world/index.js';

const modules = {
  clock,
  codec,
  constants,
  crypto,
  packet,
  bytes,
  events,
  prng,
  mesh,
  profiles,
  radio,
  scenario,
  serve,
  testing,
  transports,
  world,
};

describe('package root', () => {
  it('exports VERSION = package.json version (the build and vitest.config inline it)', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    expect(root.VERSION).toBe(pkg.version);
  });

  // An ambiguous `export *` name is silently dropped from the namespace at runtime (and is a TS2308
  // compile error), so every module export must reach the root as the very same binding.
  for (const [name, mod] of Object.entries(modules)) {
    it(`re-exports every runtime export of ${name}`, () => {
      const missing = Object.keys(mod).filter((k) => !(k in root));
      expect(missing).toEqual([]);
      for (const [k, v] of Object.entries(mod)) expect((root as Record<string, unknown>)[k], k).toBe(v);
    });
  }

  it('exposes the main entry points', () => {
    for (const k of [
      'VirtualClock',
      'RealClock',
      'VitestClock',
      'createClock',
      'parseDuration',
      'encodeCommand',
      'decodeCommand',
      'encodeFrame',
      'decodeFrame',
      'CMD',
      'RESP',
      'PUSH',
      'PAYLOAD_TYPE',
      'ROUTE_TYPE',
      'createIdentity',
      'signAdvert',
      'advertSignedMessage',
      'advertPayloadSignedMessage',
      'decodePayload',
      'encodePayload',
      'ByteWriter',
      'ByteReader',
      'toHex',
      'fromHex',
      'createPrng',
      'EventEmitter',
      'createWorld',
      'World',
      'StrictModeError',
      'MockRadio',
      'CompanionNode',
      'RepeaterNode',
      'BaseNode',
      'NodeRtc',
      'Mesh',
      'SeenTable',
      'composeTextMessage',
      'isValidUtf8TextAndPadding',
      'openPacket',
      'resolveChannel',
      'InProcessTransport',
      'connectInProcess',
      'listenTcp',
      'RadioSerialDeframer',
      'FrameLog',
      'ExpectationError',
      'matchesPartial',
      'resolveProfile',
      'FW_1_18_PROFILE',
      'FW_1_17_PROFILE',
      'RADIO_PROFILES',
      // M3
      'SensorNode',
      'ClientAcl',
      'RegionMap',
      'runCli',
      'CLI_COMMANDS',
      'LppBuilder',
      'decodeLpp',
      'LPP',
      'encodeRepeaterStats',
      'decodeRepeaterStats',
      'createScenarioBuilder',
      'parseScenario',
      'loadScenario',
      'validateScenario',
      'ScenarioValidationError',
      'createWorldFromScenario',
      'runScenario',
      'playScenario',
      'SCENARIO_SCHEMA',
      'serve',
      'parseServeArgs',
      'parseServeCommand',
      'listenWs',
      'connectWsClient',
    ]) {
      expect(root, k).toHaveProperty(k);
    }
  });

  it('keeps the test-runner adapters out of the root entry', () => {
    for (const k of ['createMockRadioTest', 'installMatchers', 'createGlobalSetup', 'mockRadioFixtures', 'test', 'expect']) {
      expect(root, k).not.toHaveProperty(k);
    }
  });

  it('shares one binding for firmware size constants used by crypto and packet', () => {
    expect(crypto.PUB_KEY_SIZE).toBe(constants.PUB_KEY_SIZE);
    expect(root.MAX_GROUP_DATA_LENGTH).toBe(165); // fw: MeshCore.h:21
  });
});

describe('package exports match the build', () => {
  const read = (rel: string) => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');
  const pkg = JSON.parse(read('package.json')) as {
    exports: Record<string, string | { types: string; default: string }>;
    bin: Record<string, string>;
    files: string[];
  };
  // vite.config.ts `build.lib.entry`: name → source
  const entries = Object.fromEntries(
    [...read('vite.config.ts').matchAll(/^\s+(\w+): '(src\/[^']+\.ts)',$/gm)].map((m) => [m[1], m[2]]),
  );

  it('every JS subpath is a Vite entry; its types are the tsc output of that entry', () => {
    expect(Object.keys(entries).sort()).toEqual(['cli', 'index', 'playwright', 'vitest']);
    for (const [sub, target] of Object.entries(pkg.exports)) {
      if (typeof target === 'string') continue;
      const name = /^\.\/dist\/(\w+)\.js$/.exec(target.default)?.[1] ?? '';
      expect(entries[name], sub).toBeDefined();
      expect(target.types, sub).toBe(
        `./dist/types/${(entries[name] as string).slice('src/'.length).replace(/\.ts$/, '.d.ts')}`,
      );
    }
    expect(Object.keys(pkg.exports).sort()).toEqual([
      '.',
      './package.json',
      './playwright',
      './scenario.schema.json',
      './vitest',
    ]);
    expect(pkg.bin['meshcore-mock-radio']).toBe('./dist/cli.js');
  });

  it('./scenario.schema.json ships and is the generated SCENARIO_SCHEMA', () => {
    expect(pkg.exports['./scenario.schema.json']).toBe('./schema/scenario.schema.json');
    expect(pkg.files).toContain('schema');
    expect(JSON.parse(read('schema/scenario.schema.json'))).toEqual(JSON.parse(JSON.stringify(root.SCENARIO_SCHEMA)));
  });
});

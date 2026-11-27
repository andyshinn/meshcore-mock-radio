import { describe, expect, it } from 'vitest';
import * as clock from '../../src/clock/index.js';
import * as codec from '../../src/codec/index.js';
import * as constants from '../../src/constants/index.js';
import * as crypto from '../../src/crypto/index.js';
import * as root from '../../src/index.js';
import * as mesh from '../../src/mesh/index.js';
import * as packet from '../../src/packet/index.js';
import * as radio from '../../src/radio/index.js';
import * as testing from '../../src/testing/index.js';
import * as transports from '../../src/transports/index.js';
import * as bytes from '../../src/util/bytes.js';
import * as events from '../../src/util/events.js';
import * as prng from '../../src/util/prng.js';
import * as world from '../../src/world/index.js';

const modules = { clock, codec, constants, crypto, packet, bytes, events, prng, mesh, radio, testing, transports, world };

describe('package root', () => {
  it('exports VERSION', () => {
    expect(typeof root.VERSION).toBe('string');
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
    ]) {
      expect(root, k).toHaveProperty(k);
    }
  });

  it('shares one binding for firmware size constants used by crypto and packet', () => {
    expect(crypto.PUB_KEY_SIZE).toBe(constants.PUB_KEY_SIZE);
    expect(root.MAX_GROUP_DATA_LENGTH).toBe(165); // fw: MeshCore.h:21
  });
});

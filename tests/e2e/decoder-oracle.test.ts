/**
 * Third-party oracle over everything the busy scenario put on air (`world.onAir`):
 *  - @michaelhart/meshcore-decoder decodes every transmission (header, path, payload) and, with the scenario's
 *    channel secrets in its key store, decrypts every GRP_TXT; adverts verify with its WASM ed25519.
 *  - The decoder cannot decrypt peer datagrams (TXT_MSG / PATH): those decrypt with an independent
 *    node:crypto + noble x25519 implementation (not src/crypto) using the world nodes' private keys.
 *  - @andyshinn/meshcore-ts `Protocol.decodeOnAirPacket` agrees on the header of every transmission.
 */
import { createDecipheriv, createHmac } from 'node:crypto';
import { Protocol } from '@andyshinn/meshcore-ts';
import { type AdvertPayload, type GroupTextPayload, MeshCorePacketDecoder } from '@michaelhart/meshcore-decoder';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Frame } from '../../src/codec/index.js';
import { PAYLOAD_TYPE } from '../../src/constants/packet.js';
import { toHex } from '../../src/util/bytes.js';
import type { BaseNode } from '../../src/world/node.js';
import { runScenario, type ScenarioRun, scenarioChannelSecrets } from './scenario.js';

function oracleSecret(self: BaseNode, peerPub: Uint8Array): Uint8Array {
  return x25519.getSharedSecret(self.identity.privateKey.slice(0, 32), ed25519.utils.toMontgomery(peerPub));
}

/** HMAC-SHA256(secret)[0..2] then AES-128-ECB(secret[0..16]) (fw: Utils.cpp:127-175). */
function oracleDecrypt(secret: Uint8Array, macAndData: Uint8Array): Uint8Array | null {
  const ct = macAndData.subarray(2);
  const want = createHmac('sha256', secret).update(ct).digest().subarray(0, 2);
  if (want[0] !== macAndData[0] || want[1] !== macAndData[1]) return null;
  const d = createDecipheriv('aes-128-ecb', secret.subarray(0, 16), null);
  d.setAutoPadding(false);
  return new Uint8Array(Buffer.concat([d.update(ct), d.final()]));
}

let run: ScenarioRun;
beforeAll(async () => {
  run = await runScenario(7);
});
afterAll(async () => {
  await run.world.stop();
});

const keyStore = () => MeshCorePacketDecoder.createKeyStore({ channelSecrets: scenarioChannelSecrets() });

describe('meshcore-decoder over world.onAir', () => {
  it('every transmission decodes, with the same header, path and payload', () => {
    expect(run.world.onAir.length).toBeGreaterThan(30);
    for (const o of run.world.onAir) {
      const d = MeshCorePacketDecoder.decode(toHex(o.raw), { keyStore: keyStore() });
      const where = `#${o.seq} ${o.from} ${o.payloadType}`;
      expect(d.isValid, `${where}: ${d.errors?.join('; ')}`).toBe(true);
      expect(d.payloadType, where).toBe(o.packet.payloadType);
      expect(d.routeType, where).toBe(o.packet.routeType);
      expect(d.payload.raw.toLowerCase(), where).toBe(toHex(o.packet.payload));
      expect(d.pathHashSize, where).toBe(o.packet.pathHashSize);
      expect(
        (d.path ?? []).map((h) => h.toLowerCase()),
        where,
      ).toEqual(o.path);
      const ts = Protocol.decodeOnAirPacket(o.raw);
      expect(ts.header?.payloadType, where).toBe(o.packet.payloadType);
      expect(ts.header?.routeType, where).toBe(o.packet.routeType);
    }
  });

  it('relays of one packet share the decoder message hash (path excluded), distinct packets do not', () => {
    const byHash = new Map<string, Set<string>>();
    for (const o of run.world.onAir) {
      const d = MeshCorePacketDecoder.decode(toHex(o.raw));
      const s = byHash.get(o.hash) ?? new Set<string>();
      byHash.set(o.hash, s);
      s.add(d.messageHash);
    }
    for (const s of byHash.values()) expect(s.size).toBe(1);
    const all = [...byHash.values()].map((s) => [...s][0]);
    expect(new Set(all).size).toBe(all.length);
  });

  it('every advert verifies (decoder WASM ed25519) and names a world node', async () => {
    const adverts = run.world.onAir.filter((o) => o.packet.payloadType === PAYLOAD_TYPE.ADVERT);
    expect(adverts.length).toBeGreaterThanOrEqual(4);
    for (const o of adverts) {
      const v = await MeshCorePacketDecoder.decodeWithVerification(toHex(o.raw));
      const a = v.payload.decoded as AdvertPayload;
      expect(a.signatureValid, `#${o.seq}`).toBe(true);
      const node = run.nodes.find((n) => toHex(n.publicKey) === a.publicKey.toLowerCase());
      expect(node?.name).toBe(a.appData.name);
    }
  });

  it('every GRP_TXT decrypts with the channel keys provided', () => {
    const grp = run.world.onAir.filter((o) => o.packet.payloadType === PAYLOAD_TYPE.GRP_TXT);
    const texts = new Set<string>();
    for (const o of grp) {
      const d = MeshCorePacketDecoder.decode(toHex(o.raw), { keyStore: keyStore() });
      const g = d.payload.decoded as GroupTextPayload;
      expect(g.decrypted, `#${o.seq}`).toBeDefined();
      texts.add(`${g.decrypted?.sender}: ${g.decrypted?.message}`);
    }
    expect([...texts].sort()).toEqual(
      ['Alice: morning all', 'Alice: test channel post', 'Base: on #test', 'Bob: nobody here can read this'].sort(),
    );
  });

  it('every TXT_MSG and PATH decrypts with the ECDH secret of the nodes its hashes name', () => {
    const dms = run.world.onAir.filter(
      (o) => o.packet.payloadType === PAYLOAD_TYPE.TXT_MSG || o.packet.payloadType === PAYLOAD_TYPE.PATH,
    );
    expect(dms.length).toBeGreaterThan(5);
    const texts = new Set<string>();
    for (const o of dms) {
      const p = o.packet.payload;
      // dest hash, src hash (PATH_HASH_SIZE 1), then MAC + ciphertext (fw: Mesh.cpp:450-468)
      const dests = run.nodes.filter((n) => n.publicKey[0] === p[0]);
      const srcs = run.nodes.filter((n) => n.publicKey[0] === p[1]);
      let plain: Uint8Array | null = null;
      for (const dst of dests)
        for (const src of srcs) plain ??= oracleDecrypt(oracleSecret(dst, src.publicKey), p.subarray(2));
      expect(plain, `#${o.seq} ${o.from} ${o.payloadType}`).not.toBeNull();
      if (plain && o.packet.payloadType === PAYLOAD_TYPE.TXT_MSG) {
        const end = plain.indexOf(0, 5);
        texts.add(new TextDecoder().decode(plain.subarray(5, end < 0 ? undefined : end)));
      }
    }
    expect([...texts].sort()).toEqual(['bob here', 'direct now?', 'hello base', 'hi alice', 'hi bob'].sort());
  });

  it('every standalone ACK carries the CRC of a DM that was sent', () => {
    const acks = run.world.onAir.filter((o) => o.packet.payloadType === PAYLOAD_TYPE.ACK);
    expect(acks.length).toBeGreaterThan(0);
    for (const o of acks) {
      const crc = new DataView(o.packet.payload.buffer, o.packet.payload.byteOffset, 4).getUint32(0, true);
      expect(run.expectedAcks, `#${o.seq}`).toContain(crc);
    }
  });

  it('every LOG_RX_DATA push is a byte-exact copy of something a neighbour of the radio put on air', () => {
    const neighbours = new Set(run.world.neighbours(run.radio).map((n) => n.id));
    const rx = run.radio.frames.filter((f) => f.type === 'LOG_RX_DATA');
    expect(rx.length).toBeGreaterThan(10);
    for (const f of rx) {
      const raw = toHex((f.frame as Extract<Frame, { type: 'LOG_RX_DATA' }>).raw);
      const src = run.world.onAir.find((o) => toHex(o.raw) === raw && neighbours.has(o.from));
      expect(src, `frame #${f.seq}`).toBeDefined();
    }
  });
});

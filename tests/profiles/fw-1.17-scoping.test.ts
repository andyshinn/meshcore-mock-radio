/**
 * fw-1.17 vs fw-1.18 transport-scope differences that live in the remote-node models:
 *
 * - `RepeaterProfile.transportCodeZeroWildcard`: `RegionMap::findMatch` returns the wildcard for
 *   `transport_codes[0] == 0` only since 1.18 (fw: helpers-RegionMap.cpp:191; absent at upstream companion-v1.17.1
 *   src/helpers/RegionMap.cpp:190-205), so a 1.17 repeater has `recv_pkt_region == NULL` for such a TRANSPORT_FLOOD
 *   and does not forward it (fw: simple_repeater-MyMesh.cpp:440-443, :557-558).
 * - `SensorProfile.scopedFloodReplies`: 1.18 sensors reply through `sendFloodReply` / `chooseReplyScope`
 *   (fw: simple_sensor-SensorMesh.cpp:555-563, :920-939); 1.17 sensors use a plain unscoped `sendFlood`
 *   (upstream repeater-v1.17.1 examples/simple_sensor/SensorMesh.cpp:475, :478).
 */
import { describe, expect, it } from 'vitest';
import { ADV_TYPE, PAYLOAD_TYPE, ROUTE_TYPE } from '../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../src/crypto/hash.js';
import { createAnonDatagram } from '../../src/mesh/builders.js';
import type { Packet } from '../../src/packet/packet.js';
import { ByteWriter } from '../../src/util/bytes.js';
import { createWorld } from '../../src/world/createWorld.js';
import { BaseNode } from '../../src/world/node.js';
import { RepeaterNode } from '../../src/world/nodes/repeater.js';
import { SensorNode } from '../../src/world/nodes/sensor.js';
import { REGION_DENY_FLOOD } from '../../src/world/repeater/regions.js';
import type { BaseNodeEvents, WorldPort } from '../../src/world/types.js';

const L = { snr: 6, rssi: -75 } as const;
const T0 = 1_750_000_000;

/** A bare node whose router is exposed (no peers; hears everything, decrypts nothing). */
class Sender extends BaseNode<BaseNodeEvents> {
  constructor(world: WorldPort, name: string) {
    super(world, 'companion', { name }, { name: (_i, id) => id });
  }
  protected advertType(): number {
    return ADV_TYPE.CHAT;
  }
  get router() {
    return this.mesh;
  }
  secretFor(pub: Uint8Array): Uint8Array {
    return this.sharedSecretWith(pub);
  }
}

/** A GRP_TXT on a channel nobody has (relayed by repeaters, decrypted by no one). */
function grp(tag: number): Packet {
  return {
    routeType: ROUTE_TYPE.FLOOD,
    payloadType: PAYLOAD_TYPE.GRP_TXT,
    payloadVersion: 0,
    pathHashSize: 1,
    path: new Uint8Array(0),
    payload: Uint8Array.from([0x00, 0xde, 0xad, tag, ...new Array(15).fill(tag)]),
  };
}

function relayWorld(profile: 'fw-1.17' | 'fw-1.18') {
  const w = createWorld({ seed: 4, profile });
  const a = new Sender(w, 'a');
  const r = new RepeaterNode(w, { id: 'r' });
  const b = new Sender(w, 'b');
  w.link(a, r, L);
  w.link(r, b, L);
  return { w, a, r };
}

describe('RepeaterProfile.transportCodeZeroWildcard', () => {
  it('fw-1.18: a TRANSPORT_FLOOD with code 0 matches the wildcard and is relayed (fw: helpers-RegionMap.cpp:191)', async () => {
    const { w, a, r } = relayWorld('fw-1.18');
    expect(r.state.profile.transportCodeZeroWildcard).toBe(true);
    a.router.sendFlood(grp(1), { transportCodes: [0, 0] });
    await w.advance('2s');
    expect(w.onAir.map((e) => [e.from, e.routeType])).toEqual([
      ['a', 'TRANSPORT_FLOOD'],
      ['r', 'TRANSPORT_FLOOD'],
    ]);
  });

  it('fw-1.17: code 0 matches no region → recv_pkt_region NULL → not forwarded (fw: simple_repeater-MyMesh.cpp:440-443)', async () => {
    const { w, a, r } = relayWorld('fw-1.17');
    expect(r.state.profile.transportCodeZeroWildcard).toBe(false);
    const pkt = grp(2);
    a.router.sendFlood(pkt, { transportCodes: [0, 0] });
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a']);
    expect(r.regionOf({ ...pkt, routeType: ROUTE_TYPE.TRANSPORT_FLOOD, transportCodes: [0, 0] })).toBeUndefined();
    // a plain FLOOD still takes the wildcard (fw: simple_repeater-MyMesh.cpp:559-564, same at repeater-v1.17.1)
    a.router.sendFlood(grp(3));
    await w.advance('2s');
    expect(w.onAir.map((e) => e.from)).toEqual(['a', 'a', 'r']);
  });

  it('RegionMap.findMatch: the third argument switches the code-0 wildcard off', () => {
    const { r } = relayWorld('fw-1.18');
    const map = r.state.regions;
    const pkt: Packet = { ...grp(4), routeType: ROUTE_TYPE.TRANSPORT_FLOOD, transportCodes: [0, 0] };
    expect(map.findMatch(pkt, REGION_DENY_FLOOD)).toBe(map.wildcard);
    expect(map.findMatch(pkt, REGION_DENY_FLOOD, false)).toBeUndefined();
  });
});

describe('SensorProfile.scopedFloodReplies', () => {
  /** A zero-hop (DIRECT) ANON_REQ login to a sensor with a default region; returns the sensor's reply entry. */
  async function directLoginReply(profile: 'fw-1.17' | 'fw-1.18') {
    const w = createWorld({ seed: 9, profile });
    const client = new Sender(w, 'Alice');
    const sensor = new SensorNode(w, { name: 'Temp', defaultRegion: 'metro' });
    w.link(client, sensor, L);
    const data = new ByteWriter().u32(T0).utf8('password').finish();
    const pkt = createAnonDatagram(client.identity, sensor.publicKey, client.secretFor(sensor.publicKey), data);
    if (!pkt) throw new Error('login did not build');
    client.router.sendZeroHop(pkt);
    await w.advance('2s');
    const out = w.onAir.filter((e) => e.from === sensor.id);
    expect(out).toHaveLength(1);
    const reply = out[0];
    if (!reply) throw new Error('no reply');
    return { sensor, out: reply };
  }

  it('fw-1.18: direct login → RESPONSE flooded with the default scope (fw: simple_sensor-SensorMesh.cpp:560-563, :926-934)', async () => {
    const { sensor, out } = await directLoginReply('fw-1.18');
    expect(sensor.profile.scopedFloodReplies).toBe(true);
    expect(out.routeType).toBe('TRANSPORT_FLOOD');
    const p = out.packet;
    expect(p.payloadType).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(p.transportCodes).toEqual([calcTransportCode(hashtagKey('#metro'), p.payloadType, p.payload), 0]);
  });

  it('fw-1.17: the same reply is a plain unscoped FLOOD (upstream repeater-v1.17.1 simple_sensor/SensorMesh.cpp:478)', async () => {
    const { sensor, out } = await directLoginReply('fw-1.17');
    expect(sensor.profile.scopedFloodReplies).toBe(false);
    expect(out.routeType).toBe('FLOOD');
    expect(out.packet.payloadType).toBe(PAYLOAD_TYPE.RESPONSE);
    expect(out.packet.transportCodes).toBeUndefined();
  });

  it('fw-1.18 scopes the flood self advert; fw-1.17 sends it unscoped (upstream repeater-v1.17.1 SensorMesh.cpp:827)', () => {
    for (const profile of ['fw-1.18', 'fw-1.17'] as const) {
      const w = createWorld({ seed: 9, profile });
      const sensor = new SensorNode(w, { name: 'Temp', defaultRegion: 'metro' });
      const e = sensor.advert();
      if (!e) throw new Error('advert did not build');
      if (profile === 'fw-1.18') {
        expect(e.routeType).toBe('TRANSPORT_FLOOD'); // fw: simple_sensor-SensorMesh.cpp:945
        expect(e.packet.transportCodes).toEqual([
          calcTransportCode(hashtagKey('#metro'), e.packet.payloadType, e.packet.payload),
          0,
        ]);
      } else {
        expect(e.routeType).toBe('FLOOD');
        expect(e.packet.transportCodes).toBeUndefined();
      }
    }
  });
});

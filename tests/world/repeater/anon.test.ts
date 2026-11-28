/**
 * Repeater node-level wiring of the anon rate limiter (fw: simple_repeater-MyMesh.cpp:147-209, :869), the request
 * reply scope (REPLY_SCOPE_REQUEST, fw: :413-422 + upstream src/helpers/RoutingPolicy.h chooseReplyScope @
 * repeater-v1.18.0) and a stored PATH out-path (fw: :766-784).
 */
import { describe, expect, it } from 'vitest';
import { OUT_PATH_UNKNOWN, PAYLOAD_TYPE, REQ_TYPE } from '../../../src/constants/packet.js';
import { calcTransportCode, hashtagKey } from '../../../src/crypto/hash.js';
import { composeRequest, createPathReturn } from '../../../src/mesh/index.js';
import { createPrng } from '../../../src/util/prng.js';
import type { OnAirEntry } from '../../../src/world/types.js';
import { setupRepeater, TestClient } from './helpers.js';

describe('anon_limiter at node level (4 per 180 s, fw: simple_repeater-MyMesh.cpp:869, :148, :166, :185)', () => {
  it('the 5th typed anon request inside 180 s gets no reply; the next window answers again', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const events: boolean[] = [];
    h.rpt.on('anonRequest', (e) => events.push(e.replied));
    for (let i = 0; i < 6; i++) c.anon(i % 2 ? 'OWNER' : 'BASIC');
    await h.advance(1000);
    expect(c.opened().filter((o) => o.kind === 'response')).toHaveLength(4);
    expect(events).toEqual([true, true, true, true, false, false]);

    h.sent.length = 0;
    await h.advance(180_000); // window expired (fw: RateLimiter.allow: now >= start + secs → restart)
    c.anon('REGIONS');
    await h.advance(1000);
    expect(c.opened().filter((o) => o.kind === 'response')).toHaveLength(1);
  });

  it('logins are not rate-limited (fw: :582-583 handleLoginReq has no anon_limiter)', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    for (let i = 0; i < 6; i++) c.login('password');
    await h.advance(1000);
    expect(c.opened().filter((o) => o.kind === 'response')).toHaveLength(6);
  });
});

/** TRANSPORT_FLOOD codes {code(key of `region`), 0} for this entry's own payload (fw: :1004-1006). */
function scopedWith(e: OnAirEntry | undefined, region: string): void {
  expect(e?.routeType).toBe('TRANSPORT_FLOOD');
  const p = e?.packet;
  if (!p) throw new Error('no packet');
  expect(p.transportCodes).toEqual([calcTransportCode(hashtagKey(`#${region}`), p.payloadType, p.payload), 0]);
}

describe('request reply scope (sendFloodReply, fw: simple_repeater-MyMesh.cpp:413-432)', () => {
  /** An admin's GET_STATUS REQ arriving as a flood, TRANSPORT_FLOOD with `region`'s code when given. */
  function floodStatus(c: TestClient, region: string | 0 | undefined): void {
    const p = composeRequest({
      self: c.identity,
      recipientPublicKey: c.h.rpt.publicKey,
      tag: c.nextTs(),
      data: Uint8Array.of(REQ_TYPE.GET_STATUS),
    });
    if (!p) throw new Error('composeRequest failed');
    if (region === undefined) {
      c.deliver(p, { route: 'flood', path: [0x42] });
      return;
    }
    const code = region === 0 ? 0 : calcTransportCode(hashtagKey(`#${region}`), p.payloadType, p.payload);
    c.deliver(p, { route: 'flood', path: [0x42], transportCodes: [code, 0] });
  }

  function rig() {
    const h = setupRepeater({ regions: ['usa', 'sea'], defaultRegion: 'sea' });
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'admin');
    return { h, c };
  }

  it('REPLY_SCOPE_REQUEST: a TRANSPORT_FLOOD request matching a region is answered with that region key', async () => {
    const { h, c } = rig();
    floodStatus(c, 'usa');
    await h.advance(1000);
    const reply = c.reply();
    expect(reply.kind).toBe('path'); // flood request → PATH return carrying the RESPONSE (fw: :679-690)
    scopedWith(reply.entry, 'usa'); // not the default region 'sea'
  });

  it('REPLY_SCOPE_DEFAULT: an unknown transport code (no region) → the default scope (fw: :423-427)', async () => {
    const { h, c } = rig();
    floodStatus(c, 'nowhere');
    await h.advance(1000);
    scopedWith(c.reply().entry, 'sea');
  });

  it('REPLY_SCOPE_NONE: an unscoped FLOOD or a code-0 TRANSPORT_FLOOD (wildcard) → unscoped (fw: :428-430)', async () => {
    const { h, c } = rig();
    floodStatus(c, undefined);
    await h.advance(1000);
    expect(c.reply().entry.routeType).toBe('FLOOD');
    h.sent.length = 0;
    floodStatus(c, 0); // fw: helpers-RegionMap.cpp:191 code 0 → wildcard (fw-1.18)
    await h.advance(1000);
    expect(c.reply().entry.routeType).toBe('FLOOD');
  });
});

describe('PATH from a client: out-path stored (onPeerPathRecv, fw: simple_repeater-MyMesh.cpp:766-784)', () => {
  it('stores out_path + last_activity, sends no reciprocal path, then answers a DIRECT request along it', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    c.login('password', { route: 'flood' }); // flood login → out_path unknown (fw: :131-133)
    await h.advance(1000);
    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    expect(client.outPathLen).toBe(OUT_PATH_UNKNOWN);

    h.sent.length = 0;
    await h.advance(5000);
    const path = createPathReturn(
      c.identity,
      h.rpt.publicKey,
      c.secret,
      Uint8Array.of(0x11, 0x22),
      2,
      0,
      new Uint8Array(0),
      createPrng(3),
    );
    const arrivedAt = h.rpt.rtc.now();
    // a flooded PATH: no reciprocal path (fw: :782-783), and not relayed (it was for us, fw: Mesh.cpp:187-188)
    c.deliver(path, { route: 'flood', path: [0x33] });
    await h.advance(1000);
    expect(h.sent).toEqual([]);
    expect([client.outPathLen, Array.from(client.outPath)]).toEqual([2, [0x11, 0x22]]); // fw: :776 copyPath
    expect(client.lastActivity).toBe(arrivedAt); // fw: :777

    h.sent.length = 0;
    c.request([REQ_TYPE.GET_STATUS]); // zero-hop DIRECT REQ
    await h.advance(1000);
    const reply = c.reply();
    expect(reply.kind).toBe('response');
    expect(reply.entry.payloadType).toBe('RESPONSE');
    expect([reply.entry.routeType, reply.entry.path]).toEqual(['DIRECT', ['11', '22']]); // fw: :691-693
    expect(reply.entry.packet.payloadType).toBe(PAYLOAD_TYPE.RESPONSE);
  });
});

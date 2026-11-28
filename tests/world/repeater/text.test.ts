/**
 * Repeater admin CLI over TXT_MSG (fw: simple_repeater-MyMesh.cpp:702-764): txt types, replay / retry, the legacy
 * TXT_TYPE_PLAIN ACK, reply truncation, profile `cliCommandTxtType`, and the reply scope fixed at receive time
 * (`recv_pkt_region`, fw: :556-568).
 */
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { TXT_TYPE } from '../../../src/constants/packet.js';
import { REGION_DENY_FLOOD } from '../../../src/world/repeater/regions.js';
import { CLI_REPLY_DELAY_MS, CLI_REPLY_MAX_BYTES, REPEATER_TXT_ACK_DELAY_MS } from '../../../src/world/repeater/text.js';
import type { RepeaterOptions } from '../../../src/world/types.js';
import { setupRepeater, TestClient } from './helpers.js';

/** A repeater with one admin (granted, like `setperm`; lastTimestamp 0) and a `ping` override that logs each run. */
function adminRig(opts: RepeaterOptions = {}, profile: 'fw-1.18' | 'fw-1.17' = 'fw-1.18') {
  const h = setupRepeater(opts, profile);
  const c = new TestClient(h);
  h.rpt.grant(c.publicKey, 'admin');
  const runs: string[] = [];
  h.rpt.onCli('ping', () => {
    runs.push('ping');
    return 'pong';
  });
  return { h, c, runs };
}

/** The TXT_MSG replies the client can open, as [txtType, text]. */
function texts(c: TestClient): [number, string][] {
  return c.opened().flatMap((o) => (o.kind === 'txt' ? [[o.message.txtType, o.message.text] as [number, string]] : []));
}

/** Independent ACK: sha256(u32 ts LE ‖ flags ‖ text ‖ client pub)[0..4] (fw: :717-722, no NUL). */
function expectedAck(ts: number, flags: number, text: string, clientPub: Uint8Array): Uint8Array {
  const d = createHash('sha256');
  d.update(Uint8Array.of(ts & 0xff, (ts >>> 8) & 0xff, (ts >>> 16) & 0xff, (ts >>> 24) & 0xff, flags));
  d.update(Buffer.from(text, 'utf8'));
  d.update(clientPub);
  return new Uint8Array(d.digest()).subarray(0, 4);
}

describe('repeater CLI over TXT_MSG (fw: simple_repeater-MyMesh.cpp:702-764)', () => {
  it('legacy TXT_TYPE_PLAIN: 4-byte ACK after TXT_ACK_DELAY, then the reply as CLI_DATA after 600 ms (fw: :717-731, :748-758)', async () => {
    const { h, c, runs } = adminRig();
    const t0 = h.clock.now();
    const ts = c.text('ping', TXT_TYPE.PLAIN);
    await h.advance(2000);
    expect(h.sent.map((e) => e.payloadType)).toEqual(['ACK', 'TXT_MSG']);
    const [ack, txt] = h.sent;
    expect(ack?.at).toBe(t0 + REPEATER_TXT_ACK_DELAY_MS);
    expect(txt?.at).toBe(t0 + CLI_REPLY_DELAY_MS);
    // no out-path yet → sendFloodReply; direct request, no default scope → REPLY_SCOPE_NONE (fw: :725-729, :428-430)
    expect(ack?.routeType).toBe('FLOOD');
    expect(ack?.packet.payload).toEqual(expectedAck(ts, TXT_TYPE.PLAIN << 2, 'ping', c.publicKey));
    expect(texts(c)).toEqual([[TXT_TYPE.CLI_DATA, 'pong']]); // fw: :749 reply type is CLI_DATA
    expect(runs).toEqual(['ping']);
  });

  it('the PLAIN ACK goes direct along a known out-path (fw: :725-726)', async () => {
    const { h, c } = adminRig();
    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    client.outPath = Uint8Array.of(0xaa, 0xbb);
    client.outPathLen = 2;
    const ts = c.text('ping', TXT_TYPE.PLAIN);
    await h.advance(2000);
    const [ack, txt] = h.sent;
    expect([ack?.routeType, ack?.path, txt?.routeType, txt?.path]).toEqual(['DIRECT', ['aa', 'bb'], 'DIRECT', ['aa', 'bb']]);
    expect(ack?.packet.payload).toEqual(expectedAck(ts, TXT_TYPE.PLAIN << 2, 'ping', c.publicKey));
  });

  it('retry (sender_timestamp == last_timestamp): no command run, empty reply → nothing for CLI_DATA (fw: :710, :736-742)', async () => {
    const { h, c, runs } = adminRig();
    const ts = c.text('ping');
    await h.advance(2000);
    expect(texts(c)).toEqual([[TXT_TYPE.CLI_DATA, 'pong']]);
    h.sent.length = 0;
    c.text('ping', TXT_TYPE.CLI_DATA, {}, ts, 1); // same timestamp, next attempt → retry
    await h.advance(2000);
    expect(h.sent).toEqual([]);
    expect(runs).toEqual(['ping']);
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(ts);
  });

  it('a PLAIN retry is ACKed again but gets no reply (fw: :717-731 runs before :736-740)', async () => {
    const { h, c, runs } = adminRig();
    const ts = c.text('ping', TXT_TYPE.PLAIN);
    await h.advance(2000);
    h.sent.length = 0;
    c.text('ping', TXT_TYPE.PLAIN, {}, ts, 1);
    await h.advance(2000);
    expect(h.sent.map((e) => e.payloadType)).toEqual(['ACK']);
    // the ACK hashes data[4] as received, attempt bits included (fw: :719)
    expect(h.sent[0]?.packet.payload).toEqual(expectedAck(ts, (TXT_TYPE.PLAIN << 2) | 1, 'ping', c.publicKey));
    expect(runs).toEqual(['ping']);
  });

  it('replay (sender_timestamp < last_timestamp): silently dropped, state unchanged (fw: :709, :760-762)', async () => {
    const { h, c, runs } = adminRig();
    const ts = c.text('ping');
    await h.advance(2000);
    h.sent.length = 0;
    c.text('ping', TXT_TYPE.CLI_DATA, {}, ts - 1);
    c.text('ping', TXT_TYPE.PLAIN, {}, ts - 2); // not even the PLAIN ACK
    await h.advance(2000);
    expect(h.sent).toEqual([]);
    expect(runs).toEqual(['ping']);
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(ts);
  });

  it('unsupported text type (SIGNED_PLAIN) is dropped without touching last_timestamp (fw: :707-708)', async () => {
    const { h, c, runs } = adminRig();
    c.text('ping', TXT_TYPE.SIGNED_PLAIN);
    await h.advance(2000);
    expect(h.sent).toEqual([]);
    expect(runs).toEqual([]);
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(0);
  });

  it('a guest (non-admin) gets nothing (fw: :702 isAdmin)', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    h.rpt.grant(c.publicKey, 'guest');
    c.text('get name');
    c.text('get name', TXT_TYPE.PLAIN);
    await h.advance(2000);
    expect(h.sent).toEqual([]);
  });

  it('TXT_TYPE_CLI_COMMAND: accepted on fw-1.18 (fw: :707), dropped on fw-1.17 (profile.cliCommandTxtType)', async () => {
    const a = adminRig();
    a.c.text('ping', TXT_TYPE.CLI_COMMAND);
    await a.h.advance(2000);
    expect(texts(a.c)).toEqual([[TXT_TYPE.CLI_DATA, 'pong']]);
    expect(a.h.sent.map((e) => e.payloadType)).toEqual(['TXT_MSG']); // no ACK for CLI types

    const b = adminRig({}, 'fw-1.17');
    expect(b.h.rpt.state.profile.cliCommandTxtType).toBe(false);
    b.c.text('ping', TXT_TYPE.CLI_COMMAND);
    await b.h.advance(2000);
    expect(b.h.sent).toEqual([]);
    expect(b.runs).toEqual([]);
    b.c.text('ping', TXT_TYPE.CLI_DATA); // CLI_DATA still works there
    await b.h.advance(2000);
    expect(texts(b.c)).toEqual([[TXT_TYPE.CLI_DATA, 'pong']]);
  });

  it(`a reply over ${CLI_REPLY_MAX_BYTES} bytes is cut to ${CLI_REPLY_MAX_BYTES} with a warning (temp[166], fw: :733-735)`, async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('long', () => 'x'.repeat(200));
    c.text('long');
    await h.advance(2000);
    expect(texts(c)).toEqual([[TXT_TYPE.CLI_DATA, 'x'.repeat(CLI_REPLY_MAX_BYTES)]]);
    expect(h.world.warnings.map((w) => w.message)).toContain(`CLI reply longer than ${CLI_REPLY_MAX_BYTES} bytes truncated`);
  });

  it('the reply timestamp differs from the sender timestamp (fw: :743-747 WORKAROUND)', async () => {
    const { h, c } = adminRig();
    const ts = h.rpt.rtc.now() + 100; // ahead of the repeater: nowUnique() could not exceed it otherwise
    c.text('ping', TXT_TYPE.CLI_DATA, {}, ts);
    await h.advance(2000);
    const o = c.opened().find((x) => x.kind === 'txt');
    expect(o?.kind === 'txt' ? o.message.timestamp : undefined).not.toBe(ts);
  });
});

describe('reply scope uses recv_pkt_region saved at receive time (fw: :556-568 before :413-432)', () => {
  it('`region denyf *` over an unscoped FLOOD is answered unscoped, not with the default scope', async () => {
    // Flood was still allowed for the wildcard when the packet arrived → recv_pkt_region = &wildcard → is_wildcard →
    // REPLY_SCOPE_NONE (upstream src/helpers/RoutingPolicy.h chooseReplyScope @ repeater-v1.18.0).
    const { h, c } = adminRig({ regions: ['usa'], defaultRegion: 'usa' });
    c.text('region denyf *', TXT_TYPE.CLI_DATA, { route: 'flood' });
    await h.advance(2000);
    expect(texts(c)).toEqual([[TXT_TYPE.CLI_DATA, 'OK']]);
    const reply = h.sent.find((e) => e.payloadType === 'TXT_MSG');
    expect(reply?.routeType).toBe('FLOOD');
    expect(reply?.packet.transportCodes).toBeUndefined();
    // the command did take effect: the next unscoped flood finds no region (fw: :559-562)
    expect(h.rpt.state.regions.wildcard.flags & REGION_DENY_FLOOD).toBe(REGION_DENY_FLOOD);
  });

  it('`region allowf *` after denyf: the request arrived with no region → default scope (fw: :423-427)', async () => {
    const { h, c } = adminRig({ regions: ['usa'], defaultRegion: 'usa' });
    expect(h.rpt.cli('region denyf *')).toBe('OK');
    c.text('region allowf *', TXT_TYPE.CLI_DATA, { route: 'flood' });
    await h.advance(2000);
    expect(texts(c)).toEqual([[TXT_TYPE.CLI_DATA, 'OK']]);
    expect(h.sent.find((e) => e.payloadType === 'TXT_MSG')?.routeType).toBe('TRANSPORT_FLOOD');
  });
});

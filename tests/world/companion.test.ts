/**
 * CompanionNode end to end over the world (needs the mesh builders and router): DMs with ACKs (PATH return
 * on flood arrival, fw: helpers-BaseChatMesh.cpp:251-255; direct ACK on direct arrival, fw: :43-58), out-path
 * learning, auto-reply, channel posts and adverts.
 */
import { describe, expect, it } from 'vitest';
import { TXT_TYPE } from '../../src/constants/packet.js';
import type { CompanionNode } from '../../src/world/nodes/companion.js';
import { CompanionNode as Companion } from '../../src/world/nodes/companion.js';
import { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { CompanionOptions, ReceivedChannelText, ReceivedText } from '../../src/world/types.js';
import { makeWorld } from './helpers.js';

const L = { snr: 5, rssi: -80 } as const;

function setup(aliceOpts: CompanionOptions = {}, bobOpts: CompanionOptions = {}) {
  const w = makeWorld({ seed: 5 });
  const alice: CompanionNode = new Companion(w, { name: 'Alice', ...aliceOpts });
  const rpt = new RepeaterNode(w, { name: 'Hilltop' });
  const bob: CompanionNode = new Companion(w, { name: 'Bob', ...bobOpts });
  w.link(alice, rpt, L);
  w.link(rpt, bob, { snr: 2.5, rssi: -100 });
  return { w, alice, rpt, bob };
}

describe('CompanionNode DMs', () => {
  it('flood DM → PATH+ACK return → ack event; both learn paths; the next DM goes direct and is ACKed direct', async () => {
    const { w, alice, rpt, bob } = setup();
    expect(alice.id).toBe('alice');
    const got: ReceivedText[] = [];
    bob.on('message', (m) => got.push(m));
    const acks: Array<{ ackCrc: number; rtt: number }> = [];
    alice.on('ack', (e) => acks.push(e));
    const paths: string[] = [];
    alice.on('path', (e) => paths.push(`${e.peer}:${e.outPathLen}`));

    const sent = alice.dm(bob, 'hello', { sentAt: '-90s' });
    expect(sent.flood).toBe(true);
    expect(sent.expectedAck).not.toBe(0);
    expect(sent.entry?.payloadType).toBe('TXT_MSG');
    expect(alice.awaitingAcks).toEqual([sent.expectedAck]);
    await w.advance('3s');

    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      from: 'alice',
      text: 'hello',
      txtType: TXT_TYPE.PLAIN,
      flood: true,
      hops: 1,
      timestamp: alice.rtc.now() - 3 - 90,
    });
    expect(got[0]?.rx).toMatchObject({ snr: 2.5, rssi: -100, from: 'hilltop' });
    // t+0 DM, +300 relay, +600 bob, +800 PATH (TXT_ACK_DELAY 200), +1100 relay, +1400 alice.
    expect(acks).toEqual([{ ackCrc: sent.expectedAck, rtt: 1400 }]);
    expect(alice.awaitingAcks).toEqual([]);
    expect(paths).toEqual(['bob:1']);
    expect([...(alice.peer(bob)?.outPath ?? [])]).toEqual([rpt.publicKey[0]]);
    // Alice answered the flooded PATH with a reciprocal path, direct (fw: Mesh.cpp:173-177).
    expect(bob.peer(alice)?.outPathLen).toBe(1);
    const kinds = w.onAir.map((e) => `${e.from}:${e.payloadType}:${e.routeType}`);
    expect(kinds).toEqual([
      'alice:TXT_MSG:FLOOD',
      'hilltop:TXT_MSG:FLOOD',
      'bob:PATH:FLOOD',
      'hilltop:PATH:FLOOD',
      'alice:PATH:DIRECT',
      'hilltop:PATH:DIRECT',
    ]);

    const before = w.onAir.length;
    const second = alice.dm(bob, 'again');
    expect(second.flood).toBe(false);
    await w.advance('3s');
    expect(got.map((m) => [m.text, m.flood])).toEqual([
      ['hello', true],
      ['again', false],
    ]);
    expect(acks).toHaveLength(2);
    expect(acks[1]?.ackCrc).toBe(second.expectedAck);
    expect(w.onAir.slice(before).map((e) => `${e.from}:${e.payloadType}:${e.routeType}`)).toEqual([
      'alice:TXT_MSG:DIRECT',
      'hilltop:TXT_MSG:DIRECT',
      'bob:ACK:DIRECT',
      'hilltop:ACK:DIRECT',
    ]);
  });

  it('ack: false suppresses ACKs; the sender keeps waiting', async () => {
    const { w, alice, bob } = setup({}, { ack: false });
    const sent = alice.dm(bob, 'anyone?');
    await w.advance('5s');
    expect(bob.messages.map((m) => m.text)).toEqual(['anyone?']);
    expect(alice.awaitingAcks).toEqual([sent.expectedAck]);
    expect(w.onAir.map((e) => e.payloadType)).toEqual(['TXT_MSG', 'TXT_MSG']);
  });

  it('autoReply echo answers after autoReplyDelay; a function reply can decline', async () => {
    const { w, alice, bob } = setup({}, { autoReply: 'echo', autoReplyDelay: '2s' });
    alice.dm(bob, 'ping');
    await w.advance('1s');
    expect(alice.messages).toHaveLength(0);
    await w.advance('5s');
    expect(alice.messages.map((m) => [m.from, m.text])).toEqual([['bob', 'ping']]);

    const fn = setup({}, { autoReply: (m) => (m.text === 'skip' ? undefined : `re: ${m.text}`), autoReplyDelay: 0 });
    fn.alice.dm(fn.bob, 'skip');
    fn.alice.dm(fn.bob, 'yo');
    await fn.w.advance('10s');
    expect(fn.alice.messages.map((m) => m.text)).toEqual(['re: yo']);
  });

  it('a node that does not know the sender cannot decrypt (knowsAll: false)', async () => {
    const { w, alice, bob } = setup({}, { knowsAll: false });
    alice.dm(bob, 'secret');
    await w.advance('3s');
    expect(bob.messages).toHaveLength(0);
    bob.knows(alice);
    alice.dm(bob, 'now?');
    await w.advance('3s');
    expect(bob.messages.map((m) => m.text)).toEqual(['now?']);
  });

  it('a flooded ACK while the sender holds a direct path → no return-path retry (fw: helpers-BaseChatMesh.cpp:376-381, Packet.h:89)', async () => {
    const w = makeWorld({ seed: 5 });
    const alice: CompanionNode = new Companion(w, { name: 'Alice' });
    const bob: CompanionNode = new Companion(w, { name: 'Bob' });
    w.link(alice, bob, L);
    alice.knows(bob);
    const toBob = alice.peer(bob);
    if (!toBob) throw new Error('no peer');
    toBob.outPathLen = 0; // zero-hop direct path; bob has none back → he floods the ACK
    const sent = alice.dm(bob, 'hi', { route: 'direct' });
    await w.advance('10s');
    expect(alice.awaitingAcks).not.toContain(sent.expectedAck);
    // markDoNotRetransmit() sets header = 0xFF, so `isRouteFlood()` is false and no PATH follows.
    expect(w.onAir.map((e) => `${e.from}:${e.payloadType}:${e.routeType}`)).toEqual([
      'alice:TXT_MSG:DIRECT',
      'bob:ACK:FLOOD',
    ]);
  });

  it('a delayed send refused by the world (sender went offline) is not counted as sent (fw: Dispatcher.cpp:105-114)', async () => {
    const { w, alice, bob } = setup();
    alice.dm(bob, 'later', { delay: 1000 });
    alice.offline();
    await w.advance('2s');
    expect(w.onAir).toEqual([]);
    expect(alice.meshStats.rawSent).toBe(0);
    expect(alice.meshStats.sentFlood).toBe(0);
  });

  it('an offline recipient never ACKs', async () => {
    const { w, alice, bob } = setup();
    bob.offline();
    const sent = alice.dm(bob, 'hello?');
    await w.advance('5s');
    expect(bob.messages).toHaveLength(0);
    expect(alice.awaitingAcks).toEqual([sent.expectedAck]);
  });
});

describe('CompanionNode channels and adverts', () => {
  it('channel posts flood as "<name>: <text>" and are decoded by nodes on the channel', async () => {
    const { w, alice, bob } = setup({}, { channels: ['Public', '#test'] });
    const got: ReceivedChannelText[] = [];
    bob.on('channelMessage', (m) => got.push(m));
    const e = alice.channelPost('Public', 'hi all');
    expect(e?.payloadType).toBe('GRP_TXT');
    alice.channelPost('#test', 'not mine'); // alice has no '#test' configured but can resolve it
    await w.advance('2s');
    expect(got.map((m) => [m.channel, m.sender, m.message, m.hops])).toEqual([
      ['Public', 'Alice', 'hi all', 1],
      ['#test', 'Alice', 'not mine', 1],
    ]);
    expect(got[0]?.text).toBe('Alice: hi all');
  });

  it('adverts are signed floods relayed by repeaters; zero-hop adverts are not', async () => {
    const { w, rpt } = setup();
    const e = rpt.advert();
    expect(e).toMatchObject({ payloadType: 'ADVERT', routeType: 'FLOOD', from: 'hilltop' });
    await w.advance('2s');
    expect(w.onAir).toHaveLength(1); // companions do not relay
    const z = rpt.advert({ flood: false });
    expect(z?.routeType).toBe('DIRECT');
    expect(rpt.advert({ delay: '1s' })).toBeUndefined();
    await w.advance('2s');
    expect(w.onAir.map((x) => x.routeType)).toEqual(['FLOOD', 'DIRECT', 'FLOOD']);
  });
});

describe('CompanionNode inboxLimit (mock-only bound)', () => {
  it('messages / channelMessages keep the newest inboxLimit entries; events still fire for every one', async () => {
    const { w, alice, bob } = setup({}, { inboxLimit: 3 });
    expect(bob.inboxLimit).toBe(3);
    expect(alice.inboxLimit).toBe(Number.POSITIVE_INFINITY); // default: keep everything
    let posts = 0;
    bob.on('channelMessage', () => posts++);
    for (let i = 0; i < 5; i++) {
      alice.channelPost('Public', `post ${i}`);
      alice.dm(bob, `dm ${i}`);
      await w.advance('5s');
    }
    expect(posts).toBe(5);
    expect(bob.channelMessages.map((m) => m.message)).toEqual(['post 2', 'post 3', 'post 4']);
    expect(bob.messages.map((m) => m.text)).toEqual(['dm 2', 'dm 3', 'dm 4']);

    bob.inboxLimit = 1; // mutable: applied on the next receive
    alice.dm(bob, 'dm 5');
    await w.advance('5s');
    expect(bob.messages.map((m) => m.text)).toEqual(['dm 5']);
  });
});

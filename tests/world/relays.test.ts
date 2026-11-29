/**
 * `relays` on received texts and on-air entries (issue #4): the number of relays the accepted copy actually crossed.
 * `hops` stays firmware-faithful — the path length on arrival — which for direct packets is the path LEFT (each
 * relay removes itself, fw: Mesh.cpp:102-106, 334-342), so it reads 0 at the destination; `relays` counts the hops
 * consumed. For floods both agree (each relay appends itself, fw: Mesh.cpp:349-350).
 */
import { describe, expect, it } from 'vitest';
import { formatOnAirEntry as transcriptLine } from '../../src/integrations/transcript.js';
import { formatOnAirEntry as serveLine } from '../../src/serve/index.js';
import type { BaseNode } from '../../src/world/node.js';
import { CompanionNode } from '../../src/world/nodes/companion.js';
import { RepeaterNode } from '../../src/world/nodes/repeater.js';
import type { LinkOptions } from '../../src/world/types.js';
import type { World } from '../../src/world/world.js';
import { makeWorld } from './helpers.js';

const L = { snr: 5, rssi: -80 } as const;

function expectDistinctHashes(nodes: BaseNode[]): void {
  expect(new Set(nodes.map((n) => n.publicKey[0])).size).toBe(nodes.length);
}

/** alice — r1 — … — rN — bob (N = 0: alice — bob). */
function chain(n: number, seed = 7) {
  const w = makeWorld({ seed });
  const alice = new CompanionNode(w, { id: 'alice' });
  const rpts = Array.from({ length: n }, (_, i) => new RepeaterNode(w, { id: `r${i + 1}` }));
  const bob = new CompanionNode(w, { id: 'bob' });
  const line: BaseNode[] = [alice, ...rpts, bob];
  expectDistinctHashes(line);
  for (let i = 0; i + 1 < line.length; i++) w.link(line[i] as BaseNode, line[i + 1] as BaseNode, L);
  return { w, alice, rpts, bob };
}

function txtEntries(w: World) {
  return w.onAir.filter((e) => e.payloadType === 'TXT_MSG').map((e) => ({ from: e.from, hops: e.hops, relays: e.relays }));
}

describe('ReceivedText.relays: direct DMs (hops is the path left, 0)', () => {
  it.each([0, 1, 2])('a direct DM over %i relay(s): relays = N, hops = 0', async (n) => {
    const { w, alice, rpts, bob } = chain(n);
    const toBob = alice.peer(bob);
    if (!toBob) throw new Error('no peer');
    toBob.outPath = Uint8Array.from(rpts.map((r) => r.publicKey[0] as number));
    toBob.outPathLen = n; // 1-byte hashes: path_len = hop count
    const sent = alice.dm(bob, `over ${n}`, { route: 'direct' });
    expect(sent.flood).toBe(false);
    await w.advance('10s');

    expect(bob.messages).toHaveLength(1);
    expect(bob.messages[0]).toMatchObject({ text: `over ${n}`, flood: false, hops: 0, relays: n });
    expect(bob.messages[0]?.rx.relays).toBe(n);
    // On air: the path shrinks while the relay count grows.
    expect(txtEntries(w)).toEqual(['alice', ...rpts.map((r) => r.id)].map((from, i) => ({ from, hops: n - i, relays: i })));
  });
});

describe('on-air log lines show relays when they differ from hops', () => {
  it('transcript and serve lines: direct relays get relays=N; originals and floods stay unchanged', async () => {
    const { w, alice, rpts, bob } = chain(2);
    const toBob = alice.peer(bob);
    if (!toBob) throw new Error('no peer');
    toBob.outPath = Uint8Array.from(rpts.map((r) => r.publicKey[0] as number));
    toBob.outPathLen = 2;
    alice.dm(bob, 'direct', { route: 'direct' });
    await w.advance('10s');
    const [first, second, last] = w.onAir.filter((e) => e.payloadType === 'TXT_MSG');
    if (!first || !second || !last) throw new Error('missing TXT_MSG entries');
    expect(transcriptLine(first)).toMatch(/ alice DIRECT TXT_MSG hops=2 path=\[[0-9a-f]{2},[0-9a-f]{2}\] /);
    expect(transcriptLine(second)).toMatch(/ r1 DIRECT TXT_MSG hops=1 relays=1 path=\[[0-9a-f]{2}\] /);
    expect(transcriptLine(last)).toMatch(/ r2 DIRECT TXT_MSG hops=0 relays=2 path=\[\] /);
    expect(serveLine(last)).toMatch(/ r2 DIRECT TXT_MSG hops=0 relays=2 len=/);
    expect(serveLine(first)).toMatch(/ alice DIRECT TXT_MSG hops=2 \[[0-9a-f,]+\] len=/);
  });

  it('flood lines are unchanged (relays equals hops there)', async () => {
    const { w, alice } = chain(2);
    alice.channelPost('Public', 'hi');
    await w.advance('10s');
    const lines = w.onAir.filter((e) => e.payloadType === 'GRP_TXT').map((e) => transcriptLine(e));
    expect(lines).toHaveLength(3);
    expect(lines.every((l) => !l.includes('relays='))).toBe(true);
    expect(lines[2]).toMatch(/ r2 FLOOD GRP_TXT hops=2 path=/);
  });
});

describe('relays === hops for floods', () => {
  it.each([1, 2, 3])('a flood DM over %i relay(s)', async (n) => {
    const { w, alice, bob } = chain(n);
    const sent = alice.dm(bob, 'flooded', { route: 'flood' });
    expect(sent.flood).toBe(true);
    await w.advance('10s');
    expect(bob.messages).toHaveLength(1);
    expect(bob.messages[0]).toMatchObject({ flood: true, hops: n, relays: n });
  });

  it.each([0, 1, 2, 3])('a channel post over %i relay(s)', async (n) => {
    const { w, alice, bob } = chain(n);
    alice.channelPost('Public', 'hi all');
    await w.advance('10s');
    expect(bob.channelMessages).toHaveLength(1);
    expect(bob.channelMessages[0]).toMatchObject({ message: 'hi all', flood: true, hops: n, relays: n });
  });
});

describe('two routes of different length: relays describes the accepted copy', () => {
  /** alice — s1 — bob (1 relay) and alice — l1 — l2 — bob (2 relays). */
  function twoRoutes(shortLastHop: Partial<LinkOptions> = {}) {
    const w = makeWorld({ seed: 11 });
    const alice = new CompanionNode(w, { id: 'alice' });
    const s1 = new RepeaterNode(w, { id: 's1' });
    const l1 = new RepeaterNode(w, { id: 'l1' });
    const l2 = new RepeaterNode(w, { id: 'l2' });
    const bob = new CompanionNode(w, { id: 'bob' });
    expectDistinctHashes([alice, s1, l1, l2, bob]);
    w.link(alice, s1, L);
    w.link(s1, bob, { ...L, ...shortLastHop });
    w.link(alice, l1, L);
    w.link(l1, l2, L);
    w.link(l2, bob, L);
    const heard: Array<{ from: string; relays: number | undefined }> = [];
    bob.on('rx', (_raw, rx) => heard.push({ from: rx.from, relays: rx.relays }));
    return { w, alice, bob, heard };
  }

  it('the short route arrives first: relays = hops = 1', async () => {
    const { w, alice, bob, heard } = twoRoutes();
    alice.dm(bob, 'which way?', { route: 'flood' });
    await w.advance('10s');
    expect(heard.slice(0, 2)).toEqual([
      { from: 's1', relays: 1 },
      { from: 'l2', relays: 2 },
    ]);
    expect(bob.messages).toHaveLength(1); // the later copy is a duplicate
    expect(bob.messages[0]).toMatchObject({ flood: true, hops: 1, relays: 1, rx: { from: 's1' } });
  });

  it('the long route arrives first (slow short link): relays = hops = 2', async () => {
    const { w, alice, bob, heard } = twoRoutes({ latency: '3s' });
    alice.channelPost('Public', 'which way?');
    await w.advance('20s');
    alice.dm(bob, 'which way?', { route: 'flood' });
    await w.advance('20s');
    const fromRelays = heard.filter((h) => h.from === 's1' || h.from === 'l2');
    // Each message: the 2-relay copy via l2 lands before the 1-relay copy via s1.
    expect(fromRelays.slice(0, 2)).toEqual([
      { from: 'l2', relays: 2 },
      { from: 's1', relays: 1 },
    ]);
    expect(bob.channelMessages).toHaveLength(1);
    expect(bob.channelMessages[0]).toMatchObject({ hops: 2, relays: 2, rx: { from: 'l2' } });
    expect(bob.messages).toHaveLength(1);
    expect(bob.messages[0]).toMatchObject({ flood: true, hops: 2, relays: 2, rx: { from: 'l2' } });
  });
});

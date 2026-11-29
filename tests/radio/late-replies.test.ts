/**
 * Issue #2 end to end at the companion protocol: a MockRadio administers a `world.repeater` whose replies come late
 * (`{ reply, delay }` overrides / handlers / login hook), on Vitest fake timers with the world's `'vitest'` clock — the
 * setup of a client test whose own request timeouts share the timeline.
 *
 * The client bug class: a request times out on the client, a second request is sent, and THEN the first reply
 * arrives. The mock must deliver the late reply as firmware would, so a client can be tested against it:
 * - CLI replies are plain TXT_MSG CLI_DATA messages: the companion queues each as a contact message
 *   (fw: companion_radio-MyMesh.cpp:443-466) with no request matching — the client must match them itself;
 * - telemetry responses are matched by tag (fw: companion_radio-MyMesh.cpp:739-741), so a late one is surfaced as an
 *   unmatched BINARY_RESPONSE with its whole data (fw: :762-775);
 * - status responses are matched by the repeater's key prefix only (the "legacy matching scheme",
 *   fw: companion_radio-MyMesh.cpp:724-729, :1640), so a late status reply IS delivered as the STATUS_RESPONSE of the
 *   newer request — a firmware quirk the mock reproduces;
 * - login responses are matched by key prefix (fw: :694-696) the same way.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type Command, decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { PERM_ACL, REQ_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import type { MockRadio } from '../../src/radio/radio.js';
import { createWorld } from '../../src/world/createWorld.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import { handleStatusReq, handleTelemetryReq } from '../../src/world/repeater/requests.js';
import type { World } from '../../src/world/world.js';

type FrameOf<K extends Frame['type']> = Extract<Frame, { type: K }>;

const START_MS = Date.UTC(2026, 0, 1);

interface Rig {
  world: World;
  radio: MockRadio;
  rpt: RepeaterNode;
  /** Every decoded frame from the radio with the fake time it arrived. */
  frames: { at: number; frame: Frame }[];
  send(cmd: Command): Promise<Frame[]>;
  advance(ms: number): Promise<void>;
  /** Pushes of `type` since `since`. */
  pushes<K extends Frame['type']>(type: K, since?: number): { at: number; frame: FrameOf<K> }[];
  /** Drain the radio's message queue (SYNC_NEXT_MESSAGE until NO_MORE_MESSAGES). */
  sync(): Promise<FrameOf<'CONTACT_MSG_RECV'>[]>;
}

let current: World | undefined;
beforeEach(() => {
  // Only timers + Date: the in-process transport settles on microtasks.
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'], now: START_MS });
});
afterEach(async () => {
  await current?.stop();
  current = undefined;
  vi.useRealTimers();
});

function rig(): Rig {
  const world = createWorld({
    seed: 7,
    clock: 'vitest',
    clockOptions: { advance: (ms) => vi.advanceTimersByTimeAsync(ms) },
  });
  current = world;
  const radio = world.radio({ name: 'Base' });
  const rpt = world.repeater({ name: 'Hilltop', password: 'hunter2' });
  world.link(radio, rpt, { snr: 9.5, rssi: -72 });
  radio.knows(rpt);
  const transport = radio.connectInProcess();
  const opts = { fwVerCode: world.profile.fwVerCode, appTargetVer: 0, maxFrameSize: 176 };
  const frames: { at: number; frame: Frame }[] = [];
  transport.onData((b) => frames.push({ at: Date.now(), frame: decodeFrame(b, opts) }));
  const send = async (cmd: Command) => {
    const before = frames.length;
    await transport.send(encodeCommand(cmd, opts));
    return frames.slice(before).map((f) => f.frame);
  };
  return {
    world,
    radio,
    rpt,
    frames,
    send,
    advance: (ms) => world.clock.advance(ms),
    pushes: <K extends Frame['type']>(type: K, since = 0) =>
      frames.filter((f) => f.frame.type === type && f.at >= since) as { at: number; frame: FrameOf<K> }[],
    async sync() {
      const out: FrameOf<'CONTACT_MSG_RECV'>[] = [];
      for (;;) {
        const [f] = await send({ type: 'SYNC_NEXT_MESSAGE' });
        if (f?.type !== 'CONTACT_MSG_RECV') return out;
        out.push(f);
      }
    },
  };
}

async function login(r: Rig): Promise<void> {
  await r.send({ type: 'SEND_LOGIN', publicKey: r.rpt.publicKey, password: 'hunter2' });
  await r.advance(2000);
  expect(r.pushes('LOGIN_SUCCESS')).toHaveLength(1);
}

function cli(r: Rig, text: string): Promise<Frame[]> {
  return r.send({
    type: 'SEND_TXT_MSG',
    txtType: TXT_TYPE.CLI_DATA,
    attempt: 0,
    timestamp: Math.floor(Date.now() / 1000),
    pubKeyPrefix: r.rpt.publicKey.slice(0, 6),
    text,
  });
}

/** A client's request timeout (meshcore-ts uses 20 s for admin replies). */
const CLIENT_TIMEOUT_MS = 20_000;

describe("late replies through the companion protocol (clock: 'vitest', fake timers)", () => {
  it('CLI: the first command times out on the client, a second is pending, then the late first reply arrives', async () => {
    const r = rig();
    await login(r);
    r.rpt.onCli('get bootloader.ver', { reply: '> 0.9.1', delay: '45s' });
    const t0 = Date.now();
    expect((await cli(r, 'get bootloader.ver'))[0]?.type).toBe('SENT');
    await r.advance(CLIENT_TIMEOUT_MS); // the client gives up on command 1 …
    expect(await r.sync()).toEqual([]);
    expect((await cli(r, 'get name'))[0]?.type).toBe('SENT'); // … and sends command 2
    await r.advance(5000);
    const second = await r.sync();
    expect(second.map((m) => [m.txtType, m.text])).toEqual([[TXT_TYPE.CLI_DATA, '> Hilltop']]);
    // command 1's answer lands ~45.6 s after it was sent, long after command 2 was answered
    await r.advance(25_000);
    const late = await r.sync();
    expect(late.map((m) => [m.txtType, m.text])).toEqual([[TXT_TYPE.CLI_DATA, '> 0.9.1']]);
    expect(late[0]?.pubKeyPrefix).toEqual(r.rpt.publicKey.slice(0, 6));
    const waits = r.pushes('MSG_WAITING', t0).map((p) => p.at - t0);
    expect(waits).toHaveLength(2);
    expect(waits[1]).toBeGreaterThanOrEqual(45_600);
    expect(r.rpt.pendingReplies).toBe(0);
  });

  it('telemetry (matched by tag): the late reply to request 1 is an unmatched BINARY_RESPONSE, not request 2’s answer', async () => {
    const r = rig();
    await login(r);
    let n = 0;
    r.rpt.requestHandlers.set(REQ_TYPE.GET_TELEMETRY_DATA, (req, node) =>
      ++n === 1 ? { reply: handleTelemetryReq(req, node), delay: '30s' } : handleTelemetryReq(req, node),
    );
    const t0 = Date.now();
    const [s1] = (await r.send({ type: 'SEND_TELEMETRY_REQ', publicKey: r.rpt.publicKey })) as FrameOf<'SENT'>[];
    await r.advance(CLIENT_TIMEOUT_MS);
    const [s2] = (await r.send({ type: 'SEND_TELEMETRY_REQ', publicKey: r.rpt.publicKey })) as FrameOf<'SENT'>[];
    await r.advance(2000);
    expect(r.pushes('TELEMETRY_RESPONSE', t0)).toHaveLength(1); // request 2, matched by its tag
    await r.advance(15_000);
    expect(r.pushes('TELEMETRY_RESPONSE', t0)).toHaveLength(1);
    const unmatched = r.pushes('BINARY_RESPONSE', t0);
    expect(unmatched).toHaveLength(1);
    expect(unmatched[0]?.frame.tag).toBe(s1?.expectedAck); // the whole late response, its tag first (fw: :769-774)
    expect(unmatched[0]?.frame.tag).not.toBe(s2?.expectedAck);
    expect((unmatched[0]?.at ?? 0) - t0).toBeGreaterThanOrEqual(30_300);
  });

  it('status (legacy key-prefix match): a late reply to request 1 is surfaced as request 2’s STATUS_RESPONSE (firmware quirk)', async () => {
    const r = rig();
    await login(r);
    const delays = ['30s', '25s'];
    let n = 0;
    r.rpt.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => ({
      reply: handleStatusReq(req, node),
      delay: delays[n++],
    }));
    const t0 = Date.now();
    await r.send({ type: 'SEND_STATUS_REQ', publicKey: r.rpt.publicKey });
    await r.advance(CLIENT_TIMEOUT_MS);
    const [s2] = (await r.send({ type: 'SEND_STATUS_REQ', publicKey: r.rpt.publicKey })) as FrameOf<'SENT'>[]; // ~45.3 s
    await r.advance(12_000); // request 1's reply lands at ~30.3 s while request 2 is pending
    const status = r.pushes('STATUS_RESPONSE', t0);
    expect(status).toHaveLength(1);
    expect((status[0]?.at ?? 0) - t0).toBeLessThan(CLIENT_TIMEOUT_MS + 25_000);
    // request 2's own reply then finds no pending status: unmatched BINARY_RESPONSE (fw: :762-775)
    await r.advance(20_000);
    expect(r.pushes('STATUS_RESPONSE', t0)).toHaveLength(1);
    const unmatched = r.pushes('BINARY_RESPONSE', t0);
    expect(unmatched.map((p) => p.frame.tag)).toEqual([s2?.expectedAck]); // SENT carries the REQ tag (fw: :1644)
  });

  it('login: a late LOGIN_SUCCESS arrives after the client timed out (loginHook { permissions, delay })', async () => {
    const r = rig();
    r.rpt.loginHook = () => ({ permissions: PERM_ACL.ADMIN, delay: '25s' });
    const t0 = Date.now();
    await r.send({ type: 'SEND_LOGIN', publicKey: r.rpt.publicKey, password: 'anything' });
    await r.advance(CLIENT_TIMEOUT_MS);
    expect(r.pushes('LOGIN_SUCCESS')).toEqual([]);
    await r.advance(10_000);
    const ok = r.pushes('LOGIN_SUCCESS');
    expect(ok).toHaveLength(1);
    expect(ok[0]?.frame).toMatchObject({ aclPermissions: PERM_ACL.ADMIN });
    expect((ok[0]?.at ?? 0) - t0).toBeGreaterThanOrEqual(25_300);
  });

  it('a promise-returning CLI override is safe on fake timers: it awaits the world clock and answers in order', async () => {
    const r = rig();
    await login(r);
    r.rpt.onCli('slow', async () => {
      await r.world.timers.sleep('8s');
      return { reply: 'done', delay: '2s' };
    });
    const t0 = Date.now();
    await cli(r, 'slow');
    await r.advance(9000);
    expect(await r.sync()).toEqual([]);
    await r.advance(3000);
    expect((await r.sync()).map((m) => m.text)).toEqual(['done']);
    expect((r.pushes('MSG_WAITING', t0)[0]?.at ?? 0) - t0).toBeGreaterThanOrEqual(10_600);
  });

  it('world.stop() with a late reply pending leaves no fake timer behind', async () => {
    const r = rig();
    await login(r);
    r.rpt.onCli('ver', { reply: 'v', delay: '1h' });
    await cli(r, 'ver');
    await r.advance(1000);
    expect(r.rpt.pendingReplies).toBe(1);
    await r.world.stop();
    current = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });
});

/**
 * Late replies (issue #2): CLI overrides, request handlers and the login hook may answer `{ reply, delay }` or a
 * promise. The delay runs on the world's timers, on top of the firmware reply delays (CLI_REPLY_DELAY 600 ms,
 * SERVER_RESPONSE_DELAY 300 ms, fw: simple_repeater-MyMesh.cpp:36-38, :59); a reboot or `world.stop()` drops it.
 */
import { describe, expect, it } from 'vitest';
import { PAYLOAD_TYPE, PERM_ACL, REQ_TYPE, TXT_TYPE } from '../../../src/constants/packet.js';
import { handleStatusReq, handleTelemetryReq } from '../../../src/world/repeater/requests.js';
import { CLI_REPLY_DELAY_MS, SERVER_RESPONSE_DELAY_MS } from '../../../src/world/repeater/text.js';
import type { RepeaterCliEvent, RepeaterLoginEvent, RepeaterRequestEvent } from '../../../src/world/repeater/types.js';
import type { RepeaterOptions } from '../../../src/world/types.js';
import { readU32, setupRepeater, TestClient } from './helpers.js';

function adminRig(opts: RepeaterOptions = {}) {
  const h = setupRepeater(opts);
  const c = new TestClient(h);
  h.rpt.grant(c.publicKey, 'admin');
  return { h, c };
}

/** CLI_DATA replies the client can open, as [text, on-air time]. */
function cliReplies(c: TestClient): [string, number][] {
  return c.opened().flatMap((o) => (o.kind === 'txt' ? [[o.message.text, o.entry.at] as [string, number]] : []));
}

describe('late CLI replies (onCli / CliOverride)', () => {
  it("onCli(key, { reply, delay }): the reply goes on air delay + CLI_REPLY_DELAY after the command ('45s')", async () => {
    const { h, c } = adminRig();
    const events: RepeaterCliEvent[] = [];
    h.rpt.on('cli', (e) => events.push(e));
    h.rpt.onCli('ver', { reply: '> late', delay: '45s' });
    const t0 = h.clock.now();
    c.text('ver');
    expect(h.rpt.pendingReplies).toBe(1);
    await h.advance(45_000 + CLI_REPLY_DELAY_MS - 1);
    expect(cliReplies(c)).toEqual([]);
    await h.advance(1);
    expect(cliReplies(c)).toEqual([['> late', t0 + 45_000 + CLI_REPLY_DELAY_MS]]);
    expect(h.rpt.pendingReplies).toBe(0);
    // the command ran (and the 'cli' event fired) when it arrived; only the reply is late
    expect(events).toMatchObject([{ command: 'ver', reply: '> late', delayMs: 45_000 }]);
  });

  it('a number delay is milliseconds; delay 0 / absent behaves like a plain string', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('a', { reply: 'A', delay: 1500 });
    h.rpt.onCli('b', { reply: 'B' });
    const t0 = h.clock.now();
    c.text('a');
    c.text('b');
    await h.advance(5000);
    expect(cliReplies(c)).toEqual([
      ['B', t0 + CLI_REPLY_DELAY_MS],
      ['A', t0 + 1500 + CLI_REPLY_DELAY_MS],
    ]);
  });

  it('a handler may return { reply, delay } per call (e.g. only the first answer late)', async () => {
    const { h, c } = adminRig();
    let n = 0;
    h.rpt.onCli('ping', () => (++n === 1 ? { reply: 'pong 1', delay: '30s' } : `pong ${n}`));
    const t0 = h.clock.now();
    c.text('ping');
    await h.advance(20_000); // the client times out and asks again
    c.text('ping');
    await h.advance(20_000);
    expect(cliReplies(c)).toEqual([
      ['pong 2', t0 + 20_000 + CLI_REPLY_DELAY_MS],
      ['pong 1', t0 + 30_000 + CLI_REPLY_DELAY_MS],
    ]);
  });

  it('{ reply: null, delay } and a handler returning null send nothing', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('quiet', { reply: null, delay: '1s' });
    h.rpt.onCli('hush', () => null);
    c.text('quiet');
    c.text('hush');
    await h.advance(5000);
    expect(h.sent).toEqual([]);
    expect(h.rpt.pendingReplies).toBe(0);
  });

  it('the late datagram is built when due: fresh RTC timestamp, the out-path known by then', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('ver', { reply: 'v', delay: '1m' });
    const rtc0 = h.rpt.rtc.now();
    c.text('ver');
    const client = h.rpt.clients[0];
    if (!client) throw new Error('no client');
    client.outPath = Uint8Array.of(0xaa); // learned while the reply was pending
    client.outPathLen = 1;
    await h.advance(61_000);
    const [reply] = c.opened();
    if (reply?.kind !== 'txt') throw new Error('no CLI reply');
    expect(reply.message.timestamp).toBeGreaterThanOrEqual(rtc0 + 60);
    expect([reply.entry.routeType, reply.entry.path]).toEqual(['DIRECT', ['aa']]);
  });

  it('the XX| prefix is reflected into a late reply too (fw: simple_repeater-MyMesh.cpp:1233-1240)', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('ver', { reply: 'v1', delay: '2s' });
    c.text('01|ver');
    await h.advance(3000);
    expect(cliReplies(c).map(([t]) => t)).toEqual(['01|v1']);
  });

  it('a promise-returning override answers once it settles (on the world clock), then its own delay', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('slow', async (args, ctx) => {
      await h.world.timers.sleep('5s'); // e.g. waiting on something else in the world
      return `${ctx.runDefault() === undefined ? '' : 'default+'}${args}`;
    });
    h.rpt.onCli('slower', async () => ({ reply: 'later', delay: '10s' }));
    const t0 = h.clock.now();
    c.text('slow x');
    c.text('slower');
    expect(h.rpt.pendingReplies).toBe(2);
    await h.advance(20_000);
    expect(cliReplies(c)).toEqual([
      ['default+x', t0 + 5000 + CLI_REPLY_DELAY_MS],
      ['later', t0 + 10_000 + CLI_REPLY_DELAY_MS],
    ]);
    expect(h.rpt.pendingReplies).toBe(0);
  });

  it('a rejected promise is a warning and no reply', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('boom', async () => {
      throw new Error('kaput');
    });
    c.text('boom');
    await h.advance(2000);
    expect(h.sent).toEqual([]);
    expect(h.world.warnings.map((w) => w.message)).toEqual(['CLI override failed: no reply sent']);
  });

  it('onCli rejects a bad delay at once; a handler returning a bad shape throws when the command runs', () => {
    const { h } = adminRig();
    expect(() => h.rpt.onCli('x', { reply: 'x', delay: '-1s' })).toThrow(RangeError);
    expect(() => h.rpt.onCli('x', { reply: 'x', delay: 'soon' })).toThrow(TypeError);
    h.rpt.onCli('bad', () => ({ text: 'nope' }) as never);
    expect(() => h.rpt.cli('bad')).toThrow(/expected a reply, \{ reply, delay \}/);
  });

  it('the console: cli() ignores delay and throws for a promise; cliAsync() awaits it', async () => {
    const { h } = adminRig();
    h.rpt.onCli('late', { reply: 'L', delay: '1h' });
    h.rpt.onCli('async', async () => ({ reply: 'A', delay: '1h' }));
    expect(h.rpt.cli('late')).toBe('L');
    expect(() => h.rpt.cli('async')).toThrow(/use cliAsync\(\)/);
    await expect(h.rpt.cliAsync('async')).resolves.toBe('A');
    await expect(h.rpt.cliAsync('get name')).resolves.toBe('> Hilltop');
  });

  it('rpt.on("cli", key, { reply, delay }) installs the same override; RepeaterOptions.cli takes it too', async () => {
    const { h, c } = adminRig({ cli: { a: { reply: 'A', delay: '2s' } } });
    h.rpt.on('cli', 'b', { reply: 'B', delay: '1s' });
    const t0 = h.clock.now();
    c.text('a');
    c.text('b');
    await h.advance(5000);
    expect(cliReplies(c)).toEqual([
      ['B', t0 + 1000 + CLI_REPLY_DELAY_MS],
      ['A', t0 + 2000 + CLI_REPLY_DELAY_MS],
    ]);
  });
});

describe('pending late replies: reboot, offline, world.stop()', () => {
  it('reboot() drops pending late replies (timers and unsettled promises), like the queued replies mesh.reset() drops', async () => {
    const { h, c } = adminRig({ rebootDelay: '1s' });
    let resolve: ((v: string) => void) | undefined;
    h.rpt.onCli('late', { reply: 'L', delay: '10s' });
    h.rpt.onCli('async', () => new Promise<string>((r) => (resolve = r)));
    c.text('late');
    c.text('async');
    expect(h.rpt.pendingReplies).toBe(2);
    await h.advance(2000);
    h.rpt.reboot();
    expect(h.rpt.pendingReplies).toBe(0);
    resolve?.('A');
    await h.advance(60_000);
    expect(cliReplies(c)).toEqual([]);
    expect(h.world.warnings).toEqual([]);
  });

  it('offline while the reply is due → not transmitted (world rule); back online before → sent', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('a', { reply: 'A', delay: '10s' });
    h.rpt.onCli('b', { reply: 'B', delay: '10s' });
    c.text('a');
    h.rpt.offline();
    await h.advance(20_000);
    expect(cliReplies(c)).toEqual([]);
    h.rpt.online();
    c.text('b');
    h.rpt.offline();
    await h.advance(5000);
    h.rpt.online();
    await h.advance(10_000);
    expect(cliReplies(c).map(([t]) => t)).toEqual(['B']);
  });

  it('world.stop() cancels pending late replies with every world timer; a promise settling afterwards sends nothing', async () => {
    const { h, c } = adminRig();
    let resolve: ((v: string) => void) | undefined;
    h.rpt.onCli('late', { reply: 'L', delay: '10s' });
    h.rpt.onCli('async', () => new Promise<string>((r) => (resolve = r)));
    c.text('late');
    c.text('async');
    expect(h.world.timers.pending).toBeGreaterThan(0);
    await h.world.stop();
    expect(h.world.timers.pending).toBe(0);
    expect(h.rpt.pendingReplies).toBe(0);
    resolve?.('A');
    for (let i = 0; i < 10; i++) await Promise.resolve();
    expect(h.sent).toEqual([]);
    expect(h.world.timers.pending).toBe(0);
  });
});

describe('late request replies (requestHandlers)', () => {
  it('GET_STATUS wrapped as { reply: handleStatusReq(…), delay }: RESPONSE after delay + SERVER_RESPONSE_DELAY', async () => {
    const { h, c } = adminRig();
    const events: RepeaterRequestEvent[] = [];
    h.rpt.on('request', (e) => events.push(e));
    h.rpt.requestHandlers.set(REQ_TYPE.GET_STATUS, (req, node) => ({ reply: handleStatusReq(req, node), delay: '45s' }));
    const t0 = h.clock.now();
    const tag = c.request([REQ_TYPE.GET_STATUS]);
    await h.advance(45_000 + SERVER_RESPONSE_DELAY_MS - 1);
    expect(c.opened()).toEqual([]);
    await h.advance(1);
    const r = c.reply();
    expect(r.entry.at).toBe(t0 + 45_000 + SERVER_RESPONSE_DELAY_MS);
    expect(r.entry.payloadType).toBe('RESPONSE');
    expect(readU32(r.data)).toBe(tag); // the tag reflects the request's timestamp (fw: :214)
    expect(events).toMatchObject([{ reqType: REQ_TYPE.GET_STATUS, replied: true, delayMs: 45_000 }]);
    // fw: :680-681 the client's timestamp moves when the decision is made, so the retry below is not a replay
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(tag);
  });

  it('a newer request is answered while the late one is still pending; both replies go out', async () => {
    const { h, c } = adminRig();
    let n = 0;
    h.rpt.requestHandlers.set(REQ_TYPE.GET_TELEMETRY_DATA, (req, node) =>
      ++n === 1 ? { reply: handleTelemetryReq(req, node), delay: '30s' } : handleTelemetryReq(req, node),
    );
    const t0 = h.clock.now();
    const tag1 = c.request([REQ_TYPE.GET_TELEMETRY_DATA, 0]);
    await h.advance(20_000);
    const tag2 = c.request([REQ_TYPE.GET_TELEMETRY_DATA, 0]);
    await h.advance(20_000);
    const got = c.opened().map((o) => [readU32(o.data), o.entry.at]);
    expect(got).toEqual([
      [tag2, t0 + 20_000 + SERVER_RESPONSE_DELAY_MS],
      [tag1, t0 + 30_000 + SERVER_RESPONSE_DELAY_MS],
    ]);
  });

  it('a promise handler: decided when it settles; lastTimestamp never goes backwards', async () => {
    const { h, c } = adminRig();
    const resolvers: ((v: Uint8Array) => void)[] = [];
    h.rpt.requestHandlers.set(0x42, () => new Promise<Uint8Array>((r) => resolvers.push(r)));
    const tag1 = c.request([0x42]);
    const tag2 = c.request([0x42]);
    expect(h.rpt.pendingReplies).toBe(2);
    resolvers[1]?.(Uint8Array.of(2));
    await h.advance(1000);
    resolvers[0]?.(Uint8Array.of(1));
    await h.advance(1000);
    expect(c.opened().map((o) => [readU32(o.data), o.data[4]])).toEqual([
      [tag2, 2],
      [tag1, 1],
    ]);
    expect(h.rpt.clients[0]?.lastTimestamp).toBe(tag2);
  });

  it('a promise handler resolving { reply: undefined, delay } or rejecting → no reply (rejection warns)', async () => {
    const { h, c } = adminRig();
    const events: RepeaterRequestEvent[] = [];
    h.rpt.on('request', (e) => events.push(e));
    h.rpt.requestHandlers.set(0x40, async () => ({ reply: undefined, delay: '1s' }));
    h.rpt.requestHandlers.set(0x41, async () => {
      throw new Error('nope');
    });
    c.request([0x40]);
    c.request([0x41]);
    await h.advance(5000);
    expect(h.sent).toEqual([]);
    expect(events.map((e) => [e.reqType, e.replied])).toEqual([
      [0x40, false],
      [0x41, false],
    ]);
    expect(h.world.warnings.map((w) => w.message)).toEqual(['request handler failed: no reply sent']);
  });
});

describe('late login replies (loginHook)', () => {
  it('{ permissions, delay }: the client is admitted at once, the reply goes out delay + SERVER_RESPONSE_DELAY later', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const logins: RepeaterLoginEvent[] = [];
    h.rpt.on('login', (e) => logins.push(e));
    h.rpt.loginHook = ({ password }) => (password === 'pw' ? { permissions: PERM_ACL.ADMIN, delay: '25s' } : undefined);
    const t0 = h.clock.now();
    c.login('pw');
    expect(h.rpt.clients.map((x) => x.permissions)).toEqual([PERM_ACL.ADMIN]);
    expect(logins).toMatchObject([{ success: true, permissions: PERM_ACL.ADMIN, delayMs: 25_000 }]);
    await h.advance(25_000 + SERVER_RESPONSE_DELAY_MS - 1);
    expect(h.sent).toEqual([]);
    await h.advance(1);
    const r = c.reply();
    expect(r.entry.at).toBe(t0 + 25_000 + SERVER_RESPONSE_DELAY_MS);
    expect(r.data[4]).toBe(0); // RESP_SERVER_LOGIN_OK (fw: :137)
    expect(r.data[7]).toBe(PERM_ACL.ADMIN); // fw: :140
    // the reply's server timestamp is taken when it is sent (fw: :135 getCurrentTimeUnique)
    expect(readU32(r.data)).toBeGreaterThanOrEqual(Math.floor((t0 + 25_000) / 1000));
  });

  it('a promise hook: decided when it settles; null → fail (silence); a rejection warns and fails', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    const logins: RepeaterLoginEvent[] = [];
    h.rpt.on('login', (e) => logins.push(e));
    h.rpt.loginHook = async ({ password }) => {
      await h.world.timers.sleep('3s');
      if (password === 'boom') throw new Error('db down');
      return password === 'pw' ? { permissions: PERM_ACL.READ_WRITE } : null;
    };
    const t0 = h.clock.now();
    c.login('nope');
    c.login('boom');
    c.login('pw');
    expect(h.rpt.pendingReplies).toBe(3);
    await h.advance(10_000);
    expect(logins.map((e) => [e.password, e.success])).toEqual([
      ['nope', false],
      ['boom', false],
      ['pw', true],
    ]);
    const r = c.reply();
    expect(r.entry.at).toBe(t0 + 3000 + SERVER_RESPONSE_DELAY_MS);
    expect(h.world.warnings.map((w) => w.message)).toEqual(['loginHook failed: login refused (no reply)']);
  });

  it('a late login reply to a flood login is a PATH return (route chosen when sent)', async () => {
    const h = setupRepeater();
    const c = new TestClient(h);
    h.rpt.loginHook = () => ({ permissions: PERM_ACL.ADMIN, delay: '5s' });
    c.login('x', { route: 'flood', path: [0x11] });
    await h.advance(10_000);
    expect(h.sent.map((e) => [e.payloadType, e.routeType])).toEqual([['PATH', 'FLOOD']]);
    expect(c.reply().kind).toBe('path');
  });
});

describe('PLAIN CLI over a late override still ACKs at once', () => {
  it('ACK after TXT_ACK_DELAY, the reply delay + 600 ms later (fw: :717-731)', async () => {
    const { h, c } = adminRig();
    h.rpt.onCli('ver', { reply: 'v', delay: '10s' });
    c.text('ver', TXT_TYPE.PLAIN);
    await h.advance(11_000);
    expect(h.sent.map((e) => e.payloadType)).toEqual(['ACK', 'TXT_MSG']);
    expect(h.sent[1]?.packet.payloadType).toBe(PAYLOAD_TYPE.TXT_MSG);
  });
});

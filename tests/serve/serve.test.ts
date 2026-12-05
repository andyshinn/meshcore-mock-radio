/**
 * `serve` (docs/M3-CONTRACTS.md §7.2): programmatic, ephemeral ports, a real TCP client and a real WebSocket client.
 */
import { PassThrough } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RealClock } from '../../src/clock/real.js';
import { ScenarioValidationError } from '../../src/scenario/loader.js';
import type { ScenarioFile } from '../../src/scenario/types.js';
import { type ServeHandle, type ServeOptions, serve } from '../../src/serve/index.js';
import { connectWsClient } from '../../src/transports/ws.js';
import type { CompanionNode } from '../../src/world/nodes/companion.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import { fixture, tcpClient, u8, waitFor } from './helpers.js';

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function start(opts: Partial<ServeOptions> = {}): Promise<{ h: ServeHandle; lines: string[] }> {
  const lines: string[] = [];
  const h = await serve({
    scenario: fixture('basic.yaml'),
    tcp: 0,
    ws: 0,
    clock: 'virtual',
    out: (l) => lines.push(l),
    ...opts,
  });
  cleanups.push(() => h.close());
  return { h, lines };
}

const DEVICE_QUERY = u8(0x16, 0x03);
const RESP_DEVICE_INFO = 0x0d;
const PUSH_MSG_WAITING = 0x83;

describe('serve', () => {
  it('loads the scenario, listens on ephemeral TCP + WS ports, reports ports / urls', async () => {
    const { h, lines } = await start();
    expect(h.ports.tcp).toBeGreaterThan(0);
    expect(h.ports.ws).toBeGreaterThan(0);
    expect(h.urls).toEqual({ tcp: `tcp://127.0.0.1:${h.ports.tcp}`, ws: `ws://127.0.0.1:${h.ports.ws}/` });
    expect(Object.keys(h.nodes).sort()).toEqual(['alice', 'hill', 'radio']);
    expect(h.radio.name).toBe('Base');
    expect(h.world.clock.kind).toBe('virtual');
    // virtual clock: the steps ran instantly
    await h.run.done;
    expect(lines).toContain('log: hello from the scenario');
    expect(lines).toContain('step 2/2 wait "1s"');
    expect(lines).toContain('scenario done: 2 steps, 1 iteration(s)');
  });

  it('real TCP + WS clients: replies go to the requester, pushes fan out to both; frames are logged', async () => {
    const { h, lines } = await start();
    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    const ws = await connectWsClient(h.urls.ws as string);
    cleanups.push(() => ws.close());
    const wsFrames: Uint8Array[] = [];
    ws.onData((f) => wsFrames.push(f));
    await waitFor(() => h.radio.connections.length === 2, 3000, 'two clients');
    expect(h.radio.connections.map((c) => c.id)).toEqual(['tcp-1', 'ws-1']);
    expect(lines).toContain('client connected tcp-1');
    expect(lines).toContain('client connected ws-1');

    await tcp.send(DEVICE_QUERY);
    await waitFor(() => tcp.frames().length === 1, 3000, 'DEVICE_INFO over tcp');
    expect(tcp.frames()[0]?.[0]).toBe(RESP_DEVICE_INFO);
    await ws.send(DEVICE_QUERY);
    await waitFor(() => wsFrames.length === 1, 3000, 'DEVICE_INFO over ws');
    expect(wsFrames[0]?.[0]).toBe(RESP_DEVICE_INFO);
    expect(tcp.frames()).toHaveLength(1); // the ws reply did not go to tcp

    // A DM from Alice, two hops away: virtual time stands still until `wait` advances it.
    expect(await h.exec('dm alice "hi there"')).toMatch(/^ok: dm alice -> radio "hi there" \(expected ack [0-9a-f]{8}\)$/);
    expect(h.radio.frames.some((f) => f.type === 'MSG_WAITING')).toBe(false);
    expect(await h.exec('wait 2s')).toBe('ok: waited 2s');
    const waiting = (fs: Uint8Array[]) => fs.some((f) => f.length === 1 && f[0] === PUSH_MSG_WAITING);
    await waitFor(() => waiting(tcp.frames()) && waiting(wsFrames), 3000, 'MSG_WAITING on both');
    const pushes = h.radio.frames.filter((f) => f.dir === 'out' && f.kind === 'push');
    expect(pushes.map((f) => [f.type, f.conns])).toContainEqual(['MSG_WAITING', ['tcp-1', 'ws-1']]);

    // frame log lines (decoded) reached `out`
    expect(lines.some((l) => / in {2}\[tcp-1\] command DEVICE_QUERY /.test(l))).toBe(true);
    expect(lines.some((l) => / out \[ws-1\] response DEVICE_INFO /.test(l))).toBe(true);
    expect(lines.some((l) => / out \[tcp-1,ws-1\] push MSG_WAITING /.test(l))).toBe(true);

    // close: both clients are dropped, the world stops
    await h.close();
    await waitFor(() => tcp.closed && ws.getState() === 'idle', 3000, 'clients closed');
    expect(ws.closeCode).toBe(1001);
    expect(h.world.stopped).toBe(true);
  });

  it('exec: nodes, status, frames, help and node-control commands', async () => {
    const { h } = await start({ ws: undefined });
    await h.run.done;
    const nodes = await h.exec('nodes');
    expect(nodes.split('\n')).toEqual([
      expect.stringMatching(/^radio {2}radio {2}"Base" {2}online {2}[0-9a-f]{8}$/),
      expect.stringMatching(/^alice {2}companion {2}"Alice" {2}online {2}[0-9a-f]{8}$/),
      expect.stringMatching(/^hill {2}repeater {2}"Hilltop" {2}online {2}[0-9a-f]{8}$/),
    ]);
    const status = await h.exec('status');
    expect(status).toContain(`tcp: tcp://127.0.0.1:${h.ports.tcp} (0 clients)`);
    expect(status).toContain('clients: -');
    expect(status).toContain('scenario: serve-basic step 2/2 finished');
    expect(status).toMatch(/clock: virtual \d{4}-\d\d-\d\dT/);
    expect(status).toMatch(/on-air: \d+ {2}delivered: \d+ {2}warnings: \d+/);
    expect(await h.exec('frames')).toBe('(no frames)');
    expect(await h.exec('help')).toContain('dm <from> "<text>" [to <node>]');
    expect(await h.exec('')).toBe('');

    expect(await h.exec('offline hill')).toBe('ok: hill offline');
    expect(h.nodes.hill?.isOnline).toBe(false);
    expect(await h.exec('offline alice for 5s')).toBe('ok: alice offline for 5s');
    expect(await h.exec('online hill')).toBe('ok: hill online');
    await h.exec('wait 5s');
    expect(h.nodes.alice?.isOnline).toBe(true);

    expect(await h.exec('advert hill zerohop')).toBe('ok: advert hill (zero-hop)');
    expect(h.world.onAir.at(-1)).toMatchObject({ from: 'hill', payloadType: 'ADVERT', routeType: 'DIRECT' });
    expect(await h.exec('post Public "gm" from alice')).toBe('ok: post alice -> Public "gm"');
    expect(h.world.onAir.at(-1)).toMatchObject({ from: 'alice', payloadType: 'GRP_TXT', routeType: 'FLOOD' });

    expect(await h.exec('unlink hill alice')).toBe('ok: unlink hill <-> alice');
    expect(await h.exec('unlink hill alice')).toBe("error: unlink: no link between 'hill' and 'alice'");
    expect(await h.exec('link alice hill snr 3')).toBe('ok: link alice <-> hill snr 3 rssi -70');
    expect(h.world.links().find((l) => l.a === 'alice' && l.b === 'hill')?.ab).toMatchObject({ snr: 3, rssi: -70 });

    expect(await h.exec('cli hill "ver" "v9.9.9"')).toBe('ok: hill cli "ver" -> "v9.9.9"');
    expect(await h.exec('cli hill neighbors none')).toBe('ok: hill cli "neighbors" -> no reply');
    expect(await h.exec('cli hill "get bootloader.ver" "> 0.9.1" delay 45s')).toBe(
      'ok: hill cli "get bootloader.ver" -> "> 0.9.1" after 45s',
    );
    const rpt = h.world.node('hill') as RepeaterNode;
    expect(rpt.cliHandlers.get('get bootloader.ver')?.('', {} as never)).toEqual({ reply: '> 0.9.1', delay: '45s' });
  });

  it('exec errors are clear one-liners (and also written to out)', async () => {
    const { h, lines } = await start({ ws: undefined });
    expect(await h.exec('dm bob hi')).toBe("error: unknown node 'bob' (known: radio, alice, hill)");
    expect(await h.exec('dm hill hi')).toBe("error: dm: 'hill' is a repeater, not a companion");
    expect(await h.exec('reboot alice')).toBe("error: reboot: 'alice' is a companion, not a repeater");
    expect(await h.exec('frobnicate')).toBe("error: unknown command 'frobnicate' (type 'help' for the list)");
    expect(await h.exec('wait')).toBe('error: usage: wait <duration>');
    // A bare number too large for a double is not an endless (Infinity) wait.
    expect(await h.exec(`wait ${'9'.repeat(400)}`)).toMatch(/^error: .*invalid duration/);
    expect(lines).toContain("error: unknown node 'bob' (known: radio, alice, hill)");
  });

  it('on-air log lines with log.onAir; quiet frames with log.frames false', async () => {
    const { h, lines } = await start({ log: { onAir: true, frames: false, steps: false } });
    await h.run.done;
    await h.exec('advert hill');
    expect(lines.some((l) => /^air #1 @\d+ hill FLOOD ADVERT hops=0 len=\d+ hash=[0-9a-f]+$/.test(l))).toBe(true);
    expect(lines.some((l) => l.startsWith('step '))).toBe(false);
    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    await tcp.send(DEVICE_QUERY);
    await waitFor(() => tcp.frames().length === 1);
    expect(lines.some((l) => l.includes('DEVICE_QUERY'))).toBe(false);
  });

  it('quit closes serve; exec after close reports it', async () => {
    const { h } = await start();
    expect(await h.exec('quit')).toBe('bye');
    await h.closed;
    expect(h.world.stopped).toBe(true);
    expect(await h.exec('nodes')).toBe('error: serve is closed');
    await h.close(); // idempotent
  });

  it('stdin: commands run in order, output goes to out; closeOnStdinEnd closes serve at the end', async () => {
    const stdin = new PassThrough();
    const { h, lines } = await start({ stdin, ws: undefined, closeOnStdinEnd: true });
    stdin.write('nodes\n');
    stdin.write('dm alice "from stdin"\r\n');
    stdin.write('bogus\n');
    stdin.end('status');
    await h.closed;
    expect(lines.some((l) => l.startsWith('alice  companion'))).toBe(true);
    expect(lines.some((l) => l.startsWith('ok: dm alice -> radio "from stdin"'))).toBe(true);
    expect(lines).toContain("error: unknown command 'bogus' (type 'help' for the list)");
    expect(lines.some((l) => l.startsWith('tcp: tcp://'))).toBe(true);
    expect(h.world.stopped).toBe(true);
  });

  it('real clock (default): steps sleep in real time; startDelay; the file clock is ignored', async () => {
    const file: ScenarioFile = {
      name: 'real',
      clock: 'virtual',
      nodes: [{ id: 'alice', type: 'companion' }],
      links: [['radio', 'alice']],
      steps: [{ log: 'one' }, { wait: '50ms' }, { log: 'two' }],
    };
    const { h, lines } = await start({ scenario: file, clock: undefined, startDelay: '20ms', ws: undefined });
    expect(h.world.clock.kind).toBe('real');
    expect(lines).not.toContain('log: one');
    const t0 = performance.now();
    const r = await h.run.done;
    expect(performance.now() - t0).toBeGreaterThanOrEqual(50);
    expect(r).toMatchObject({ steps: 3, iterations: 1, stopped: false });
    expect(lines).toEqual(expect.arrayContaining(['log: one', 'log: two']));
    expect(await h.exec('wait 10ms')).toBe('ok: waited 10ms');
  });

  it('loop (real clock): replays the steps until closed and stays responsive', async () => {
    const file: ScenarioFile = { nodes: [{ id: 'alice', type: 'companion' }], steps: [{ wait: '5ms' }, { log: 'tick' }] };
    const { h, lines } = await start({ scenario: file, loop: true, clock: 'real', ws: undefined });
    await waitFor(() => lines.filter((l) => l === 'log: tick').length >= 3, 3000, 'three iterations');
    expect(lines.some((l) => /^step 1\/2 \(iteration 2\) wait "5ms"$/.test(l))).toBe(true);
    expect(h.run.running).toBe(true);
    // I/O still works while looping
    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    await tcp.send(DEVICE_QUERY);
    await waitFor(() => tcp.frames().length === 1);
    await h.close();
    await expect(h.run.done).resolves.toMatchObject({ stopped: true });
  });

  it('ws framing option and listener faults are reachable through the handle', async () => {
    const { h } = await start({ tcp: undefined, ws: { port: 0, framing: 'serial', path: '/radio' } });
    expect(h.urls.ws).toBe(`ws://127.0.0.1:${h.ports.ws}/radio`);
    expect(h.listeners.ws?.framing).toBe('serial');
    const ws0 = h.listeners.ws;
    if (!ws0) throw new Error('no ws listener');
    ws0.faults.refuse = true;
    await expect(connectWsClient(h.urls.ws as string, { framing: 'serial' })).rejects.toThrow(/HTTP 503/);
    ws0.faults.refuse = false;
    const ws = await connectWsClient(h.urls.ws as string, { framing: 'serial' });
    cleanups.push(() => ws.close());
    const rx: Uint8Array[] = [];
    ws.onData((f) => rx.push(f));
    await ws.send(DEVICE_QUERY);
    await waitFor(() => rx.length === 1);
    expect(rx[0]?.[0]).toBe(RESP_DEVICE_INFO);
  });
});

describe('serve: step numbering', () => {
  it("a failing step's error names the same 1-based step number as the step log", async () => {
    const file: ScenarioFile = {
      strict: true,
      nodes: [{ id: 'alice', type: 'companion' }],
      links: [['radio', 'alice']],
      steps: [{ wait: '1ms' }, { dm: { from: 'alice', text: 'x'.repeat(400) } }],
    };
    const { lines } = await start({ scenario: file, ws: undefined });
    await waitFor(() => lines.some((l) => l.startsWith('scenario error:')), 3000, 'scenario error');
    expect(lines.some((l) => l.startsWith('step 2/2 dm '))).toBe(true);
    const err = lines.find((l) => l.startsWith('scenario error:'));
    expect(err).toMatch(/^scenario error: scenario step 2 \(dm\): /);
  });
});

describe('serve: stdin end and errors', () => {
  it('a piped stdin ending (not a TTY) stops command input but keeps serving', async () => {
    const stdin = new PassThrough();
    const { h, lines } = await start({ stdin, ws: undefined });
    stdin.end('nodes\n');
    await waitFor(() => lines.some((l) => l.startsWith('stdin closed; still serving')), 3000, 'stdin end');
    expect(lines.some((l) => l.startsWith('alice  companion'))).toBe(true);
    expect(h.world.stopped).toBe(false);
    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    await tcp.send(DEVICE_QUERY);
    await waitFor(() => tcp.frames().length === 1);
    await h.close();
  });

  it('an already-ended stdin (`< /dev/null`) keeps serving', async () => {
    const stdin = new PassThrough();
    stdin.end();
    const { h, lines } = await start({ stdin, ws: undefined });
    await waitFor(() => lines.some((l) => l.startsWith('stdin closed; still serving')), 3000, 'stdin end');
    expect(h.world.stopped).toBe(false);
    expect(await h.exec('nodes')).toContain('alice');
  });

  it('a TTY stdin ending (Ctrl-D) closes serve', async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const { h } = await start({ stdin, ws: undefined });
    stdin.end();
    await h.closed;
    expect(h.world.stopped).toBe(true);
  });

  it("TTY: 'quit' closes at once, even behind a running real-clock `wait 1h`", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const { h, lines } = await start({ stdin, ws: undefined, clock: 'real' });
    stdin.write('wait 1h\n');
    await new Promise((r) => setImmediate(r));
    stdin.write('quit\n');
    await h.closed; // before: queued behind the wait for an hour
    expect(h.world.stopped).toBe(true);
    expect(lines).toContain('ok: wait 1h cut short (serve closing)');
    expect(lines).toContain('bye');
  });

  it("TTY: without a running wait, a pasted 'status' + 'quit' keep their order", async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const { h, lines } = await start({ stdin, ws: undefined, clock: 'real' });
    stdin.write('status\nquit\n');
    await h.closed;
    expect(lines.some((l) => l.startsWith('tcp: tcp://'))).toBe(true);
    expect(lines).not.toContain('error: serve is closed');
    expect(lines.at(-1)).toBe('bye');
  });

  it('TTY: Ctrl-D closes at once, even behind a running real-clock `wait 1h`', async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    const { h } = await start({ stdin, ws: undefined, clock: 'real' });
    stdin.write('wait 1h\n');
    await new Promise((r) => setImmediate(r));
    stdin.end();
    await h.closed;
    expect(h.world.stopped).toBe(true);
  });

  it("piped: lines keep their order — a queued 'quit' runs after the wait, with no 'stdin closed' notice", async () => {
    const stdin = new PassThrough();
    const { h, lines } = await start({ stdin, ws: undefined, clock: 'real' });
    stdin.end('status\nwait 30ms\nquit\n');
    await h.closed;
    const waited = lines.indexOf('ok: waited 30ms');
    expect(waited).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf('bye')).toBeGreaterThan(waited);
    expect(lines.some((l) => l.startsWith('stdin closed'))).toBe(false);
  });

  it("piped: the 'stdin closed; still serving' notice comes after the queued lines' output", async () => {
    const stdin = new PassThrough();
    const { h, lines } = await start({ stdin, ws: undefined, clock: 'real' });
    stdin.end('wait 30ms\n');
    await waitFor(() => lines.some((l) => l.startsWith('stdin closed; still serving')), 3000, 'stdin end');
    expect(lines.findIndex((l) => l.startsWith('stdin closed'))).toBeGreaterThan(lines.indexOf('ok: waited 30ms'));
    expect(h.world.stopped).toBe(false);
  });

  it('a stdin read error (EIO) is logged and stops input; serve keeps running', async () => {
    const stdin = new PassThrough();
    const { h, lines } = await start({ stdin, ws: undefined, closeOnStdinEnd: true });
    stdin.emit('error', new Error('read EIO'));
    await waitFor(() => lines.includes('stdin error: read EIO; no longer reading commands'), 3000, 'stdin error');
    expect(h.world.stopped).toBe(false);
    expect(await h.exec('nodes')).toContain('alice');
  });

  it('real clock: an error thrown in a world timer (strict mode) is reported, not an uncaughtException', async () => {
    const file: ScenarioFile = { strict: true, nodes: [{ id: 'alice', type: 'companion' }], links: [['radio', 'alice']] };
    const { h, lines } = await start({ scenario: file, clock: 'real', ws: undefined });
    expect(h.world.strict).toBe(true);
    // Nothing awaits a real-clock timer: before, this StrictModeError escaped to process 'uncaughtException'.
    h.world.timers.setTimeout(() => h.world.warn('test', 'boom'), 0);
    h.world.clock.setTimeout(() => {
      throw new TypeError('direct clock timer');
    }, 0);
    await waitFor(() => h.errors.length === 2, 3000, 'two errors');
    expect(lines).toContain('error: StrictModeError: [test] boom');
    expect(lines).toContain('error: TypeError: direct clock timer');
    // still serving
    expect(await h.exec('advert alice')).toBe('ok: advert alice (flood)');
  });

  it('real clock: a wait longer than 2^31-1 ms (~24.8 days) does not fire at once', async () => {
    const file: ScenarioFile = {
      nodes: [{ id: 'alice', type: 'companion' }],
      links: [['radio', 'alice']],
      steps: [{ wait: '30d' }, { log: 'after 30 days' }],
    };
    const warnings: Error[] = [];
    const onWarning = (w: Error) => warnings.push(w);
    process.on('warning', onWarning);
    cleanups.push(() => process.off('warning', onWarning));
    const { h, lines } = await start({ scenario: file, clock: 'real', ws: undefined });
    expect(await h.exec('offline alice for 25d')).toBe('ok: alice offline for 25d');
    await new Promise((r) => setTimeout(r, 50));
    expect(lines).not.toContain('log: after 30 days');
    expect(h.run.running).toBe(true);
    expect(h.nodes.alice?.isOnline).toBe(false);
    expect(warnings.filter((w) => w.name === 'TimeoutOverflowWarning')).toEqual([]);
  });

  it("serve's real clock chains timers past 2^31-1 ms: they fire on time, cancel works (fake timers)", () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const clock = new RealClock();
      const fired: string[] = [];
      clock.setTimeout(() => fired.push('30d'), '30d');
      const cancelled = clock.setTimeout(() => fired.push('cancelled'), '40d');
      expect(clock.pending()).toBe(2);
      vi.advanceTimersByTime(86_400_000 * 30 - 1);
      expect(fired).toEqual([]);
      cancelled.cancel(); // after one hop of the chain
      vi.advanceTimersByTime(1);
      expect(fired).toEqual(['30d']);
      vi.advanceTimersByTime(86_400_000 * 20);
      expect(fired).toEqual(['30d']);
      expect(clock.pending()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('retain bounds frameLog / onAir / delivered / warnings; on-air seq keeps counting', async () => {
    const { h } = await start({ ws: undefined, retain: 5, log: { warnings: false } });
    await h.run.done;
    for (let i = 0; i < 80; i++) await h.exec('advert alice zerohop');
    await h.exec('wait 1s'); // deliver all 80 copies to hill
    for (let i = 0; i < 80; i++) h.world.warn('test', `w${i}`);
    expect(h.world.onAir.length).toBeLessThanOrEqual(5 + 64);
    expect(h.world.delivered.length).toBeGreaterThanOrEqual(5);
    expect(h.world.delivered.length).toBeLessThanOrEqual(5 + 64);
    expect(h.world.delivered.at(-1)?.entry.seq).toBe(80);
    expect(h.world.warnings.length).toBeLessThanOrEqual(5 + 64);
    expect(h.world.warnings.at(-1)?.message).toBe('w79');
    const seqs = h.world.onAir.map((e) => e.seq);
    expect(seqs.at(-1)).toBe(80);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // frame log: a client's commands
    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    for (let i = 0; i < 40; i++) {
      await tcp.send(DEVICE_QUERY);
      await waitFor(() => tcp.frames().length === i + 1);
    }
    expect(h.radio.frameLog.entries.length).toBeLessThanOrEqual(5 + 64);
    expect(h.radio.frames).toBe(h.radio.frameLog.entries); // trimmed in place
    expect(h.radio.frameLog.lastSeq).toBe(80);
  });

  it('retain bounds companion inboxes (messages / channelMessages), nodes added later included', async () => {
    const { h } = await start({ ws: undefined, retain: 5, log: { warnings: false } });
    await h.run.done;
    const alice = h.nodes.alice as CompanionNode;
    const late = h.world.companion({ name: 'Late' }); // registered after serve started
    h.world.link(late, alice, { snr: 5, rssi: -80 });
    for (let i = 0; i < 80; i++) {
      await h.exec(`post alice Public p${i}`);
      await h.exec(`dm late m${i} to alice`);
      await h.exec('wait 3s');
    }
    for (const n of [alice, late]) {
      expect(n.channelMessages.length, n.id).toBeLessThanOrEqual(5 + 64);
    }
    expect(late.channelMessages.at(-1)?.message).toBe('p79');
    expect(alice.messages.length).toBeLessThanOrEqual(5 + 64);
    expect(alice.messages.length).toBeGreaterThanOrEqual(5);
    expect(alice.messages.at(-1)?.text).toBe('m79');
  });
});

describe('serve failures', () => {
  it('needs at least one listener; rejects a bad clock', async () => {
    await expect(serve({ scenario: fixture('basic.yaml') })).rejects.toThrow(/at least one listener/);
    await expect(serve({ scenario: fixture('basic.yaml'), tcp: 0, clock: 'vitest' as never })).rejects.toThrow(
      /clock must be 'real' or 'virtual'/,
    );
  });

  it('loop: needs the real clock and a wait > 0 (checked before listening, deterministic)', async () => {
    const file: ScenarioFile = {
      nodes: [{ id: 'a', type: 'companion' }],
      links: [['radio', 'a']],
      steps: [{ log: 'tick' }],
    };
    await expect(serve({ scenario: file, tcp: 0, loop: true, clock: 'virtual' })).rejects.toThrow(
      /loop needs the real clock/,
    );
    for (const steps of [[{ log: 'tick' }], [], [{ advert: { from: 'a' } }, { wait: 0 }]] as ScenarioFile['steps'][]) {
      const err = await serve({ scenario: { ...file, steps }, tcp: 0, loop: true }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ScenarioValidationError);
      expect((err as ScenarioValidationError).issues[0]).toMatchObject({ path: '/steps' });
      expect((err as ScenarioValidationError).message).toMatch(/must pass time each iteration/);
    }
    await expect(serve({ scenario: file, tcp: 0, retain: 0 })).rejects.toThrow(/retain must be/);
  });

  it('invalid scenario → ScenarioValidationError with every issue', async () => {
    const err = await serve({ scenario: fixture('invalid.yaml'), tcp: 0 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ScenarioValidationError);
    expect((err as ScenarioValidationError).issues.length).toBeGreaterThanOrEqual(2);
    const bad = await serve({ scenario: { steps: [{ dm: { from: 'x' } }] } as never, tcp: 0 }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(ScenarioValidationError);
  });

  it('missing file → the fs error', async () => {
    await expect(serve({ scenario: fixture('nope.yaml'), tcp: 0 })).rejects.toThrow(/ENOENT|no such file/);
  });

  it('port in use → rejects and stops the world it built', async () => {
    const { h } = await start({ ws: undefined });
    await expect(serve({ scenario: fixture('basic.yaml'), tcp: 0, ws: h.ports.tcp as number })).rejects.toThrow(
      /EADDRINUSE/,
    );
  });
});

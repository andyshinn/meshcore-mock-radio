import { type ChildProcessWithoutNullStreams, spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { type CliIo, isBackgroundJob, main } from '../../src/cli.js';
import type { ServeHandle } from '../../src/serve/index.js';
import { parseServeArgs } from '../../src/serve/index.js';
import { connectWsClient } from '../../src/transports/ws.js';
import { fixture, tcpClient, u8, waitFor } from '../serve/helpers.js';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));

function run(...args: string[]) {
  const r = spawnSync(TSX, ['src/cli.ts', ...args], { cwd: ROOT, encoding: 'utf8', input: '' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

/** In-process `main` with captured output. */
function io(extra: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const value: CliIo = { out: (t) => out.push(t), err: (t) => err.push(t), ...extra };
  return { io: value, out: () => out.join(''), err: () => err.join('') };
}

describe('meshcore-mock-radio CLI', () => {
  it('--help prints usage and exits 0', () => {
    const r = run('--help');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Usage: meshcore-mock-radio <command>');
    expect(r.stdout).toContain('serve <scenario.yaml>');
    expect(r.stdout).toContain('--ws-framing <frame|serial>');
  });

  it('--version prints the package.json version (not a hard-coded constant)', async () => {
    const { VERSION } = await import('../../src/index.js');
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
    const r = run('--version');
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(pkg.version);
    expect(VERSION).toBe(pkg.version);
  });

  it('no command prints usage and exits 1', () => {
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('Usage:');
  });

  it('rejects unknown options and commands with exit 2', () => {
    expect(run('--bogus').code).toBe(2);
    const r = run('frobnicate');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'frobnicate'");
  });

  it('importing the module does not run the CLI', async () => {
    const c = io();
    await expect(main(['--version'], c.io)).resolves.toBe(0);
  });
});

describe('serve arguments', () => {
  it('parseServeArgs: defaults and every flag', () => {
    expect(parseServeArgs(['s.yaml', '--tcp', '5000'])).toEqual({
      scenario: 's.yaml',
      tcp: 5000,
      clock: 'real',
      loop: false,
      wsFraming: 'frame',
      quiet: false,
      onAir: false,
      stdin: true,
    });
    expect(
      parseServeArgs([
        '--ws=8765',
        's.yaml',
        '--host',
        '0.0.0.0',
        '--clock',
        'real',
        '--loop',
        '--ws-framing',
        'serial',
        '--seed',
        '-7',
        '--profile',
        'fw-1.17',
        '--quiet',
        '--on-air',
        '--no-stdin',
      ]),
    ).toEqual({
      scenario: 's.yaml',
      ws: 8765,
      host: '0.0.0.0',
      clock: 'real',
      loop: true,
      wsFraming: 'serial',
      seed: -7,
      profile: 'fw-1.17',
      quiet: true,
      onAir: true,
      stdin: false,
    });
  });

  it.each([
    [[], /missing <scenario>/],
    [['s.yaml'], /at least one of --tcp/],
    [['s.yaml', 'b.yaml', '--tcp', '1'], /unexpected argument 'b.yaml'/],
    [['s.yaml', '--tcp'], /--tcp needs a value/],
    [['s.yaml', '--tcp', '--loop'], /--tcp needs a value/],
    [['s.yaml', '--tcp', 'abc'], /--tcp: expected a port number/],
    [['s.yaml', '--tcp', '70000'], /--tcp: expected a port number/],
    [['s.yaml', '--tcp', '1', '--tcp', '2'], /--tcp given more than once/],
    [['s.yaml', '--tcp', '1', '--clock', 'vitest'], /--clock: expected real or virtual/],
    [['s.yaml', '--ws', '1', '--ws-framing', 'json'], /--ws-framing: expected frame or serial/],
    [['s.yaml', '--tcp', '1', '--seed', '1.5'], /--seed: expected an integer/],
    [['s.yaml', '--tcp', '1', '--bogus'], /unknown option '--bogus'/],
    [['s.yaml', '--tcp', '1', '-x'], /unknown option '-x'/],
    [['s.yaml', '--tcp', '1', '--loop=yes'], /--loop takes no value/],
    // A virtual-clock loop races ahead with no real pause (100% CPU, unbounded memory).
    [['s.yaml', '--tcp', '1', '--loop', '--clock', 'virtual'], /--loop needs the real clock/],
  ])('parseServeArgs(%j) throws a TypeError', (argv, re) => {
    expect(() => parseServeArgs(argv)).toThrow(TypeError);
    expect(() => parseServeArgs(argv)).toThrow(re);
  });

  it('bad serve arguments exit 2 with the serve usage', async () => {
    const c = io();
    await expect(main(['serve', fixture('basic.yaml')], c.io)).resolves.toBe(2);
    expect(c.err()).toContain('meshcore-mock-radio serve: at least one of --tcp <port> / --ws <port> is required');
    expect(c.err()).toContain('Usage: meshcore-mock-radio serve <scenario.yaml> [options]');
    const h = io();
    await expect(main(['serve', '--help'], h.io)).resolves.toBe(0);
    expect(h.out()).toContain('--no-stdin');
  });

  it('an invalid scenario exits 1 and prints every issue', async () => {
    const c = io();
    await expect(main(['serve', fixture('invalid.yaml'), '--tcp', '0', '--no-stdin'], c.io)).resolves.toBe(1);
    const lines = c.err().trim().split('\n');
    expect(lines[0]).toMatch(/invalid\.yaml: invalid scenario \(\d+ issue\(s\)\)$/);
    expect(lines.length).toBeGreaterThanOrEqual(3);
    // formatIssue: pointer, then (step N, line L:C) — YAML users get the position, not just the JSON pointer.
    expect(lines.slice(1).every((l) => /^ {2}\/\S* \((step \d+, )?line \d+:\d+\): /.test(l))).toBe(true);
    expect(c.err()).toMatch(/\/steps\/0\/dm\/from \(step 1, line 5:\d+\): unknown node "nobody"/);
  });

  it('a YAML syntax error and a missing file exit 1', async () => {
    const s = io();
    await expect(main(['serve', fixture('syntax.yaml'), '--tcp', '0', '--no-stdin'], s.io)).resolves.toBe(1);
    expect(s.err()).toContain('invalid scenario');
    const m = io();
    await expect(main(['serve', fixture('missing.yaml'), '--tcp', '0', '--no-stdin'], m.io)).resolves.toBe(1);
    expect(m.err()).toMatch(/ENOENT|no such file/);
  });
});

describe('serve (in-process main)', () => {
  it('listens, prints the frame log, serves TCP + WS clients, stops on abort → exit 0', async () => {
    const ac = new AbortController();
    let handle: ServeHandle | undefined;
    const c = io({ signal: ac.signal, onServe: (h) => (handle = h) });
    const done = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--ws', '0', '--clock', 'virtual', '--no-stdin'], c.io);
    await waitFor(() => handle !== undefined, 5000, 'serve listening');
    const h = handle as ServeHandle;
    expect(c.out()).toContain(`listening tcp://127.0.0.1:${h.ports.tcp} ws://127.0.0.1:${h.ports.ws}/\n`);
    expect(c.out()).not.toContain("type 'help'");

    const tcp = await tcpClient(h.ports.tcp as number);
    cleanups.push(() => tcp.close());
    const ws = await connectWsClient(h.urls.ws as string);
    cleanups.push(() => ws.close());
    await tcp.send(u8(0x16, 0x03));
    await waitFor(() => tcp.frames().length === 1);
    expect(tcp.frames()[0]?.[0]).toBe(0x0d);
    await waitFor(() => /out \[tcp-1\] response DEVICE_INFO/.test(c.out()));

    ac.abort();
    await expect(done).resolves.toBe(0);
    expect(c.out()).toMatch(/closed\n$/);
    await waitFor(() => tcp.closed && ws.getState() === 'idle');
  });

  it('--quiet hides the frame log; stdin commands run; a piped stdin ending keeps serving until the signal', async () => {
    const stdin = new PassThrough();
    let handle: ServeHandle | undefined;
    const ac = new AbortController();
    const c = io({ stdin, signal: ac.signal, onServe: (h) => (handle = h) });
    const done = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual', '--quiet'], c.io);
    await waitFor(() => handle !== undefined, 5000, 'serve listening');
    expect(c.out()).toContain("type 'help' for commands, 'quit' to exit");
    const tcp = await tcpClient((handle as ServeHandle).ports.tcp as number);
    cleanups.push(() => tcp.close());
    await tcp.send(u8(0x16, 0x03));
    await waitFor(() => tcp.frames().length === 1);
    stdin.write('advert hill\n');
    stdin.end('dm nobody hi\n');
    await waitFor(() => c.out().includes('stdin closed; still serving'), 5000, 'stdin end');
    expect((handle as ServeHandle).world.stopped).toBe(false);
    await tcp.send(u8(0x16, 0x03)); // still serving
    await waitFor(() => tcp.frames().length === 2);
    ac.abort();
    await expect(done).resolves.toBe(0);
    const text = c.out();
    expect(text).toContain('ok: advert hill (flood)');
    expect(text).toContain("error: unknown node 'nobody'");
    expect(text).not.toContain('DEVICE_QUERY');
    expect(text).not.toContain('log: hello from the scenario');
  });

  it('a background job (`serve … &` from an interactive shell) does not read its terminal stdin, and keeps serving', async () => {
    // Reading the terminal from a background job gets SIGTTIN, which would stop the whole server.
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    let handle: ServeHandle | undefined;
    const ac = new AbortController();
    const c = io({ stdin, signal: ac.signal, onServe: (h) => (handle = h), isBackgroundJob: () => true });
    const done = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual', '--quiet'], c.io);
    await waitFor(() => handle !== undefined, 5000, 'serve listening');
    expect(c.out()).toContain('background job: not reading commands from the terminal');
    expect(c.out()).not.toContain("type 'help'");
    stdin.write('status\n');
    stdin.end(); // a TTY EOF would close serve if it were read
    const tcp = await tcpClient((handle as ServeHandle).ports.tcp as number);
    cleanups.push(() => tcp.close());
    await tcp.send(u8(0x16, 0x03));
    await waitFor(() => tcp.frames().length === 1);
    expect((handle as ServeHandle).world.stopped).toBe(false);
    expect(c.out()).not.toContain('tcp: tcp://'); // `status` never ran
    ac.abort();
    await expect(done).resolves.toBe(0);
  });

  it('a foreground TTY stdin is read as usual (the background check is only consulted for a TTY)', async () => {
    const stdin = Object.assign(new PassThrough(), { isTTY: true });
    let checked = 0;
    let handle: ServeHandle | undefined;
    const c = io({
      stdin,
      onServe: (h) => (handle = h),
      isBackgroundJob: () => {
        checked++;
        return false;
      },
    });
    const done = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual', '--quiet'], c.io);
    await waitFor(() => handle !== undefined, 5000, 'serve listening');
    expect(checked).toBe(1);
    stdin.write('nodes\n');
    stdin.end(); // Ctrl-D closes
    await expect(done).resolves.toBe(0);
    expect(c.out()).toContain('alice  companion');

    let pipedChecked = 0;
    const ac = new AbortController();
    let h2: ServeHandle | undefined;
    const piped = io({
      stdin: new PassThrough(),
      signal: ac.signal,
      onServe: (h) => (h2 = h),
      isBackgroundJob: () => ++pipedChecked > 0,
    });
    const done2 = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual', '--quiet'], piped.io);
    await waitFor(() => h2 !== undefined, 5000, 'serve listening');
    expect(pipedChecked).toBe(0);
    ac.abort();
    await expect(done2).resolves.toBe(0);
  });

  it('isBackgroundJob: false for a process without a controlling terminal, and for an unknown pid (never throws)', async () => {
    // detached → a new session: no controlling terminal, so no foreground job to compare with (tpgid 0 / -1).
    const child = spawn('sleep', ['5'], { detached: true, stdio: 'ignore' });
    cleanups.push(() => child.kill('SIGKILL'));
    await new Promise<void>((resolve) => child.once('spawn', () => resolve()));
    expect(isBackgroundJob(child.pid as number)).toBe(false);
    expect(isBackgroundJob(2 ** 31 - 2)).toBe(false); // no such pid: ps fails
  });

  it('port in use exits 1', async () => {
    let handle: ServeHandle | undefined;
    const ac = new AbortController();
    const a = io({ signal: ac.signal, onServe: (h) => (handle = h) });
    const first = main(['serve', fixture('basic.yaml'), '--tcp', '0', '--no-stdin'], a.io);
    await waitFor(() => handle !== undefined, 5000, 'serve listening');
    const b = io();
    const port = String((handle as ServeHandle).ports.tcp);
    await expect(main(['serve', fixture('basic.yaml'), '--tcp', port, '--no-stdin'], b.io)).resolves.toBe(1);
    expect(b.err()).toMatch(/EADDRINUSE/);
    ac.abort();
    await expect(first).resolves.toBe(0);
  });
});

describe('serve (child process)', () => {
  function spawnServe(...args: string[]): {
    child: ChildProcessWithoutNullStreams;
    stdout: () => string;
    stderr: () => string;
    exit: Promise<number | null>;
  } {
    const child = spawn(TSX, ['src/cli.ts', 'serve', ...args], { cwd: ROOT });
    cleanups.push(() => {
      if (child.exitCode === null) child.kill('SIGKILL');
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr += d.toString();
    });
    const exit = new Promise<number | null>((resolve) => child.on('exit', (code) => resolve(code)));
    return { child, stdout: () => stdout, stderr: () => stderr, exit };
  }

  it('real process: prints listening, serves a TCP client, `quit` on stdin exits 0', async () => {
    const p = spawnServe(fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual');
    await waitFor(() => /listening tcp:\/\/127\.0\.0\.1:\d+/.test(p.stdout()), 15_000, 'listening line');
    const port = Number(/listening tcp:\/\/127\.0\.0\.1:(\d+)/.exec(p.stdout())?.[1]);
    const tcp = await tcpClient(port);
    cleanups.push(() => tcp.close());
    await tcp.send(u8(0x16, 0x03));
    await waitFor(() => tcp.frames().length === 1, 5000);
    p.child.stdin.write('nodes\nquit\n');
    expect(await p.exit).toBe(0);
    expect(p.stdout()).toContain('hill  repeater  "Hilltop"');
    expect(p.stdout()).toContain('bye');
    expect(p.stdout()).toMatch(/closed\n$/);
  }, 30_000);

  it('real process: SIGINT closes and exits 0', async () => {
    const p = spawnServe(fixture('basic.yaml'), '--ws', '0');
    await waitFor(() => /listening ws:\/\/127\.0\.0\.1:\d+\//.test(p.stdout()), 15_000, 'listening line');
    p.child.kill('SIGINT');
    expect(await p.exit).toBe(0);
    expect(p.stdout()).toMatch(/closed\n$/);
  }, 30_000);

  it('real process: stdin already at EOF (</dev/null, CI, docker without -i) keeps serving; SIGTERM exits 0', async () => {
    const p = spawnServe(fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual', '--quiet');
    p.child.stdin.end(); // like `< /dev/null`
    await waitFor(() => p.stdout().includes('stdin closed; still serving'), 15_000, 'stdin end');
    const port = Number(/listening tcp:\/\/127\.0\.0\.1:(\d+)/.exec(p.stdout())?.[1]);
    const tcp = await tcpClient(port);
    cleanups.push(() => tcp.close());
    await tcp.send(u8(0x16, 0x03));
    await waitFor(() => tcp.frames().length === 1, 5000);
    expect(p.child.exitCode).toBeNull();
    p.child.kill('SIGTERM');
    expect(await p.exit).toBe(0);
    expect(p.stdout()).toMatch(/closed\n$/);
  }, 30_000);

  it('real process: the stdout reader going away (`serve … | head`) stops the log, not the server (no EPIPE crash)', async () => {
    const p = spawnServe(fixture('basic.yaml'), '--tcp', '0', '--clock', 'virtual');
    await waitFor(() => /listening tcp:\/\/127\.0\.0\.1:\d+/.test(p.stdout()), 15_000, 'listening line');
    const port = Number(/listening tcp:\/\/127\.0\.0\.1:(\d+)/.exec(p.stdout())?.[1]);
    p.child.stdout.destroy(); // like `head` exiting
    for (let i = 0; i < 20; i++) p.child.stdin.write('nodes\nstatus\n'); // log lines into the closed pipe → EPIPE
    const tcp = await tcpClient(port);
    cleanups.push(() => tcp.close());
    for (let i = 1; i <= 3; i++) {
      await tcp.send(u8(0x16, 0x03)); // each one logs a frame-log line too
      await waitFor(() => tcp.frames().length === i, 5000);
    }
    expect(p.child.exitCode).toBeNull();
    p.child.stdin.write('quit\n');
    expect(await p.exit).toBe(0);
    expect(p.stderr()).not.toMatch(/EPIPE|Unhandled 'error'/);
  }, 30_000);

  it('real process: invalid scenario exits 1, bad args exit 2', () => {
    const bad = run('serve', fixture('invalid.yaml'), '--tcp', '0');
    expect(bad.code).toBe(1);
    expect(bad.stderr).toContain('invalid scenario');
    expect(run('serve', fixture('basic.yaml')).code).toBe(2);
  }, 30_000);
});

/**
 * `serve`: run a scenario and expose the radio to real clients over TCP / WebSocket (DESIGN §9, §12a;
 * docs/M3-CONTRACTS.md §7.2). Used by `meshcore-mock-radio serve`, the Vitest `createGlobalSetup` and the
 * Playwright fixture.
 *
 * Not firmware behaviour (a test harness around the radio), so nothing here is cited. Time: the real clock by
 * default (DESIGN §9 — the file's `clock` is ignored); with `clock: 'virtual'` time only moves when a `wait` step
 * or command advances it. Every timer goes through the world clock / timers (docs/IMPLEMENTATION.md).
 */
import { createInterface, type Interface } from 'node:readline';
import { parseDuration } from '../clock/duration.js';
import { RealClock } from '../clock/real.js';
import type { Clock, Duration, TimerHandle } from '../clock/types.js';
import type { MockRadio } from '../radio/radio.js';
import { createWorldFromScenario, loadScenario, ScenarioValidationError, validateScenario } from '../scenario/loader.js';
import { LOOP_NEEDS_TIME, loopPassesTime, runScenario } from '../scenario/runner.js';
import type { RunnableStep, ScenarioFile, ScenarioResult, ScenarioRun, StepEvent } from '../scenario/types.js';
import { describeValue, formatFrameLogEntry } from '../testing/frameLog.js';
import type { ListenHandle, TcpListenOptions, WsFraming, WsListenOptions } from '../transports/types.js';
import { toHex } from '../util/bytes.js';
import type { BaseNode } from '../world/node.js';
import { CompanionNode } from '../world/nodes/companion.js';
import { RepeaterNode } from '../world/nodes/repeater.js';
import type { OnAirEntry, WarningEvent } from '../world/types.js';
import type { World } from '../world/world.js';
import { parseServeCommand, SERVE_HELP, type ServeCommand } from './commands.js';

export { parseServeCommand, SERVE_HELP, type ServeCommand, tokenize } from './commands.js';

/** Where `serve` writes its log lines (frame log, on-air log, warnings, command output). */
export type ServeOutput = (line: string) => void;

export interface ServeLogOptions {
  /** Decoded companion frames in/out. Default true. */
  frames?: boolean;
  /** One line per on-air transmission. Default false. */
  onAir?: boolean;
  /** World warnings. Default true. */
  warnings?: boolean;
  /** Scenario step markers (and `log` steps). Default true. */
  steps?: boolean;
  /** Client connect / disconnect lines. Default true. */
  connections?: boolean;
}

export interface ServeOptions {
  /** Path to a `.yaml` / `.yml` / `.json` scenario, or a parsed file. */
  scenario: string | ScenarioFile;
  /** TCP listener (port, or options). At least one of `tcp` / `ws` is required. */
  tcp?: number | TcpListenOptions;
  ws?: number | WsListenOptions;
  /** Default `'real'` (DESIGN §9). `'virtual'`: steps advance the clock instantly; `wait` stdin commands advance. */
  clock?: 'real' | 'virtual';
  /**
   * Restart the steps when they finish (`RunOptions.loop`). Default false. Needs the real clock and at least one
   * `wait` step > 0 (checked up front: `TypeError` / `ScenarioValidationError`), so every iteration takes real time.
   */
  loop?: boolean;
  /** Pause before the first step (real clock), e.g. to let a client connect. Default 0. */
  startDelay?: Duration;
  /** Overrides for the file. */
  seed?: number;
  profile?: string;
  strict?: boolean;
  /** Log sink. Default: nothing (the CLI passes stdout). */
  out?: ServeOutput;
  log?: ServeLogOptions;
  /**
   * Read commands from this stream (the CLI passes `process.stdin`). Default: none. Lines run one at a time, in
   * order (a script's `wait` holds the lines after it). On a TTY, `quit` / `exit` and Ctrl-D typed while a `wait`
   * runs close serve at once; on a piped / redirected stdin they wait their turn like every other line.
   */
  stdin?: NodeJS.ReadableStream;
  /**
   * Whether the end of `stdin` closes serve. Default: only when `stdin` is a TTY (Ctrl-D). A piped / redirected /
   * already-ended stdin (CI, `docker run` without `-i`, systemd, `serve … &` in a non-interactive script) just stops
   * command input and serve keeps running until `quit`, `close()` or a signal. A stdin read error never closes serve.
   */
  closeOnStdinEnd?: boolean;
  /**
   * Keep at most this many entries in each of `radio.frameLog`, `world.onAir`, `world.delivered`, `world.warnings` and
   * every companion's `messages` / `channelMessages` (the oldest are dropped) so a long-running server has bounded memory. Default
   * 10000; `Infinity` keeps everything.
   */
  retain?: number;
}

/** Default `ServeOptions.retain`. */
export const DEFAULT_SERVE_RETAIN = 10_000;

export interface ServeHandle {
  readonly world: World;
  readonly radio: MockRadio;
  /** Every node by id. */
  readonly nodes: Readonly<Record<string, BaseNode>>;
  /** Bound ports (ephemeral 0 resolved). */
  readonly ports: { readonly tcp?: number; readonly ws?: number };
  /** `tcp://host:port`, `ws://host:port/…`. */
  readonly urls: { readonly tcp?: string; readonly ws?: string };
  /** The listeners (fault controls, connections). */
  readonly listeners: ListenHandle;
  /** The scenario run (its `done` settles when the steps finish or `close()` stops it). */
  readonly run: ScenarioRun;
  /** Resolves once `close()` finished — whoever called it (`quit`, TTY stdin end, the CLI's SIGINT handler). */
  readonly closed: Promise<void>;
  /**
   * Errors thrown by world timer callbacks on the real clock (deliveries, repeater replies, reboots — e.g. a
   * `StrictModeError` in strict mode). Each is also logged as `error: …`; serve keeps running. (On the virtual
   * clock they surface from the `wait` that advanced time: the run's `scenario error`, or the command's reply.)
   */
  readonly errors: readonly unknown[];
  /** Execute one stdin-grammar line; resolves with the output text (also written to `out`). Errors resolve as `error: …`. */
  exec(line: string): Promise<string>;
  /** Stop the run, close listeners and the world. Idempotent. */
  close(): Promise<void>;
}

class CommandError extends Error {}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function hostOf(host: string): string {
  return host.includes(':') ? `[${host}]` : host;
}

function normaliseTcp(v: number | TcpListenOptions | undefined): TcpListenOptions | undefined {
  return typeof v === 'number' ? { port: v } : v;
}

function normaliseWs(v: number | WsListenOptions | undefined): WsListenOptions | undefined {
  return typeof v === 'number' ? { port: v } : v;
}

/**
 * One on-air line: `air #12 @1767225600300 hill FLOOD TXT_MSG hops=1 [a1] len=48 hash=…`. A direct packet that
 * already crossed relays also shows `relays=N` after `hops` (its path shrinks per relay: `hops=0 relays=2`).
 */
export function formatOnAirEntry(e: OnAirEntry): string {
  const path = e.path.length > 0 ? ` [${e.path.join(',')}]` : '';
  const relays = e.relays > 0 && !e.routeType.endsWith('FLOOD') ? ` relays=${e.relays}` : '';
  return `air #${e.seq} @${e.at} ${e.from} ${e.routeType} ${e.payloadType} hops=${e.hops}${relays}${path} len=${e.raw.length} hash=${e.hash}`;
}

function formatWarning(w: WarningEvent): string {
  return `warning [${w.source}] ${w.message}`;
}

function formatStep(step: RunnableStep): string {
  if ('do' in step) return 'do <fn>';
  const [kind] = Object.keys(step);
  const value = (step as Record<string, unknown>)[kind as string];
  return `${kind} ${describeValue(value)}`;
}

/**
 * The real clock for serve: a `RealClock` whose callbacks cannot throw into Node's event loop. Nothing awaits a
 * real-clock timer (unlike `VirtualClock.advance`, which rethrows), so an error there would otherwise be an
 * uncaughtException that kills the CLI / globalSetup / Playwright worker. Long delays: `RealClock` chains them.
 */
class GuardedRealClock implements Clock {
  readonly kind = 'real' as const;
  private readonly inner = new RealClock();

  constructor(private readonly onError: (err: unknown) => void) {}

  now(): number {
    return this.inner.now();
  }

  setTimeout(fn: () => void, delay: Duration): TimerHandle {
    return this.inner.setTimeout(() => {
      try {
        const r = (fn as () => unknown)();
        if (r !== null && typeof r === 'object' && typeof (r as PromiseLike<unknown>).then === 'function') {
          (r as PromiseLike<unknown>).then(undefined, (err: unknown) => this.onError(err));
        }
      } catch (err) {
        this.onError(err);
      }
    }, delay);
  }

  sleep(delay: Duration): Promise<void> {
    return new Promise<void>((resolve) => {
      this.setTimeout(resolve, delay);
    });
  }

  advance(by: Duration): Promise<void> {
    return this.inner.advance(by);
  }

  dispose(): void {
    this.inner.dispose();
  }
}

/** Validate the CLI-independent options early, with messages that name the option. */
function checkOptions(opts: ServeOptions): void {
  if (opts.tcp === undefined && opts.ws === undefined) {
    throw new TypeError('serve: at least one listener is required (tcp and / or ws)');
  }
  const clock = opts.clock ?? 'real';
  if (clock !== 'real' && clock !== 'virtual') {
    throw new TypeError(`serve: clock must be 'real' or 'virtual', got '${String(clock)}'`);
  }
  if (opts.startDelay !== undefined && parseDuration(opts.startDelay) < 0) {
    throw new RangeError('serve: startDelay must be >= 0');
  }
  // Virtual time would race ahead with no real pause: 100% CPU and unbounded memory.
  if (opts.loop === true && clock !== 'real') throw new TypeError("serve: loop needs the real clock (clock: 'real')");
  const retain = opts.retain;
  if (retain !== undefined && !(retain === Number.POSITIVE_INFINITY || (Number.isInteger(retain) && retain >= 1))) {
    throw new RangeError(`serve: retain must be an integer >= 1 or Infinity (got ${String(retain)})`);
  }
}

/**
 * Load the scenario (`loadScenario` / validation errors reject), `createWorldFromScenario` with the clock choice,
 * `radio.listen({ tcp, ws })`, wire logging to `out`, start `runScenario(..., { loop, drive })`, and read `stdin`
 * lines through `exec`. Resolves once listening.
 *
 * Rejects (nothing left running) with: a `TypeError` for bad options, `ScenarioValidationError` for an invalid file,
 * the file-system error for an unreadable path, the bind error (`EADDRINUSE`, …) for a listener.
 */
export async function serve(opts: ServeOptions): Promise<ServeHandle> {
  checkOptions(opts);
  const clockKind = opts.clock ?? 'real';
  const out: ServeOutput = opts.out ?? (() => {});
  const log = {
    frames: opts.log?.frames ?? true,
    onAir: opts.log?.onAir ?? false,
    warnings: opts.log?.warnings ?? true,
    steps: opts.log?.steps ?? true,
    connections: opts.log?.connections ?? true,
  };

  let file: ScenarioFile;
  if (typeof opts.scenario === 'string') {
    file = await loadScenario(opts.scenario);
  } else {
    const issues = validateScenario(opts.scenario);
    if (issues.length > 0) throw new ScenarioValidationError(issues);
    file = opts.scenario;
  }

  // Before anything listens: a loop whose steps never pass time would spin (DESIGN §9 loop; runner LOOP_NEEDS_TIME).
  if (opts.loop === true && !loopPassesTime(file.steps ?? [])) {
    throw new ScenarioValidationError(
      [{ path: '/steps', message: `loop: ${LOOP_NEEDS_TIME} — add a \`wait\` step with a duration > 0` }],
      typeof opts.scenario === 'string' ? opts.scenario : undefined,
    );
  }

  const errors: unknown[] = [];
  let reportError: (err: unknown) => void = (err) => {
    errors.push(err);
  };
  // The world does not own a clock passed in: serve disposes it after `world.stop()`.
  const realClock = clockKind === 'real' ? new GuardedRealClock((err) => reportError(err)) : undefined;
  const sw = createWorldFromScenario(file, {
    clock: realClock ?? clockKind,
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    ...(opts.profile !== undefined ? { profile: opts.profile } : {}),
    ...(opts.strict !== undefined ? { strict: opts.strict } : {}),
  });
  const { world, radio, nodes } = sw;

  // ---- logging --------------------------------------------------------------------------------
  const write = (text: string) => {
    for (const line of text.split('\n')) out(line);
  };
  const safeOut = (line: string) => {
    try {
      out(line);
    } catch {
      // A broken sink must not break the radio.
    }
  };
  if (log.frames) radio.on('frame', (e) => safeOut(formatFrameLogEntry(e)));
  if (log.onAir) world.on('transmit', (e) => safeOut(formatOnAirEntry(e)));
  if (log.warnings) world.on('warning', (w) => safeOut(formatWarning(w)));
  if (log.connections) {
    radio.on('connect', (c) => safeOut(`client connected ${c.id}`));
    radio.on('disconnect', (c, reason) => safeOut(`client disconnected ${c.id}${reason ? ` (${reason})` : ''}`));
  }

  // ---- retention ----------------------------------------------------------------------------------
  // Trim in batches (an eighth of `retain`, at least 64) so a busy server does not splice on every entry.
  const retain = opts.retain ?? DEFAULT_SERVE_RETAIN;
  const slack = Number.isFinite(retain) ? Math.max(64, Math.floor(retain / 8)) : 0;
  const over = (n: number) => n > retain + slack;
  radio.frameLog.on('frame', () => {
    if (over(radio.frameLog.entries.length)) radio.frameLog.trim(retain);
  });
  world.on('transmit', () => {
    if (over(world.onAir.length)) world.onAir.splice(0, world.onAir.length - retain);
  });
  world.on('deliver', () => {
    if (over(world.delivered.length)) world.delivered.splice(0, world.delivered.length - retain);
  });
  world.on('warning', () => {
    if (over(world.warnings.length)) world.warnings.splice(0, world.warnings.length - retain);
  });
  // Companion inboxes keep the newest `retain` too, nodes added later included. Trimmed from the node's events
  // (not `inboxLimit`): the world's 'node' event fires inside BaseNode's constructor, before CompanionNode's fields.
  const boundInbox = (n: BaseNode) => {
    if (!(n instanceof CompanionNode)) return;
    n.on('message', () => {
      if (over(n.messages.length)) n.messages.splice(0, n.messages.length - retain);
    });
    n.on('channelMessage', () => {
      if (over(n.channelMessages.length)) n.channelMessages.splice(0, n.channelMessages.length - retain);
    });
  };
  for (const n of world.nodes) boundInbox(n);
  world.on('node', boundInbox);

  reportError = (err) => {
    errors.push(err);
    if (errors.length > retain) errors.splice(0, errors.length - retain);
    safeOut(`error: ${err instanceof Error ? `${err.name}: ${err.message}` : String(err)}`);
  };

  // ---- listeners --------------------------------------------------------------------------------
  const tcpOpts = normaliseTcp(opts.tcp);
  const wsOpts = normaliseWs(opts.ws);
  let listeners: ListenHandle;
  try {
    listeners = await radio.listen({ tcp: tcpOpts, ws: wsOpts });
  } catch (err) {
    await world.stop().catch(() => {});
    realClock?.dispose();
    throw err;
  }
  const ports: { tcp?: number; ws?: number } = {};
  const urls: { tcp?: string; ws?: string } = {};
  if (listeners.tcp) {
    ports.tcp = listeners.tcp.port;
    urls.tcp = `tcp://${hostOf(listeners.tcp.host)}:${listeners.tcp.port}`;
  }
  if (listeners.ws) {
    ports.ws = listeners.ws.port;
    urls.ws = listeners.ws.url;
  }

  // ---- closing ------------------------------------------------------------------------------------
  let closing: Promise<void> | undefined;
  let resolveClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    resolveClosed = resolve;
  });
  let rl: Interface | undefined;
  let run: ScenarioRun;

  let resolveCloseStarted: () => void = () => {};
  const closeStarted = new Promise<void>((resolve) => {
    resolveCloseStarted = resolve;
  });

  /**
   * `p`, or undefined as soon as serve starts closing (so waits never outlive it, and an interrupted `wait` reports
   * before the CLI prints `closed`).
   */
  const untilClosed = <T>(p: Promise<T>): Promise<T | undefined> => Promise.race([p, closeStarted.then(() => undefined)]);

  // ---- scenario run -----------------------------------------------------------------------------
  // A loop only runs on the real clock with a `wait` > 0 (checked above): every iteration sleeps on a real timer,
  // so socket I/O, stdin and signals keep being served between iterations.
  const steps: RunnableStep[] = [...sw.steps];
  const loop = opts.loop === true;
  const drive = clockKind === 'virtual' ? 'advance' : 'sleep';
  const onStep = (e: StepEvent) => {
    if (!log.steps) return;
    if ('log' in e.step) safeOut(`log: ${e.step.log}`);
    else
      safeOut(
        `step ${e.index + 1}/${sw.steps.length}${loop ? ` (iteration ${e.iteration + 1})` : ''} ${formatStep(e.step)}`,
      );
  };
  const startDelayMs = opts.startDelay !== undefined ? parseDuration(opts.startDelay) : 0;
  run = startRun(world, steps, { loop, drive, defaultTarget: radio.id, onStep }, startDelayMs, untilClosed, clockKind);
  run.done.then(
    (r) => {
      if (log.steps && !closing) safeOut(`scenario done: ${r.steps} steps, ${r.iterations} iteration(s)`);
    },
    (err) => {
      if (!closing) safeOut(`scenario error: ${errorMessage(err)}`);
    },
  );

  // ---- commands ---------------------------------------------------------------------------------
  const node = (id: string): BaseNode => {
    const n = world.node(id);
    if (!n) throw new CommandError(`unknown node '${id}' (known: ${Object.keys(nodes).join(', ')})`);
    return n;
  };
  const companion = (id: string, cmd: string): CompanionNode => {
    const n = node(id);
    if (!(n instanceof CompanionNode)) throw new CommandError(`${cmd}: '${id}' is a ${n.kind}, not a companion`);
    return n;
  };
  const repeater = (id: string, cmd: string): RepeaterNode => {
    const n = node(id);
    if (!(n instanceof RepeaterNode)) throw new CommandError(`${cmd}: '${id}' is a ${n.kind}, not a repeater`);
    return n;
  };

  const status = (): string => {
    const lines: string[] = [];
    const conns = radio.connections;
    if (listeners.tcp) {
      const n = conns.filter((c) => c.kind === 'tcp').length;
      lines.push(`tcp: ${urls.tcp} (${n} client${n === 1 ? '' : 's'})`);
    }
    if (listeners.ws) {
      const n = conns.filter((c) => c.kind === 'ws').length;
      lines.push(`ws: ${urls.ws} framing=${listeners.ws.framing as WsFraming} (${n} client${n === 1 ? '' : 's'})`);
    }
    lines.push(`clients: ${conns.length === 0 ? '-' : conns.map((c) => c.id).join(', ')}`);
    lines.push(
      `scenario: ${file.name ?? '(unnamed)'} step ${Math.min(run.index + 1, sw.steps.length)}/${sw.steps.length}` +
        `${loop ? ' loop' : ''} ${run.running ? 'running' : 'finished'}`,
    );
    lines.push(`clock: ${world.clock.kind} ${new Date(world.clock.now()).toISOString()}`);
    lines.push(
      `frames: ${radio.frameLog.entries.length}  on-air: ${world.onAir.length}  delivered: ${world.delivered.length}  warnings: ${world.warnings.length}`,
    );
    return lines.join('\n');
  };

  const execCommand = async (c: ServeCommand): Promise<string> => {
    switch (c.cmd) {
      case 'dm': {
        const from = companion(c.from, 'dm');
        const to = node(c.to ?? radio.id);
        const sent = from.dm(to, c.text);
        return `ok: dm ${from.id} -> ${to.id} ${JSON.stringify(c.text)} (expected ack ${toHex(u32(sent.expectedAck))})`;
      }
      case 'post': {
        const from = companion(c.from, 'post');
        const entry = from.channelPost(c.channel, c.text);
        return entry
          ? `ok: post ${from.id} -> ${c.channel} ${JSON.stringify(c.text)}`
          : `ok: post ${from.id} -> ${c.channel} not transmitted (node offline or post failed)`;
      }
      case 'advert': {
        const n = node(c.node);
        const entry = n.advert({ flood: c.flood });
        return `ok: advert ${n.id} (${c.flood ? 'flood' : 'zero-hop'})${entry ? '' : ' not transmitted (node offline)'}`;
      }
      case 'offline': {
        const n = node(c.node);
        n.offline();
        if (c.for !== undefined) {
          world.timers.setTimeout(() => {
            n.online();
          }, c.for);
          return `ok: ${n.id} offline for ${c.for}`;
        }
        return `ok: ${n.id} offline`;
      }
      case 'online':
        return `ok: ${node(c.node).online().id} online`;
      case 'reboot': {
        const r = repeater(c.node, 'reboot');
        r.reboot();
        return `ok: ${r.id} rebooting`;
      }
      case 'link': {
        const a = node(c.a);
        const b = node(c.b);
        const snr = c.snr ?? 10;
        const rssi = c.rssi ?? -70;
        world.link(a, b, { snr, rssi });
        return `ok: link ${a.id} <-> ${b.id} snr ${snr} rssi ${rssi}`;
      }
      case 'unlink': {
        const a = node(c.a);
        const b = node(c.b);
        if (!world.unlink(a, b)) throw new CommandError(`unlink: no link between '${a.id}' and '${b.id}'`);
        return `ok: unlink ${a.id} <-> ${b.id}`;
      }
      case 'cli': {
        const r = repeater(c.node, 'cli');
        r.onCli(c.key, c.delay === undefined ? c.reply : { reply: c.reply, delay: c.delay });
        const what = c.reply === null ? 'no reply' : JSON.stringify(c.reply);
        return `ok: ${r.id} cli ${JSON.stringify(c.key)} -> ${what}${c.delay === undefined ? '' : ` after ${c.delay}`}`;
      }
      case 'wait': {
        waits++;
        try {
          if (clockKind === 'virtual') await untilClosed(world.advance(c.duration));
          else await untilClosed(world.timers.sleep(c.duration));
        } finally {
          waits--;
        }
        return closing ? `ok: wait ${c.duration} cut short (serve closing)` : `ok: waited ${c.duration}`;
      }
      case 'nodes':
        return world.nodes
          .map(
            (n) =>
              `${n.id}  ${n.kind}  ${JSON.stringify(n.name)}  ${n.isOnline ? 'online' : 'offline'}  ${toHex(n.publicKey.subarray(0, 4))}`,
          )
          .join('\n');
      case 'frames': {
        const entries = radio.frameLog.entries.slice(-c.count);
        return entries.length === 0 ? '(no frames)' : entries.map((e) => formatFrameLogEntry(e)).join('\n');
      }
      case 'status':
        return status();
      case 'help':
        return SERVE_HELP;
      case 'quit':
        void close();
        return 'bye';
    }
  };

  /** `wait` commands in progress (an interactive `quit` / Ctrl-D does not queue behind them). */
  let waits = 0;

  const exec = async (line: string): Promise<string> => {
    const parsed = parseServeCommand(line);
    if (parsed === undefined) return '';
    let text: string;
    if ('error' in parsed) {
      text = `error: ${parsed.error}`;
    } else if (closing && parsed.cmd !== 'quit') {
      text = 'error: serve is closed';
    } else {
      try {
        text = await execCommand(parsed);
      } catch (err) {
        text = `error: ${errorMessage(err)}`;
      }
    }
    try {
      write(text);
    } catch {
      // ignore a broken sink
    }
    return text;
  };

  const close = (): Promise<void> => {
    closing ??= (async () => {
      resolveCloseStarted();
      try {
        run.stop();
        rl?.close();
        await listeners.close().catch(() => {});
        await world.stop().catch(() => {});
        realClock?.dispose();
      } finally {
        resolveClosed();
      }
    })();
    return closing;
  };

  // ---- stdin ------------------------------------------------------------------------------------
  if (opts.stdin) {
    const input = opts.stdin;
    const interactive = (input as { isTTY?: boolean }).isTTY === true;
    const closeOnEnd = opts.closeOnStdinEnd ?? interactive;
    let failed = false;
    const reader = createInterface({ input, crlfDelay: Number.POSITIVE_INFINITY, terminal: false });
    rl = reader;
    let chain: Promise<unknown> = Promise.resolve();
    reader.on('line', (line) => {
      chain = chain.then(() => exec(line));
      // Someone typing `quit` at a terminal means now, not after a `wait 10m` still running ahead of it (SERVE_HELP
      // "close and exit"): close at once; the wait resolves through untilClosed and the queued `quit` prints `bye`.
      // Without a running wait (or from a piped script) lines simply keep their order.
      const parsed = interactive && waits > 0 ? parseServeCommand(line) : undefined;
      if (parsed !== undefined && 'cmd' in parsed && parsed.cmd === 'quit') void close();
    });
    // readline re-emits input errors (EIO when the terminal goes away, …) on the interface: without a listener
    // they would be an uncaughtException. Stop reading commands; keep serving.
    reader.on('error', (err) => {
      if (failed) return;
      failed = true;
      if (!closing) safeOut(`stdin error: ${errorMessage(err)}; no longer reading commands`);
      reader.close();
    });
    reader.on('close', () => {
      if (closing || failed) return;
      // Ctrl-D on a terminal closes at once behind a running wait (like `quit` above); otherwise after the queued lines.
      if (closeOnEnd && interactive && waits > 0) void close();
      else if (closeOnEnd) void chain.then(() => close());
      // readline emits 'close' at EOF before the queued lines ran: report only once they did and none was `quit`.
      else
        void chain.then(() => {
          if (!closing && !failed) {
            safeOut("stdin closed; still serving ('quit' was not given — stop with SIGINT / SIGTERM)");
          }
        });
    });
  }

  return {
    world,
    radio,
    nodes,
    ports,
    urls,
    listeners,
    get run() {
      return run;
    },
    closed,
    errors,
    exec,
    close,
  };
}

function u32(n: number): Uint8Array {
  return Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);
}

/**
 * `runScenario`, optionally after `startDelay` (waited on the world clock: sleep on the real clock, advance on
 * the virtual one). The wrapper is a `ScenarioRun` from the start so `ServeHandle.run` exists immediately.
 */
function startRun(
  world: World,
  steps: readonly RunnableStep[],
  runOpts: Parameters<typeof runScenario>[2],
  startDelayMs: number,
  untilClosed: <T>(p: Promise<T>) => Promise<T | undefined>,
  clockKind: 'real' | 'virtual',
): ScenarioRun {
  if (startDelayMs <= 0) return runScenario(world, steps, runOpts);
  let inner: ScenarioRun | undefined;
  let stopped = false;
  const startedAt = world.clock.now();
  const done = (async (): Promise<ScenarioResult> => {
    const wait = clockKind === 'virtual' ? world.advance(startDelayMs) : world.timers.sleep(startDelayMs);
    await untilClosed(wait);
    if (stopped) {
      const now = world.clock.now();
      return { steps: 0, iterations: 0, startedAt, endedAt: now, stopped: true };
    }
    inner = runScenario(world, steps, runOpts);
    return inner.done;
  })();
  return {
    done,
    stop() {
      stopped = true;
      inner?.stop();
    },
    get running() {
      return inner ? inner.running : !stopped;
    },
    get index() {
      return inner?.index ?? 0;
    },
  };
}

// ---------------------------------------------------------------------------------------------
// CLI arguments
// ---------------------------------------------------------------------------------------------

/** Parsed `meshcore-mock-radio serve` flags (src/cli.ts). */
export interface ServeCliArgs {
  scenario: string;
  tcp?: number;
  ws?: number;
  host?: string;
  clock: 'real' | 'virtual';
  loop: boolean;
  wsFraming: 'frame' | 'serial';
  seed?: number;
  profile?: string;
  quiet: boolean;
  onAir: boolean;
  stdin: boolean;
}

export const SERVE_USAGE = `Usage: meshcore-mock-radio serve <scenario.yaml> [options]

Options:
  --tcp <port>                 Listen for companion serial-framed TCP clients (0 = any free port)
  --ws <port>                  Listen for WebSocket clients (0 = any free port)
  --host <host>                Bind address (default 127.0.0.1)
  --clock <real|virtual>       Clock driving the scenario (default: real)
  --loop                       Restart the scenario steps when they finish
  --ws-framing <frame|serial>  One binary message per frame (default) or serial framing inside WS
  --seed <n>                   Override the scenario seed
  --profile <name>             Override the firmware profile (fw-1.19, fw-1.18, fw-1.17)
  --quiet                      Do not print the frame log or scenario steps
  --on-air                     Also print one line per on-air transmission
  --no-stdin                   Do not read commands from stdin
At least one of --tcp / --ws is required. --loop needs the real clock and a wait step > 0.
Stdin: type 'help' for the command list. Ctrl-D or 'quit' on a terminal closes serve, at once even behind a
running 'wait'. When stdin is piped, redirected or already at EOF (CI, docker without -i), lines run in order
and its end only stops command input: serve keeps running until 'quit', SIGINT or SIGTERM. A second SIGINT /
SIGTERM exits at once. A background job ('serve … &' from an interactive shell) does not read the terminal
(job control would stop it); --no-stdin or </dev/null make that explicit.`;

const VALUE_FLAGS = new Set(['--tcp', '--ws', '--host', '--clock', '--ws-framing', '--seed', '--profile']);
const BOOL_FLAGS = new Set(['--loop', '--quiet', '--on-air', '--no-stdin']);

function port(flag: string, v: string): number {
  if (!/^\d+$/.test(v)) throw new TypeError(`${flag}: expected a port number 0-65535, got '${v}'`);
  const n = Number(v);
  if (n > 65535) throw new TypeError(`${flag}: expected a port number 0-65535, got '${v}'`);
  return n;
}

/**
 * Parse `serve` arguments (after the `serve` word): `<scenario> [--tcp <port>] [--ws <port>] [--host <h>]
 * [--clock real|virtual] [--loop] [--ws-framing frame|serial] [--seed <n>] [--profile <p>] [--quiet] [--on-air]
 * [--no-stdin]`. `--flag=value` works too. Throws a `TypeError` with a usage message on bad input (exit code 2).
 */
export function parseServeArgs(argv: readonly string[]): ServeCliArgs {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] as string;
    if (arg === '--') {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const eq = arg.indexOf('=');
      const name = eq >= 0 ? arg.slice(0, eq) : arg;
      if (VALUE_FLAGS.has(name)) {
        let v: string | undefined;
        if (eq >= 0) v = arg.slice(eq + 1);
        else {
          v = argv[i + 1];
          i++;
        }
        if (v === undefined || (eq < 0 && v.startsWith('--'))) throw new TypeError(`${name} needs a value`);
        if (values.has(name)) throw new TypeError(`${name} given more than once`);
        values.set(name, v);
      } else if (BOOL_FLAGS.has(name)) {
        if (eq >= 0) throw new TypeError(`${name} takes no value`);
        flags.add(name);
      } else {
        throw new TypeError(`unknown option '${name}'`);
      }
      continue;
    }
    if (arg.startsWith('-') && arg !== '-') throw new TypeError(`unknown option '${arg}'`);
    positionals.push(arg);
  }
  if (positionals.length === 0) throw new TypeError('missing <scenario> file');
  if (positionals.length > 1) throw new TypeError(`unexpected argument '${positionals[1]}'`);

  const clock = values.get('--clock') ?? 'real';
  if (clock !== 'real' && clock !== 'virtual') throw new TypeError(`--clock: expected real or virtual, got '${clock}'`);
  if (flags.has('--loop') && clock !== 'real') throw new TypeError('--loop needs the real clock (not --clock virtual)');
  const wsFraming = values.get('--ws-framing') ?? 'frame';
  if (wsFraming !== 'frame' && wsFraming !== 'serial') {
    throw new TypeError(`--ws-framing: expected frame or serial, got '${wsFraming}'`);
  }
  const args: ServeCliArgs = {
    scenario: positionals[0] as string,
    clock,
    loop: flags.has('--loop'),
    wsFraming,
    quiet: flags.has('--quiet'),
    onAir: flags.has('--on-air'),
    stdin: !flags.has('--no-stdin'),
  };
  const tcp = values.get('--tcp');
  if (tcp !== undefined) args.tcp = port('--tcp', tcp);
  const ws = values.get('--ws');
  if (ws !== undefined) args.ws = port('--ws', ws);
  if (args.tcp === undefined && args.ws === undefined)
    throw new TypeError('at least one of --tcp <port> / --ws <port> is required');
  const host = values.get('--host');
  if (host !== undefined) {
    if (host === '') throw new TypeError('--host: must not be empty');
    args.host = host;
  }
  const seed = values.get('--seed');
  if (seed !== undefined) {
    if (!/^-?\d+$/.test(seed) || !Number.isSafeInteger(Number(seed)))
      throw new TypeError(`--seed: expected an integer, got '${seed}'`);
    args.seed = Number(seed);
  }
  const profile = values.get('--profile');
  if (profile !== undefined) {
    if (profile === '') throw new TypeError('--profile: must not be empty');
    args.profile = profile;
  }
  return args;
}

/** Map parsed CLI flags onto `ServeOptions` (everything but `scenario` source, `out` and `stdin`). */
export function serveOptionsFromArgs(args: ServeCliArgs): Omit<ServeOptions, 'out' | 'stdin'> {
  const opts: Omit<ServeOptions, 'out' | 'stdin'> = {
    scenario: args.scenario,
    clock: args.clock,
    loop: args.loop,
    log: { frames: !args.quiet, steps: !args.quiet, onAir: args.onAir },
  };
  if (args.tcp !== undefined) opts.tcp = { port: args.tcp, ...(args.host !== undefined ? { host: args.host } : {}) };
  if (args.ws !== undefined) {
    opts.ws = { port: args.ws, framing: args.wsFraming, ...(args.host !== undefined ? { host: args.host } : {}) };
  }
  if (args.seed !== undefined) opts.seed = args.seed;
  if (args.profile !== undefined) opts.profile = args.profile;
  return opts;
}

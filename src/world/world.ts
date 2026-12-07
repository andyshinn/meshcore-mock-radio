/**
 * The simulated world: nodes, an undirected link graph, the on-air medium and the on-air log
 * (DESIGN §4.4, docs/M2-CONTRACTS.md §2).
 *
 * The World is a pure broadcast medium. It does not route: a transmission is delivered to every linked,
 * online neighbour after the link latency, and each node's own `Mesh` decides (exactly like firmware)
 * whether to process, dedup, or relay it. Flood relaying, path appending, dedup and direct next-hop
 * checks therefore happen per node in src/mesh, not here.
 *
 * SKELETON — owned by the world implementer.
 */
import { parseDuration } from '../clock/duration.js';
import type { Clock, Duration } from '../clock/types.js';
import { PAYLOAD_TYPE, payloadTypeName, routeTypeName } from '../constants/packet.js';
import type { TxMeta } from '../mesh/types.js';
import { PacketFormatError } from '../packet/errors.js';
import { calculatePacketHash, decodeHeader, encodePacket, type Packet, tryDecodePacket } from '../packet/packet.js';
import { splitPath } from '../packet/path.js';
import { MockRadio } from '../radio/radio.js';
import type { RadioOptions, RadioProfile } from '../radio/types.js';
import { playScenario } from '../scenario/runner.js';
import { DEFAULT_EXPECT_TIMEOUT_MS, ExpectationError } from '../testing/expect.js';
import { toHex } from '../util/bytes.js';
import { EventEmitter } from '../util/events.js';
import { createPrng, type Prng } from '../util/prng.js';
import type { BaseNode } from './node.js';
import { CompanionNode } from './nodes/companion.js';
import { RepeaterNode } from './nodes/repeater.js';
import { SensorNode } from './nodes/sensor.js';
import { ClockTimerScope } from './timers.js';
import type {
  AdvanceUntilOptions,
  CompanionOptions,
  DeliveryEvent,
  DropEvent,
  Link,
  LinkJitter,
  LinkOptions,
  NodeId,
  NodeRef,
  OnAirEntry,
  PlayOptions,
  RepeaterOptions,
  ScenarioInput,
  ScenarioResult,
  SensorOptions,
  TimerScope,
  WarningEvent,
  WorldEvents,
  WorldPort,
} from './types.js';

type LinkSettings = Readonly<Omit<LinkOptions, 'reverse'>>;

/** Internal link record. Replaced settings keep the record (and its PRNG stream); `unlink` retires it. */
interface LinkRecord extends Link {
  ab: LinkSettings;
  ba: LinkSettings;
  readonly key: string;
  readonly prng: Prng;
}

function linkKey(a: NodeId, b: NodeId): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function normJitter(j: LinkOptions['jitter']): LinkJitter {
  if (j === undefined) return {};
  if (typeof j === 'number') return { snr: j };
  return j;
}

function checkSettings(s: LinkSettings, where: string): void {
  if (!Number.isFinite(s.snr) || !Number.isFinite(s.rssi))
    throw new TypeError(`${where}: snr and rssi must be finite numbers`);
  if (s.drop !== undefined && !(s.drop >= 0 && s.drop <= 1)) throw new RangeError(`${where}: drop must be within 0..1`);
  if (s.latency !== undefined && parseDuration(s.latency) < 0) throw new RangeError(`${where}: latency must be >= 0`);
}

/** Best-effort structure for bytes that do not decode (they still go on air, like RF noise). */
function bestEffortPacket(raw: Uint8Array): Packet {
  const h = decodeHeader(raw[0] ?? 0);
  return { ...h, pathHashSize: 1, path: new Uint8Array(0), payload: raw.slice(1) };
}

/** Path hops as hex strings. TRACE paths are per-hop SNR bytes, one byte each (fw: Mesh.cpp:61). */
function pathStrings(packet: Packet): string[] {
  if (packet.payloadType === PAYLOAD_TYPE.TRACE) return [...packet.path].map((b) => toHex(Uint8Array.of(b)));
  try {
    return splitPath(packet.path, packet.pathHashSize).map(toHex);
  } catch {
    return [toHex(packet.path)];
  }
}

/** Default `step` of `world.advanceUntil` (ms). */
export const DEFAULT_ADVANCE_STEP_MS = 25;

function isThenable(v: unknown): v is PromiseLike<unknown> {
  return (
    (typeof v === 'object' || typeof v === 'function') &&
    v !== null &&
    typeof (v as PromiseLike<unknown>).then === 'function'
  );
}

/** Thrown by `world.warn` (and therefore by any warning site) when the world is `strict`. */
export class StrictModeError extends Error {
  override readonly name = 'StrictModeError';
  readonly warning: WarningEvent;

  constructor(warning: WarningEvent) {
    super(`[${warning.source}] ${warning.message}`);
    this.warning = warning;
  }
}

/** Fully resolved constructor input (createWorld does the resolving). */
export interface WorldInit {
  clock: Clock;
  /** Whether `stop()` may `clock.dispose()` (true only for clocks createWorld built itself). */
  ownsClock: boolean;
  seed: number;
  profile: RadioProfile;
  strict: boolean;
  hopLatencyMs: number;
}

/**
 * World.
 *
 * Delivery contract (`transmit`):
 * 1. Sender offline or world stopped → return undefined (nothing logged, no warning).
 * 2. Encode if given a Packet (`encodePacket`), decode if given bytes (bytes that do not decode are still
 *    transmitted; their entry has `payloadType 'UNKNOWN'` and a best-effort packet). Append an `OnAirEntry`
 *    to `onAir`, emit `'transmit'`.
 * 3. For each link of the sender, in link-creation order: compute this copy's snr/rssi (+ jitter) and
 *    latency (link latency ?? hopLatency, + jitter.ms) from the LINK's PRNG stream
 *    (`forkPrng('link:<a>|<b>')`, a/b in creation order), then `timers.setTimeout(deliver, latency)` — ALWAYS
 *    asynchronous, even at latency 0. The drop roll (`prng.float() < drop`) happens at transmit time.
 * 4. At delivery time: dropped → `'drop'` (link-drop); link removed meanwhile → `'drop'` (unlinked);
 *    receiver offline → `'drop'` (offline); else append to `delivered`, emit `'deliver'`, then
 *    `node.receiveRaw(raw, { snr, rssi, from, at, relays })` (`relays` = the entry's, from `meta.relays`: the relay count travels with the copy, so a
 *    receiver knows how many relays the copy it accepted crossed, also for direct packets whose path was consumed). Exceptions from receiveRaw propagate (the virtual clock rethrows them from `advance`).
 * The sender never hears itself.
 */
export class World extends EventEmitter<WorldEvents> implements WorldPort {
  readonly clock: Clock;
  readonly timers: TimerScope;
  readonly profile: RadioProfile;
  readonly strict: boolean;
  readonly seed: number;
  /** Default per-hop latency (ms). */
  readonly hopLatencyMs: number;
  /** Root PRNG; prefer `forkPrng(label)` for independent streams. */
  readonly prng: Prng;
  /** Every transmission, in order. */
  readonly onAir: OnAirEntry[] = [];
  /**
   * Every copy that reached a node, in delivery order (what `'deliver'` emits). Dropped copies (`'drop'`) are not
   * included. A node is listed once per copy it heard, duplicates of a flood it then ignores included.
   */
  readonly delivered: DeliveryEvent[] = [];
  /** Every warning raised (also in strict mode, before the throw). */
  readonly warnings: WarningEvent[] = [];

  private readonly ownsClock: boolean;
  private readonly scope: ClockTimerScope;
  private readonly nodeList: BaseNode[] = [];
  private readonly nodeMap = new Map<NodeId, BaseNode>();
  private readonly linkMap = new Map<string, LinkRecord>();
  private stopPromise: Promise<void> | undefined;
  private stoppedValue = false;

  constructor(init: WorldInit) {
    super();
    this.clock = init.clock;
    this.profile = init.profile;
    this.strict = init.strict;
    this.seed = init.seed >>> 0;
    if (!(init.hopLatencyMs >= 0)) throw new RangeError(`World: hopLatencyMs must be >= 0 (got ${init.hopLatencyMs})`);
    this.hopLatencyMs = init.hopLatencyMs;
    this.ownsClock = init.ownsClock;
    this.scope = new ClockTimerScope(init.clock);
    this.timers = this.scope;
    this.prng = createPrng(this.seed);
  }

  get stopped(): boolean {
    return this.stoppedValue;
  }

  get nodes(): readonly BaseNode[] {
    return this.nodeList;
  }

  /** Independent deterministic stream for `label` (same seed + label ⇒ same stream, regardless of call order). */
  forkPrng(label: string): Prng {
    return this.prng.fork(label);
  }

  register(node: BaseNode): void {
    if (this.nodeMap.has(node.id)) throw new Error(`World: duplicate node id "${node.id}"`);
    this.nodeMap.set(node.id, node);
    this.nodeList.push(node);
    this.emit('node', node);
  }

  node(ref: NodeRef): BaseNode | undefined {
    if (typeof ref === 'string') return this.nodeMap.get(ref);
    return this.nodeMap.get(ref.id) === ref ? ref : undefined;
  }

  private mustNode(ref: NodeRef, where: string): BaseNode {
    const n = this.node(ref);
    if (!n)
      throw new Error(`${where}: unknown node ${typeof ref === 'string' ? `"${ref}"` : `"${ref.id}" (not in this world)`}`);
    return n;
  }

  // ---- node factories (DESIGN §8) ----------------------------------------------------------

  /** The device under test. Several radios per world are allowed (each its own id). */
  radio(opts: RadioOptions = {}): MockRadio {
    return new MockRadio(this, opts);
  }

  companion(opts: CompanionOptions = {}): CompanionNode {
    return new CompanionNode(this, opts);
  }

  repeater(opts: RepeaterOptions = {}): RepeaterNode {
    return new RepeaterNode(this, opts);
  }

  /** M3: a sensor node (DESIGN §4.6, docs/M3-CONTRACTS.md §3). */
  sensor(opts: SensorOptions = {}): SensorNode {
    return new SensorNode(this, opts);
  }

  // ---- links ---------------------------------------------------------------------------------

  /** Create or replace the undirected link a–b. Throws for unknown nodes or a self-link. */
  link(a: NodeRef, b: NodeRef, opts: LinkOptions): Link {
    const na = this.mustNode(a, 'World.link');
    const nb = this.mustNode(b, 'World.link');
    if (na === nb) throw new Error(`World.link: cannot link "${na.id}" to itself`);
    const { reverse, ...forward } = opts;
    const fwd: LinkSettings = { ...forward };
    const rev: LinkSettings = { ...forward, ...(reverse ?? {}) };
    checkSettings(fwd, 'World.link');
    checkSettings(rev, 'World.link (reverse)');
    const key = linkKey(na.id, nb.id);
    const existing = this.linkMap.get(key);
    if (existing) {
      // Replace settings in place: keeps creation order and the link's PRNG stream. Orientation follows
      // this call (`ab` is na → nb).
      const sameOrientation = existing.a === na.id;
      existing.ab = sameOrientation ? fwd : rev;
      existing.ba = sameOrientation ? rev : fwd;
      return existing;
    }
    const rec: LinkRecord = {
      a: na.id,
      b: nb.id,
      ab: fwd,
      ba: rev,
      key,
      prng: this.forkPrng(`link:${na.id}|${nb.id}`),
    };
    this.linkMap.set(key, rec);
    return rec;
  }

  /** Remove a–b; returns whether it existed. Copies in flight are dropped ('unlinked'). */
  unlink(a: NodeRef, b: NodeRef): boolean {
    const ia = typeof a === 'string' ? a : a.id;
    const ib = typeof b === 'string' ? b : b.id;
    return this.linkMap.delete(linkKey(ia, ib));
  }

  /** All links, creation order. */
  links(): readonly Link[] {
    return [...this.linkMap.values()];
  }

  /** Neighbours of a node, link-creation order. */
  neighbours(node: NodeRef): readonly BaseNode[] {
    const id = typeof node === 'string' ? node : node.id;
    const out: BaseNode[] = [];
    for (const l of this.linkMap.values()) {
      const other = l.a === id ? l.b : l.b === id ? l.a : undefined;
      if (other === undefined) continue;
      const n = this.nodeMap.get(other);
      if (n) out.push(n);
    }
    return out;
  }

  // ---- medium --------------------------------------------------------------------------------

  transmit(from: BaseNode, packet: Packet | Uint8Array, meta: Partial<TxMeta> = {}): OnAirEntry | undefined {
    if (this.stoppedValue || !from.isOnline) return undefined;
    if (this.nodeMap.get(from.id) !== from) {
      this.warn('world', `transmit from a node that is not in this world: "${from.id}"`);
      return undefined;
    }
    let raw: Uint8Array;
    let decoded: Packet | undefined;
    if (packet instanceof Uint8Array) {
      raw = packet.slice();
      decoded = tryDecodePacket(raw);
    } else {
      try {
        raw = encodePacket(packet);
      } catch (err) {
        if (!(err instanceof PacketFormatError)) throw err;
        this.warn(from.id, `transmission failed to build: ${err.message}`, { packet });
        return undefined;
      }
      decoded = tryDecodePacket(raw) ?? packet;
    }
    const p = decoded ?? bestEffortPacket(raw);
    const isTrace = p.payloadType === PAYLOAD_TYPE.TRACE;
    const path = pathStrings(p);
    const entry: OnAirEntry = {
      // From the newest entry, not the length: a long-running `serve` trims old entries from the front.
      seq: (this.onAir[this.onAir.length - 1]?.seq ?? 0) + 1,
      at: this.clock.now(),
      from: from.id,
      raw,
      packet: p,
      hash: toHex(calculatePacketHash(p)),
      payloadType: decoded ? (payloadTypeName(p.payloadType) ?? 'UNKNOWN') : 'UNKNOWN',
      routeType: routeTypeName(p.routeType) ?? 'UNKNOWN',
      path,
      hops: isTrace ? p.path.length : path.length,
      relays: meta.relays ?? 0,
    };
    this.onAir.push(entry);
    this.emit('transmit', entry);

    for (const rec of [...this.linkMap.values()]) {
      let to: NodeId;
      let s: LinkSettings;
      if (rec.a === from.id) {
        to = rec.b;
        s = rec.ab;
      } else if (rec.b === from.id) {
        to = rec.a;
        s = rec.ba;
      } else continue;
      // Fixed draw order per copy (contracts §2.1 step 3): drop roll, SNR, RSSI, latency — always all four,
      // so one link's stream position does not depend on which options are set.
      const j = normJitter(s.jitter);
      const dropRoll = rec.prng.float();
      const snrRoll = rec.prng.float();
      const rssiRoll = rec.prng.float();
      const msRoll = rec.prng.float();
      const dropped = dropRoll < (s.drop ?? 0);
      const snr = s.snr + (j.snr ? (snrRoll * 2 - 1) * j.snr : 0);
      const rssi = s.rssi + (j.rssi ? (rssiRoll * 2 - 1) * j.rssi : 0);
      const latency = (s.latency !== undefined ? parseDuration(s.latency) : this.hopLatencyMs) + (j.ms ? msRoll * j.ms : 0);
      this.timers.setTimeout(() => this.deliver(entry, rec, to, snr, rssi, dropped), latency);
    }
    return entry;
  }

  private deliver(entry: OnAirEntry, rec: LinkRecord, to: NodeId, snr: number, rssi: number, dropped: boolean): void {
    const at = this.clock.now();
    const ev: DeliveryEvent = { entry, to, at, snr, rssi };
    let reason: DropEvent['reason'] | undefined;
    const node = this.nodeMap.get(to);
    if (this.stoppedValue) reason = 'stopped';
    else if (dropped) reason = 'link-drop';
    else if (this.linkMap.get(rec.key) !== rec) reason = 'unlinked';
    else if (!node?.isOnline) reason = 'offline';
    if (reason !== undefined || !node) {
      this.emit('drop', { ...ev, reason: reason ?? 'offline' });
      return;
    }
    this.delivered.push(ev);
    this.emit('deliver', ev);
    node.receiveRaw(entry.raw, { snr, rssi, from: entry.from, at, relays: entry.relays });
  }

  warn(source: string, message: string, details?: unknown): void {
    const w: WarningEvent = { at: this.clock.now(), source, message };
    if (details !== undefined) w.details = details;
    this.warnings.push(w);
    this.emit('warning', w);
    if (this.strict) throw new StrictModeError(w);
  }

  // ---- lifecycle -----------------------------------------------------------------------------

  /**
   * Run scenario steps against this world (DESIGN §8, docs/M3-CONTRACTS.md §4.4): a builder script, a builder, a
   * scenario file (its `steps`), or a step list. Resolves when the last step (plus `opts.settle`) ran; `wait`
   * advances this world's clock (virtual / vitest) or sleeps on it (real). See src/scenario/runner.ts.
   */
  play(script: ScenarioInput, opts?: PlayOptions): Promise<ScenarioResult> {
    return playScenario(this, script, opts);
  }

  /** Convenience: `clock.advance(by)`. */
  advance(by: Duration): Promise<void> {
    return this.clock.advance(by);
  }

  /**
   * Move the clock in `step`s until `condition()` holds, or until `promise` settles (then resolve with its value or
   * reject with its error). For the waiters (`radio.expectCommand`, `waitForPush`, `waitForFrame`) and for client
   * calls whose reply or timeout sits behind a timer, which never move the clock themselves.
   *
   * The condition (or whether the promise settled) is checked before the first step, after one microtask so an
   * already-settled promise counts, and after each `clock.advance(step)`. That works on every clock kind; on the
   * real clock it waits in real time. The promise's handlers are attached at once, so a rejection while time moves
   * is not reported as unhandled. When `timeout` of clock time passed first, rejects with an `ExpectationError`
   * that names `what`; the clock then stands exactly `timeout` later. Errors thrown by the condition or by
   * `clock.advance` (a timer callback that threw) reject it as they are.
   */
  advanceUntil(condition: () => boolean, opts?: AdvanceUntilOptions): Promise<void>;
  advanceUntil<T>(promise: PromiseLike<T>, opts?: AdvanceUntilOptions): Promise<T>;
  async advanceUntil(target: (() => boolean) | PromiseLike<unknown>, opts: AdvanceUntilOptions = {}): Promise<unknown> {
    let outcome: { ok: true; value: unknown } | { ok: false; error: unknown } | undefined;
    let done: () => boolean;
    if (typeof target === 'function') {
      done = () => {
        const r: unknown = target();
        if (isThenable(r)) {
          throw new TypeError('world.advanceUntil: the condition returned a promise; pass the promise itself instead');
        }
        return Boolean(r);
      };
    } else if (isThenable(target)) {
      target.then(
        (value) => {
          outcome = { ok: true, value };
        },
        (error: unknown) => {
          outcome = { ok: false, error };
        },
      );
      done = () => outcome !== undefined;
    } else {
      throw new TypeError(`world.advanceUntil: expected a condition function or a promise, got ${typeof target}`);
    }
    const timeoutMs = parseDuration(opts.timeout ?? DEFAULT_EXPECT_TIMEOUT_MS);
    const stepMs = parseDuration(opts.step ?? DEFAULT_ADVANCE_STEP_MS);
    if (!(timeoutMs >= 0)) throw new RangeError(`world.advanceUntil: timeout must be >= 0 (got ${String(opts.timeout)})`);
    if (!(stepMs > 0)) throw new RangeError(`world.advanceUntil: step must be > 0 (got ${String(opts.step)})`);

    await Promise.resolve();
    let elapsed = 0;
    while (!done()) {
      if (elapsed >= timeoutMs) {
        const what = typeof opts.what === 'function' ? opts.what() : opts.what;
        const subject = what ?? (typeof target === 'function' ? 'the condition' : 'the promise');
        throw new ExpectationError(
          `world.advanceUntil: timed out after ${timeoutMs}ms of clock time waiting for ${subject}`,
        );
      }
      const by = Math.min(stepMs, timeoutMs - elapsed);
      await this.clock.advance(by);
      elapsed += by;
    }
    if (outcome && !outcome.ok) throw outcome.error;
    return outcome?.value;
  }

  /**
   * Tear down: mark stopped, stop every radio (closes transports/listeners), cancel every world timer,
   * dispose the clock only when the world owns it, emit `'stop'`. Idempotent (returns the same promise).
   * Teardown always completes: a radio whose `stop()` throws (e.g. a throwing `'disconnect'` listener) does
   * not keep the other radios, the timers or the clock alive; the first such error rejects the promise after
   * everything is torn down (an AggregateError when several radios failed).
   */
  stop(): Promise<void> {
    this.stopPromise ??= (async () => {
      this.stoppedValue = true;
      const errors: unknown[] = [];
      try {
        for (const n of this.nodeList) {
          if (!(n instanceof MockRadio)) continue;
          try {
            await n.stop();
          } catch (err) {
            errors.push(err);
          }
        }
      } finally {
        this.scope.close();
        if (this.ownsClock) this.clock.dispose();
        this.emit('stop');
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) throw new AggregateError(errors, `world.stop: ${errors.length} radios failed to stop`);
    })();
    return this.stopPromise;
  }
}

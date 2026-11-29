/**
 * Scenario runner (DESIGN §8–§9, docs/M3-CONTRACTS.md §4.1, §4.4): executes steps against a world on its clock.
 * `World.play` delegates to `playScenario`.
 *
 * - Steps run strictly in order. Only `wait` (and `settle`) pass time; every other step takes zero clock time.
 * - Time passes on the WORLD's clock: `drive: 'advance'` (default for virtual / vitest clocks) calls
 *   `world.clock.advance(d)` — instant and deterministic, firing every delivery / reply due in the window;
 *   `drive: 'sleep'` (default for the real clock) awaits `world.timers.sleep(d)`.
 * - Node ids resolve through `world.node(id)` when the step runs (a node created by an earlier `do` step works).
 * - The runner imports no node classes (it checks `node.kind`), so src/world/world.ts can import it without a
 *   module cycle.
 */
import { parseDuration } from '../clock/duration.js';
import type { NodeId } from '../mesh/types.js';
import type { BaseNode } from '../world/node.js';
import type { CompanionNode } from '../world/nodes/companion.js';
import type { RepeaterNode } from '../world/nodes/repeater.js';
import type { LinkOptions, NodeKind } from '../world/types.js';
import type { World } from '../world/world.js';
import { buildScenario, isScenarioBuilder } from './builder.js';
import type {
  FnStep,
  PlayOptions,
  RunnableStep,
  RunOptions,
  ScenarioInput,
  ScenarioResult,
  ScenarioRun,
  ScenarioStep,
  ScenarioStepKind,
} from './types.js';
import { ScenarioValidationError, validateSteps } from './validate.js';

/** Link defaults of a `link` step / file link without snr / rssi (DESIGN §9). */
export const DEFAULT_LINK = { snr: 10, rssi: -70 } as const;

/**
 * A step threw (or the clock rethrew an error from a delivery during a `wait`). `cause` is the original error. The
 * message numbers steps from 1 ("scenario step 2 (dm): …", as serve's step log "step 2/5 dm" does); `index` is 0-based.
 */
export class ScenarioStepError extends Error {
  override readonly name = 'ScenarioStepError';
  /** 0-based index of the failing step in the step list (the message shows `index + 1`). */
  readonly index: number;
  /** Its kind (`'do'` for builder functions, `'settle'` when the error surfaced while settling). */
  readonly kind: ScenarioStepKind | 'do' | 'settle';
  readonly step: RunnableStep | undefined;

  constructor(index: number, kind: ScenarioStepKind | 'do' | 'settle', step: RunnableStep | undefined, cause: unknown) {
    const msg = cause instanceof Error ? cause.message : String(cause);
    super(kind === 'settle' ? `scenario settle: ${msg}` : `scenario step ${index + 1} (${kind}): ${msg}`, { cause });
    this.index = index;
    this.kind = kind;
    this.step = step;
  }
}

function isFnStep(step: RunnableStep): step is FnStep {
  return typeof (step as Partial<FnStep>).do === 'function';
}

function stepKind(step: RunnableStep): ScenarioStepKind | 'do' {
  return isFnStep(step) ? 'do' : (Object.keys(step)[0] as ScenarioStepKind);
}

/**
 * Normalise any `ScenarioInput` to a step list (script → builder steps; builder → its steps; file → `steps ?? []`;
 * list → copy) and schema-check the serialisable steps (bad durations, unknown kinds, … throw
 * `ScenarioValidationError` before anything runs). Node ids are not checked here — they resolve at run time.
 */
export function compileScenario(input: ScenarioInput): RunnableStep[] {
  let steps: RunnableStep[];
  if (typeof input === 'function') steps = buildScenario(input);
  else if (Array.isArray(input)) steps = [...(input as readonly RunnableStep[])];
  else if (isScenarioBuilder(input)) steps = [...input.steps];
  else if (typeof input === 'object' && input !== null) steps = [...((input as { steps?: RunnableStep[] }).steps ?? [])];
  else throw new TypeError(`compileScenario: expected a script, builder, scenario file or step list`);
  const issues = validateSteps(steps.map((s) => (isFnStep(s) ? { log: '' } : s)));
  if (issues.length) throw new ScenarioValidationError(issues);
  return steps;
}

function lookup(world: World, id: NodeId): BaseNode {
  const n = world.node(id);
  if (!n) throw new Error(`unknown node "${id}"`);
  return n;
}

function lookupKind<T>(world: World, id: NodeId, kind: NodeKind, role: string): T {
  const n = lookup(world, id);
  if (n.kind !== kind) throw new Error(`${role} "${id}" must be a ${kind} (it is a ${n.kind})`);
  return n as unknown as T;
}

/** Copy without `undefined` fields (node option objects treat a present-but-undefined key as "given"). */
function defined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

/**
 * Whether a looping run passes time every iteration, decided from the steps alone (never from clock readings, so
 * the answer does not depend on timer resolution): `settle > 0`, or a `wait` step with a duration > 0. A builder
 * `do` step may pass time itself, so its presence also counts (checked again after each iteration).
 */
export function loopPassesTime(steps: readonly RunnableStep[], settleMs = 0): boolean {
  if (settleMs > 0) return true;
  return steps.some((s) => isFnStep(s) || ('wait' in s && parseDuration((s as { wait: string | number }).wait) > 0));
}

/** The message of a loop that cannot pass time (runScenario and serve). */
export const LOOP_NEEDS_TIME = 'a looping scenario must pass time each iteration (add a wait > 0 or a settle)';

/**
 * Start running `input` on `world`. Steps run strictly in order; `wait` passes time per `opts.drive`; node
 * references resolve through `world.node(id)` at execution time (unknown id → the run rejects). Step semantics:
 * docs/M3-CONTRACTS.md §4.1. Throws synchronously (`ScenarioValidationError`) when the steps do not validate, and a
 * `RangeError` for a bad `settle` or a `loop` whose steps cannot pass time (`loopPassesTime`).
 */
export function runScenario(world: World, input: ScenarioInput, opts: RunOptions = {}): ScenarioRun {
  const steps = compileScenario(input);
  const clock = world.clock;
  const drive = opts.drive ?? (clock.kind === 'real' ? 'sleep' : 'advance');
  const settleMs = opts.settle !== undefined ? parseDuration(opts.settle) : 0;
  if (!(settleMs >= 0)) throw new RangeError(`runScenario: settle must be >= 0 (got ${String(opts.settle)})`);
  if (opts.loop && !loopPassesTime(steps, settleMs)) throw new RangeError(`runScenario: ${LOOP_NEEDS_TIME}`);

  let index = 0;
  let running = true;
  let stopped = false;
  let wake: (() => void) | undefined;
  /** A sleeping `wait` was cut short by `stop()`: it does not count as executed. */
  let cut = false;
  /** `pass()` moved time during the current iteration. */
  let passed = false;

  const stop = (): void => {
    if (!running) return;
    stopped = true;
    wake?.();
  };
  const onAbort = (): void => stop();
  if (opts.signal?.aborted || world.stopped) stopped = true;
  else opts.signal?.addEventListener('abort', onAbort, { once: true });
  // A stopped world never fires its timers again (ClockTimerScope.close): end the run instead of hanging.
  const offWorldStop = world.on('stop', stop);

  /** Pass `ms` of world time; a `stop()` during a sleep ends it early. */
  const pass = async (ms: number): Promise<void> => {
    if (ms <= 0 || stopped) return;
    passed = true;
    if (drive === 'advance') {
      await clock.advance(ms);
      return;
    }
    await new Promise<void>((resolve, reject) => {
      wake = resolve;
      world.timers.sleep(ms).then(resolve, reject);
    });
    wake = undefined;
    if (stopped) cut = true;
  };

  const defaultTarget = (): NodeId => {
    if (opts.defaultTarget !== undefined) return opts.defaultTarget;
    const radio = world.nodes.find((n) => n.kind === 'radio');
    if (!radio) throw new Error('dm without "to" needs a radio in the world (or RunOptions.defaultTarget)');
    return radio.id;
  };

  const exec = async (step: RunnableStep): Promise<void> => {
    if (isFnStep(step)) {
      await step.do(world);
      return;
    }
    const s = step as ScenarioStep;
    if ('channelPost' in s) {
      const { from, channel, text, sentAt, senderName } = s.channelPost;
      const node = lookupKind<CompanionNode>(world, from, 'companion', 'channelPost sender');
      node.channelPost(channel, text, defined({ sentAt, senderName }));
    } else if ('dm' in s) {
      const { from, to, text, sentAt, attempt, route } = s.dm;
      const node = lookupKind<CompanionNode>(world, from, 'companion', 'dm sender');
      node.dm(to ?? defaultTarget(), text, defined({ sentAt, attempt, route }));
    } else if ('advert' in s) {
      const { from, flood, timestamp } = s.advert;
      lookup(world, from).advert(defined({ flood, timestamp }));
    } else if ('wait' in s) {
      await pass(parseDuration(s.wait));
    } else if ('offline' in s) {
      const { node: id, for: back } = typeof s.offline === 'string' ? { node: s.offline, for: undefined } : s.offline;
      const node = lookup(world, id);
      node.offline();
      // Back online on the world timers (cancelled by world.stop()); not awaited by the run.
      if (back !== undefined) world.timers.setTimeout(() => node.online(), back);
    } else if ('online' in s) {
      lookup(world, s.online).online();
    } else if ('link' in s) {
      const [a, b, spec] = s.link;
      world.link(a, b, { ...DEFAULT_LINK, ...spec } as LinkOptions);
    } else if ('unlink' in s) {
      const [a, b] = s.unlink;
      lookup(world, a);
      lookup(world, b);
      world.unlink(a, b);
    } else if ('reboot' in s) {
      const { node: id, delay } = typeof s.reboot === 'string' ? { node: s.reboot, delay: undefined } : s.reboot;
      lookupKind<RepeaterNode>(world, id, 'repeater', 'reboot target').reboot(defined({ delay }));
    } else if ('cli' in s) {
      const { node: id, command, reply, delay } = s.cli;
      lookupKind<RepeaterNode>(world, id, 'repeater', 'cli target').onCli(
        command,
        delay === undefined ? reply : { reply, delay },
      );
    } else if ('log' in s) {
      // No world effect: reported through onStep (serve prints it).
    } else {
      throw new Error(`unknown step kind "${Object.keys(s)[0]}"`);
    }
  };

  const startedAt = clock.now();
  const done = (async (): Promise<ScenarioResult> => {
    let count = 0;
    let iteration = 0;
    // Let the caller hold the ScenarioRun (and call stop()) before the first step runs.
    await Promise.resolve();
    try {
      outer: do {
        const iterationStart = clock.now();
        passed = false;
        for (let i = 0; i < steps.length; i++) {
          index = i;
          if (stopped) break outer;
          const step = steps[i] as RunnableStep;
          opts.onStep?.({ index: i, step, at: clock.now(), iteration });
          if (stopped) break outer; // stop() from onStep: the step does not run
          try {
            await exec(step);
          } catch (err) {
            throw new ScenarioStepError(i, stepKind(step), step, err);
          }
          if (cut) break outer;
          count++;
        }
        index = steps.length;
        if (stopped) break;
        try {
          await pass(settleMs);
        } catch (err) {
          throw new ScenarioStepError(steps.length, 'settle', undefined, err);
        }
        iteration++;
        // Only reachable when the time comes from `do` steps (loopPassesTime): a wait / settle always sets `passed`.
        if (opts.loop && !stopped && !passed && clock.now() === iterationStart)
          throw new Error(`runScenario: ${LOOP_NEEDS_TIME}`);
      } while (opts.loop && !stopped);
      return { steps: count, iterations: iteration, startedAt, endedAt: clock.now(), stopped };
    } finally {
      running = false;
      opts.signal?.removeEventListener('abort', onAbort);
      offWorldStop();
    }
  })();

  return {
    done,
    stop,
    get running() {
      return running;
    },
    get index() {
      return index;
    },
  };
}

/** `runScenario(world, input, opts).done` (no looping) — the body of `World.play`. Never throws synchronously. */
export function playScenario(world: World, input: ScenarioInput, opts: PlayOptions = {}): Promise<ScenarioResult> {
  try {
    const { loop: _ignored, ...rest } = opts as RunOptions;
    return runScenario(world, input, rest).done;
  } catch (err) {
    return Promise.reject(err);
  }
}

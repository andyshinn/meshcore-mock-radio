/**
 * The typed scenario builder (DESIGN §8 `world.play(s => s.channelPost(…).wait('5s'))`, docs/M3-CONTRACTS.md §4.2).
 *
 * Node handles are converted to ids when a step is added; serialisable steps are `ScenarioStep`s (exactly what a
 * YAML / JSON file holds), `do(...)` and function CLI overrides become `FnStep`s. Optional fields left
 * `undefined` are omitted, so `JSON.stringify(steps)` of a builder without `FnStep`s is a valid `steps:` list.
 * Nothing is checked here; the runner validates the steps before running them.
 */
import type { Duration } from '../clock/types.js';
import type { NodeId } from '../mesh/types.js';
import type { CliOverride } from '../world/repeater/cli/types.js';
import type { NodeRef } from '../world/types.js';
import type { World } from '../world/world.js';
import type {
  LinkSpec,
  RunnableStep,
  ScenarioBuilder,
  ScenarioCliReply,
  ScenarioScript,
  ScenarioStep,
  TimeSpec,
} from './types.js';

function idOf(ref: NodeRef): NodeId {
  return typeof ref === 'string' ? ref : ref.id;
}

/** Copy `o` without its `undefined` fields. */
function compact<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

class Builder implements ScenarioBuilder {
  private readonly list: RunnableStep[] = [];

  get steps(): readonly RunnableStep[] {
    return [...this.list];
  }

  private push(step: RunnableStep): this {
    this.list.push(step);
    return this;
  }

  channelPost(step: { from: NodeRef; channel: string; text: string; sentAt?: TimeSpec; senderName?: string }): this {
    return this.push({ channelPost: compact({ ...step, from: idOf(step.from) }) });
  }

  dm(step: {
    from: NodeRef;
    to?: NodeRef;
    text: string;
    sentAt?: TimeSpec;
    attempt?: number;
    route?: 'auto' | 'flood' | 'direct';
  }): this {
    return this.push({
      dm: compact({ ...step, from: idOf(step.from), to: step.to === undefined ? undefined : idOf(step.to) }),
    });
  }

  advert(step: { from: NodeRef; flood?: boolean; timestamp?: TimeSpec }): this {
    return this.push({ advert: compact({ ...step, from: idOf(step.from) }) });
  }

  wait(d: Duration): this {
    return this.push({ wait: d });
  }

  offline(node: NodeRef, opts: { for?: Duration } = {}): this {
    return this.push({ offline: opts.for === undefined ? idOf(node) : { node: idOf(node), for: opts.for } });
  }

  online(node: NodeRef): this {
    return this.push({ online: idOf(node) });
  }

  link(a: NodeRef, b: NodeRef, opts?: LinkSpec): this {
    return this.push({ link: opts === undefined ? [idOf(a), idOf(b)] : [idOf(a), idOf(b), compact({ ...opts })] });
  }

  unlink(a: NodeRef, b: NodeRef): this {
    return this.push({ unlink: [idOf(a), idOf(b)] });
  }

  reboot(node: NodeRef, opts: { delay?: Duration } = {}): this {
    return this.push({ reboot: opts.delay === undefined ? idOf(node) : { node: idOf(node), delay: opts.delay } });
  }

  cli(node: NodeRef, command: string, reply: string | null | ScenarioCliReply | CliOverride): this {
    const id = idOf(node);
    if (reply !== null && typeof reply === 'object') {
      return this.push({
        cli: compact({ node: id, command, reply: reply.reply, delay: reply.delay }),
      } satisfies ScenarioStep);
    }
    if (typeof reply !== 'function') return this.push({ cli: { node: id, command, reply } } satisfies ScenarioStep);
    // A handler cannot be serialised: install it when the run reaches this point.
    return this.push({
      do: (world: World) => {
        const n = world.node(id);
        if (n?.kind !== 'repeater')
          throw new Error(`cli: "${id}" is ${n ? `a ${n.kind}` : 'not in the world'}, not a repeater`);
        (n as unknown as { onCli(key: string, fn: CliOverride): unknown }).onCli(command, reply);
      },
    });
  }

  log(message: string): this {
    return this.push({ log: message });
  }

  do(fn: (world: World) => void | Promise<void>): this {
    return this.push({ do: fn });
  }
}

/** A fresh, empty builder. */
export function createScenarioBuilder(): ScenarioBuilder {
  return new Builder();
}

/** Build a script into its step list (`script(createScenarioBuilder()).steps`; the script's return is ignored). */
export function buildScenario(script: ScenarioScript): RunnableStep[] {
  const b = createScenarioBuilder();
  script(b);
  return [...b.steps];
}

/** Whether `x` is a builder (as opposed to a `ScenarioFile`, which has no methods). */
export function isScenarioBuilder(x: unknown): x is ScenarioBuilder {
  return (
    typeof x === 'object' &&
    x !== null &&
    typeof (x as ScenarioBuilder).wait === 'function' &&
    typeof (x as ScenarioBuilder).do === 'function' &&
    Array.isArray((x as ScenarioBuilder).steps)
  );
}

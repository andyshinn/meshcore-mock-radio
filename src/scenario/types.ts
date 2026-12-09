/**
 * Scenario contracts (DESIGN §8–§9, docs/M3-CONTRACTS.md §4): the step model, the file shape (JSON / YAML), the
 * typed builder, the runner options and results.
 *
 * Two forms of a step:
 * - `ScenarioStep` — serialisable, node ids only, one key per object (the file form, and what the builder emits
 *   for everything that can be serialised);
 * - `FnStep` — builder-only escape hatch (`s.do(fn)`, `s.cli(node, cmd, fn)`), never in files.
 *
 * Type-only module: no runtime code. Architect-owned; additive changes only (and keep `SCENARIO_SCHEMA` in step —
 * tests/scenario ties the two together at type level).
 */
import type { Duration } from '../clock/types.js';
import type { NodeId } from '../mesh/types.js';
import type { RadioProfile } from '../profiles/types.js';
import type { MockGpsOptions } from '../radio/gps.js';
import type { MockRadio } from '../radio/radio.js';
import type { RadioBoardOptions, RadioPrefs } from '../radio/types.js';
import type { LppReading } from '../world/lpp.js';
import type { BaseNode } from '../world/node.js';
import type { CliOverride } from '../world/repeater/cli/types.js';
import type { AclRole, RegionSeed, RepeaterPrefs } from '../world/repeater/types.js';
import type { GeoLocation, LinkJitter, NodeRef, RtcOptions, WorldOptions } from '../world/types.js';
import type { World } from '../world/world.js';

/** Absolute unix seconds (≥ 1 000 000 000) or a Duration relative to the node RTC (`'-90s'`) — M2 convention. */
export type TimeSpec = number | Duration;

// ---------------------------------------------------------------------------------------------
// Links
// ---------------------------------------------------------------------------------------------

/** File form of `LinkOptions`; `snr` / `rssi` default to 10 dB / -70 dBm. */
export interface LinkSpec {
  snr?: number;
  rssi?: number;
  jitter?: number | LinkJitter;
  drop?: number;
  latency?: Duration;
  reverse?: Omit<LinkSpec, 'reverse'>;
}

/** `[a, b]` or `[a, b, { snr, rssi, … }]` (DESIGN §9). `'radio'` (or the radio's id) names the radio. */
export type ScenarioLink = readonly [NodeId, NodeId] | readonly [NodeId, NodeId, LinkSpec];

// ---------------------------------------------------------------------------------------------
// Steps (file form)
// ---------------------------------------------------------------------------------------------

export interface ChannelPostStep {
  from: NodeId;
  /** A channel the sender has (name as in its `channels`). */
  channel: string;
  text: string;
  sentAt?: TimeSpec;
  /** Default: the sender's name. */
  senderName?: string;
}

export interface DmStep {
  from: NodeId;
  /** Default: the scenario's radio (`RunOptions.defaultTarget`). */
  to?: NodeId;
  text: string;
  sentAt?: TimeSpec;
  attempt?: number;
  route?: 'auto' | 'flood' | 'direct';
}

export interface AdvertStep {
  from: NodeId;
  /** Default true (flood); false = zero-hop. */
  flood?: boolean;
  timestamp?: TimeSpec;
}

export interface OfflineStep {
  node: NodeId;
  /** Come back online after this long (on the world timers). Default: stay offline. */
  for?: Duration;
}

export interface RebootStep {
  node: NodeId;
  /** Offline time; default the node's `rebootDelay`. */
  delay?: Duration;
}

/**
 * Install a CLI override on a repeater: `reply: null` = no reply (silence), a string = fixed reply; `delay` sends
 * the reply that much later (on top of the firmware's 600 ms CLI reply delay) — a reply that lands after the client
 * gave up.
 */
export interface CliStep {
  node: NodeId;
  /** Override key (command prefix), e.g. `'neighbors'`, `'get owner.info'`. */
  command: string;
  reply: string | null;
  delay?: Duration;
}

/** A fixed CLI reply sent late (`{ reply, delay }`), in a repeater's `cli` map. */
export interface ScenarioCliReply {
  reply: string | null;
  delay?: Duration;
}

/** One step: an object with exactly one key. */
export type ScenarioStep =
  | { channelPost: ChannelPostStep }
  | { dm: DmStep }
  | { advert: AdvertStep }
  | { wait: Duration }
  | { offline: NodeId | OfflineStep }
  | { online: NodeId }
  | { link: ScenarioLink }
  | { unlink: readonly [NodeId, NodeId] }
  | { reboot: NodeId | RebootStep }
  | { cli: CliStep }
  | { log: string };

/** The key of each step variant. */
export type ScenarioStepKind =
  | 'channelPost'
  | 'dm'
  | 'advert'
  | 'wait'
  | 'offline'
  | 'online'
  | 'link'
  | 'unlink'
  | 'reboot'
  | 'cli'
  | 'log';

/** Builder-only step: arbitrary code at this point of the run. */
export interface FnStep {
  do: (world: World) => void | Promise<void>;
}

export type RunnableStep = ScenarioStep | FnStep;

// ---------------------------------------------------------------------------------------------
// File shape (DESIGN §9)
// ---------------------------------------------------------------------------------------------

/** Channel in a file: a name (`'Public'`, `'#test'`) or `{ name, secret }` with a hex / base64 secret. */
export type ScenarioChannel = string | { name: string; secret?: string };

/** The device under test. */
export interface ScenarioRadio {
  /** Default `'radio'`. */
  id?: NodeId;
  name?: string;
  channels?: ScenarioChannel[];
  /** JSON-able NodePrefs subset (no `defaultScope` / `nodeNameBytes`). */
  prefs?: Partial<Omit<RadioPrefs, 'defaultScope' | 'nodeNameBytes'>>;
  location?: GeoLocation;
  rtc?: RtcOptions;
  /** Pre-seed contacts (`radio.knows(...)`): node ids, or `'all'` = every scenario node. */
  knows?: NodeId[] | 'all';
  customVars?: Record<string, string>;
  /** Board build options (`RadioOptions.board`): buzzer, adjustable ADC multiplier. */
  board?: RadioBoardOptions;
  /** A GPS on the board (`RadioOptions.gps`). */
  gps?: boolean | MockGpsOptions;
}

interface ScenarioNodeBase {
  id: NodeId;
  name?: string;
  location?: GeoLocation;
  rtc?: RtcOptions;
  pathHashSize?: 1 | 2 | 3;
  /** Start offline. */
  offline?: boolean;
}

export interface ScenarioCompanion extends ScenarioNodeBase {
  type: 'companion';
  channels?: ScenarioChannel[];
  ack?: boolean;
  /** `'echo'` or a fixed reply text. */
  autoReply?: 'echo' | { text: string };
  autoReplyDelay?: Duration;
  knowsAll?: boolean;
}

export interface ScenarioAclEntry {
  node?: NodeId;
  /** 64 hex chars. */
  publicKey?: string;
  role?: AclRole;
  permissions?: number;
}

export interface ScenarioNeighbour {
  node?: NodeId;
  publicKey?: string;
  snr?: number;
  heardAgo?: Duration;
  advertTimestamp?: number;
}

export interface ScenarioRepeater extends ScenarioNodeBase {
  type: 'repeater';
  password?: string;
  guestPassword?: string;
  roPassword?: string;
  acl?: ScenarioAclEntry[];
  owner?: string;
  regions?: RegionSeed[];
  defaultRegion?: string;
  homeRegion?: string;
  prefs?: Partial<RepeaterPrefs>;
  neighbours?: ScenarioNeighbour[];
  fwVersion?: string;
  buildDate?: string;
  fwLevel?: number;
  loginResponse?: 'server-login-ok' | 'legacy-ok';
  rebootDelay?: Duration;
  battMv?: number;
  mcuTemperature?: number;
  telemetry?: LppReading[];
  disableForward?: boolean;
  /** CLI overrides: key → fixed reply (null = no reply) or `{ reply, delay }` (a late reply). */
  cli?: Record<string, string | null | ScenarioCliReply>;
}

export interface ScenarioSensor extends ScenarioNodeBase {
  type: 'sensor';
  password?: string;
  guestPassword?: string;
  roPassword?: string;
  acl?: ScenarioAclEntry[];
  /** Default scope region name: SUBSCRIBE needs a region; flood replies use its key. */
  defaultRegion?: string;
  /** Initial GPIO register for the `io` command. */
  gpio?: number;
  battMv?: number;
  mcuTemperature?: number;
  telemetry?: LppReading[];
  fwVersion?: string;
  buildDate?: string;
  fwLevel?: number;
}

export type ScenarioNode = ScenarioCompanion | ScenarioRepeater | ScenarioSensor;

export interface ScenarioFile {
  /** Editor hint (`./node_modules/@andyshinn/meshcore-mock-radio/schema/scenario.schema.json`). */
  $schema?: string;
  name?: string;
  description?: string;
  seed?: number;
  /** `'fw-1.19'` (default), `'fw-1.18'` or `'fw-1.17'`. */
  profile?: string;
  /** Runner default when the caller does not choose (`serve` defaults to real regardless). */
  clock?: 'virtual' | 'real';
  hopLatency?: Duration;
  strict?: boolean;
  radio?: ScenarioRadio;
  nodes?: ScenarioNode[];
  links?: ScenarioLink[];
  steps?: ScenarioStep[];
}

// ---------------------------------------------------------------------------------------------
// Builder (DESIGN §8 `world.play(s => s…)`)
// ---------------------------------------------------------------------------------------------

/**
 * The typed builder. Node arguments accept handles or ids; the builder stores ids (`ScenarioStep`) so a built
 * script is serialisable except for `do` / function CLI overrides (`FnStep`).
 */
export interface ScenarioBuilder {
  channelPost(step: { from: NodeRef; channel: string; text: string; sentAt?: TimeSpec; senderName?: string }): this;
  dm(step: {
    from: NodeRef;
    to?: NodeRef;
    text: string;
    sentAt?: TimeSpec;
    attempt?: number;
    route?: 'auto' | 'flood' | 'direct';
  }): this;
  advert(step: { from: NodeRef; flood?: boolean; timestamp?: TimeSpec }): this;
  wait(d: Duration): this;
  offline(node: NodeRef, opts?: { for?: Duration }): this;
  online(node: NodeRef): this;
  link(a: NodeRef, b: NodeRef, opts?: LinkSpec): this;
  unlink(a: NodeRef, b: NodeRef): this;
  reboot(node: NodeRef, opts?: { delay?: Duration }): this;
  /**
   * A string / null / `{ reply, delay }` reply compiles to a `cli` step; a function to an `FnStep` calling
   * `node.onCli` (it may answer `{ reply, delay }` or a promise itself).
   */
  cli(node: NodeRef, command: string, reply: string | null | ScenarioCliReply | CliOverride): this;
  log(message: string): this;
  do(fn: (world: World) => void | Promise<void>): this;
  /** The steps added so far, in order. */
  readonly steps: readonly RunnableStep[];
}

/** `world.play(s => s.dm(…).wait('5s'))`; the return value is ignored (returning the builder is optional). */
export type ScenarioScript = (s: ScenarioBuilder) => unknown;

/** What `world.play` / `runScenario` accept. A `ScenarioFile` contributes only its `steps`. */
export type ScenarioInput = ScenarioScript | ScenarioBuilder | ScenarioFile | readonly RunnableStep[];

// ---------------------------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------------------------

export interface RunOptions {
  /**
   * How `wait` passes time: `'advance'` = `clock.advance(d)` (default for virtual / vitest clocks — instant and
   * deterministic); `'sleep'` = `timers.sleep(d)` (default for the real clock).
   */
  drive?: 'advance' | 'sleep';
  /** Pass this much more time after the last step so in-flight packets land. Default 0. */
  settle?: Duration;
  /** Start again from step 0 after the last step (+ settle) until stopped. Default false. */
  loop?: boolean;
  signal?: AbortSignal;
  /** Target of `dm` steps without `to`. Default: the first radio in the world. */
  defaultTarget?: NodeId;
  /** Called before each step runs. */
  onStep?: (e: StepEvent) => void;
}

/** `world.play` never loops (it would never resolve). */
export type PlayOptions = Omit<RunOptions, 'loop'>;

export interface StepEvent {
  index: number;
  step: RunnableStep;
  /** `clock.now()`. */
  at: number;
  /** 0-based loop iteration. */
  iteration: number;
}

export interface ScenarioResult {
  /** Steps executed (all iterations). */
  steps: number;
  iterations: number;
  startedAt: number;
  endedAt: number;
  /** True when ended by `stop()` / abort. */
  stopped: boolean;
}

/** A running scenario. A step that throws rejects `done` (and stops the run). */
export interface ScenarioRun {
  readonly done: Promise<ScenarioResult>;
  stop(): void;
  readonly running: boolean;
  /** Index of the step running now (or next). */
  readonly index: number;
}

/** `createWorldFromScenario` overrides (CLI flags, test fixtures). */
export interface CreateFromScenarioOptions {
  clock?: WorldOptions['clock'];
  clockOptions?: WorldOptions['clockOptions'];
  seed?: number;
  profile?: string | RadioProfile;
  strict?: boolean;
  hopLatency?: Duration;
}

/** A world built from a file, ready to run its steps. */
export interface ScenarioWorld {
  readonly world: World;
  readonly radio: MockRadio;
  /** Every node by id (the radio included). */
  readonly nodes: Readonly<Record<NodeId, BaseNode>>;
  readonly file: ScenarioFile;
  readonly steps: readonly ScenarioStep[];
  /** `runScenario(world, steps, { defaultTarget: radio.id, ...opts }).done` without looping. */
  play(opts?: PlayOptions): Promise<ScenarioResult>;
  run(opts?: RunOptions): ScenarioRun;
}

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

export interface ValidationIssue {
  /** JSON pointer into the document, e.g. `/steps/3/dm/text`. */
  path: string;
  message: string;
  /** 0-based index into `steps` when the issue is inside a step (`formatIssue` shows it 1-based: "step N"). */
  stepIndex?: number;
  /** 1-based source line / column of the offending value (`parseScenario` / `loadScenario` only). */
  line?: number;
  column?: number;
}

/**
 * `@andyshinn/meshcore-mock-radio/vitest` — Vitest fixtures, matchers, failure transcripts and a global-setup
 * helper (DESIGN §12a, docs/M3-CONTRACTS.md §7.4).
 *
 * ```ts
 * import { test, expect } from '@andyshinn/meshcore-mock-radio/vitest';
 * test('login', async ({ world, radio, transport }) => {
 *   const rpt = world.repeater({ name: 'Hill' });
 *   world.link(radio, rpt, { snr: 9, rssi: -70 });
 *   … drive a client over `transport` …
 *   expect(radio).toHaveReceivedCommand('SEND_LOGIN');
 *   expect(radio).toHavePushed('LOGIN_SUCCESS', { aclPermissions: 3 }); // `permissions` is the is_admin flag (0 / 1)
 *   expect(rpt).toHaveSentOnAir('RESPONSE');
 *   expect(radio).toHaveHeard('RESPONSE', { from: rpt.id });
 * });
 * ```
 *
 * Works with Vitest 4 and 5 (optional peer `^4 || ^5`): it only uses APIs both have — `test.extend` object
 * fixtures, the fixture context's `onTestFailed`, `expect.extend`, `vi.useFakeTimers` / `vi.isFakeTimers` /
 * `vi.advanceTimersByTimeAsync`, `inject` and the global-setup `project.provide`. The `Matchers` augmentation
 * declares no type parameters, which merges with both Vitest 4's `Matchers<T>` and Vitest 5's `Matchers<R, T>`.
 *
 * `vitest` is imported at top level here only; nothing reachable from src/index.ts imports this file.
 */

import { isAbsolute, resolve } from 'node:path';
import type { TestAPI } from 'vitest';
import { test as baseTest, expect, inject, vi } from 'vitest';
import { type ClockKind, DEFAULT_VIRTUAL_START_TIME } from '../clock/index.js';
import type { Clock } from '../clock/types.js';
import type { FrameOf } from '../codec/index.js';
import type { PayloadTypeName } from '../constants/packet.js';
import type { RadioProfile } from '../profiles/types.js';
import type { MockRadio } from '../radio/radio.js';
import type {
  AsymmetricMatcherLike,
  CommandName,
  CommandOfName,
  DeepPartial,
  Matcher,
  PushType,
  RadioOptions,
  ResponseType,
} from '../radio/types.js';
import type { InProcessTransport } from '../transports/inProcess.js';
import { createWorld } from '../world/createWorld.js';
import type { DeliveryEvent, OnAirEntry, WorldOptions } from '../world/types.js';
import type { World } from '../world/world.js';
import type { LogMatcherOptions } from './matchers.js';
import * as checks from './matchers.js';
import { type MockRadioAddress, type MockRadioServeOptions, type ScenarioSource, startMockRadio } from './server.js';
import { formatTranscript, formatWarning, radiosOf, type TranscriptOptions } from './transcript.js';

export type { LogMatcherOptions } from './matchers.js';
export {
  addressOf,
  type MockRadioAddress,
  type MockRadioServeOptions,
  type MockRadioServer,
  resolveServeOptions,
  type ScenarioSource,
  startMockRadio,
} from './server.js';
export {
  type FrameOmit,
  formatFrameLogLines,
  formatFrameLogMark,
  formatOnAirEntry,
  formatTranscript,
  type TranscriptOptions,
} from './transcript.js';
export { expect };

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

/** `vi.useFakeTimers` config (Vitest 4 `FakeTimerInstallOpts` / Vitest 5 `Config`). */
export type FakeTimersConfig = NonNullable<Parameters<typeof vi.useFakeTimers>[0]>;

/**
 * Fake only the timer functions and `Date` (what the mock and most clients use); `setImmediate`,
 * `process.nextTick` and `queueMicrotask` stay real so socket I/O and promise chains keep flowing.
 */
export const DEFAULT_FAKE_TIMERS: FakeTimersConfig = {
  toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'],
};

/**
 * Per-test options. Set them per file / describe with `test.override({ mockRadioOptions: … })` (Vitest 4.1+ / 5;
 * `test.scoped` on older 4.x) or once with `createMockRadioTest(defaults)`; the two are merged (`world` and
 * `radio` field by field).
 */
export interface MockRadioTestOptions {
  /** `createWorld` options. Default `{ seed: 1, clock: 'virtual' }`. */
  world?: WorldOptions;
  /** Shorthand for `world.seed`. */
  seed?: number;
  /** Shorthand for `world.profile` (`'fw-1.19'` default, `'fw-1.18'`, `'fw-1.17'`, or a profile object). */
  profile?: string | RadioProfile;
  /**
   * Shorthand for `world.clock`. `'vitest'` drives the mock from Vitest's fake timers, so
   * `vi.advanceTimersByTime*` moves the client and the mock together (DESIGN §12a): the fixture wires
   * `clockOptions.advance = (ms) => vi.advanceTimersByTimeAsync(ms)` (so `world.advance()` works too) and, unless
   * fake timers are already on or `fakeTimers: false`, calls `vi.useFakeTimers(...)` before building the world
   * and `vi.useRealTimers()` after the test.
   *
   * Fake time starts at `world.clockOptions.startTime`, default {@link DEFAULT_VIRTUAL_START_TIME} (2026-01-01, the
   * same instant as the `'virtual'` clock), so timestamps repeat from run to run. An explicit `fakeTimers.now` wins.
   * When fake timers are already on, a given `startTime` is applied with `vi.setSystemTime`; without one the
   * caller's fake time is left alone.
   */
  clock?: ClockKind | Clock;
  /**
   * Fake-timer config used for `clock: 'vitest'` when fake timers are off. Default {@link DEFAULT_FAKE_TIMERS}, with
   * `now` set to the start time (see {@link clock}) unless the config has its own.
   */
  fakeTimers?: boolean | FakeTimersConfig;
  /** `world.radio(...)` options. Default `{ name: 'Base' }`. */
  radio?: RadioOptions;
  /**
   * Append the decoded frame log + on-air log + warnings to a failing test's error (`onTestFailed`). Default
   * true; an object sets {@link TranscriptOptions}: `limit` (lines per section, default 200), `collapse` (repeated
   * command / response runs as one line, default true), `since` (`'mark'` default: only frames after the latest
   * `radio.frameLog.mark()`; `'start'`: all) and `omit` (frame type names / predicates to leave out). The header's
   * time (`at`) defaults to the world time when the test and its `afterEach` hooks ended (with `clock: 'vitest'`, the
   * fake time; if an `afterEach` already restored real timers, the newest time the world logged).
   */
  transcript?: boolean | TranscriptOptions;
  /**
   * After the test, fail it if `world.warnings` is not empty, listing the warnings. Default `world.strict`: a strict
   * world throws `StrictModeError` where the warning is raised, which a client that catches its write errors (or a
   * reconnecting TCP client) swallows, so this makes the test fail anyway. Set `true` to check a non-strict world, or
   * `false` for a test that provokes warnings on purpose and asserts `world.warnings` itself. Skipped when the test
   * already failed (the transcript lists the warnings).
   */
  failOnWarnings?: boolean;
}

export interface MockRadioFixtures {
  /** Option fixture (default `{}`), merged over the `createMockRadioTest` defaults. */
  mockRadioOptions: MockRadioTestOptions;
  /** A fresh world; `world.stop()` after the test. */
  world: World;
  /** The world's radio (created on first use). */
  radio: MockRadio;
  /** `radio.connectInProcess()`, closed after the test. */
  transport: InProcessTransport;
}

/** `defaults` then `over`, with `world` / `radio` / `transcript` objects merged one level deep. */
export function mergeTestOptions(defaults: MockRadioTestOptions, over: MockRadioTestOptions): MockRadioTestOptions {
  const merged: MockRadioTestOptions = { ...defaults, ...over };
  if (defaults.world || over.world) merged.world = { ...defaults.world, ...over.world };
  if (defaults.radio || over.radio) merged.radio = { ...defaults.radio, ...over.radio };
  if (typeof defaults.transcript === 'object' && typeof over.transcript === 'object') {
    merged.transcript = { ...defaults.transcript, ...over.transcript };
  }
  return merged;
}

/** The `createWorld` options a {@link MockRadioTestOptions} describes (without the vitest wiring). */
export function resolveWorldOptions(o: MockRadioTestOptions): WorldOptions {
  const w: WorldOptions = { seed: 1, clock: 'virtual', ...o.world };
  if (o.seed !== undefined) w.seed = o.seed;
  if (o.profile !== undefined) w.profile = o.profile;
  if (o.clock !== undefined) w.clock = o.clock;
  return w;
}

/**
 * The error `failOnWarnings` fails a test with: every warning (`formatWarning`), oldest first. `formatTranscript`
 * shows them again (with the frames around them) when the transcript is on.
 */
function warningsError(world: World): Error {
  const n = world.warnings.length;
  const lines = world.warnings.map((w) => `  ${formatWarning(w)}`);
  return new Error(
    `meshcore-mock-radio: the world recorded ${n} warning${n === 1 ? '' : 's'} (failOnWarnings):\n${lines.join('\n')}\n` +
      'Set `mockRadioOptions.failOnWarnings: false` for a test that expects warnings and checks `world.warnings` itself.',
  );
}

/** The part of the test context the transcript hook touches (Vitest 4 / 5 `TestContext`, `TestError`). */
interface FailedContext {
  readonly task: {
    readonly result?: {
      readonly state?: string;
      readonly errors?: ReadonlyArray<{ message?: string; stack?: string; stackStr?: string }>;
    };
  };
}

/**
 * Append `formatTranscript(world)` to the first error of a failed test — its `message` (what the default reporter
 * prints) and, after the message, its `stack` / `stackStr` (what the JSON / JUnit reporters print) — so the
 * transcript shows with the failure. (`context.annotate` is not available once a test has failed.) Falls back to
 * stderr when there is no error to extend.
 */
function attachTranscript(ctx: FailedContext, world: World, opts: TranscriptOptions): void {
  let text: string;
  try {
    text = formatTranscript(world, opts);
  } catch (err) {
    text = `meshcore-mock-radio transcript unavailable: ${String(err)}`;
  }
  const first = ctx.task.result?.errors?.[0];
  if (!first || typeof first.message !== 'string') {
    console.error(text);
    return;
  }
  const original = first.message;
  const extended = `${original}\n\n${text}`;
  first.message = extended;
  for (const key of ['stack', 'stackStr'] as const) {
    const v = first[key];
    if (typeof v === 'string' && original !== '' && v.includes(original)) first[key] = v.replace(original, () => extended);
  }
}

/**
 * The newest time `world` logged (a frame, mark, on-air packet or warning), at least `from`. The fixture's
 * transcript header uses it when the test's own `afterEach` already restored real timers, since the clock then reads
 * real time rather than the fake time the logs are stamped with.
 */
function lastLoggedTime(world: World, from: number): number {
  let newest = from;
  const see = (at: number) => {
    if (at > newest) newest = at;
  };
  for (const radio of radiosOf(world)) {
    for (const e of radio.frameLog.entries) see(e.at);
    for (const m of radio.frameLog.marks) see(m.at);
  }
  for (const e of world.onAir) see(e.at);
  for (const w of world.warnings) see(w.at);
  return newest;
}

/**
 * A `test` with the fixtures; `defaults` are merged under each test's `mockRadioOptions`. Installs the matchers.
 * The `world` fixture registers the transcript hook (`onTestFailed`) and the `failOnWarnings` check
 * (`onTestFinished`), and stops the world in teardown.
 */
export function createMockRadioTest(defaults: MockRadioTestOptions = {}): TestAPI<MockRadioFixtures> {
  installMatchers();
  return baseTest.extend<MockRadioFixtures>({
    mockRadioOptions: [{}, { injected: false }],
    world: async ({ mockRadioOptions, onTestFailed, onTestFinished }, use) => {
      installMatchers();
      const o = mergeTestOptions(defaults, mockRadioOptions);
      const worldOpts = resolveWorldOptions(o);
      let ownTimers = false;
      if (worldOpts.clock === 'vitest') {
        // The fixture applies `startTime` here (VitestClock would need a setSystemTime hook for it).
        const { startTime, ...clockOptions } = worldOpts.clockOptions ?? {};
        if (o.fakeTimers !== false && !vi.isFakeTimers()) {
          const config = typeof o.fakeTimers === 'object' ? o.fakeTimers : DEFAULT_FAKE_TIMERS;
          vi.useFakeTimers({ ...config, now: config.now ?? startTime ?? DEFAULT_VIRTUAL_START_TIME });
          ownTimers = true;
        } else if (startTime !== undefined) {
          if (!vi.isFakeTimers()) {
            throw new Error(
              "meshcore-mock-radio: clockOptions.startTime with clock: 'vitest' needs fake timers, but they are off " +
                'and fakeTimers is false. Turn fake timers on before the fixture runs (e.g. in beforeEach) or drop ' +
                'fakeTimers: false.',
            );
          }
          vi.setSystemTime(startTime);
        }
        worldOpts.clockOptions = {
          advance: (ms: number) => vi.advanceTimersByTimeAsync(ms),
          ...clockOptions,
        };
      }
      let world: World;
      try {
        world = createWorld(worldOpts);
      } catch (err) {
        if (ownTimers) vi.useRealTimers();
        throw err;
      }
      // `onTestFailed` runs after teardown, when real timers may be back, so the header's time is taken before
      // `world.stop()`. `fakeStart` notes that the test began on fake time.
      const fakeStart = world.clock.kind === 'vitest' && vi.isFakeTimers() ? world.clock.now() : undefined;
      let endedAt: number | undefined;
      if (o.transcript !== false) {
        const topts = typeof o.transcript === 'object' ? o.transcript : {};
        onTestFailed((ctx) => attachTranscript(ctx as FailedContext, world, { ...topts, at: topts.at ?? endedAt }));
      }
      if (o.failOnWarnings ?? world.strict) {
        // A hook rather than a throw from this fixture's teardown: Vitest 5 reports a teardown error twice. It runs
        // after the fixtures' teardown (so warnings from `transport.close()` / `world.stop()` count) and before
        // `onTestFailed` (so the transcript is appended, its header at `endedAt`). A test that already failed keeps its
        // own error.
        onTestFinished((ctx) => {
          if (world.warnings.length > 0 && (ctx as FailedContext).task.result?.state !== 'fail') {
            throw warningsError(world);
          }
        });
      }
      try {
        await use(world);
      } finally {
        endedAt = fakeStart !== undefined && !vi.isFakeTimers() ? lastLoggedTime(world, fakeStart) : world.clock.now();
        try {
          await world.stop();
        } finally {
          if (ownTimers) vi.useRealTimers();
        }
      }
    },
    radio: async ({ world, mockRadioOptions }, use) => {
      const o = mergeTestOptions(defaults, mockRadioOptions);
      await use(world.radio(o.radio ?? { name: 'Base' }));
    },
    transport: async ({ radio }, use) => {
      const transport = radio.connectInProcess();
      try {
        await use(transport);
      } finally {
        await transport.close();
      }
    },
  });
}

// ---------------------------------------------------------------------------------------------
// Matchers
// ---------------------------------------------------------------------------------------------

/**
 * Synchronous assertions over what already happened (use `radio.expectCommand` / `waitForPush` to wait, or
 * `await expect.poll(() => radio).toHavePushed(...)`):
 * - `expect(radio).toHaveReceivedCommand(name, partial?, opts?)` — some logged command (meshcore-ts aliases allowed)
 *   matches;
 * - `expect(radio).toHavePushed(name, partial?, opts?)` — some logged push (code ≥ 0x80) matches;
 * - `expect(radio).toHaveResponded(name, partial?, opts?)` — some logged response (code < 0x80: `OK`, `ERR`, `SENT`,
 *   …) matches, e.g. `toHaveResponded('ERR', { errCode: ERR_CODE.NOT_FOUND })`;
 * - `expect(worldOrNode).toHaveSentOnAir(payloadType, partial?)` — some `world.onAir` entry (from that node when a
 *   node is given) with that PAYLOAD_TYPE name matches `partial` (an `OnAirEntry` partial or predicate);
 * - `expect(worldOrNode).toHaveHeard(payloadType, partial?)` — some `world.delivered` copy (delivered to that node
 *   when a node is given) of a transmission with that PAYLOAD_TYPE name matches `partial` (an `OnAirEntry` partial,
 *   or a predicate over the whole `DeliveryEvent`, to check `snr` / `rssi`). Dropped copies were not heard.
 * A `ServeHandle` (or anything with `.radio` / `.world`) works as the receiver too. Failure messages list the
 * decoded entries of that type (or, when there were none, a count of what was seen). `.not` works. Partials
 * follow `DeepPartial` rules (`Uint8Array` byte-wise, objects recursive, functions are predicates, at the top level or
 * for one field; asymmetric matchers like `expect.stringMatching(…)` work at any depth). The three radio
 * matchers take {@link LogMatcherOptions}: `{ since: 'mark' }` checks only the frames after the radio's latest
 * `radio.frameLog.mark()` (a mark object: after that mark), e.g.
 * `expect(radio).not.toHaveReceivedCommand('GET_CONTACTS', undefined, { since: 'mark' })`. The two on-air matchers take
 * no `since` (marks belong to a radio's frame log, not to `world.onAir` / `world.delivered`).
 */
export interface MeshcoreMatchers<R = void> {
  toHaveReceivedCommand<N extends CommandName>(type: N, match?: Matcher<CommandOfName<N>>, opts?: LogMatcherOptions): R;
  toHavePushed<K extends PushType>(type: K, match?: Matcher<FrameOf<K>>, opts?: LogMatcherOptions): R;
  toHaveResponded<K extends ResponseType>(type: K, match?: Matcher<FrameOf<K>>, opts?: LogMatcherOptions): R;
  toHaveSentOnAir(
    payloadType: PayloadTypeName | 'UNKNOWN',
    match?: DeepPartial<OnAirEntry> | ((e: OnAirEntry) => boolean) | AsymmetricMatcherLike,
  ): R;
  toHaveHeard(
    payloadType: PayloadTypeName | 'UNKNOWN',
    match?: DeepPartial<OnAirEntry> | ((e: DeliveryEvent) => boolean) | AsymmetricMatcherLike,
  ): R;
}

declare module 'vitest' {
  // No type parameters on purpose: a declaration without any merges with Vitest 4's `Matchers<T = any>` and
  // Vitest 5's `Matchers<R = …, T = unknown>` alike (every declaration of an interface must declare between the
  // required and the total number of type parameters, with the same names; both majors default all of theirs), so
  // the matchers type-check on both.
  interface Matchers extends MeshcoreMatchers {}

  interface ProvidedContext {
    /** Set by `createGlobalSetup` (read with `inject('meshcoreMockRadio')` or `injectMockRadio()`). */
    meshcoreMockRadio: ProvidedMockRadio;
  }
}

/** `this` inside a matcher (the bit of Vitest's `MatcherState` used here). */
interface MatcherThis {
  readonly isNot?: boolean;
}

/** The matcher implementations, for `expect.extend(meshcoreMatchers)`. */
export const meshcoreMatchers = {
  toHaveReceivedCommand(this: MatcherThis, received: unknown, type: string, match?: unknown, opts?: LogMatcherOptions) {
    return checks.toHaveReceivedCommand(received, type, match, this.isNot === true, opts);
  },
  toHavePushed(this: MatcherThis, received: unknown, type: string, match?: unknown, opts?: LogMatcherOptions) {
    return checks.toHavePushed(received, type, match, this.isNot === true, opts);
  },
  toHaveResponded(this: MatcherThis, received: unknown, type: string, match?: unknown, opts?: LogMatcherOptions) {
    return checks.toHaveResponded(received, type, match, this.isNot === true, opts);
  },
  toHaveSentOnAir(this: MatcherThis, received: unknown, payloadType: string, match?: unknown) {
    return checks.toHaveSentOnAir(received, payloadType, match, this.isNot === true);
  },
  toHaveHeard(this: MatcherThis, received: unknown, payloadType: string, match?: unknown) {
    return checks.toHaveHeard(received, payloadType, match, this.isNot === true);
  },
};

let installed = false;

/** `expect.extend(meshcoreMatchers)` once (idempotent). The fixtures call it; plain tests may too. */
export function installMatchers(): void {
  if (installed) return;
  expect.extend(meshcoreMatchers);
  installed = true;
}

/**
 * A `TestAPI` created on first use. Vitest 5's `test.extend` needs a running test file (it looks up the current
 * suite), so creating it at import time would break `import { createGlobalSetup } from '…/vitest'` in a
 * `globalSetup` file; every call and property access goes to the real `TestAPI`, built on demand.
 */
function lazyTestAPI<T>(create: () => TestAPI<T>): TestAPI<T> {
  let real: TestAPI<T> | undefined;
  const get = (): TestAPI<T> => {
    real ??= create();
    return real;
  };
  const target = (() => undefined) as unknown as TestAPI<T>;
  return new Proxy(target, {
    apply: (_t, thisArg, args) => Reflect.apply(get() as unknown as (...a: unknown[]) => unknown, thisArg, args),
    get: (_t, key) => Reflect.get(get(), key),
    has: (_t, key) => Reflect.has(get(), key),
    set: (_t, key, value) => Reflect.set(get(), key, value),
  });
}

/** `createMockRadioTest()` with the defaults (created on first use). */
export const test: TestAPI<MockRadioFixtures> = lazyTestAPI(() => createMockRadioTest());

// Install the matchers at import so `expect(radio).toHavePushed(…)` also works in tests that use no fixture.
// (Harmless where no test runs, e.g. a globalSetup file.)
try {
  installMatchers();
} catch {
  // not inside a Vitest worker: the fixtures install them on first use
}

// ---------------------------------------------------------------------------------------------
// Global setup (e2e suites against a served scenario)
// ---------------------------------------------------------------------------------------------

/** What `createGlobalSetup` provides to tests: host, ports and URLs (plain data). */
export interface ProvidedMockRadio extends MockRadioAddress {}

/** The part of Vitest's global-setup argument used here (Vitest 4/5 `TestProject`). */
export interface GlobalSetupProject {
  provide(key: 'meshcoreMockRadio', value: ProvidedMockRadio): void;
  /** When present, a relative scenario path resolves against `config.root`. */
  readonly config?: { readonly root?: string };
}

/**
 * A Vitest `globalSetup` module body:
 *
 * ```ts
 * // vitest.global-setup.ts  (vitest.config: test.globalSetup: ['./vitest.global-setup.ts'])
 * import { createGlobalSetup } from '@andyshinn/meshcore-mock-radio/vitest';
 * export default createGlobalSetup('scenarios/e2e.yaml', { tcp: 0 });
 * // in a test: const { tcpPort } = injectMockRadio();
 * ```
 *
 * Starts `serve({ scenario, clock: 'real', ...opts })` once for the run — both TCP and WebSocket on ephemeral
 * ports when neither `tcp` nor `ws` is given — `project.provide`s the address ({@link ProvidedMockRadio}) and
 * returns the teardown (`close()`). A relative scenario path resolves against the project root.
 */
export function createGlobalSetup(
  scenario: ScenarioSource,
  opts: MockRadioServeOptions = {},
): (project: GlobalSetupProject) => Promise<() => Promise<void>> {
  return async (project) => {
    const root = project.config?.root;
    const source =
      typeof scenario === 'string' && root !== undefined && !isAbsolute(scenario) ? resolve(root, scenario) : scenario;
    const server = await startMockRadio(source, opts);
    try {
      project.provide('meshcoreMockRadio', { ...server.address });
    } catch (err) {
      await server.close();
      throw err;
    }
    return () => server.close();
  };
}

/** `inject('meshcoreMockRadio')` with a clear error when the global setup is missing. */
export function injectMockRadio(): ProvidedMockRadio {
  const provided = inject('meshcoreMockRadio') as ProvidedMockRadio | undefined;
  if (provided === undefined || provided === null) {
    throw new Error(
      'meshcore-mock-radio: nothing provided under "meshcoreMockRadio". Add a global setup file that does ' +
        "`export default createGlobalSetup('path/to/scenario.yaml')` and list it in `test.globalSetup`.",
    );
  }
  return provided;
}

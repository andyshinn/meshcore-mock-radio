/**
 * Start / stop a served scenario for test-runner adapters (DESIGN §12a): the shared core of the Vitest
 * `createGlobalSetup` and the Playwright worker fixture. Runner-agnostic (no test-runner import).
 */
import { fileURLToPath } from 'node:url';
import type { ScenarioFile } from '../scenario/types.js';
import { type ServeHandle, type ServeOptions, serve } from '../serve/index.js';

/** A scenario path (relative to the process cwd), a `file:` URL, or a parsed scenario. */
export type ScenarioSource = string | URL | ScenarioFile;

/** Serve options for the adapters: everything but `scenario`. */
export type MockRadioServeOptions = Omit<ServeOptions, 'scenario'>;

/** Where clients connect. Plain data (structured-clone / JSON safe), e.g. for Vitest `provide`. */
export interface MockRadioAddress {
  /** Host the listeners are bound to (`127.0.0.1` unless `tcp` / `ws` options name another). */
  host: string;
  tcpPort?: number;
  /** `tcp://host:port`. */
  tcpUrl?: string;
  wsPort?: number;
  /** `ws://host:port/path`. */
  wsUrl?: string;
}

/** A running server: the `ServeHandle` plus its address flattened (`tcpPort`, `wsPort`, …). */
export interface MockRadioServer extends ServeHandle, MockRadioAddress {
  /** The address as plain data. */
  readonly address: MockRadioAddress;
}

function hostOf(url: string | undefined): string | undefined {
  if (url === undefined) return undefined;
  try {
    const h = new URL(url).hostname;
    return h.startsWith('[') && h.endsWith(']') ? h.slice(1, -1) : h;
  } catch {
    return undefined;
  }
}

/** The address of a serve handle. */
export function addressOf(handle: Pick<ServeHandle, 'ports' | 'urls'>): MockRadioAddress {
  const host = hostOf(handle.urls.tcp) ?? hostOf(handle.urls.ws) ?? '127.0.0.1';
  const a: MockRadioAddress = { host };
  if (handle.ports.tcp !== undefined) a.tcpPort = handle.ports.tcp;
  if (handle.urls.tcp !== undefined) a.tcpUrl = handle.urls.tcp;
  if (handle.ports.ws !== undefined) a.wsPort = handle.ports.ws;
  if (handle.urls.ws !== undefined) a.wsUrl = handle.urls.ws;
  return a;
}

/**
 * The serve options the adapters use: the real clock (DESIGN §9) and, when neither `tcp` nor `ws` is given, both
 * listeners on ephemeral ports (127.0.0.1 by default; parallel workers never collide).
 */
export function resolveServeOptions(scenario: ScenarioSource, opts: MockRadioServeOptions = {}): ServeOptions {
  const file = scenario instanceof URL ? fileURLToPath(scenario) : scenario;
  const ports = opts.tcp === undefined && opts.ws === undefined ? { tcp: 0, ws: 0 } : {};
  return { clock: 'real', ...ports, ...opts, scenario: file };
}

/**
 * The handle, seen through a proxy that adds its flattened address (`address`, `host`, `tcpPort`, …); every other
 * property and method is the handle's own (methods bound to it), so new `ServeHandle` fields pass through.
 */
export function withAddress(handle: ServeHandle): MockRadioServer {
  const address = addressOf(handle);
  const extra: Record<string, unknown> = { address, ...address };
  return new Proxy(handle, {
    get(target, key) {
      if (typeof key === 'string' && Object.hasOwn(extra, key)) return extra[key];
      const v: unknown = Reflect.get(target, key, target);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    },
    has(target, key) {
      return (typeof key === 'string' && Object.hasOwn(extra, key)) || Reflect.has(target, key);
    },
  }) as MockRadioServer;
}

/**
 * `serve(resolveServeOptions(scenario, opts))`, returned with its address. Rejects with a clear message when the
 * scenario is missing; scenario validation errors propagate from `serve` unchanged.
 */
export async function startMockRadio(
  scenario: ScenarioSource | undefined,
  opts: MockRadioServeOptions = {},
): Promise<MockRadioServer> {
  if (scenario === undefined || scenario === '') {
    throw new TypeError('meshcore-mock-radio: no scenario given (pass a .yaml / .json path or a parsed scenario)');
  }
  const handle = await serve(resolveServeOptions(scenario, opts));
  return withAddress(handle);
}

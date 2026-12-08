/**
 * Repeater CLI (DESIGN §5.3, docs/M3-CONTRACTS.md §2.8): `MyMesh::handleCommand` (fw:
 * simple_repeater-MyMesh.cpp:1198-1287) + `CommonCLI::handleCommand` (fw: helpers-CommonCLI.cpp:183-484) +
 * `CommonRadioPrefs::handleCommand` (./radioPrefs.ts).
 *
 * Only reply strings come from here; transport (ACK, replay checks, the CLI_DATA reply datagram and its delay) is
 * repeater-core's `src/world/repeater/text.ts`.
 */
import type { MeshStats } from '../../../mesh/types.js';
import { displayRaw } from '../../../packet/text.js';
import type { RepeaterNode } from '../../nodes/repeater.js';
import { isPromiseLike, type ReplyValue, unwrapReply } from '../deferred.js';
import { formatNeighborsReply, removeNeighbours } from '../neighbours.js';
import type { RepeaterCliEvent, RepeaterContext } from '../types.js';
import { COMMAND_TABLE } from './commands.js';
import { regionLoadLine } from './region.js';
import type {
  CliCallbacks,
  CliCommand,
  CliContext,
  CliInvocation,
  CliNode,
  CliOverride,
  CliOverrideContext,
} from './types.js';

export { CLI_ADVERT_DELAY_MS, CLKREBOOT_EPOCH, COMMON_CLI_TABLE, GET_ACL_COMMAND, SETPERM_COMMAND } from './commands.js';
export {
  byteLength,
  cAtof,
  cAtoi,
  cStrtof,
  formatClock,
  ftoa,
  ftoa3,
  fwAtoi,
  fwFromHex,
  fwToHex,
  parseTextParts,
} from './format.js';
export { savePrefs } from './prefs.js';
export {
  handleRadioPrefsCommand,
  RADIO_PREFS_COMMANDS,
  type RadioPrefsCommand,
  runRadioPrefsCommand,
} from './radioPrefs.js';
export { regionLoadLine, startRegionsLoad } from './region.js';
export type * from './types.js';

/** CommonCLI's reply for a command no branch matched (fw: helpers-CommonCLI.cpp:482). */
export const UNKNOWN_COMMAND_REPLY = 'Unknown command';

/** Prefix of the reply for real-but-unimplemented commands (DESIGN §5.3). */
export const NOT_IMPLEMENTED_PREFIX = 'mock: not implemented: ';

/**
 * The ordered command table (firmware branch order). Every CommonCLI / simple_repeater command appears here —
 * implemented, or flagged `notImplemented` — so a client catalog can be cross-checked against `name`s.
 */
export const CLI_COMMANDS: readonly CliCommand[] = COMMAND_TABLE;

/**
 * simple_repeater's `CommonCLICallbacks` (fw: simple_repeater-MyMesh.h): the neighbour table and `clearStats`
 * (fw: simple_repeater-MyMesh.cpp:1192-1196: radio + Dispatcher + tables counters, `Dispatcher::resetStats` also
 * clears `_err_flags`, fw: Dispatcher.h:190-193).
 */
function repeaterCallbacks(node: RepeaterNode): CliCallbacks {
  return {
    get stats() {
      return node.context.stats;
    },
    formatNeighborsReply: () => formatNeighborsReply(node.state, node.rtc.now()),
    removeNeighbor: (key) => {
      removeNeighbours(node.state, key);
    },
    clearStats: () => {
      const mesh = node.context.mesh as unknown as { resetStats?: () => void };
      if (typeof mesh.resetStats === 'function') mesh.resetStats();
      else {
        const stats = node.context.stats as MeshStats;
        for (const k of Object.keys(stats) as (keyof MeshStats)[]) if (k !== 'lastSnr' && k !== 'lastRssi') stats[k] = 0;
      }
      node.state.errFlags = 0;
    },
  };
}

/** Build the `CliContext` a command runs with on `node` (the `repeater` context is resolved lazily). */
export function createCliContext(node: RepeaterNode, inv: CliInvocation): CliContext {
  const warn = (message: string, details?: unknown) => node.world.warn(node.id, message, details);
  return {
    node,
    state: node.state,
    callbacks: repeaterCallbacks(node),
    get repeater(): RepeaterContext {
      return node.context;
    },
    senderTimestamp: inv.senderTimestamp,
    client: inv.client,
    clock: node.world.clock,
    rtc: node.rtc,
    warn,
    reboot: (opts) => node.reboot(opts?.clockReset ? { clockReset: true } : {}),
    notImplemented: (command) => {
      warn(`repeater CLI: not implemented: ${command}`, { command });
      return `${NOT_IMPLEMENTED_PREFIX}${command}`;
    },
  };
}

/**
 * Walk the built-in table (no overrides, no prefix handling): the first entry whose `match` is true runs; no match
 * → "Unknown command" (fw: helpers-CommonCLI.cpp:481-483). `undefined` = no reply.
 */
export function runBuiltin(command: string, ctx: CliContext): string | undefined {
  const cmd = findCliCommand(command, ctx);
  if (!cmd) return UNKNOWN_COMMAND_REPLY;
  return cmd.run(command, ctx);
}

/** The table entry `command` dispatches to (undefined = "Unknown command"). */
export function findCliCommand(command: string, ctx: CliContext): CliCommand | undefined {
  return (ctx.commands ?? CLI_COMMANDS).find((c) => c.match(command, ctx));
}

/** Longest override key K with `command === K || command.startsWith(K + ' ')` (docs/M3-CONTRACTS.md §2.9). */
function findOverride(node: CliNode, command: string): { key: string; fn: CliOverride<CliNode> } | undefined {
  let best: { key: string; fn: CliOverride<CliNode> } | undefined;
  for (const [key, handler] of node.cliHandlers) {
    const fn = handler as CliOverride<CliNode>; // the map holds overrides typed for `node`'s own class
    if (command !== key && !command.startsWith(`${key} `)) continue;
    if (!best || key.length > best.key.length) best = { key, fn };
  }
  return best;
}

/** What one CLI line produced: the command (prefix stripped), the reply (`undefined` = none) and its extra delay. */
export interface CliResult {
  command: string;
  reply: string | undefined;
  /** Extra delay of the reply in ms (an override's `{ reply, delay }`), on top of CLI_REPLY_DELAY. 0 = none. */
  delayMs: number;
}

const isString = (v: unknown): v is string => typeof v === 'string';

/**
 * Run one CLI line with an explicit context (what `runCli` does after building it). Steps, in firmware order:
 * 1. `region load` mode active → feed the line to the loader (fw: simple_repeater-MyMesh.cpp:1199-1230);
 * 2. skip leading spaces; a `XX|` prefix (len > 4, `command[2] == '|'`) is reflected into the reply
 *    (fw: :1233-1240);
 * 3. per-node overrides (`node.cliHandlers`) — an override answering `{ reply, delay }` sets `delayMs`, one
 *    returning a promise makes the result a promise;
 * 4. the build's `handleCustomCommand` (`ctx.customCommand`, the sensor's `cliHandler`);
 * 5-7. the built-in table (`ctx.commands`: the repeater's `setperm` / `get acl` / `discover.neighbors` or the
 *    sensor's `setperm` / `get acl` / `io`, then radio prefs and CommonCLI), else "Unknown command".
 * Returns the reply and the stripped command. Does not emit the `'cli'` event.
 */
export function executeCli(text: string, ctx: CliContext): CliResult | Promise<CliResult> {
  if (ctx.state.regionLoad) {
    const reply = regionLoadLine(ctx.state, text); // fw: :1199-1231 (before prefix / space handling)
    return { command: text, reply: reply === '' ? undefined : reply, delayMs: 0 }; // `reply[0] = 0` → nothing sent
  }
  let command = text.replace(/^ +/, ''); // fw: :1233
  let prefix = '';
  if (command.length > 4 && command[2] === '|') {
    prefix = command.slice(0, 3); // fw: :1235-1239 reflect the prefix back
    command = command.slice(3);
  }

  const override = findOverride(ctx.node, command);
  if (override) {
    const octx: CliOverrideContext<CliNode> = Object.assign(Object.create(ctx) as CliContext, {
      command,
      runDefault: () => runBuiltin(command, ctx),
    }) as CliOverrideContext<CliNode>;
    const out = override.fn(command.slice(override.key.length).trim(), octx);
    const finish = (value: ReplyValue<string>): CliResult => {
      const { reply, delayMs } = unwrapReply(value, isString, `repeater CLI override "${override.key}"`);
      // An override returning nothing sends nothing (timeout testing), prefix or not.
      return { command, reply: reply === undefined ? undefined : prefix + reply, delayMs };
    };
    return isPromiseLike(out) ? Promise.resolve(out).then(finish) : finish(out);
  }

  const custom = ctx.customCommand?.(command); // fw: simple_sensor-SensorMesh.cpp:460-462
  if (custom !== undefined) {
    const full = prefix + custom;
    return { command, reply: full === '' ? undefined : full, delayMs: 0 };
  }

  const entry = findCliCommand(command, ctx);
  if (!entry) return { command, reply: prefix + UNKNOWN_COMMAND_REPLY, delayMs: 0 }; // fw: helpers-CommonCLI.cpp:482
  const reply = entry.run(command, ctx);
  // noReply commands (reboot, poweroff) never return in firmware: nothing is sent, not even the prefix.
  if (entry.flags?.noReply) return { command, reply: undefined, delayMs: 0 };
  // Firmware sends `reply` when non-empty; with a prefix the reply is at least the prefix (fw: :1236-1238).
  const full = prefix + (reply ?? '');
  return { command, reply: full === '' ? undefined : full, delayMs: 0 };
}

/**
 * `executeCli` on `node` with a fresh context; emits the node's `'cli'` event once the reply is known (at once, or
 * when an async override settles — not on a rejection, which the returned promise carries).
 */
export function runCliResult(node: RepeaterNode, text: string, inv: CliInvocation): CliResult | Promise<CliResult> {
  return executeCliWithEvent(text, createCliContext(node, inv), inv, (e) => node.emit('cli', e));
}

/**
 * `executeCli` with `ctx`, then `emit` the `'cli'` event once the reply is known (at once, or when an async override
 * settles — not on a rejection, which the returned promise carries). Shared by the repeater and the sensor.
 */
export function executeCliWithEvent(
  text: string,
  ctx: CliContext,
  inv: CliInvocation,
  emitEvent: (e: RepeaterCliEvent) => void,
): CliResult | Promise<CliResult> {
  const result = executeCli(text, ctx);
  const emit = (r: CliResult): CliResult => {
    emitEvent({
      command: displayRaw(r.command),
      reply: r.reply === undefined ? undefined : displayRaw(r.reply),
      senderTimestamp: inv.senderTimestamp,
      ...(inv.client ? { client: inv.client } : {}),
      ...(r.delayMs > 0 ? { delayMs: r.delayMs } : {}),
    });
    return r;
  };
  return isPromiseLike(result) ? result.then(emit) : emit(result);
}

/**
 * Run one CLI line on `node` and return the reply text (`undefined` = no reply). Steps, in firmware order:
 * 1. `region load` mode active → feed the line to the loader (fw: simple_repeater-MyMesh.cpp:1199-1230);
 * 2. skip leading spaces; a `XX|` prefix (len > 4, `command[2] == '|'`) is reflected into the reply
 *    (fw: :1233-1240);
 * 3. per-node overrides (`node.cliHandlers`): longest key K with `command === K || command.startsWith(K + ' ')`
 *    wins; it gets `args = command.slice(K.length).trim()` and a `runDefault()` for steps 4-6;
 * 4. repeater commands `setperm`, `get acl` (serial only), `discover.neighbors` (fw: :1242-1283);
 * 5. `CommonRadioPrefs` commands (./radioPrefs.ts), then the CommonCLI chain (`CLI_COMMANDS`);
 * 6. nothing matched → "Unknown command".
 * Emits the node's `'cli'` event with the result. An override's `delay` is ignored here (it only delays a reply sent
 * over the air); an override returning a promise throws a `TypeError` — use `runCliResult` / `RepeaterNode.cliAsync`.
 */
export function runCli(node: RepeaterNode, text: string, inv: CliInvocation): string | undefined {
  const result = runCliResult(node, text, inv);
  if (isPromiseLike(result)) {
    result.then(undefined, () => {}); // the TypeError below is the report
    throw new TypeError(`repeater CLI: the override for "${text}" returned a promise; use cliAsync() instead of cli()`);
  }
  return result.reply === undefined ? undefined : displayRaw(result.reply); // raw bytes shown as U+FFFD
}

/** Names of every table entry flagged `notImplemented` (for catalog cross-checks). */
export function notImplementedCommands(): readonly string[] {
  return CLI_COMMANDS.filter((c) => c.flags?.notImplemented).map((c) => c.name);
}

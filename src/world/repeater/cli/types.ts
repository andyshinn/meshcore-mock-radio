/**
 * Repeater CLI contracts (DESIGN §5.3, docs/M3-CONTRACTS.md §2.8): the command table entry, the context a command
 * runs with, per-test overrides, and the radio-prefs target shared with the companion's own CLI.
 *
 * Type-only module: no runtime code. Architect-owned; additive changes only.
 */
import type { Clock } from '../../../clock/types.js';
import type { NodeRtc } from '../../node.js';
import type { RepeaterNode } from '../../nodes/repeater.js';
import type { ReplyResult } from '../deferred.js';
import type { ClientInfo, RepeaterContext, RepeaterState } from '../types.js';

/** Firmware flags of a CLI command (DESIGN §5.3). */
export interface CliFlags {
  /** Never replies (e.g. `reboot`: `board.reboot()` doesn't return, fw: helpers-CommonCLI.cpp:197-198). */
  readonly noReply?: boolean;
  /** The change only takes effect after a reboot (reply says "reboot to apply"). */
  readonly rebootRequired?: boolean;
  /** Changes identity, wipes data or takes the node down (`erase`, `set prv.key`, `reboot`, `password`). */
  readonly destructive?: boolean;
  /** Firmware only accepts it from the serial console (`sender_timestamp == 0`); remotely it falls through. */
  readonly serialOnly?: boolean;
  /** A real firmware command the mock does not implement: replies `mock: not implemented: <cmd>` + warning. */
  readonly notImplemented?: boolean;
}

/**
 * One entry of the ordered command table. `runCli` walks the table in firmware order (the `memcmp` / `strcmp`
 * chain of simple_repeater-MyMesh.cpp:1235-1286 then helpers-CommonCLI.cpp:183-484) and runs the first entry whose
 * `match` is true — so prefix quirks (`rebootX` → `reboot`) behave like firmware.
 */
export interface CliCommand {
  /** Canonical name, e.g. `'neighbors'`, `'clock sync'`, `'get'`, `'set'`, `'region'`. Unique in the table. */
  readonly name: string;
  /** Firmware match on the command (leading spaces and any `XX|` prefix already stripped). */
  match(command: string, ctx: CliContext): boolean;
  /** The reply text; `undefined` or `''` = no reply. */
  run(command: string, ctx: CliContext): string | undefined;
  readonly flags?: CliFlags;
  /** `file:line` of the firmware branch (documentation / catalog cross-check). */
  readonly fw?: string;
}

/** What a command runs with. */
export interface CliContext {
  readonly node: RepeaterNode;
  readonly state: RepeaterState;
  /** Send primitives (adverts, discover requests) and timers. */
  readonly repeater: RepeaterContext;
  /** The command's sender timestamp; 0 = serial console (enables `serialOnly` commands). */
  readonly senderTimestamp: number;
  /** The admin client that sent it (undefined for the console / `rpt.cli()`). */
  readonly client: ClientInfo | undefined;
  readonly clock: Clock;
  readonly rtc: NodeRtc;
  /** World warning with the node as source. */
  warn(message: string, details?: unknown): void;
  /**
   * `board.reboot()`: the node goes offline now (anything queued, e.g. the CLI reply, is lost) and comes back after
   * the node's `rebootDelay` (see `RepeaterNode.reboot`). `clockReset` = `clkreboot` (RTC → 1715770351 first,
   * fw: helpers-CommonCLI.cpp:198-201).
   */
  reboot(opts?: { clockReset?: boolean }): void;
  /** Returns `mock: not implemented: <command>` and emits a warning (DESIGN §5.3). */
  notImplemented(command: string): string;
}

/** Context of a per-test override: the command text and the built-in behaviour. */
export interface CliOverrideContext extends CliContext {
  /** The full command (prefix stripped). */
  readonly command: string;
  /** Run the built-in table for this command and return its reply (lets an override wrap the default). */
  runDefault(): string | undefined;
}

/**
 * A per-test CLI override (`rpt.onCli(key, fn)`, `rpt.on('cli', key, fn)`). `args` = the command text after the
 * override key, trimmed. Return the reply, or `undefined` / `null` for no reply (silence → client timeout), or
 * `{ reply, delay }` to answer late (on top of CLI_REPLY_DELAY, on the world clock), or a promise of any of these
 * (the reply goes out once it settles; a rejection is a warning and no reply). Delays and promises only matter
 * for remote commands: the console (`rpt.cli()`) returns the reply at once.
 */
export type CliOverride = (args: string, ctx: CliOverrideContext) => ReplyResult<string>;

/** How `runCli` was invoked. */
export interface CliInvocation {
  /** 0 = serial console. */
  senderTimestamp: number;
  client?: ClientInfo;
}

/**
 * Radio prefs reachable through `CommonRadioPrefs::handleCommand` (upstream src/helpers/CommonRadioPrefs.cpp:30-232
 * @ repeater-v1.18.0; not in the fetched set). Both the repeater CLI (over `RepeaterPrefs`) and the companion's own CLI
 * (RUN_CLI_COMMAND / remote CLI, over `RadioPrefs`) implement this target.
 */
export interface RadioPrefsTarget {
  freq: number;
  bw: number;
  sf: number;
  cr: number;
  airtimeFactor: number;
  cadEnabled: boolean;
  interferenceThreshold: number;
  rxBoostedGain: boolean;
  txPowerDbm: number;
  rxDelayBase: number;
  /** Stored secs / 4. */
  agcResetInterval: number;
  pathHashMode: number;
  multiAcks: number;
  txDelayFactor: number;
  directTxDelayFactor: number;
  radioFemRxgain: number;
  radioFemTxgain: number;
  /** `radio_driver.setRxBoostedGainMode()` result for `set radio.rxgain` (mock default true). */
  readonly rxGainSupported?: boolean;
}

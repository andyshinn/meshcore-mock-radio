/**
 * Command dispatch: the mock's `MyMesh::handleCmdFrame` (fw: companion_radio-MyMesh.cpp:1055-2062) split into
 * decode (src/codec), a merged handler registry (src/radio/handlers/*.ts) and the error rules of
 * docs/M2-CONTRACTS.md §3.6.
 */

import { isCodecError } from '../codec/errors.js';
import { type Command, type CommandType, decodeCommand } from '../codec/index.js';
import type { CodecContext } from '../codec/types.js';
import { ERR_CODE } from '../constants/companion.js';
import type { RadioContext } from './context.js';
import { handlers as channelHandlers } from './handlers/channels.js';
import { handlers as contactHandlers } from './handlers/contacts.js';
import { handlers as deviceHandlers } from './handlers/device.js';
import { handlers as messagingHandlers } from './handlers/messaging.js';
import { handlers as remoteHandlers } from './handlers/remote.js';
import type { Handler, HandlerMap, RadioProfile } from './types.js';

/**
 * Merge handler groups. A command defined by two groups throws (contract: duplicate = load-time error).
 * Groups that are missing or not objects are skipped, so a placeholder module never breaks the registry.
 */
export function mergeHandlers(groups: Readonly<Record<string, HandlerMap | undefined>>): HandlerMap {
  const out: Record<string, unknown> = {};
  const owner: Record<string, string> = {};
  for (const [group, map] of Object.entries(groups)) {
    if (map === undefined || map === null || typeof map !== 'object') continue;
    for (const [type, fn] of Object.entries(map)) {
      if (typeof fn !== 'function') continue;
      if (Object.hasOwn(out, type)) {
        throw new Error(`radio handlers: ${type} is defined by both ${owner[type]} and ${group}`);
      }
      out[type] = fn;
      owner[type] = group;
    }
  }
  return out as HandlerMap;
}

/** Every built-in command handler (device + contacts + channels + messaging + remote). */
export const HANDLERS: HandlerMap = mergeHandlers({
  'handlers/device.ts': deviceHandlers,
  'handlers/contacts.ts': contactHandlers,
  'handlers/channels.ts': channelHandlers,
  'handlers/messaging.ts': messagingHandlers,
  'handlers/remote.ts': remoteHandlers,
});

/** Look up a handler with its precise type. */
export function getHandler<K extends CommandType>(map: HandlerMap, type: K): Handler<K> | undefined {
  return map[type] as Handler<K> | undefined;
}

/** True for the world's `StrictModeError` (checked by name to avoid an import cycle with src/world). */
export function isStrictModeError(err: unknown): boolean {
  return err instanceof Error && err.name === 'StrictModeError';
}

/** What `dispatchCommand` needs from the radio. */
export interface DispatchEnv {
  readonly codec: CodecContext;
  readonly profile: RadioProfile;
  readonly handlers: HandlerMap;
  /** Log the inbound frame (decoded command, or undefined + error when it did not decode). */
  logIn(command: Command | undefined, error?: string): void;
  /** Reply ERR(errCode) to the requesting connection. */
  replyErr(errCode: number): void;
  /** Radio warning (throws `StrictModeError` in strict mode). */
  warn(message: string, details?: unknown): void;
  /** Per-command context. */
  context(command: Command): RadioContext;
}

/**
 * Handle one command frame (docs/M2-CONTRACTS.md §3.6):
 * 1. decode; `CodecError` with errCode → ERR(errCode) (malformed → UNSUPPORTED_CMD,
 *    fw: companion_radio-MyMesh.cpp:2059-2060), without → no reply + warning;
 * 2. command not in `profile.commands` → ERR UNSUPPORTED_CMD (no warning: firmware behaviour);
 * 3. no handler → ERR UNSUPPORTED_CMD + warning `mock: not implemented: <TYPE>`;
 * 4. run the handler: thrown `CodecError` with errCode → ERR(errCode); `StrictModeError` → rethrow; anything
 *    else → warning `handler <TYPE> threw: <message>` (rethrown in strict mode by `warn`), no reply.
 * Resolves once the handler settled.
 */
export async function dispatchCommand(bytes: Uint8Array, env: DispatchEnv): Promise<void> {
  let command: Command;
  try {
    command = decodeCommand(bytes, env.codec);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    env.logIn(undefined, message);
    if (isCodecError(err) && err.errCode !== undefined) {
      env.replyErr(err.errCode);
    } else {
      env.warn(`undecodable command frame: ${message}`, { bytes });
    }
    return;
  }
  env.logIn(command);

  if (env.profile.commands !== undefined && !env.profile.commands.has(command.type)) {
    env.replyErr(ERR_CODE.UNSUPPORTED_CMD); // fw: companion_radio-MyMesh.cpp:2059-2060
    return;
  }

  const handler = getHandler(env.handlers, command.type) as Handler<CommandType> | undefined;
  if (handler === undefined) {
    env.replyErr(ERR_CODE.UNSUPPORTED_CMD); // fw: companion_radio-MyMesh.cpp:2059-2060
    env.warn(`mock: not implemented: ${command.type}`);
    return;
  }

  try {
    await handler(command as never, env.context(command));
  } catch (err) {
    if (isStrictModeError(err)) throw err;
    if (isCodecError(err) && err.errCode !== undefined) {
      env.replyErr(err.errCode);
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    env.warn(`handler ${command.type} threw: ${message}`, err);
  }
}

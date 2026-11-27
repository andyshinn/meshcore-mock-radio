/**
 * Companion frame codec — dispatcher over the feature codecs (device.ts, contacts.ts, remote.ts).
 *
 * Frame shape (fw: companion_radio-MyMesh.cpp:1055 `handleCmdFrame`, :153-169 `writeOKFrame`/`writeErrFrame`):
 * byte 0 is the code, the rest is the body. Commands (client → radio) use the CMD namespace; frames
 * (radio → client) share one namespace where codes < 0x80 are responses and >= 0x80 are pushes
 * (fw: companion_radio-MyMesh.cpp:75-133). The dispatcher reads/writes byte 0; each feature codec owns
 * the body (see `./types`).
 *
 * The registries are built and cross-checked at module load: a duplicate code or type across feature
 * files, or a codec whose code disagrees with the constant of its `type` name (looked up in RESP or PUSH
 * per the frame's `kind`), throws immediately.
 */
import { CMD, ERR_CODE, isPushCode, PUSH, RESP } from '../constants/companion.js';
import { ByteReader, ByteWriter } from '../util/bytes.js';
import type { ContactsCommand, ContactsFrame } from './contacts.js';
import { contactsCommandCodecs, contactsFrameCodecs } from './contacts.js';
import type { DeviceCommand, DeviceFrame } from './device.js';
import { deviceCommandCodecs, deviceFrameCodecs } from './device.js';
import { CodecError } from './errors.js';
import type { RemoteCommand, RemoteFrame } from './remote.js';
import { remoteCommandCodecs, remoteFrameCodecs } from './remote.js';
import { type CodecContext, type CommandCodec, DEFAULT_CODEC_CONTEXT, type FrameCodec, type FrameKind } from './types.js';

export { pathByteLength, rssiToWire, snrFromWire, snrToWire } from './common.js';
export * from './contacts.js';
export * from './device.js';
export * from './errors.js';
export * from './remote.js';
export * from './types.js';

// ---------------------------------------------------------------------------------------------
// Unions
// ---------------------------------------------------------------------------------------------

/** Every client → radio command, discriminated by `type` (the CMD key name). */
export type Command = DeviceCommand | ContactsCommand | RemoteCommand;
/** Every radio → client response or push, discriminated by `type` (the RESP / PUSH key name). */
export type Frame = DeviceFrame | ContactsFrame | RemoteFrame;

export type CommandType = Command['type'];
export type FrameType = Frame['type'];
/** The command variant for one `type`, e.g. `CommandOf<'SEND_TXT_MSG'>`. */
export type CommandOf<K extends CommandType> = Extract<Command, { type: K }>;
/** The frame variant for one `type`, e.g. `FrameOf<'SELF_INFO'>`. */
export type FrameOf<K extends FrameType> = Extract<Frame, { type: K }>;

/** Context accepted by the dispatcher: anything omitted comes from `DEFAULT_CODEC_CONTEXT`. */
export type CodecContextInput = Partial<CodecContext>;

// ---------------------------------------------------------------------------------------------
// Registries
// ---------------------------------------------------------------------------------------------

function buildRegistry<C extends { code: number; type: string }>(
  what: string,
  groups: Record<string, readonly C[]>,
  expectedCode: (c: C) => number | undefined,
): { byCode: Map<number, C>; byType: Map<string, C> } {
  const byCode = new Map<number, C>();
  const byType = new Map<string, C>();
  const owner = new Map<C, string>();
  for (const [file, codecs] of Object.entries(groups)) {
    for (const c of codecs) {
      const want = expectedCode(c);
      if (want !== c.code) {
        throw new Error(`codec registry: ${what} ${c.type} in ${file} has code ${c.code}, constant says ${want}`);
      }
      const dupCode = byCode.get(c.code);
      if (dupCode) {
        throw new Error(
          `codec registry: duplicate ${what} code ${c.code} (${dupCode.type} in ${owner.get(dupCode)}, ${c.type} in ${file})`,
        );
      }
      const dupType = byType.get(c.type);
      if (dupType) {
        throw new Error(`codec registry: duplicate ${what} type ${c.type} (${owner.get(dupType)} and ${file})`);
      }
      byCode.set(c.code, c);
      byType.set(c.type, c);
      owner.set(c, file);
    }
  }
  return { byCode, byType };
}

const commands = buildRegistry<CommandCodec<Command>>(
  'command',
  { 'device.ts': deviceCommandCodecs, 'contacts.ts': contactsCommandCodecs, 'remote.ts': remoteCommandCodecs },
  (c) => (Object.hasOwn(CMD, c.type) ? CMD[c.type as keyof typeof CMD] : undefined),
);

const frames = buildRegistry<FrameCodec<Frame>>(
  'frame',
  { 'device.ts': deviceFrameCodecs, 'contacts.ts': contactsFrameCodecs, 'remote.ts': remoteFrameCodecs },
  (c) => {
    // The type name must be a constant in the namespace its kind names (RESP < 0x80, PUSH >= 0x80), so a
    // kind that disagrees with the code fails here too. fw: companion_radio-MyMesh.cpp:75-133
    const table: Record<string, number> = c.kind === 'push' ? PUSH : RESP;
    return Object.hasOwn(table, c.type) ? table[c.type] : undefined;
  },
);

/** Command codecs keyed by CMD code. */
export const commandCodecs: ReadonlyMap<number, CommandCodec<Command>> = commands.byCode;
/** Response and push codecs keyed by RESP / PUSH code. */
export const frameCodecs: ReadonlyMap<number, FrameCodec<Frame>> = frames.byCode;

/** Command codec for a code or a type name. */
export function getCommandCodec<K extends CommandType>(type: K): CommandCodec<CommandOf<K>>;
export function getCommandCodec(codeOrType: number | string): CommandCodec<Command> | undefined;
export function getCommandCodec(codeOrType: number | string): CommandCodec<Command> | undefined {
  return typeof codeOrType === 'number' ? commands.byCode.get(codeOrType) : commands.byType.get(codeOrType);
}

/** Frame codec for a code or a type name. */
export function getFrameCodec<K extends FrameType>(type: K): FrameCodec<FrameOf<K>>;
export function getFrameCodec(codeOrType: number | string): FrameCodec<Frame> | undefined;
export function getFrameCodec(codeOrType: number | string): FrameCodec<Frame> | undefined {
  return typeof codeOrType === 'number' ? frames.byCode.get(codeOrType) : frames.byType.get(codeOrType);
}

/** Command `type` for a CMD code, or undefined when no codec handles it. */
export function commandTypeOf(code: number): CommandType | undefined {
  return commands.byCode.get(code)?.type;
}

/** Frame `type` for a RESP / PUSH code, or undefined when no codec handles it. */
export function frameTypeOf(code: number): FrameType | undefined {
  return frames.byCode.get(code)?.type;
}

/** `'response'` or `'push'` for a known frame code, undefined otherwise. */
export function frameKind(code: number): FrameKind | undefined {
  return frames.byCode.get(code)?.kind;
}

/** True when a string is a command `type` with a codec. */
export function isCommandType(type: string): type is CommandType {
  return commands.byType.has(type);
}

/** True when a string is a frame `type` with a codec. */
export function isFrameType(type: string): type is FrameType {
  return frames.byType.has(type);
}

// ---------------------------------------------------------------------------------------------
// Dispatch
// ---------------------------------------------------------------------------------------------

function resolveCtx(ctx: CodecContextInput | undefined): CodecContext {
  return ctx ? { ...DEFAULT_CODEC_CONTEXT, ...ctx } : DEFAULT_CODEC_CONTEXT;
}

/** Run a body decoder; a short read (RangeError from ByteReader) becomes a CodecError. */
function decodeBody<T>(label: string, errCode: number | undefined, fn: () => T): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof RangeError) throw new CodecError(`${label}: truncated frame (${e.message})`, errCode, { cause: e });
    throw e;
  }
}

/**
 * Decode one client → radio command frame. Trailing bytes beyond a command's layout are ignored, as
 * firmware ignores them.
 *
 * Throws `CodecError` with the ERR_CODE firmware would reply: an unknown code or a frame failing its
 * branch guard falls through to `ERR_CODE_UNSUPPORTED_CMD` (fw: companion_radio-MyMesh.cpp:2059-2060);
 * some branches reply ILLEGAL_ARG (see each codec).
 */
export function decodeCommand(bytes: Uint8Array, ctx?: CodecContextInput): Command {
  if (bytes.length < 1) throw CodecError.unsupported('empty command frame');
  const code = bytes[0] as number;
  const codec = commands.byCode.get(code);
  if (!codec) throw CodecError.unsupported(`unknown command code ${code}`); // fw: companion_radio-MyMesh.cpp:2059-2060
  const c = resolveCtx(ctx);
  // A short read means the firmware guard failed: UNSUPPORTED_CMD. fw: companion_radio-MyMesh.cpp:2060
  return decodeBody(codec.type, ERR_CODE.UNSUPPORTED_CMD, () => codec.decode(new ByteReader(bytes.subarray(1)), c));
}

/** Encode a typed command to frame bytes (code byte + body). Throws `CodecError` (no errCode) on bad input. */
export function encodeCommand(cmd: Command, ctx?: CodecContextInput): Uint8Array {
  const codec = commands.byType.get(cmd.type);
  if (!codec) throw new CodecError(`unknown command type ${String(cmd.type)}`);
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(cmd, w, resolveCtx(ctx));
  return w.finish();
}

/** Decode one radio → client frame (response or push). Throws `CodecError` (no errCode) on bad input. */
export function decodeFrame(bytes: Uint8Array, ctx?: CodecContextInput): Frame {
  if (bytes.length < 1) throw new CodecError('empty frame');
  const code = bytes[0] as number;
  const codec = frames.byCode.get(code);
  if (!codec) throw new CodecError(`unknown ${isPushCode(code) ? 'push' : 'response'} code 0x${code.toString(16)}`);
  const c = resolveCtx(ctx);
  return decodeBody(codec.type, undefined, () => codec.decode(new ByteReader(bytes.subarray(1)), c));
}

/** Encode a typed response or push to frame bytes (code byte + body). Throws `CodecError` on bad input. */
export function encodeFrame(frame: Frame, ctx?: CodecContextInput): Uint8Array {
  const codec = frames.byType.get(frame.type);
  if (!codec) throw new CodecError(`unknown frame type ${String(frame.type)}`);
  const w = new ByteWriter();
  w.u8(codec.code);
  codec.encode(frame, w, resolveCtx(ctx));
  return w.finish();
}

/**
 * `serve` stdin command grammar (DESIGN §9 "accepts stdin commands", docs/M3-CONTRACTS.md §7.3).
 *
 * One command per line; tokens split on whitespace, `"double quoted"` (or `'single quoted'`) tokens may contain
 * spaces and `\"` / `\\` escapes; an unquoted `#` starts a comment.
 *
 *   dm <from> "<text>" [to <node>]          DM from a node (default target: the radio)
 *   post <from> <channel> "<text>"          channel post
 *   post <channel> "<text>" from <from>     (same, alternative order)
 *   advert <node> [zerohop]                 self advert (flood by default)
 *   offline <node> [for <duration>]         take a node offline (optionally come back)
 *   online <node>
 *   reboot <node>                           repeater reboot
 *   link <a> <b> [snr <dB>] [rssi <dBm>]    create / replace a link (defaults 10 / -70)
 *   unlink <a> <b>
 *   cli <node> "<key>" "<reply>"|none [delay <duration>]
 *                                           install a repeater CLI override (`none` = no reply; `delay` = late reply)
 *   wait <duration>                         sleep (real clock) / advance (virtual clock)
 *   nodes                                   list nodes (id, kind, name, online, key prefix)
 *   frames [n]                              print the last n frame-log lines (default 20)
 *   status                                  ports, clients, scenario step, clock
 *   help                                    this text
 *   quit | exit                             close and exit
 *
 * Unquoted text is joined with single spaces (`dm alice hi there` = `dm alice "hi there"`); a trailing
 * `to <node>` (dm) / `from <node>` (post) is always taken as the target / sender — quote the text to avoid that.
 */
import { parseDuration } from '../clock/duration.js';
import type { Duration } from '../clock/types.js';
import type { NodeId } from '../mesh/types.js';

export type ServeCommand =
  | { cmd: 'dm'; from: NodeId; text: string; to?: NodeId }
  | { cmd: 'post'; from: NodeId; channel: string; text: string }
  | { cmd: 'advert'; node: NodeId; flood: boolean }
  | { cmd: 'offline'; node: NodeId; for?: Duration }
  | { cmd: 'online'; node: NodeId }
  | { cmd: 'reboot'; node: NodeId }
  | { cmd: 'link'; a: NodeId; b: NodeId; snr?: number; rssi?: number }
  | { cmd: 'unlink'; a: NodeId; b: NodeId }
  | { cmd: 'cli'; node: NodeId; key: string; reply: string | null; delay?: Duration }
  | { cmd: 'wait'; duration: Duration }
  | { cmd: 'nodes' }
  | { cmd: 'frames'; count: number }
  | { cmd: 'status' }
  | { cmd: 'help' }
  | { cmd: 'quit' };

/** The help text printed by `help` (the grammar above). */
export const SERVE_HELP = `Commands (one per line; quote text with spaces):
  dm <from> "<text>" [to <node>]          DM from a companion (default target: the radio)
  post <from> <channel> "<text>"          channel post from a companion
  post <channel> "<text>" from <from>     (same, alternative order)
  advert <node> [zerohop]                 self advert (flood by default)
  offline <node> [for <duration>]         take a node offline (optionally come back after <duration>)
  online <node>                           bring a node back online
  reboot <node>                           reboot a repeater
  link <a> <b> [snr <dB>] [rssi <dBm>]    create / replace a link (defaults snr 10, rssi -70)
  unlink <a> <b>                          remove a link
  cli <node> "<key>" "<reply>"|none [delay <duration>]
                                          install a repeater CLI override (none = no reply; delay = answer late)
  wait <duration>                         sleep (real clock) / advance (virtual clock), e.g. 5s
  nodes                                   list nodes
  frames [n]                              print the last n frame-log lines (default 20)
  status                                  ports, clients, scenario step, clock
  help                                    this text
  quit | exit                             close and exit`;

const USAGE: Record<ServeCommand['cmd'], string> = {
  dm: 'dm <from> "<text>" [to <node>]',
  post: 'post <from> <channel> "<text>"  or  post <channel> "<text>" from <from>',
  advert: 'advert <node> [zerohop]',
  offline: 'offline <node> [for <duration>]',
  online: 'online <node>',
  reboot: 'reboot <node>',
  link: 'link <a> <b> [snr <dB>] [rssi <dBm>]',
  unlink: 'unlink <a> <b>',
  cli: 'cli <node> "<key>" "<reply>"|none [delay <duration>]',
  wait: 'wait <duration>',
  nodes: 'nodes',
  frames: 'frames [n]',
  status: 'status',
  help: 'help',
  quit: 'quit',
};

interface Token {
  text: string;
  quoted: boolean;
}

/** Tokenize with quote information (`none` vs `"none"`). Throws a TypeError on an unterminated quote. */
function lex(line: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = line.length;
  while (i < n) {
    const c = line[i] as string;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === '#') break; // comment to end of line
    let text = '';
    let quoted = false;
    // A token is a run of unquoted characters and quoted segments (`a"b c"d` = `ab cd`).
    while (i < n && !/\s/.test(line[i] as string)) {
      const ch = line[i] as string;
      if (ch === '"' || ch === "'") {
        quoted = true;
        const q = ch;
        i++;
        let closed = false;
        while (i < n) {
          const d = line[i] as string;
          if (d === '\\' && i + 1 < n && (line[i + 1] === q || line[i + 1] === '\\')) {
            text += line[i + 1];
            i += 2;
            continue;
          }
          if (d === q) {
            closed = true;
            i++;
            break;
          }
          text += d;
          i++;
        }
        if (!closed) throw new TypeError(`unterminated ${q === '"' ? 'double' : 'single'} quote`);
        continue;
      }
      text += ch;
      i++;
    }
    tokens.push({ text, quoted });
  }
  return tokens;
}

/** Split a line into tokens (whitespace; double quotes group; `\"` escapes). Throws on an unterminated quote. */
export function tokenize(line: string): string[] {
  return lex(line).map((t) => t.text);
}

class UsageError extends Error {}

function usage(cmd: ServeCommand['cmd']): never {
  throw new UsageError(`usage: ${USAGE[cmd]}`);
}

function duration(text: string, what: string): Duration {
  let ms: number;
  try {
    ms = parseDuration(text);
  } catch {
    throw new UsageError(`${what}: invalid duration '${text}' (e.g. 500ms, 5s, 2m)`);
  }
  if (ms < 0) throw new UsageError(`${what}: duration must be >= 0`);
  return text;
}

function number(text: string | undefined, what: string): number {
  const v = text === undefined || text.trim() === '' ? Number.NaN : Number(text);
  if (!Number.isFinite(v)) throw new UsageError(`${what}: expected a number, got '${text ?? ''}'`);
  return v;
}

function joinText(tokens: readonly Token[]): string {
  return tokens.map((t) => t.text).join(' ');
}

function nonEmpty(text: string, cmd: ServeCommand['cmd']): string {
  if (text === '') throw new UsageError(`${cmd}: text must not be empty`);
  return text;
}

const ALIASES: Record<string, ServeCommand['cmd']> = {
  dm: 'dm',
  post: 'post',
  advert: 'advert',
  offline: 'offline',
  online: 'online',
  reboot: 'reboot',
  link: 'link',
  unlink: 'unlink',
  cli: 'cli',
  wait: 'wait',
  nodes: 'nodes',
  frames: 'frames',
  status: 'status',
  help: 'help',
  '?': 'help',
  quit: 'quit',
  exit: 'quit',
};

function parseTokens(tokens: Token[]): ServeCommand {
  const head = (tokens[0] as Token).text;
  const cmd = ALIASES[head.toLowerCase()];
  if (cmd === undefined) throw new UsageError(`unknown command '${head}' (type 'help' for the list)`);
  const args = tokens.slice(1);
  const a = args.map((t) => t.text);
  switch (cmd) {
    case 'dm': {
      if (args.length < 2) usage(cmd);
      const from = a[0] as string;
      if (args.length >= 4 && a[a.length - 2] === 'to' && !args[args.length - 2]?.quoted) {
        return { cmd, from, text: nonEmpty(joinText(args.slice(1, -2)), cmd), to: a[a.length - 1] as string };
      }
      return { cmd, from, text: nonEmpty(joinText(args.slice(1)), cmd) };
    }
    case 'post': {
      if (args.length >= 4 && a[a.length - 2] === 'from' && !args[args.length - 2]?.quoted) {
        return {
          cmd,
          from: a[a.length - 1] as string,
          channel: a[0] as string,
          text: nonEmpty(joinText(args.slice(1, -2)), cmd),
        };
      }
      if (args.length < 3) usage(cmd);
      return { cmd, from: a[0] as string, channel: a[1] as string, text: nonEmpty(joinText(args.slice(2)), cmd) };
    }
    case 'advert': {
      if (args.length < 1 || args.length > 2) usage(cmd);
      const mode = a[1]?.toLowerCase();
      if (mode !== undefined && mode !== 'zerohop' && mode !== 'zero-hop' && mode !== 'flood') {
        throw new UsageError(`advert: unknown mode '${a[1]}' (expected zerohop or flood)`);
      }
      return { cmd, node: a[0] as string, flood: mode !== 'zerohop' && mode !== 'zero-hop' };
    }
    case 'offline': {
      if (args.length === 1) return { cmd, node: a[0] as string };
      if (args.length === 3 && a[1] === 'for') return { cmd, node: a[0] as string, for: duration(a[2] as string, cmd) };
      return usage(cmd);
    }
    case 'online':
    case 'reboot':
      if (args.length !== 1) usage(cmd);
      return { cmd, node: a[0] as string };
    case 'link': {
      if (args.length < 2 || args.length % 2 !== 0) usage(cmd);
      const out: ServeCommand = { cmd, a: a[0] as string, b: a[1] as string };
      for (let i = 2; i < a.length; i += 2) {
        const key = (a[i] as string).toLowerCase();
        if (key === 'snr') out.snr = number(a[i + 1], 'link snr');
        else if (key === 'rssi') out.rssi = number(a[i + 1], 'link rssi');
        else throw new UsageError(`link: unknown option '${a[i]}' (expected snr or rssi)`);
      }
      return out;
    }
    case 'unlink':
      if (args.length !== 2) usage(cmd);
      return { cmd, a: a[0] as string, b: a[1] as string };
    case 'cli': {
      if (args.length !== 3 && args.length !== 5) usage(cmd);
      const reply = args[2] as Token;
      if (a[1] === '') throw new UsageError('cli: key must not be empty');
      const out: ServeCommand = {
        cmd,
        node: a[0] as string,
        key: a[1] as string,
        reply: !reply.quoted && reply.text.toLowerCase() === 'none' ? null : reply.text,
      };
      if (args.length === 5) {
        if (a[3]?.toLowerCase() !== 'delay') throw new UsageError(`cli: unknown option '${a[3]}' (expected delay)`);
        out.delay = duration(a[4] as string, cmd);
      }
      return out;
    }
    case 'wait':
      if (args.length !== 1) usage(cmd);
      return { cmd, duration: duration(a[0] as string, cmd) };
    case 'frames': {
      if (args.length > 1) usage(cmd);
      if (args.length === 0) return { cmd, count: 20 };
      const n = number(a[0], 'frames');
      if (!Number.isInteger(n) || n < 1) throw new UsageError(`frames: expected a positive integer, got '${a[0]}'`);
      return { cmd, count: n };
    }
    case 'nodes':
    case 'status':
    case 'help':
    case 'quit':
      if (args.length !== 0 && cmd !== 'help') usage(cmd);
      return { cmd };
  }
}

/** Parse one line. Blank / `#` comment → undefined; malformed → `{ error }` with a one-line message. */
export function parseServeCommand(line: string): ServeCommand | { error: string } | undefined {
  let tokens: Token[];
  try {
    tokens = lex(line);
  } catch (err) {
    return { error: err instanceof Error ? err.message : String(err) };
  }
  if (tokens.length === 0) return undefined;
  try {
    return parseTokens(tokens);
  } catch (err) {
    if (err instanceof UsageError) return { error: err.message };
    throw err;
  }
}

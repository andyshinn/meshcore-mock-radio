#!/usr/bin/env node
/**
 * `meshcore-mock-radio` command-line entry (DESIGN §9).
 *
 * Only argument parsing exists so far; `serve` lands with the scenario runner and transports.
 */
import { parseArgs } from 'node:util';
import { VERSION } from './index.js';

const BIN = 'meshcore-mock-radio';

const HELP = `Usage: ${BIN} <command> [options]

Scriptable fake MeshCore companion radio with a simulated mesh.

Commands:
  serve <scenario.yaml>   Run a scenario and expose the radio to real clients (not implemented yet)

Serve options:
  --tcp <port>            Listen for companion serial-framed TCP clients on <port>
  --ws <port>             Listen for WebSocket clients on <port>
  --clock <real|virtual>  Clock driving the scenario (default: real)
  --loop                  Restart the scenario when it finishes

Global options:
  -h, --help              Show this help and exit
  -v, --version           Print the version and exit
`;

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

/** Runs the CLI against `argv` (without the node and script paths) and returns the exit code. */
export function main(argv: readonly string[], io: CliIo = defaultIo): number {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (e) {
    io.err(`${BIN}: ${e instanceof Error ? e.message : String(e)}\n\n${HELP}`);
    return 2;
  }
  const { values, positionals } = parsed;

  if (values.version) {
    io.out(`${VERSION}\n`);
    return 0;
  }
  const [command] = positionals;
  if (values.help || command === undefined || command === 'help') {
    io.out(HELP);
    return values.help || command === 'help' ? 0 : 1;
  }

  switch (command) {
    case 'serve':
      io.err(`${BIN} serve: not implemented yet\n`);
      return 1;
    default:
      io.err(`${BIN}: unknown command '${command}'\n\n${HELP}`);
      return 2;
  }
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
      tcp: { type: 'string' },
      ws: { type: 'string' },
      clock: { type: 'string' },
      loop: { type: 'boolean' },
    },
  });
}

process.exitCode = main(process.argv.slice(2));

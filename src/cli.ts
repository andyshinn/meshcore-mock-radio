#!/usr/bin/env node
/**
 * `meshcore-mock-radio` command-line entry (DESIGN §9, docs/M3-CONTRACTS.md §7.2).
 *
 *   meshcore-mock-radio serve <scenario> [--tcp <port>] [--ws <port>] [--host <h>] [--clock real|virtual] [--loop]
 *     [--ws-framing frame|serial] [--seed <n>] [--profile <p>] [--quiet] [--on-air] [--no-stdin]
 *
 * Exit codes: 0 = ok (help, version, serve closed by SIGINT / SIGTERM / `quit` / Ctrl-D on a terminal); 1 = runtime
 * failure (invalid or unreadable scenario, port in use) or no command; 2 = bad arguments. The end of a non-TTY stdin
 * (piped, redirected, a background job's /dev/null) does not close serve; a second SIGINT / SIGTERM exits at once.
 */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { VERSION } from './index.js';
import { ScenarioValidationError } from './scenario/loader.js';
import { formatIssue } from './scenario/validate.js';
import { parseServeArgs, SERVE_USAGE, type ServeHandle, serve, serveOptionsFromArgs } from './serve/index.js';

const BIN = 'meshcore-mock-radio';

const HELP = `Usage: ${BIN} <command> [options]

Scriptable fake MeshCore companion radio with a simulated mesh.

Commands:
  serve <scenario.yaml>   Run a scenario and expose the radio to real clients over TCP / WebSocket

Serve options:
  --tcp <port>                 Listen for companion serial-framed TCP clients on <port> (0 = any free port)
  --ws <port>                  Listen for WebSocket clients on <port> (0 = any free port)
  --host <host>                Bind address (default 127.0.0.1)
  --clock <real|virtual>       Clock driving the scenario (default: real)
  --loop                       Restart the scenario when it finishes
  --ws-framing <frame|serial>  One binary message per frame (default) or serial framing inside WS
  --seed <n>                   Override the scenario seed
  --profile <name>             Override the firmware profile (fw-1.18, fw-1.17)
  --quiet                      Do not print the frame log or scenario steps
  --on-air                     Also print one line per on-air transmission
  --no-stdin                   Do not read commands from stdin (type 'help' there for the list)

Serve stops on 'quit', SIGINT / SIGTERM, or Ctrl-D on a terminal. A piped or already-ended stdin only stops
command input. --loop needs the real clock and a wait step > 0.

Global options:
  -h, --help              Show this help and exit
  -v, --version           Print the version and exit
`;

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  /** `serve` reads commands from here unless `--no-stdin`. Default `process.stdin`. */
  stdin?: NodeJS.ReadableStream;
  /**
   * `serve` stops when this aborts. Default: SIGINT / SIGTERM (handlers installed for the duration of `serve`).
   */
  signal?: AbortSignal;
  /** Called once `serve` is listening (tests read the ports from here). */
  onServe?: (handle: ServeHandle) => void;
}

const defaultIo: CliIo = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

/** Runs the CLI against `argv` (without the node and script paths) and resolves with the exit code. */
export async function main(argv: readonly string[], io: CliIo = defaultIo): Promise<number> {
  if (argv[0] === 'serve') return serveCommand(argv.slice(1), io);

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
  io.err(`${BIN}: unknown command '${command}'\n\n${HELP}`);
  return 2;
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });
}

async function serveCommand(argv: readonly string[], io: CliIo): Promise<number> {
  if (argv.includes('--help') || argv.includes('-h')) {
    io.out(`${SERVE_USAGE}\n`);
    return 0;
  }
  let args: ReturnType<typeof parseServeArgs>;
  try {
    args = parseServeArgs(argv);
  } catch (e) {
    io.err(`${BIN} serve: ${e instanceof Error ? e.message : String(e)}\n\n${SERVE_USAGE}\n`);
    return 2;
  }

  const stdin = args.stdin ? (io.stdin ?? process.stdin) : undefined;
  let handle: ServeHandle;
  try {
    handle = await serve({
      ...serveOptionsFromArgs(args),
      out: (line) => io.out(`${line}\n`),
      ...(stdin ? { stdin } : {}),
    });
  } catch (e) {
    if (e instanceof ScenarioValidationError) {
      io.err(`${BIN} serve: ${e.source ?? args.scenario}: invalid scenario (${e.issues.length} issue(s))\n`);
      for (const issue of e.issues) io.err(`  ${formatIssue(issue)}\n`);
    } else {
      io.err(`${BIN} serve: ${e instanceof Error ? e.message : String(e)}\n`);
    }
    return 1;
  }

  const listening = [handle.urls.tcp, handle.urls.ws].filter((u) => u !== undefined).join(' ');
  io.out(`listening ${listening}\n`);
  if (stdin) io.out(`type 'help' for commands, 'quit' to exit\n`);
  io.onServe?.(handle);

  const signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
  const removeSignalHandlers = () => {
    for (const s of signals) process.off(s, stop);
  };
  function stop(): void {
    // Uninstall first: while close() drains (listeners, a slow WS close handshake), a second Ctrl-C gets Node's
    // default handling and exits at once.
    if (!io.signal) removeSignalHandlers();
    void handle.close();
  }
  if (io.signal) {
    if (io.signal.aborted) stop();
    else io.signal.addEventListener('abort', stop, { once: true });
  } else {
    for (const s of signals) process.on(s, stop);
  }
  try {
    await handle.closed;
  } finally {
    if (io.signal) io.signal.removeEventListener('abort', stop);
    else removeSignalHandlers();
    // readline paused it; do not let an interactive stdin keep the process alive after shutdown.
    if (stdin === process.stdin) process.stdin.pause();
  }
  io.out('closed\n');
  return 0;
}

/** True when this module is the process entry (the `bin`), not when imported (tests, bundles). */
function isEntry(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntry()) {
  main(process.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (err: unknown) => {
      process.stderr.write(`${BIN}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
      process.exitCode = 1;
    },
  );
}

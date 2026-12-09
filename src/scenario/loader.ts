/**
 * Scenario files: parse (YAML or JSON — `yaml` parses both), validate with the built-in validator, and build a
 * world from a file (DESIGN §9, docs/M3-CONTRACTS.md §4.3-§4.4).
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { isNode, LineCounter, parseDocument } from 'yaml';
import { createIdentity, type Identity } from '../crypto/identity.js';
import type { ChannelInput, NodeId } from '../mesh/types.js';
import type { MockRadio } from '../radio/radio.js';
import type { RadioOptions } from '../radio/types.js';
import { createWorld } from '../world/createWorld.js';
import type { BaseNode } from '../world/node.js';
import type { AclSeed, NeighbourSeed } from '../world/repeater/types.js';
import type { CompanionOptions, NodeOptions, RepeaterOptions, SensorOptions, WorldOptions } from '../world/types.js';
import { DEFAULT_LINK, runScenario } from './runner.js';
import type {
  CreateFromScenarioOptions,
  PlayOptions,
  RunOptions,
  ScenarioAclEntry,
  ScenarioChannel,
  ScenarioFile,
  ScenarioNeighbour,
  ScenarioNode,
  ScenarioRun,
  ScenarioWorld,
  ValidationIssue,
} from './types.js';
import { ScenarioValidationError, validateScenario } from './validate.js';

export { ScenarioValidationError, validateScenario } from './validate.js';

// =============================================================================================
// Parsing
// =============================================================================================

/** Where `path` (a JSON pointer) points in the YAML source, walking up to the nearest existing node. */
function locate(
  doc: ReturnType<typeof parseDocument>,
  lines: LineCounter,
  path: string,
): { line: number; column: number } | undefined {
  const keys =
    path === ''
      ? []
      : path
          .slice(1)
          .split('/')
          .map((k) => k.replace(/~1/g, '/').replace(/~0/g, '~'));
  for (let n = keys.length; n >= 0; n--) {
    const segs = keys.slice(0, n).map((k) => (/^\d+$/.test(k) ? Number(k) : k));
    const node = n === 0 ? doc.contents : doc.getIn(segs, true);
    if (isNode(node) && node.range) {
      const pos = lines.linePos(node.range[0]);
      return { line: pos.line, column: pos.col };
    }
  }
  return undefined;
}

/**
 * Parse YAML / JSON text and validate. A syntax error becomes one issue (path '', message with line:col); every
 * validation issue carries the source line / column of the offending value. Throws `ScenarioValidationError`.
 */
export function parseScenario(text: string, opts: { filename?: string } = {}): ScenarioFile {
  const lines = new LineCounter();
  const doc = parseDocument(text, { lineCounter: lines, prettyErrors: false, uniqueKeys: true });
  const err = doc.errors[0];
  if (err) {
    const pos = err.linePos?.[0] ?? lines.linePos(err.pos[0]);
    const issue: ValidationIssue = {
      path: '',
      message: `syntax error at ${pos.line}:${pos.col}: ${err.message.split('\n')[0]}`,
      line: pos.line,
      column: pos.col,
    };
    throw new ScenarioValidationError([issue], opts.filename);
  }
  const value: unknown = doc.toJS({ maxAliasCount: 1000 });
  const issues = validateScenario(value);
  if (issues.length) {
    for (const issue of issues) {
      const at = locate(doc, lines, issue.path);
      if (at) {
        issue.line = at.line;
        issue.column = at.column;
      }
    }
    throw new ScenarioValidationError(issues, opts.filename);
  }
  return value as ScenarioFile;
}

/** Read a file (`.yaml`, `.yml`, `.json`) and `parseScenario` it. */
export async function loadScenario(path: string | URL): Promise<ScenarioFile> {
  const filename = typeof path === 'string' ? path : fileURLToPath(path);
  const text = await readFile(path, 'utf8');
  return parseScenario(text, { filename });
}

// =============================================================================================
// Building a world
// =============================================================================================

/** Copy without `undefined` fields (node constructors treat a present key as "given"). */
function defined<T extends object>(o: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== undefined) out[k] = v;
  return out as T;
}

function channelInput(c: ScenarioChannel): ChannelInput {
  return typeof c === 'string' ? c : defined({ name: c.name, secret: c.secret });
}

/**
 * Build a world from a validated file: `createWorld({ seed, clock, profile, strict, hopLatency })` (options
 * override the file), the radio (`radio:` section; id default 'radio'), every node in file order, links in order
 * (missing snr/rssi = 10 / -70), `knows`, start-offline nodes, repeater CLI overrides. Steps are NOT run.
 * Throws `ScenarioValidationError` when the file does not validate.
 *
 * ACL / neighbour entries may name a node defined later in the file: that node's identity is derived up front
 * exactly as `BaseNode` derives a default one (`createIdentity(world.forkPrng('identity:' + id))`, src/world/node.ts)
 * and passed to it, so the world is byte-identical to one built by hand in file order.
 */
export function createWorldFromScenario(file: ScenarioFile, opts: CreateFromScenarioOptions = {}): ScenarioWorld {
  const issues = validateScenario(file);
  if (issues.length) throw new ScenarioValidationError(issues);

  const worldOpts: WorldOptions = defined({
    seed: opts.seed ?? file.seed,
    clock: opts.clock ?? file.clock ?? 'virtual',
    clockOptions: opts.clockOptions,
    profile: opts.profile ?? file.profile,
    strict: opts.strict ?? file.strict,
    hopLatency: opts.hopLatency ?? file.hopLatency,
  });
  const world = createWorld(worldOpts);
  try {
    const r = file.radio ?? {};
    const radioOpts: RadioOptions = defined({
      id: r.id ?? 'radio',
      name: r.name,
      channels: r.channels?.map(channelInput),
      prefs: r.prefs,
      location: r.location,
      rtc: r.rtc,
      customVars: r.customVars,
      board: r.board,
      gps: r.gps,
    });
    const radio: MockRadio = world.radio(radioOpts);
    const nodes: Record<NodeId, BaseNode> = { [radio.id]: radio as unknown as BaseNode };
    const fileNodes = file.nodes ?? [];

    // Identities of nodes referenced (by ACL / neighbour seeds) before they exist.
    const forward = new Map<NodeId, Identity>();
    const created = new Set<NodeId>([radio.id]);
    for (const n of fileNodes) {
      if (n.type !== 'companion') {
        for (const e of [...(n.acl ?? []), ...(n.type === 'repeater' ? (n.neighbours ?? []) : [])]) {
          if (e.node !== undefined && !created.has(e.node) && !forward.has(e.node))
            forward.set(e.node, createIdentity(world.forkPrng(`identity:${e.node}`)));
        }
      }
      created.add(n.id);
    }
    const keyRef = <T extends { node?: string | BaseNode; publicKey?: string | Uint8Array }>(e: T): T => {
      const id = typeof e.node === 'string' ? e.node : undefined;
      const fwd = id !== undefined && world.node(id) === undefined ? forward.get(id) : undefined;
      if (!fwd) return e;
      const { node: _node, ...rest } = e;
      return { ...rest, publicKey: fwd.publicKey } as T;
    };
    const acl = (list: readonly ScenarioAclEntry[] | undefined): AclSeed[] | undefined =>
      list?.map((e) =>
        keyRef<AclSeed>(defined({ node: e.node, publicKey: e.publicKey, role: e.role, permissions: e.permissions })),
      );
    const neighbours = (list: readonly ScenarioNeighbour[] | undefined): NeighbourSeed[] | undefined =>
      list?.map((e) =>
        keyRef<NeighbourSeed>(
          defined({
            node: e.node,
            publicKey: e.publicKey,
            snr: e.snr,
            heardAgo: e.heardAgo,
            advertTimestamp: e.advertTimestamp,
          }),
        ),
      );

    for (const n of fileNodes) {
      const base: NodeOptions = defined({
        id: n.id,
        name: n.name,
        location: n.location,
        rtc: n.rtc,
        pathHashSize: n.pathHashSize,
        identity: forward.get(n.id),
      });
      nodes[n.id] = createNode(world, n, base, acl, neighbours);
    }

    for (const l of file.links ?? []) {
      const [a, b, spec] = l;
      world.link(a, b, { ...DEFAULT_LINK, ...spec });
    }

    if (r.knows !== undefined) {
      const ids = r.knows === 'all' ? fileNodes.map((n) => n.id) : r.knows;
      if (ids.length) radio.knows(...ids);
    }

    for (const n of fileNodes) if (n.offline) nodes[n.id]?.offline();

    const steps = file.steps ?? [];
    const run = (runOpts: RunOptions = {}): ScenarioRun =>
      runScenario(world, steps, { defaultTarget: radio.id, ...runOpts });
    return {
      world,
      radio,
      nodes,
      file,
      steps,
      run,
      play: (playOpts: PlayOptions = {}) => {
        try {
          const { loop: _loop, ...rest } = playOpts as RunOptions;
          return run(rest).done;
        } catch (err) {
          return Promise.reject(err);
        }
      },
    };
  } catch (err) {
    // Do not leak the clock / timers of a half-built world.
    void world.stop().catch(() => {});
    throw err;
  }
}

function createNode(
  world: ReturnType<typeof createWorld>,
  n: ScenarioNode,
  base: NodeOptions,
  acl: (list: readonly ScenarioAclEntry[] | undefined) => AclSeed[] | undefined,
  neighbours: (list: readonly ScenarioNeighbour[] | undefined) => NeighbourSeed[] | undefined,
): BaseNode {
  switch (n.type) {
    case 'companion': {
      const reply = n.autoReply;
      const o: CompanionOptions = defined({
        ...base,
        channels: n.channels?.map(channelInput),
        ack: n.ack,
        autoReply: reply === undefined || reply === 'echo' ? reply : () => reply.text,
        autoReplyDelay: n.autoReplyDelay,
        knowsAll: n.knowsAll,
      });
      return world.companion(o) as unknown as BaseNode;
    }
    case 'repeater': {
      const o: RepeaterOptions = defined({
        ...base,
        password: n.password,
        guestPassword: n.guestPassword,
        roPassword: n.roPassword,
        acl: acl(n.acl),
        owner: n.owner,
        regions: n.regions,
        defaultRegion: n.defaultRegion,
        homeRegion: n.homeRegion,
        prefs: n.prefs,
        neighbours: neighbours(n.neighbours),
        fwVersion: n.fwVersion,
        buildDate: n.buildDate,
        fwLevel: n.fwLevel,
        loginResponse: n.loginResponse,
        rebootDelay: n.rebootDelay,
        battMv: n.battMv,
        mcuTemperature: n.mcuTemperature,
        telemetry: n.telemetry,
        disableForward: n.disableForward,
        cli: n.cli,
      });
      return world.repeater(o) as unknown as BaseNode;
    }
    case 'sensor': {
      const o: SensorOptions = defined({
        ...base,
        password: n.password,
        guestPassword: n.guestPassword,
        roPassword: n.roPassword,
        acl: acl(n.acl),
        defaultRegion: n.defaultRegion,
        gpio: n.gpio,
        battMv: n.battMv,
        mcuTemperature: n.mcuTemperature,
        telemetry: n.telemetry,
        fwVersion: n.fwVersion,
        buildDate: n.buildDate,
        fwLevel: n.fwLevel,
      });
      return world.sensor(o) as unknown as BaseNode;
    }
  }
}

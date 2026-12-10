/**
 * The built-in scenario validator (docs/M3-CONTRACTS.md §4.3): no runtime dependency. It interprets
 * `SCENARIO_SCHEMA` (./schema.ts — the single source of truth, so it cannot drift from the shipped JSON Schema)
 * and then checks what JSON Schema cannot express: unique ids, referenced node ids exist, `cli` / `reboot`
 * targets are repeaters, `channelPost` / `dm` senders are companions, ACL / neighbour entries name a key, channels
 * without a secret are 'Public' / '#name', a `channelPost` channel resolves for its sender, and a repeater's
 * `defaultRegion` / `homeRegion` is one of its `regions` (or '*') — so nothing that validates fails later in
 * `createWorldFromScenario` or the runner for one of these reasons.
 *
 * Issues carry a JSON pointer (`/steps/3/dm/text`) and, inside `steps`, the step index. A missing required key is
 * reported at the object that lacks it; an unknown key at the key itself.
 */
import { CHANNEL_SECRET_PATTERN, SCENARIO_SCHEMA } from './schema.js';
import type { ValidationIssue } from './types.js';

/** Thrown by `parseScenario` / `loadScenario` / `createWorldFromScenario` with every issue found. */
export class ScenarioValidationError extends Error {
  override readonly name = 'ScenarioValidationError';
  readonly issues: readonly ValidationIssue[];
  /** File name / path when known. */
  readonly source: string | undefined;

  constructor(issues: readonly ValidationIssue[], source?: string) {
    const head = issues[0];
    super(
      `${source ? `${source}: ` : ''}invalid scenario (${issues.length} issue${issues.length === 1 ? '' : 's'})` +
        (head ? `: ${formatIssue(head)}` : ''),
    );
    this.issues = issues;
    this.source = source;
  }
}

/**
 * `"/steps/2/dm/to (step 3, line 14:9): unknown node "bob""`. The JSON pointer is 0-based; "step N" counts from 1, like
 * serve's step log and `ScenarioStepError` messages.
 */
export function formatIssue(issue: ValidationIssue): string {
  const where: string[] = [];
  if (issue.stepIndex !== undefined) where.push(`step ${issue.stepIndex + 1}`);
  if (issue.line !== undefined) where.push(`line ${issue.line}${issue.column !== undefined ? `:${issue.column}` : ''}`);
  return `${issue.path || '/'}${where.length ? ` (${where.join(', ')})` : ''}: ${issue.message}`;
}

// =============================================================================================
// Schema interpreter
// =============================================================================================

type JsonType = 'null' | 'boolean' | 'integer' | 'number' | 'string' | 'array' | 'object';

/** The subset of draft-07 the schema uses (see the list in ./schema.ts). */
interface Schema {
  $ref?: string;
  type?: JsonType | readonly JsonType[];
  enum?: readonly unknown[];
  const?: unknown;
  properties?: Readonly<Record<string, Schema>>;
  required?: readonly string[];
  additionalProperties?: boolean | Schema;
  items?: Schema | readonly Schema[];
  additionalItems?: boolean;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  minLength?: number;
  pattern?: string;
  minProperties?: number;
  maxProperties?: number;
  oneOf?: readonly Schema[];
  description?: string;
}

const ROOT = SCENARIO_SCHEMA as unknown as Schema & { definitions: Readonly<Record<string, Schema>> };
const patternCache = new Map<string, RegExp>();

function resolve(s: Schema): Schema {
  let cur = s;
  for (let guard = 0; cur.$ref !== undefined && guard < 32; guard++) {
    const name = cur.$ref.replace(/^#\/definitions\//, '');
    const target = ROOT.definitions[name];
    if (!target) throw new Error(`scenario schema: unresolved $ref ${cur.$ref}`);
    // Keep sibling annotations of the $ref; they do not validate.
    cur = target;
  }
  return cur;
}

function jsonType(v: unknown): JsonType | 'undefined' | 'other' {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  switch (typeof v) {
    case 'boolean':
      return 'boolean';
    case 'number':
      return Number.isInteger(v) ? 'integer' : 'number';
    case 'string':
      return 'string';
    case 'object':
      return 'object';
    case 'undefined':
      return 'undefined';
    default:
      return 'other';
  }
}

function typesOf(s: Schema): readonly JsonType[] | undefined {
  if (s.type === undefined) return undefined;
  return typeof s.type === 'string' ? [s.type] : s.type;
}

function typeMatches(types: readonly JsonType[], v: unknown): boolean {
  const t = jsonType(v);
  return types.some((x) => x === t || (x === 'number' && t === 'integer'));
}

const TYPE_WORD: Record<JsonType, string> = {
  null: 'null',
  boolean: 'a boolean',
  integer: 'an integer',
  number: 'a number',
  string: 'a string',
  array: 'an array',
  object: 'an object',
};

function describeTypes(types: readonly JsonType[]): string {
  const words = [...new Set(types.map((t) => TYPE_WORD[t]))];
  return words.length <= 1 ? (words[0] ?? 'valid') : `${words.slice(0, -1).join(', ')} or ${words[words.length - 1]}`;
}

function show(v: unknown): string {
  return typeof v === 'string' ? `"${v}"` : JSON.stringify(v);
}

export function pointer(base: string, key: string | number): string {
  return `${base}/${String(key).replace(/~/g, '~0').replace(/\//g, '~1')}`;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/**
 * Validate `value` at `path` against `schema`. Keyword order: type (stop on mismatch) → enum / const → string,
 * number, array, object keywords (children validated) → `oneOf` only when the value itself had no issue.
 */
function check(value: unknown, schemaIn: Schema, path: string, out: ValidationIssue[]): void {
  const s = resolve(schemaIn);
  const types = typesOf(s);
  if (types && !typeMatches(types, value)) {
    out.push({ path, message: `must be ${describeTypes(types)}` });
    return;
  }
  const before = out.length;
  if (s.enum !== undefined && !s.enum.some((e) => e === value)) {
    out.push({ path, message: `must be one of: ${s.enum.map(show).join(', ')} (got ${show(value)})` });
    return;
  }
  if (s.const !== undefined && value !== s.const) {
    out.push({ path, message: `must be ${show(s.const)} (got ${show(value)})` });
    return;
  }
  if (typeof value === 'string') {
    if (s.minLength !== undefined && value.length < s.minLength)
      out.push({ path, message: s.minLength === 1 ? 'must not be empty' : `must be at least ${s.minLength} characters` });
    if (s.pattern !== undefined) {
      let re = patternCache.get(s.pattern);
      if (!re) {
        re = new RegExp(s.pattern, 'u');
        patternCache.set(s.pattern, re);
      }
      if (!re.test(value)) out.push({ path, message: patternMessage(s, value) });
    }
  }
  if (typeof value === 'number') {
    if (s.minimum !== undefined && value < s.minimum) out.push({ path, message: `must be >= ${s.minimum} (got ${value})` });
    if (s.maximum !== undefined && value > s.maximum) out.push({ path, message: `must be <= ${s.maximum} (got ${value})` });
    if (s.exclusiveMinimum !== undefined && !(value > s.exclusiveMinimum))
      out.push({ path, message: `must be > ${s.exclusiveMinimum} (got ${value})` });
  }
  if (Array.isArray(value)) checkArray(value, s, path, out);
  if (isObject(value)) checkObject(value, s, path, out);
  if (s.oneOf && out.length === before) checkOneOf(value, s.oneOf, path, out);
}

function patternMessage(s: Schema, value: string): string {
  const d = s.description ?? '';
  if (s.pattern?.includes('ms|s|m|h|d')) {
    return s.pattern.startsWith('^\\+?')
      ? `must be a non-negative duration such as '5s', '300ms', '2m' or '1h30m' (got ${show(value)})`
      : `must be a duration such as '5s', '300ms', '-90s' or '1h30m' (got ${show(value)})`;
  }
  if (s.pattern === CHANNEL_SECRET_PATTERN) return 'must be 32 or 64 hex characters, or base64 of a 16 or 32-byte key';
  if (d.includes('hex')) return `must be 64 hex characters (a 32-byte public key)`;
  return `does not match ${s.pattern}`;
}

function checkArray(value: readonly unknown[], s: Schema, path: string, out: ValidationIssue[]): void {
  if (s.minItems !== undefined && value.length < s.minItems) {
    out.push({ path, message: `must have at least ${s.minItems} item${s.minItems === 1 ? '' : 's'} (got ${value.length})` });
    return;
  }
  if (s.maxItems !== undefined && value.length > s.maxItems) {
    out.push({ path, message: `must have at most ${s.maxItems} item${s.maxItems === 1 ? '' : 's'} (got ${value.length})` });
    return;
  }
  if (s.items === undefined) return;
  if (Array.isArray(s.items)) {
    const tuple = s.items as readonly Schema[];
    value.forEach((v, i) => {
      const item = tuple[i];
      if (item) check(v, item, pointer(path, i), out);
      else if (s.additionalItems === false) out.push({ path: pointer(path, i), message: 'unexpected extra item' });
    });
    return;
  }
  const item = s.items as Schema;
  value.forEach((v, i) => {
    check(v, item, pointer(path, i), out);
  });
}

function checkObject(value: Record<string, unknown>, s: Schema, path: string, out: ValidationIssue[]): void {
  const keys = Object.keys(value);
  if (s.minProperties !== undefined && keys.length < s.minProperties) {
    out.push({
      path,
      message: s.minProperties === 1 && s.maxProperties === 1 ? 'must have exactly one key' : 'too few keys',
    });
    return;
  }
  if (s.maxProperties !== undefined && keys.length > s.maxProperties) {
    out.push({
      path,
      message:
        s.maxProperties === 1
          ? `must have exactly one key (got ${keys.length}: ${keys.join(', ')})`
          : `must have at most ${s.maxProperties} keys`,
    });
    return;
  }
  for (const r of s.required ?? []) {
    if (!(r in value) || value[r] === undefined) out.push({ path, message: `missing required property "${r}"` });
  }
  const props = s.properties ?? {};
  for (const k of keys) {
    const v = value[k];
    const p = pointer(path, k);
    const ps = Object.hasOwn(props, k) ? props[k] : undefined;
    if (ps) check(v, ps, p, out);
    else if (s.additionalProperties === false) out.push({ path: p, message: `unknown property "${k}"` });
    else if (typeof s.additionalProperties === 'object') check(v, s.additionalProperties, p, out);
  }
}

/**
 * `oneOf` with disjoint branches: narrow the branches by JSON type, then (objects) by a `const` property and by
 * required keys; validate against the single survivor so its issues are precise. Ambiguous → the first branch
 * that passes, else the issues of the first candidate.
 */
function checkOneOf(value: unknown, branchesIn: readonly Schema[], path: string, out: ValidationIssue[]): void {
  const branches = branchesIn.map(resolve);
  let cands = branches.filter((b) => {
    const t = typesOf(b);
    return !t || typeMatches(t, value);
  });
  if (cands.length === 0) {
    const all = branches.flatMap((b) => typesOf(b) ?? []);
    out.push({ path, message: `must be ${describeTypes(all)}` });
    return;
  }
  if (isObject(value) && cands.length > 1) {
    // const discriminator (node `type`)
    const constKey = Object.keys(cands[0]?.properties ?? {}).find((k) =>
      cands.every((b) => b.properties?.[k] && resolve(b.properties[k] as Schema).const !== undefined),
    );
    if (constKey !== undefined) {
      const narrowed = cands.filter((b) => resolve(b.properties?.[constKey] as Schema).const === value[constKey]);
      if (narrowed.length === 0) {
        const allowed = cands.map((b) => resolve(b.properties?.[constKey] as Schema).const);
        out.push({
          path: pointer(path, constKey),
          message: `must be one of: ${allowed.map(show).join(', ')} (got ${show(value[constKey])})`,
        });
        return;
      }
      cands = narrowed;
    }
  }
  if (isObject(value) && cands.length > 1 && cands.every((b) => b.required?.length)) {
    // required-key discriminator (step kinds)
    const narrowed = cands.filter((b) => (b.required ?? []).every((r) => r in value));
    if (narrowed.length === 0) {
      const kinds = cands.map((b) => b.required?.[0]).filter((k): k is string => k !== undefined);
      const got = Object.keys(value);
      out.push({
        path,
        message: `unknown step kind ${got.map(show).join(', ')} (expected one of: ${kinds.join(', ')})`,
      });
      return;
    }
    cands = narrowed;
  }
  if (cands.length === 1) {
    check(value, cands[0] as Schema, path, out);
    return;
  }
  let first: ValidationIssue[] | undefined;
  for (const b of cands) {
    const tmp: ValidationIssue[] = [];
    check(value, b, path, tmp);
    if (tmp.length === 0) return;
    first ??= tmp;
  }
  out.push(...(first ?? []));
}

/** Validate `value` against `SCENARIO_SCHEMA` (or one of its definitions) only — no cross-reference checks. */
export function checkSchema(value: unknown, definition?: string, basePath = ''): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  const schema = definition === undefined ? ROOT : { $ref: `#/definitions/${definition}` };
  check(value, schema, basePath, out);
  return out;
}

// =============================================================================================
// Cross-references
// =============================================================================================

type Kind = 'radio' | 'companion' | 'repeater' | 'sensor';

/**
 * Whether a channel name alone yields a secret (`resolveChannel`, src/mesh/channels.ts): the built-in 'Public'
 * (fw: companion_radio-MyMesh.cpp:1002) or a hashtag channel '#name'.
 */
function derivableChannel(name: string): boolean {
  return name === 'Public' || (name.startsWith('#') && name.length > 1);
}

/** `RegionMap.findByName` matching (fw: helpers-RegionMap.cpp:208-217): '*' = wildcard, a leading '#' ignored. */
function skipHash(name: string): string {
  return name.startsWith('#') ? name.slice(1) : name;
}

/**
 * A `channels` list: entries without a secret must be derivable. Returns the channel names (for `channelPost`);
 * an absent list is the node default `['Public']`.
 */
function checkChannels(list: unknown, path: string, out: ValidationIssue[]): Set<string> {
  if (!Array.isArray(list)) return new Set(['Public']);
  const names = new Set<string>();
  list.forEach((c, j) => {
    const p = pointer(path, j);
    const name = typeof c === 'string' ? c : isObject(c) && typeof c.name === 'string' ? c.name : undefined;
    if (name === undefined || name === '') return;
    names.add(name);
    if (isObject(c) && c.secret !== undefined) return;
    if (!derivableChannel(name))
      out.push({
        path: typeof c === 'string' ? p : pointer(p, 'name'),
        message: `channel "${name}" needs a secret: only 'Public' and '#name' channels derive one (use { name, secret })`,
      });
  });
  return names;
}

function checkRefs(doc: Record<string, unknown>, out: ValidationIssue[]): void {
  const kinds = new Map<string, Kind>();
  const radio = isObject(doc.radio) ? doc.radio : {};
  const radioId = typeof radio.id === 'string' ? radio.id : 'radio';
  kinds.set(radioId, 'radio');

  const nodes = Array.isArray(doc.nodes) ? doc.nodes : [];
  nodes.forEach((n, i) => {
    if (!isObject(n) || typeof n.id !== 'string') return;
    if (kinds.has(n.id)) {
      out.push({
        path: pointer(pointer('/nodes', i), 'id'),
        message: n.id === radioId ? `id "${n.id}" is the radio's id` : `duplicate node id "${n.id}"`,
      });
      return;
    }
    if (n.type === 'companion' || n.type === 'repeater' || n.type === 'sensor') kinds.set(n.id, n.type);
  });

  const known = (v: unknown, path: string, what = 'node'): v is string => {
    if (typeof v !== 'string') return false;
    if (!kinds.has(v)) {
      out.push({ path, message: `unknown ${what} "${v}" (known: ${[...kinds.keys()].join(', ')})` });
      return false;
    }
    return true;
  };
  const pair = (v: unknown, path: string) => {
    if (!Array.isArray(v)) return;
    const okA = known(v[0], pointer(path, 0));
    const okB = known(v[1], pointer(path, 1));
    if (okA && okB && v[0] === v[1]) out.push({ path: pointer(path, 1), message: `cannot link "${v[0]}" to itself` });
  };

  // channels (radio + companions); companion channel names feed the channelPost check
  checkChannels(radio.channels, '/radio/channels', out);
  const channelsOf = new Map<string, Set<string>>();
  nodes.forEach((n, i) => {
    if (!isObject(n) || n.type !== 'companion') return;
    const names = checkChannels(n.channels, pointer(pointer('/nodes', i), 'channels'), out);
    if (typeof n.id === 'string' && !channelsOf.has(n.id)) channelsOf.set(n.id, names);
  });

  // radio.knows
  if (Array.isArray(radio.knows)) {
    radio.knows.forEach((id, j) => {
      const p = pointer('/radio/knows', j);
      if (known(id, p) && id === radioId) out.push({ path: p, message: 'the radio cannot know itself' });
    });
  }

  // node seeds
  nodes.forEach((n, i) => {
    if (!isObject(n)) return;
    const base = pointer('/nodes', i);
    for (const list of ['acl', 'neighbours'] as const) {
      const entries = n[list];
      if (!Array.isArray(entries)) continue;
      entries.forEach((e, j) => {
        if (!isObject(e)) return;
        const p = pointer(pointer(base, list), j);
        if (e.node === undefined && e.publicKey === undefined) out.push({ path: p, message: 'give "node" or "publicKey"' });
        else if (e.node !== undefined && e.publicKey !== undefined)
          out.push({ path: p, message: 'give "node" or "publicKey", not both' });
        else if (known(e.node, pointer(p, 'node')) && e.node === n.id)
          out.push({ path: pointer(p, 'node'), message: `"${n.id}" cannot list itself` });
      });
    }
    if (n.type === 'repeater' && Array.isArray(n.regions)) {
      const names = new Set<string>(['*']);
      n.regions.forEach((r, j) => {
        const name = typeof r === 'string' ? r : isObject(r) && typeof r.name === 'string' ? r.name : undefined;
        if (isObject(r) && typeof r.parent === 'string' && !names.has(r.parent))
          out.push({
            path: pointer(pointer(pointer(base, 'regions'), j), 'parent'),
            message: `unknown parent region "${r.parent}" (list a region before its children)`,
          });
        if (name !== undefined) names.add(name);
      });
    }
    // defaultRegion / homeRegion must name a seeded region (or '*'): RepeaterNode.seedRegions looks them up.
    if (n.type === 'repeater') {
      const seeded = new Set<string>();
      if (Array.isArray(n.regions)) {
        for (const r of n.regions) {
          const name = typeof r === 'string' ? r : isObject(r) && typeof r.name === 'string' ? r.name : undefined;
          if (name !== undefined) seeded.add(skipHash(name));
        }
      }
      for (const key of ['defaultRegion', 'homeRegion'] as const) {
        const v = n[key];
        if (typeof v !== 'string' || v === '*' || seeded.has(skipHash(v))) continue;
        out.push({
          path: pointer(base, key),
          message: `unknown region "${v}" (${seeded.size ? `regions: ${[...seeded].join(', ')}` : 'no regions listed'}; or '*')`,
        });
      }
    }
  });

  // links
  if (Array.isArray(doc.links))
    doc.links.forEach((l, i) => {
      pair(l, pointer('/links', i));
    });

  // steps
  if (!Array.isArray(doc.steps)) return;
  doc.steps.forEach((step, i) => {
    if (!isObject(step)) return;
    const [kind] = Object.keys(step);
    if (kind === undefined || Object.keys(step).length !== 1) return;
    const body = step[kind];
    const base = pointer(pointer('/steps', i), kind);
    const start = out.length;
    const mustBe = (id: unknown, path: string, want: Kind, role: string) => {
      if (!known(id, path)) return;
      const k = kinds.get(id);
      if (k !== want) out.push({ path, message: `${role} "${id}" must be a ${want} (it is a ${k})` });
    };
    switch (kind) {
      case 'channelPost': {
        if (!isObject(body)) break;
        mustBe(body.from, pointer(base, 'from'), 'companion', 'sender');
        // CompanionNode.channelPost: one of the sender's channels by name, else resolveChannel(name).
        const own = typeof body.from === 'string' ? channelsOf.get(body.from) : undefined;
        if (own && typeof body.channel === 'string' && body.channel !== '') {
          if (!own.has(body.channel) && !derivableChannel(body.channel))
            out.push({
              path: pointer(base, 'channel'),
              message: `"${body.from}" has no channel "${body.channel}" (its channels: ${[...own].join(', ') || 'none'}; 'Public' and '#name' always work)`,
            });
        }
        break;
      }
      case 'dm':
        if (!isObject(body)) break;
        mustBe(body.from, pointer(base, 'from'), 'companion', 'sender');
        if (body.to !== undefined && known(body.to, pointer(base, 'to')) && body.to === body.from)
          out.push({ path: pointer(base, 'to'), message: 'a node cannot DM itself' });
        break;
      case 'advert':
        if (isObject(body)) known(body.from, pointer(base, 'from'));
        break;
      case 'offline':
        if (typeof body === 'string') known(body, base);
        else if (isObject(body)) known(body.node, pointer(base, 'node'));
        break;
      case 'online':
        known(body, base);
        break;
      case 'link':
      case 'unlink':
        pair(body, base);
        break;
      case 'reboot':
        if (typeof body === 'string') mustBe(body, base, 'repeater', 'reboot target');
        else if (isObject(body)) mustBe(body.node, pointer(base, 'node'), 'repeater', 'reboot target');
        break;
      case 'cli':
        if (isObject(body)) mustBe(body.node, pointer(base, 'node'), 'repeater', 'cli target');
        break;
      default:
        break;
    }
    for (let k = start; k < out.length; k++) (out[k] as ValidationIssue).stepIndex = i;
  });
}

const STEP_PATH = /^\/steps\/(\d+)(?:\/|$)/;

/**
 * Built-in validator: checks a parsed document against `SCENARIO_SCHEMA` (types, required keys, enums, one key
 * per step, no unknown keys) plus cross-references (link / step node ids exist, ids unique, `dm` / `channelPost`
 * senders are companions, `cli` / `reboot` targets are repeaters). Returns [] when valid.
 */
export function validateScenario(value: unknown): ValidationIssue[] {
  if (!isObject(value)) return [{ path: '', message: 'a scenario must be an object (a YAML / JSON mapping)' }];
  const out = checkSchema(value);
  checkRefs(value, out);
  // Schema issues first (document order), then reference issues; every issue under /steps/N names N.
  for (const issue of out) {
    const m = STEP_PATH.exec(issue.path);
    if (m && issue.stepIndex === undefined) issue.stepIndex = Number(m[1]);
  }
  return dedupe(out);
}

function dedupe(issues: ValidationIssue[]): ValidationIssue[] {
  const seen = new Set<string>();
  return issues.filter((i) => {
    const k = `${i.path}\u0000${i.message}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

/** Schema-check a step list (no cross-references: ids resolve against the world at run time). */
export function validateSteps(steps: readonly unknown[]): ValidationIssue[] {
  const out: ValidationIssue[] = [];
  steps.forEach((s, i) => {
    for (const issue of checkSchema(s, 'step', pointer('/steps', i))) out.push({ ...issue, stepIndex: i });
  });
  return out;
}

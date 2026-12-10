/**
 * The scenario JSON Schema — single source of truth (docs/M3-CONTRACTS.md §4.3). Authored as a TS `const` object
 * (no runtime dependency); `scripts/gen-schema.ts` writes it to `schema/scenario.schema.json` (published as
 * `@andyshinn/meshcore-mock-radio/scenario.schema.json`), and tests/scenario check (a) the JSON file is up to date,
 * (b) at type level that the schema's property names / step kinds equal the TS types in ./types.ts, (c) with ajv
 * (devDependency) that the schema accepts every example scenario and that the built-in validator agrees.
 *
 * Dialect: JSON Schema draft-07 (`definitions`), the best-supported dialect in editors (VS Code YAML / JSON).
 *
 * The built-in validator (./validate.ts) interprets this object directly, so it only uses the keywords that
 * interpreter understands: `$ref` (local), `type`, `enum`, `const`, `properties`, `required`,
 * `additionalProperties`, `items` (schema or tuple) + `additionalItems`, `minItems`, `maxItems`, `minimum`,
 * `maximum`, `exclusiveMinimum` (draft-07 number form), `minLength`, `pattern`, `minProperties`, `maxProperties`, `oneOf` (branches must be disjoint: by JSON
 * type, by a `const` property, or by a required key) and the annotations `title` / `description`.
 */
import { RADIO_PROFILES } from '../profiles/index.js';
import { LPP } from '../world/lpp.js';

/** `$id` of the published schema. */
export const SCENARIO_SCHEMA_ID = 'https://unpkg.com/@andyshinn/meshcore-mock-radio/schema/scenario.schema.json';

/**
 * What `parseDuration` (src/clock/duration.ts) accepts, minus surrounding whitespace: a bare number (ms) or one or
 * more `<number><unit>` segments (`ms`, `s`, `m`, `h`, `d`) with an optional sign.
 */
export const DURATION_PATTERN = '^[+-]?(?:(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:ms|s|m|h|d))+$|^[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)$';
/** Same, without a sign (waits, delays, latencies). */
export const NON_NEGATIVE_DURATION_PATTERN =
  '^\\+?(?:(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:ms|s|m|h|d))+$|^\\+?(?:\\d+(?:\\.\\d*)?|\\.\\d+)$';
/** A 32-byte public key as 64 hex chars. */
export const PUBLIC_KEY_PATTERN = '^[0-9a-fA-F]{64}$';
/**
 * A channel secret `resolveChannel` (src/mesh/channels.ts) accepts: 32 / 64 hex chars, or base64 that decodes to
 * 16 / 32 bytes (22 / 43 data chars, optional `=` padding) — the firmware `addChannel` rule (fw:
 * helpers-BaseChatMesh.cpp:911-925). Surrounding whitespace is ignored.
 */
export const CHANNEL_SECRET_PATTERN =
  '^\\s*(?:[0-9a-fA-F]{32}|[0-9a-fA-F]{64}|[A-Za-z0-9+/]{22}={0,2}|[A-Za-z0-9+/]{43}={0,2})\\s*$';

const ref = <const N extends string>(name: N) => ({ $ref: `#/definitions/${name}` }) as const;

/** The late-reply knob (issue #2) of a CLI override. */
const REPLY_DELAY_DESCRIPTION =
  'Send the reply this much later (on top of the firmware CLI reply delay), e.g. after the client timed out. Default 0.';

/** Properties every node type shares (`ScenarioNodeBase`). */
const NODE_BASE_PROPERTIES = {
  id: ref('nodeId'),
  name: { type: 'string', description: 'Advert name. Default: the id.' },
  location: ref('location'),
  rtc: ref('rtc'),
  pathHashSize: { type: 'integer', enum: [1, 2, 3], description: 'Bytes per hop for its own floods.' },
  offline: { type: 'boolean', description: 'Start offline.' },
} as const;

/** One `oneOf` branch per step kind: `{ <kind>: <body> }`, nothing else. */
const stepBranch = <const K extends string, const B extends object>(kind: K, body: B) =>
  ({
    type: 'object',
    required: [kind],
    additionalProperties: false,
    properties: { [kind]: body } as { [P in K]: B },
  }) as const;

export const SCENARIO_SCHEMA = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  $id: SCENARIO_SCHEMA_ID,
  title: 'meshcore-mock-radio scenario',
  description: 'A simulated MeshCore world (radio under test, remote nodes, links) and a script of steps (DESIGN §9).',
  type: 'object',
  additionalProperties: false,
  properties: {
    $schema: { type: 'string', description: 'Editor hint: path or URL of this schema.' },
    name: { type: 'string' },
    description: { type: 'string' },
    seed: {
      type: 'integer',
      minimum: 0,
      maximum: 4294967295,
      description: 'World PRNG seed (identities, ack bytes, jitter, loss). Default 1.',
    },
    profile: {
      type: 'string',
      enum: Object.keys(RADIO_PROFILES),
      description: "Firmware profile. Default 'fw-1.19'.",
    },
    clock: {
      type: 'string',
      enum: ['virtual', 'real'],
      description: "Default clock when the runner does not choose (`serve` uses 'real' regardless). Default 'virtual'.",
    },
    hopLatency: { ...ref('nonNegativeDuration'), description: 'Per-hop on-air latency. Default 300ms.' },
    strict: { type: 'boolean', description: 'Warnings throw. Default false.' },
    radio: ref('radio'),
    nodes: { type: 'array', items: ref('node') },
    links: { type: 'array', items: ref('link') },
    steps: { type: 'array', items: ref('step') },
  },
  definitions: {
    // ---- scalars -------------------------------------------------------------------------------
    duration: {
      description: "Milliseconds, or a duration string ('5s', '300ms', '2m', '1h30m', '-90s').",
      oneOf: [{ type: 'number' }, { type: 'string', pattern: DURATION_PATTERN }],
    },
    nonNegativeDuration: {
      description: "Milliseconds (>= 0), or a duration string ('5s', '300ms', '2m', '1h30m').",
      oneOf: [
        { type: 'number', minimum: 0 },
        { type: 'string', pattern: NON_NEGATIVE_DURATION_PATTERN },
      ],
    },
    timeSpec: {
      description: "Absolute unix seconds (>= 1000000000), or a duration relative to the node's RTC ('-90s').",
      oneOf: [{ type: 'number' }, { type: 'string', pattern: DURATION_PATTERN }],
    },
    nodeId: { type: 'string', minLength: 1, description: "A node id ('radio' = the radio unless renamed)." },
    publicKey: { type: 'string', pattern: PUBLIC_KEY_PATTERN, description: '32-byte public key, 64 hex chars.' },
    location: {
      type: 'object',
      additionalProperties: false,
      required: ['lat', 'lon'],
      properties: {
        lat: { type: 'number', minimum: -90, maximum: 90 },
        lon: { type: 'number', minimum: -180, maximum: 180 },
      },
    },
    rtc: {
      type: 'object',
      additionalProperties: false,
      properties: {
        offset: { ...ref('duration'), description: "Initial RTC = clock + offset ('-90s')." },
        skew: { type: 'number', description: 'Fractional drift (0.001 = +1 ms/s).' },
        epoch: { type: 'number', minimum: 0, description: 'Absolute initial RTC (unix seconds); overrides offset.' },
      },
    },
    channel: {
      description: "A channel name ('Public', '#test') or { name, secret } with a hex / base64 secret.",
      oneOf: [
        { type: 'string', minLength: 1 },
        {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1 },
            secret: {
              type: 'string',
              pattern: CHANNEL_SECRET_PATTERN,
              description: '16 / 32-byte PSK: 32 / 64 hex chars or base64.',
            },
          },
        },
      ],
    },

    // ---- links ---------------------------------------------------------------------------------
    linkJitter: {
      type: 'object',
      additionalProperties: false,
      properties: {
        snr: { type: 'number', minimum: 0 },
        rssi: { type: 'number', minimum: 0 },
        ms: { type: 'number', minimum: 0 },
      },
    },
    linkSettings: {
      type: 'object',
      additionalProperties: false,
      properties: {
        snr: { type: 'number' },
        rssi: { type: 'number' },
        jitter: { oneOf: [{ type: 'number', minimum: 0 }, ref('linkJitter')] },
        drop: { type: 'number', minimum: 0, maximum: 1 },
        latency: ref('nonNegativeDuration'),
      },
    },
    linkSpec: {
      description: 'Link settings; snr / rssi default to 10 dB / -70 dBm. `reverse` overrides the b → a direction.',
      type: 'object',
      additionalProperties: false,
      properties: {
        snr: { type: 'number' },
        rssi: { type: 'number' },
        jitter: { oneOf: [{ type: 'number', minimum: 0 }, ref('linkJitter')] },
        drop: { type: 'number', minimum: 0, maximum: 1 },
        latency: ref('nonNegativeDuration'),
        reverse: ref('linkSettings'),
      },
    },
    link: {
      description: '[a, b] or [a, b, { snr, rssi, ... }].',
      type: 'array',
      minItems: 2,
      maxItems: 3,
      items: [ref('nodeId'), ref('nodeId'), ref('linkSpec')],
      additionalItems: false,
    },
    nodePair: {
      type: 'array',
      minItems: 2,
      maxItems: 2,
      items: [ref('nodeId'), ref('nodeId')],
      additionalItems: false,
    },

    // ---- radio ---------------------------------------------------------------------------------
    radioPrefs: {
      description: 'NodePrefs of the radio (companion_radio NodePrefs.h).',
      type: 'object',
      additionalProperties: false,
      properties: {
        nodeName: { type: 'string' },
        nodeLat: { type: 'number' },
        nodeLon: { type: 'number' },
        freqMhz: { type: 'number' },
        bwKhz: { type: 'number' },
        sf: { type: 'integer' },
        cr: { type: 'integer' },
        txPowerDbm: { type: 'number' },
        airtimeFactor: { type: 'number' },
        rxDelayBase: { type: 'number' },
        txDelayFactor: { type: 'number' },
        directTxDelayFactor: { type: 'number' },
        multiAcks: { type: 'integer', minimum: 0 },
        manualAddContacts: { type: 'integer', minimum: 0 },
        telemetryModes: {
          type: 'object',
          additionalProperties: false,
          required: ['base', 'loc', 'env'],
          properties: {
            base: { type: 'integer', minimum: 0, maximum: 3 },
            loc: { type: 'integer', minimum: 0, maximum: 3 },
            env: { type: 'integer', minimum: 0, maximum: 3 },
          },
        },
        advertLocPolicy: { type: 'integer', minimum: 0 },
        blePin: { type: 'integer', minimum: 0 },
        autoaddConfig: { type: 'integer', minimum: 0 },
        autoaddMaxHops: { type: 'integer', minimum: 0 },
        clientRepeat: { type: 'boolean' },
        pathHashMode: { type: 'integer', minimum: 0, maximum: 2 },
      },
    },
    radio: {
      description: 'The device under test.',
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { ...ref('nodeId'), description: "Default 'radio'." },
        name: { type: 'string' },
        channels: { type: 'array', items: ref('channel') },
        prefs: ref('radioPrefs'),
        location: ref('location'),
        rtc: ref('rtc'),
        knows: {
          description: "Pre-seeded contacts: node ids, or 'all' (every scenario node).",
          oneOf: [
            { type: 'array', items: ref('nodeId') },
            { type: 'string', enum: ['all'] },
          ],
        },
        customVars: { type: 'object', additionalProperties: { type: 'string' } },
        board: ref('radioBoard'),
        gps: {
          description: 'A GPS on the board (`true` = no fix yet), driven by the fw-1.19 companion CLI `gps …` commands.',
          oneOf: [{ type: 'boolean' }, ref('radioGps')],
        },
      },
    },
    radioBoard: {
      description: 'Companion board build options (fw-1.19 companion CLI).',
      type: 'object',
      additionalProperties: false,
      properties: {
        buzzer: { type: 'boolean', description: 'PIN_BUZZER build: `get/set buzzer`.' },
        adcMultiplier: {
          type: 'number',
          exclusiveMinimum: 0,
          description: 'Default multiplier (> 0) of an adjustable battery ADC: `get/set adc.multiplier`.',
        },
      },
    },
    radioGps: {
      description: 'Initial GPS readings and gps prefs (`MockGpsOptions`).',
      type: 'object',
      additionalProperties: false,
      properties: {
        fix: { type: 'boolean' },
        sats: { type: 'integer', minimum: -2147483648, maximum: 2147483647 },
        lat: { type: 'number' },
        lon: { type: 'number' },
        ageSec: { type: 'number', minimum: 0 },
        active: { type: 'boolean' },
        hwEnabled: { type: 'boolean' },
        acquisitionSec: { type: 'integer', minimum: 0, maximum: 4294967295 },
        firstFixTimeout: { type: 'integer', minimum: 0, maximum: 4294967295 },
        once: { type: 'boolean' },
        fixStats: {
          type: 'object',
          additionalProperties: false,
          properties: {
            lastTtffMs: { type: 'integer', minimum: 0, maximum: 4294967295 },
            maxTtffMs: { type: 'integer', minimum: 0, maximum: 4294967295 },
            consecutiveFixes: { type: 'integer', minimum: 0, maximum: 4294967295 },
            consecutiveMisses: { type: 'integer', minimum: 0, maximum: 4294967295 },
          },
        },
        diagnostics: { type: 'string' },
        enabled: { type: 'boolean' },
        period: { type: 'integer', minimum: 0, maximum: 4294967295 },
      },
    },

    // ---- nodes ---------------------------------------------------------------------------------
    aclEntry: {
      description: 'Give `node` or `publicKey`. Role default admin; `permissions` (raw byte) wins over `role`.',
      type: 'object',
      additionalProperties: false,
      properties: {
        node: ref('nodeId'),
        publicKey: ref('publicKey'),
        role: { type: 'string', enum: ['guest', 'read-only', 'read-write', 'admin'] },
        permissions: { type: 'integer', minimum: 0, maximum: 255 },
      },
    },
    neighbour: {
      description: 'Give `node` or `publicKey`.',
      type: 'object',
      additionalProperties: false,
      properties: {
        node: ref('nodeId'),
        publicKey: ref('publicKey'),
        snr: { type: 'number' },
        heardAgo: ref('nonNegativeDuration'),
        advertTimestamp: { type: 'integer', minimum: 0 },
      },
    },
    region: {
      description: 'A region name (under the wildcard, flood allowed) or { name, parent?, allowFlood? }.',
      oneOf: [
        { type: 'string', minLength: 1 },
        {
          type: 'object',
          additionalProperties: false,
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 1 },
            parent: { type: 'string', minLength: 1 },
            allowFlood: { type: 'boolean' },
          },
        },
      ],
    },
    lppReading: {
      type: 'object',
      additionalProperties: false,
      required: ['channel', 'type', 'value'],
      properties: {
        channel: { type: 'integer', minimum: 0, maximum: 255 },
        type: {
          description: 'CayenneLPP type name or numeric id.',
          oneOf: [
            { type: 'string', enum: Object.keys(LPP) },
            { type: 'integer', minimum: 0, maximum: 255 },
          ],
        },
        value: {
          description: 'A number, [x, y, z] / [r, g, b], or { lat, lon, alt } (GPS).',
          oneOf: [
            { type: 'number' },
            { type: 'array', items: { type: 'number' }, minItems: 3, maxItems: 3 },
            {
              type: 'object',
              additionalProperties: false,
              required: ['lat', 'lon', 'alt'],
              properties: { lat: { type: 'number' }, lon: { type: 'number' }, alt: { type: 'number' } },
            },
          ],
        },
      },
    },
    repeaterPrefs: {
      description: 'Repeater NodePrefs (helpers/CommonCLI.h); field comments in RepeaterPrefs name the CLI keys.',
      type: 'object',
      additionalProperties: false,
      properties: {
        nodeName: { type: 'string' },
        nodeLat: { type: 'number' },
        nodeLon: { type: 'number' },
        password: { type: 'string' },
        guestPassword: { type: 'string' },
        roPassword: { type: 'string' },
        ownerInfo: { type: 'string' },
        freq: { type: 'number' },
        bw: { type: 'number' },
        sf: { type: 'integer' },
        cr: { type: 'integer' },
        txPowerDbm: { type: 'number' },
        airtimeFactor: { type: 'number' },
        rxDelayBase: { type: 'number' },
        txDelayFactor: { type: 'number' },
        directTxDelayFactor: { type: 'number' },
        disableFwd: { type: 'boolean' },
        advertInterval: { type: 'integer', minimum: 0 },
        floodAdvertInterval: { type: 'integer', minimum: 0 },
        floodMax: { type: 'integer', minimum: 0 },
        floodMaxUnscoped: { type: 'integer', minimum: 0 },
        floodMaxAdvert: { type: 'integer', minimum: 0 },
        interferenceThreshold: { type: 'number' },
        agcResetInterval: { type: 'integer', minimum: 0 },
        multiAcks: { type: 'integer', minimum: 0 },
        allowReadOnly: { type: 'boolean' },
        pathHashMode: { type: 'integer', minimum: 0, maximum: 2 },
        loopDetect: { type: 'integer', minimum: 0, maximum: 3 },
        cadEnabled: { type: 'boolean' },
        rxBoostedGain: { type: 'boolean' },
        radioFemRxgain: { type: 'number' },
        radioFemTxgain: { type: 'number' },
        advertLocPolicy: { type: 'integer', minimum: 0, maximum: 2 },
        gpsEnabled: { type: 'boolean' },
        gpsInterval: { type: 'integer', minimum: 0 },
        powersavingEnabled: { type: 'boolean' },
        adcMultiplier: { type: 'number' },
        discoveryModTimestamp: { type: 'integer', minimum: 0 },
      },
    },
    companion: {
      description: 'A scripted chat node (CompanionNode).',
      type: 'object',
      additionalProperties: false,
      required: ['id', 'type'],
      properties: {
        type: { type: 'string', const: 'companion' },
        ...NODE_BASE_PROPERTIES,
        channels: { type: 'array', items: ref('channel') },
        ack: { type: 'boolean', description: 'ACK received DMs. Default true.' },
        autoReply: {
          description: "'echo', or { text } for a fixed reply to every received DM.",
          oneOf: [
            { type: 'string', enum: ['echo'] },
            {
              type: 'object',
              additionalProperties: false,
              required: ['text'],
              properties: { text: { type: 'string' } },
            },
          ],
        },
        autoReplyDelay: ref('nonNegativeDuration'),
        knowsAll: { type: 'boolean', description: 'Every node is a known peer. Default true.' },
      },
    },
    repeater: {
      description: 'A simple_repeater (relay + remote admin).',
      type: 'object',
      additionalProperties: false,
      required: ['id', 'type'],
      properties: {
        type: { type: 'string', const: 'repeater' },
        ...NODE_BASE_PROPERTIES,
        password: { type: 'string', description: "Admin password. Default 'password'." },
        guestPassword: { type: 'string', description: 'Guest password. Default "" (blank logins are guests).' },
        roPassword: {
          type: 'string',
          description: 'fw-1.19 read-only password (read-only role, never saved). Default "" (disabled).',
        },
        acl: { type: 'array', items: ref('aclEntry') },
        owner: { type: 'string', description: "Owner info; '|' separates lines." },
        regions: { type: 'array', items: ref('region') },
        defaultRegion: { type: 'string' },
        homeRegion: { type: 'string' },
        prefs: ref('repeaterPrefs'),
        neighbours: { type: 'array', items: ref('neighbour') },
        fwVersion: { type: 'string' },
        buildDate: { type: 'string' },
        fwLevel: { type: 'integer', minimum: 0, maximum: 255 },
        loginResponse: { type: 'string', enum: ['server-login-ok', 'legacy-ok'] },
        rebootDelay: ref('nonNegativeDuration'),
        battMv: { type: 'integer', minimum: 0, maximum: 65535 },
        mcuTemperature: { type: 'number' },
        telemetry: { type: 'array', items: ref('lppReading') },
        disableForward: { type: 'boolean' },
        cli: {
          description: 'CLI overrides: command key → fixed reply (null = no reply) or { reply, delay } (a late reply).',
          type: 'object',
          additionalProperties: { oneOf: [{ type: ['string', 'null'] }, ref('cliReply')] },
        },
      },
    },
    sensor: {
      description: 'A simple_sensor (telemetry, login).',
      type: 'object',
      additionalProperties: false,
      required: ['id', 'type'],
      properties: {
        type: { type: 'string', const: 'sensor' },
        ...NODE_BASE_PROPERTIES,
        password: { type: 'string', description: "Admin password. Default 'password'." },
        guestPassword: {
          type: 'string',
          description: 'fw-1.19 guest password: base telemetry only, never saved. Default "" (disabled).',
        },
        roPassword: {
          type: 'string',
          description: 'fw-1.19 read-only password: no location telemetry, never saved. Default "" (disabled).',
        },
        acl: { type: 'array', items: ref('aclEntry') },
        defaultRegion: {
          type: 'string',
          description: 'Default scope region: SUBSCRIBE needs one, flood replies use its key. Default none.',
        },
        gpio: {
          type: 'integer',
          minimum: 0,
          maximum: 4294967295,
          description: 'Initial GPIO register read and written by the `io` command. Default 0.',
        },
        battMv: { type: 'integer', minimum: 0, maximum: 65535 },
        mcuTemperature: { type: 'number' },
        telemetry: { type: 'array', items: ref('lppReading') },
        fwVersion: { type: 'string' },
        buildDate: { type: 'string' },
        fwLevel: { type: 'integer', minimum: 0, maximum: 255 },
      },
    },
    node: {
      type: 'object',
      required: ['id', 'type'],
      properties: { id: ref('nodeId'), type: { type: 'string', enum: ['companion', 'repeater', 'sensor'] } },
      oneOf: [ref('companion'), ref('repeater'), ref('sensor')],
    },

    // ---- steps ---------------------------------------------------------------------------------
    channelPostStep: {
      type: 'object',
      additionalProperties: false,
      required: ['from', 'channel', 'text'],
      properties: {
        from: { ...ref('nodeId'), description: 'A companion.' },
        channel: { type: 'string', minLength: 1, description: "One of the sender's channels." },
        text: { type: 'string' },
        sentAt: ref('timeSpec'),
        senderName: { type: 'string' },
      },
    },
    dmStep: {
      type: 'object',
      additionalProperties: false,
      required: ['from', 'text'],
      properties: {
        from: { ...ref('nodeId'), description: 'A companion.' },
        to: { ...ref('nodeId'), description: 'Default: the radio.' },
        text: { type: 'string' },
        sentAt: ref('timeSpec'),
        attempt: { type: 'integer', minimum: 0, maximum: 255 },
        route: { type: 'string', enum: ['auto', 'flood', 'direct'] },
      },
    },
    advertStep: {
      type: 'object',
      additionalProperties: false,
      required: ['from'],
      properties: {
        from: ref('nodeId'),
        flood: { type: 'boolean', description: 'Default true; false = zero-hop.' },
        timestamp: ref('timeSpec'),
      },
    },
    offlineStep: {
      oneOf: [
        ref('nodeId'),
        {
          type: 'object',
          additionalProperties: false,
          required: ['node'],
          properties: {
            node: ref('nodeId'),
            for: { ...ref('nonNegativeDuration'), description: 'Come back online after this long.' },
          },
        },
      ],
    },
    rebootStep: {
      oneOf: [
        ref('nodeId'),
        {
          type: 'object',
          additionalProperties: false,
          required: ['node'],
          properties: {
            node: ref('nodeId'),
            delay: { ...ref('nonNegativeDuration'), description: "Offline time; default the node's rebootDelay." },
          },
        },
      ],
    },
    cliReply: {
      description: 'A fixed CLI reply sent late.',
      type: 'object',
      additionalProperties: false,
      required: ['reply'],
      properties: {
        reply: { type: ['string', 'null'], description: 'Fixed reply; null = no reply.' },
        delay: { ...ref('nonNegativeDuration'), description: REPLY_DELAY_DESCRIPTION },
      },
    },
    cliStep: {
      type: 'object',
      additionalProperties: false,
      required: ['node', 'command', 'reply'],
      properties: {
        node: { ...ref('nodeId'), description: 'A repeater.' },
        command: { type: 'string', minLength: 1 },
        reply: { type: ['string', 'null'], description: 'Fixed reply; null = no reply.' },
        delay: { ...ref('nonNegativeDuration'), description: REPLY_DELAY_DESCRIPTION },
      },
    },
    step: {
      description: 'One step: an object with exactly one key.',
      type: 'object',
      minProperties: 1,
      maxProperties: 1,
      oneOf: [
        stepBranch('channelPost', ref('channelPostStep')),
        stepBranch('dm', ref('dmStep')),
        stepBranch('advert', ref('advertStep')),
        stepBranch('wait', ref('nonNegativeDuration')),
        stepBranch('offline', ref('offlineStep')),
        stepBranch('online', ref('nodeId')),
        stepBranch('link', ref('link')),
        stepBranch('unlink', ref('nodePair')),
        stepBranch('reboot', ref('rebootStep')),
        stepBranch('cli', ref('cliStep')),
        stepBranch('log', { type: 'string' }),
      ],
    },
  },
} as const;

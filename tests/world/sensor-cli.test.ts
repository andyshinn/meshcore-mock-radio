/**
 * Issue #23: the sensor runs CommonCLI like the repeater (`_cli.handleCommand`, fw: simple_sensor-SensorMesh.cpp:519;
 * fw-1.19: :608) over its own NodePrefs (fw: :799-824), with the sensor's CommonCLICallbacks
 * (fw: simple_sensor-SensorMesh.h:57-83), and takes the repeater's `onCli` overrides (`{ reply, delay }`, promises,
 * `runDefault()`), so a late or missing sensor reply can be scripted.
 */
import { describe, expect, it } from 'vitest';
import { PAYLOAD_TYPE, TXT_TYPE } from '../../src/constants/packet.js';
import type { Packet } from '../../src/packet/packet.js';
import { decodeAdvert } from '../../src/packet/payloads/advert.js';
import { decodeAdvertData } from '../../src/packet/payloads/advertData.js';
import { FW_1_17_PROFILE, FW_1_18_PROFILE, FW_1_19_PROFILE } from '../../src/profiles/index.js';
import type { RadioProfile } from '../../src/profiles/types.js';
import { toHex } from '../../src/util/bytes.js';
import { SensorNode } from '../../src/world/nodes/sensor.js';
import type { RepeaterCliEvent } from '../../src/world/repeater/types.js';
import type { SensorOptions } from '../../src/world/types.js';
import { makeWorld } from './helpers.js';
import { Client } from './sensorClient.js';

const L = { snr: 6.25, rssi: -70 } as const;
const T0 = 1_750_000_000;
/** fw: simple_sensor-SensorMesh.cpp:66 CLI_REPLY_DELAY_MILLIS. */
const SENSOR_CLI_REPLY_DELAY_MS = 1000;
/** The world's hop latency (tests/world/helpers.ts). */
const HOP_MS = 300;

function setup(opts: SensorOptions = {}, profile: RadioProfile = FW_1_19_PROFILE, strict = false) {
  const w = makeWorld({ seed: 9, profile, strict });
  const client = new Client(w, 'Alice');
  const sensor = new SensorNode(w, { name: 'Temp', ...opts });
  client.know(sensor);
  w.link(client, sensor, L);
  return { w, client, sensor };
}

async function loggedIn(opts: SensorOptions = {}, profile: RadioProfile = FW_1_19_PROFILE) {
  const s = setup(opts, profile);
  s.client.login(s.sensor, 'password', T0);
  await s.w.advance('2s');
  s.client.got.length = 0;
  return s;
}

/** The CLI_DATA reply texts the client received. */
function texts(client: Client): string[] {
  return client.got
    .filter((g) => g.type === PAYLOAD_TYPE.TXT_MSG)
    .map((g) => new TextDecoder().decode(g.data.subarray(5)).replace(/\0+$/, ''));
}

describe('sensor CommonCLI (issue #23; fw: simple_sensor-SensorMesh.cpp:519, helpers-CommonCLI.cpp:183-484)', () => {
  it('identity and prefs commands answer like the repeater, from the sensor build', () => {
    for (const profile of [FW_1_19_PROFILE, FW_1_18_PROFILE, FW_1_17_PROFILE]) {
      const { w, sensor } = setup({}, profile, true); // strict: a not-implemented warning would throw
      expect(sensor.cli('ver')).toBe(`${sensor.profile.fwVersion} (Build: ${sensor.profile.buildDate})`);
      expect(sensor.cli('board')).toBe(sensor.profile.manufacturer);
      expect(sensor.cli('get role')).toBe('> sensor');
      expect(sensor.cli('get name')).toBe('> Temp');
      expect(sensor.cli('get public.key')).toBe(`> ${toHex(sensor.publicKey).toUpperCase()}`);
      expect(sensor.cli('get owner.info')).toBe('> ');
      expect(sensor.cli('set owner.info Lab|Rack 2')).toBe('OK');
      expect(sensor.cli('get owner.info')).toBe('> Lab|Rack 2');
      expect(sensor.cli('neighbors')).toBe('not supported'); // fw: simple_sensor-SensorMesh.h:71-73
      expect(sensor.cli('neighbor.remove 0102')).toBe('OK'); // removeNeighbor default no-op
      expect(sensor.cli('clear stats')).toBe('(OK - stats reset)'); // clearStats() {} (fw: SensorMesh.h:79)
      expect(sensor.cli('get nonsense')).toBe('??: nonsense');
      expect(sensor.cli('set nonsense 1')).toBe('unknown config: nonsense 1');
      expect(sensor.cli('frobnicate')).toBe('Unknown command');
      expect(sensor.cli('sensor list')).toBe('no custom var');
      expect(w.warnings).toEqual([]);
    }
  });

  it("the sensor's NodePrefs defaults differ from the repeater's (fw: :799-824; fw-1.19: :895-920)", () => {
    const { sensor } = setup();
    expect(sensor.cli('get repeat')).toBe('> off'); // disable_fwd = true (fw: :814)
    expect(sensor.cli('get flood.advert.interval')).toBe('> 0'); // fw: :813
    expect(sensor.cli('get advert.interval')).toBe('> 2'); // fw: :812
    expect(sensor.cli('get flood.max')).toBe('> 64'); // fw: :815
    expect(sensor.cli('get flood.max.unscoped')).toBe('> 0'); // initialiser (helpers-CommonCLI.h:47)
    expect(sensor.cli('get flood.max.advert')).toBe('> 0');
    expect(sensor.cli('get loop.detect')).toBe('> off');
    expect(sensor.cli('get direct.txdelay')).toBe('> 0.1999999'); // fw: :802 0.2f through StrHelper::ftoa
    expect(sensor.cli('get txdelay')).toBe('> 0.5'); // fw: :801
  });

  it('set name renames the node (adverts carry it); set lat / lon and advert.loc drive the advert location', async () => {
    const { w, sensor } = setup();
    const lastAdvert = () => {
      const adv = w.onAir.filter((e) => e.from === sensor.id && e.payloadType === 'ADVERT').at(-1);
      return decodeAdvertData(decodeAdvert((adv as { packet: Packet }).packet.payload).appData);
    };
    expect(sensor.cli('set name Probe-7')).toBe('OK');
    expect(sensor.name).toBe('Probe-7');
    expect(sensor.cli('get name')).toBe('> Probe-7');
    sensor.name = 'Probe-8'; // a direct rename is what `get name` reads
    expect(sensor.cli('get name')).toBe('> Probe-8');
    expect(sensor.cli('set lat 37.5')).toBe('OK');
    expect(sensor.cli('set lon -122.25')).toBe('OK');
    expect(sensor.cli('advert')).toBe('OK - Advert sent');
    await w.advance('2s'); // CLI_ADVERT_DELAY 1500 ms
    const data = lastAdvert();
    expect(data.name).toBe('Probe-8');
    expect(data.location).toEqual({ latE6: 37_500_000, lonE6: -122_250_000 });
    expect(sensor.cli('set advert.loc none')).toBe('OK'); // fw-1.19: helpers-CommonCLI.cpp:476-491
    expect(sensor.cli('advert.zerohop')).toBe('OK - zerohop advert sent');
    await w.advance('2s');
    expect(lastAdvert().location).toBeUndefined();
  });

  it('path.hash.mode is the pathHashSize option and sets the hash size of own floods (fw: :945)', async () => {
    const { w, sensor } = setup({ pathHashSize: 2 });
    expect(sensor.cli('get path.hash.mode')).toBe('> 1');
    expect(sensor.cli('set path.hash.mode 2')).toBe('OK');
    sensor.cli('advert');
    await w.advance('2s');
    const adv = w.onAir.filter((e) => e.from === sensor.id && e.payloadType === 'ADVERT').at(-1);
    expect((adv as { packet: Packet }).packet.pathHashSize).toBe(3);
  });

  it('a location changed in place still reaches the next advert', () => {
    const { sensor } = setup({ location: { lat: 1, lon: 2 } });
    const loc = () =>
      decodeAdvertData(decodeAdvert((sensor.buildAdvert() as { packet: Packet }).packet.payload).appData).location;
    expect(loc()).toEqual({ latE6: 1_000_000, lonE6: 2_000_000 });
    (sensor.location as { lat: number }).lat = 3;
    expect(loc()).toEqual({ latE6: 3_000_000, lonE6: 2_000_000 });
    expect(sensor.cli('get lat')).toBe('> 3.0');
  });

  it("the release's CommonCLI switches apply (get advert.loc is fw-1.19 only)", () => {
    expect(setup({}, FW_1_19_PROFILE).sensor.cli('get advert.loc')).toBe('> prefs');
    expect(setup({}, FW_1_18_PROFILE).sensor.cli('get advert.loc')).toBe('??: advert.loc');
  });

  it('setperm and serial get acl (fw: :465-498)', () => {
    const { client, sensor } = setup();
    const hex = toHex(client.publicKey);
    expect(sensor.cli(`setperm ${hex} 3`)).toBe('OK');
    expect(sensor.clients.map((c) => [toHex(c.publicKey), c.permissions])).toEqual([[hex, 3]]);
    expect(sensor.cli('get acl')).toBe(`ACL:\n03 ${hex.toUpperCase()}`);
    expect(sensor.cli('setperm 0102')).toBe('Err - bad params'); // no separator
  });

  it('stats-core reports the sensor battery and error flags (serial only)', () => {
    const { sensor } = setup({ battMv: 3700 });
    sensor.errFlags = 0x100;
    expect(sensor.cli('stats-core')).toMatch(/^\{"battery_mv":3700,"uptime_secs":\d+,"errors":256,"queue_len":0\}$/);
    expect(sensor.cli('stats-core', { senderTimestamp: T0 })).toBe('Unknown command'); // remote: serialOnly
  });

  it('clear stats keeps the counters (clearStats() {}, fw: SensorMesh.h:79); discover.neighbors is repeater-only', async () => {
    const { w, sensor } = await loggedIn();
    const before = sensor.cli('stats-packets');
    expect(before).not.toBe('{"recv":0,"sent":0,"flood_tx":0,"direct_tx":0,"flood_rx":0,"direct_rx":0,"recv_errors":0}');
    expect(sensor.cli('clear stats')).toBe('(OK - stats reset)');
    expect(sensor.cli('stats-packets')).toBe(before);
    // simple_sensor's handleCommand has no `discover.neighbors` branch: CommonCLI answers "Unknown command"
    expect(sensor.cli('discover.neighbors')).toBe('Unknown command');
    expect(w.warnings).toEqual([]);
  });

  it('password commands keep working through the shared table; the node fields are views over the prefs', () => {
    const { sensor } = setup();
    expect(sensor.cli('password hunter2')).toBe('password now: hunter2');
    expect(sensor.password).toBe('hunter2');
    sensor.guestPassword = 'guest';
    expect(sensor.cli('get guest.password')).toBe('> guest');
  });

  it('region and reboot commands are flagged not implemented (one default region, no reboot model)', () => {
    const { w, sensor } = setup();
    expect(sensor.cli('region')).toBe('mock: not implemented: region');
    expect(sensor.cli('region put foo')).toBe('mock: not implemented: region put foo');
    expect(sensor.cli('reboot')).toBe('mock: not implemented: reboot');
    expect(sensor.isOnline).toBe(true);
    expect(w.warnings.map((x) => x.message)).toEqual([
      'sensor CLI: not implemented: region',
      'sensor CLI: not implemented: region put foo',
      'sensor CLI: not implemented: reboot',
    ]);
  });

  it('remote: an admin gets CommonCLI replies over the air, prefix reflected', async () => {
    const { w, client, sensor } = await loggedIn();
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'get role');
    client.txt(sensor, T0 + 11, TXT_TYPE.CLI_DATA, 'a1|board');
    await w.advance('3s');
    expect(texts(client)).toEqual(['> sensor', `a1|${sensor.profile.manufacturer}`]);
  });
});

describe('sensor onCli overrides (issue #23; same semantics as RepeaterNode.onCli)', () => {
  it('a fixed reply, longest whole-word key, args, runDefault() and the cli event', () => {
    const { sensor } = setup();
    const events: RepeaterCliEvent[] = [];
    sensor.on('cli', (e) => events.push(e));
    sensor.onCli('get interval', '> 900');
    sensor.onCli('get', (args, ctx) => (args === 'name' ? `wrapped ${ctx.runDefault()}` : undefined));
    expect(sensor.cli('get interval')).toBe('> 900');
    expect(sensor.cli('get intervalx')).toBe(''); // 'get' override: args 'intervalx' → no reply
    expect(sensor.cli('get name')).toBe('wrapped > Temp');
    expect(sensor.cli('01|get interval')).toBe('01|> 900');
    expect(events.map((e) => [e.command, e.reply])).toEqual([
      ['get interval', '> 900'],
      ['get intervalx', undefined],
      ['get name', 'wrapped > Temp'],
      ['get interval', '01|> 900'],
    ]);
  });

  it('opts.cli and on("cli", key, fn) install overrides; the unsubscribe removes one', () => {
    const { sensor } = setup({ cli: { ver: '> custom' } });
    expect(sensor.cli('ver')).toBe('> custom');
    const off = sensor.on('cli', 'board', 'Acme');
    expect(sensor.cli('board')).toBe('Acme');
    off();
    expect(sensor.cli('board')).toBe(sensor.profile.manufacturer);
  });

  it('overrides run before the deprecated cliHandler, which still runs before the built-ins', () => {
    const { sensor } = setup();
    sensor.cliHandler = (cmd) => (cmd === 'ver' || cmd === 'board' ? 'handler' : undefined);
    sensor.onCli('ver', 'override');
    expect(sensor.cli('ver')).toBe('override');
    expect(sensor.cli('board')).toBe('handler');
    expect(sensor.cli('get role')).toBe('> sensor');
  });

  it('null: the command is never answered over the air', async () => {
    const { w, client, sensor } = await loggedIn();
    sensor.onCli('get interval', null);
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'get interval');
    await w.advance('10s');
    expect(client.got).toEqual([]);
  });

  it('{ reply, delay }: the reply goes on air delay + CLI_REPLY_DELAY (1 s) after the command', async () => {
    const { w, client, sensor } = await loggedIn({ cli: { ver: { reply: '> late', delay: '35s' } } });
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'ver');
    await w.advance(HOP_MS + 1);
    expect(sensor.pendingReplies).toBe(1);
    await w.advance(35_000 + SENSOR_CLI_REPLY_DELAY_MS - 2);
    expect(client.got).toEqual([]);
    await w.advance(HOP_MS + 2);
    expect(texts(client)).toEqual(['> late']);
    expect(sensor.pendingReplies).toBe(0);
  });

  it('a handler returning a promise answers when it settles; cli() throws, cliAsync() awaits', async () => {
    const { w, client, sensor } = await loggedIn();
    let resolve: (v: string) => void = () => {};
    sensor.onCli('slow', () => new Promise<string>((r) => (resolve = r)));
    client.txt(sensor, T0 + 10, TXT_TYPE.CLI_DATA, 'slow');
    await w.advance('5s');
    expect(client.got).toEqual([]);
    expect(sensor.pendingReplies).toBe(1);
    resolve('done');
    await w.advance('2s');
    expect(texts(client)).toEqual(['done']);
    expect(() => sensor.cli('slow')).toThrow(TypeError);
    const p = sensor.cliAsync('slow');
    resolve('console');
    await expect(p).resolves.toBe('console');
  });

  it('runDefault() runs the built-in command, not the deprecated cliHandler; cliHandler keeps `this`', () => {
    const { sensor } = setup();
    sensor.cliHandler = function (this: SensorNode, cmd) {
      return cmd === 'ver' ? `legacy ${this.name}` : undefined;
    };
    expect(sensor.cli('ver')).toBe('legacy Temp');
    sensor.onCli('ver', (_args, ctx) => `[${ctx.runDefault()}] on ${ctx.node.name}`);
    expect(sensor.cli('ver')).toBe(`[${sensor.profile.fwVersion} (Build: ${sensor.profile.buildDate})] on Temp`);
  });

  it('an invalid delay fails at install time', () => {
    const { sensor } = setup();
    expect(() => sensor.onCli('ver', { reply: 'x', delay: -1 })).toThrow(RangeError);
  });
});

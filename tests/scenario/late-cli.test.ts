/**
 * Late CLI replies from scenarios (issue #2): a repeater's `cli` map entry `{ reply, delay }` and the
 * `cli: { node, command, reply, delay }` step, from YAML and from the builder, driven end to end through the radio.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { type Command, decodeFrame, encodeCommand, type Frame } from '../../src/codec/index.js';
import { TXT_TYPE } from '../../src/constants/packet.js';
import { createWorldFromScenario, parseScenario, ScenarioValidationError } from '../../src/scenario/index.js';
import type { ScenarioWorld } from '../../src/scenario/types.js';
import type { RepeaterNode } from '../../src/world/nodes/repeater.js';
import { CLI_REPLY_DELAY_MS } from '../../src/world/repeater/text.js';

const YAML = `
name: late replies
radio: { name: Base, knows: all }
nodes:
  - id: hill
    type: repeater
    name: Hilltop
    password: hunter2
    cli:
      get bootloader.ver: { reply: "> 0.9.1", delay: 45s }
      neighbors: null
links:
  - [radio, hill]
steps:
  - cli: { node: hill, command: ver, reply: "v9 (late)", delay: 30s }
`;

/** Default world hop latency. */
const HOP_MS = 300;

const worlds: ScenarioWorld[] = [];
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.world.stop();
});

/** The radio over an in-process transport: logs in to `hill` and sends CLI lines; collects CLI replies by time. */
async function admin(sw: ScenarioWorld) {
  const rpt = sw.nodes.hill as RepeaterNode;
  const transport = sw.radio.connectInProcess();
  const opts = { fwVerCode: sw.world.profile.fwVerCode, appTargetVer: 0, maxFrameSize: 176 };
  const frames: Frame[] = [];
  transport.onData((b) => frames.push(decodeFrame(b, opts)));
  const send = async (cmd: Command) => {
    const before = frames.length;
    await transport.send(encodeCommand(cmd, opts));
    return frames.slice(before);
  };
  await send({ type: 'SEND_LOGIN', publicKey: rpt.publicKey, password: 'hunter2' });
  await sw.world.advance(2000);
  expect(frames.some((f) => f.type === 'LOGIN_SUCCESS')).toBe(true);
  /** When the repeater put each TXT_MSG (CLI reply) on air. */
  const replyTimes: number[] = [];
  rpt.on('tx', (e) => {
    if (e.payloadType === 'TXT_MSG') replyTimes.push(e.at);
  });
  return {
    rpt,
    replyTimes,
    cli: (text: string) =>
      send({
        type: 'SEND_TXT_MSG',
        txtType: TXT_TYPE.CLI_DATA,
        attempt: 0,
        timestamp: rpt.rtc.now(),
        pubKeyPrefix: rpt.publicKey.slice(0, 6),
        text,
      }),
    async texts(): Promise<string[]> {
      const out: string[] = [];
      for (;;) {
        const [f] = await send({ type: 'SYNC_NEXT_MESSAGE' });
        if (f?.type !== 'CONTACT_MSG_RECV') return out;
        out.push(f.text);
      }
    },
  };
}

describe('late CLI replies from a YAML scenario', () => {
  it('node cli map { reply, delay } and the cli step with delay answer late through the radio', async () => {
    const sw = createWorldFromScenario(parseScenario(YAML, { filename: 'late.yaml' }));
    worlds.push(sw);
    await sw.play(); // installs the `ver` override
    const a = await admin(sw);
    const ctx = {} as Parameters<NonNullable<ReturnType<typeof a.rpt.cliHandlers.get>>>[1];
    expect(a.rpt.cliHandlers.get('ver')?.('', ctx)).toEqual({ reply: 'v9 (late)', delay: '30s' });
    expect(a.rpt.cliHandlers.get('get bootloader.ver')?.('', ctx)).toEqual({ reply: '> 0.9.1', delay: '45s' });

    const t0 = sw.world.clock.now();
    await a.cli('get bootloader.ver');
    await a.cli('ver');
    await a.cli('get name'); // built-in, answered at once
    await sw.world.advance(5000);
    expect(await a.texts()).toEqual(['> Hilltop']);
    await sw.world.advance(30_000);
    expect(await a.texts()).toEqual(['v9 (late)']);
    await sw.world.advance(15_000);
    expect(await a.texts()).toEqual(['> 0.9.1']);
    // each command reaches the repeater one hop (300 ms) after it was sent
    expect(a.replyTimes.map((at) => at - t0 - HOP_MS)).toEqual([
      CLI_REPLY_DELAY_MS,
      30_000 + CLI_REPLY_DELAY_MS,
      45_000 + CLI_REPLY_DELAY_MS,
    ]);
  });

  it('the builder form plays the same step', async () => {
    const sw = createWorldFromScenario(parseScenario(YAML));
    worlds.push(sw);
    await sw.world.play((s) => s.cli('hill', 'clock', { reply: 'tick', delay: '10s' }));
    const a = await admin(sw);
    const t0 = sw.world.clock.now();
    await a.cli('clock');
    await sw.world.advance(10_000 + CLI_REPLY_DELAY_MS + 1000);
    expect(await a.texts()).toEqual(['tick']);
    expect(a.replyTimes.map((at) => at - t0 - HOP_MS)).toEqual([10_000 + CLI_REPLY_DELAY_MS]);
  });

  it('a bad delay in YAML is a validation issue with its line', () => {
    const bad = YAML.replace('delay: 30s', 'delay: -30s');
    let err: unknown;
    try {
      parseScenario(bad, { filename: 'bad.yaml' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(ScenarioValidationError);
    const issue = (err as ScenarioValidationError).issues[0];
    expect(issue?.path).toBe('/steps/0/cli/delay');
    expect(issue?.line).toBe(15);
  });
});

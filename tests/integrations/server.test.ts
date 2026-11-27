/**
 * The serve core of the adapters (src/integrations/server.ts) and the Vitest `createGlobalSetup` /
 * `injectMockRadio`, against the real `serve` on ephemeral ports.
 */
import { connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { decodeFrame, encodeCommand } from '../../src/codec/index.js';
import { addressOf, type MockRadioServer, resolveServeOptions, startMockRadio } from '../../src/integrations/server.js';
import { createGlobalSetup, injectMockRadio, type ProvidedMockRadio } from '../../src/integrations/vitest.js';
import { connectWsClient } from '../../src/transports/ws.js';

const SCENARIO = fileURLToPath(new URL('./fixtures/e2e.yaml', import.meta.url));
const FIXTURES = fileURLToPath(new URL('./fixtures/', import.meta.url));

/** One request over TCP serial framing (`'<' + len16le + frame`, replies `'>' + len16le + frame`). */
async function tcpRequest(port: number, frame: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: '127.0.0.1', port }, () => {
      const out = new Uint8Array(3 + frame.length);
      out[0] = 0x3c;
      out[1] = frame.length & 0xff;
      out[2] = frame.length >> 8;
      out.set(frame, 3);
      sock.write(out);
    });
    let buf = new Uint8Array(0);
    sock.on('data', (chunk: Uint8Array) => {
      const joined = new Uint8Array(buf.length + chunk.length);
      joined.set(buf);
      joined.set(chunk, buf.length);
      buf = joined;
      if (buf.length >= 3 && buf[0] === 0x3e) {
        const len = (buf[1] as number) | ((buf[2] as number) << 8);
        if (buf.length >= 3 + len) {
          sock.end();
          resolve(buf.slice(3, 3 + len));
        }
      }
    });
    sock.on('error', reject);
  });
}

let server: MockRadioServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe('resolveServeOptions', () => {
  it('defaults to the real clock and both listeners on ephemeral ports', () => {
    expect(resolveServeOptions('a.yaml')).toEqual({ scenario: 'a.yaml', clock: 'real', tcp: 0, ws: 0 });
  });

  it('keeps explicit listeners only, and lets options override the clock', () => {
    expect(resolveServeOptions('a.yaml', { ws: { port: 0, framing: 'serial' }, clock: 'virtual' })).toEqual({
      scenario: 'a.yaml',
      clock: 'virtual',
      ws: { port: 0, framing: 'serial' },
    });
  });

  it('accepts a file: URL', () => {
    expect(resolveServeOptions(new URL('file:///tmp/x.yaml')).scenario).toBe(fileURLToPath('file:///tmp/x.yaml'));
  });
});

describe('addressOf', () => {
  it('flattens ports and URLs; host from the URL (IPv6 brackets dropped)', () => {
    expect(addressOf({ ports: { tcp: 1, ws: 2 }, urls: { tcp: 'tcp://127.0.0.1:1', ws: 'ws://127.0.0.1:2/' } })).toEqual({
      host: '127.0.0.1',
      tcpPort: 1,
      tcpUrl: 'tcp://127.0.0.1:1',
      wsPort: 2,
      wsUrl: 'ws://127.0.0.1:2/',
    });
    expect(addressOf({ ports: { ws: 2 }, urls: { ws: 'ws://[::1]:2/' } })).toEqual({
      host: '::1',
      wsPort: 2,
      wsUrl: 'ws://[::1]:2/',
    });
  });
});

describe('startMockRadio', () => {
  it('serves the scenario on ephemeral TCP + WS ports and exposes world, radio, nodes', async () => {
    server = await startMockRadio(SCENARIO);
    expect(server.host).toBe('127.0.0.1');
    expect(server.tcpPort).toBeGreaterThan(0);
    expect(server.wsPort).toBeGreaterThan(0);
    expect(server.tcpPort).toBe(server.ports.tcp);
    expect(server.wsUrl).toBe(server.urls.ws);
    expect(server.address).toEqual(addressOf(server));
    expect(server.world.clock.kind).toBe('real');
    expect(server.radio.name).toBe('Base');
    expect(Object.keys(server.nodes)).toContain('alice');
    expect('tcpPort' in server).toBe(true);

    const reply = await tcpRequest(server.tcpPort as number, encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(decodeFrame(reply)).toMatchObject({ type: 'DEVICE_INFO', fwVerCode: 14 });

    const ws = await connectWsClient(server.wsUrl as string);
    const frames: Uint8Array[] = [];
    ws.onData((f) => frames.push(f));
    await ws.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    await expect.poll(() => frames.length).toBe(1);
    expect(decodeFrame(frames[0] as Uint8Array).type).toBe('DEVICE_INFO');
    await ws.close();

    // methods are bound to the handle; the matchers accept the server as a receiver
    await expect(server.exec('nodes')).resolves.toContain('alice');
    expect(server).toHaveReceivedCommand('DEVICE_QUERY', { appTargetVer: 3 });
    await server.run.done;
    expect(server.world.onAir.map((e) => e.payloadType)).toContain('ADVERT');
  });

  it('only the listeners asked for', async () => {
    server = await startMockRadio(SCENARIO, { tcp: 0 });
    expect(server.tcpPort).toBeGreaterThan(0);
    expect(server.wsPort).toBeUndefined();
    expect(server.address).toEqual({ host: '127.0.0.1', tcpPort: server.tcpPort, tcpUrl: server.urls.tcp });
  });

  it('a missing scenario is a clear error', async () => {
    await expect(startMockRadio(undefined)).rejects.toThrow(/no scenario given/);
    await expect(startMockRadio('')).rejects.toThrow(/no scenario given/);
  });
});

describe('createGlobalSetup', () => {
  it('serves, provides the address and returns the teardown', async () => {
    const provided: Array<[string, ProvidedMockRadio]> = [];
    const setup = createGlobalSetup('e2e.yaml', { tcp: 0 });
    const teardown = await setup({ provide: (k, v) => provided.push([k, v]), config: { root: FIXTURES } });
    expect(provided).toHaveLength(1);
    const [key, value] = provided[0] as [string, ProvidedMockRadio];
    expect(key).toBe('meshcoreMockRadio');
    expect(value).toEqual({ host: '127.0.0.1', tcpPort: expect.any(Number), tcpUrl: `tcp://127.0.0.1:${value.tcpPort}` });
    expect(JSON.parse(JSON.stringify(value))).toEqual(value); // serialisable for provide()

    const reply = await tcpRequest(value.tcpPort as number, encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(decodeFrame(reply).type).toBe('DEVICE_INFO');

    await teardown();
    await expect(tcpRequest(value.tcpPort as number, new Uint8Array([22, 3]))).rejects.toThrow(/ECONNREFUSED/);
  });

  it('validation errors reject the setup', async () => {
    const setup = createGlobalSetup(fileURLToPath(new URL('../serve/fixtures/invalid.yaml', import.meta.url)));
    await expect(setup({ provide: () => {} })).rejects.toThrow();
  });
});

describe('injectMockRadio', () => {
  it('without a global setup: a clear error', () => {
    expect(() => injectMockRadio()).toThrowError(/nothing provided under "meshcoreMockRadio"/);
  });
});

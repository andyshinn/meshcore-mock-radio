import { connect } from 'node:net';
import { decodeFrame, encodeCommand } from '../../../src/codec/index.js';
import { expect, test } from '../../../src/integrations/playwright.js';
import { connectWsClient } from '../../../src/transports/ws.js';

/** One request over TCP serial framing. */
function tcpRequest(port: number, frame: Uint8Array): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    const sock = connect({ host: '127.0.0.1', port }, () => sock.write(Uint8Array.of(0x3c, frame.length, 0, ...frame)));
    let buf = new Uint8Array(0);
    sock.on('data', (chunk: Uint8Array) => {
      buf = Uint8Array.of(...buf, ...chunk);
      const len = (buf[1] ?? 0) | ((buf[2] ?? 0) << 8);
      if (buf[0] === 0x3e && buf.length >= 3 + len) {
        sock.end();
        resolve(buf.slice(3, 3 + len));
      }
    });
    sock.on('error', reject);
  });
}

test('the worker fixture serves the scenario on ephemeral TCP + WS ports', async ({ mockRadio }) => {
  expect(mockRadio.host).toBe('127.0.0.1');
  expect(mockRadio.tcpPort).toBeGreaterThan(0);
  expect(mockRadio.wsPort).toBeGreaterThan(0);
  expect(mockRadio.radio.name).toBe('Base');
  expect(Object.keys(mockRadio.nodes)).toContain('alice');
  expect(mockRadio.world.clock.kind).toBe('real');

  const reply = await tcpRequest(mockRadio.tcpPort as number, encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
  expect(decodeFrame(reply).type).toBe('DEVICE_INFO');

  const ws = await connectWsClient(mockRadio.wsUrl as string);
  const frames: Uint8Array[] = [];
  ws.onData((f) => frames.push(f));
  await ws.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
  await expect.poll(() => frames.length).toBe(1);
  await ws.close();

  expect(await mockRadio.exec('nodes')).toContain('alice');
  console.log(`SERVER ${test.info().workerIndex} ${mockRadio.tcpPort}`);
});

test('every test of a worker shares its server', async ({ mockRadio }) => {
  expect(mockRadio.radio.frames.length).toBeGreaterThanOrEqual(0);
  console.log(`SERVER ${test.info().workerIndex} ${mockRadio.tcpPort}`);
});

test('a third test, maybe on another worker', async ({ mockRadio }) => {
  console.log(`SERVER ${test.info().workerIndex} ${mockRadio.tcpPort}`);
});

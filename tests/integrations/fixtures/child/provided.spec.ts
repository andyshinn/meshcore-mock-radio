import { inject } from 'vitest';
import { decodeFrame, encodeCommand } from '../../../../src/codec/index.js';
import { expect, injectMockRadio, test } from '../../../../src/integrations/vitest.js';
import { connectWsClient } from '../../../../src/transports/ws.js';

test('the global setup provides the served address', async () => {
  const provided = injectMockRadio();
  expect(provided).toEqual(inject('meshcoreMockRadio'));
  expect(provided.host).toBe('127.0.0.1');
  expect(provided.tcpPort).toBeGreaterThan(0);
  const ws = await connectWsClient(provided.wsUrl as string);
  const frames: Uint8Array[] = [];
  ws.onData((f) => frames.push(f));
  await ws.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
  await expect.poll(() => frames.length).toBe(1);
  expect(decodeFrame(frames[0] as Uint8Array).type).toBe('DEVICE_INFO');
  await ws.close();
  console.log(`PROVIDED ${JSON.stringify(provided)}`);
});

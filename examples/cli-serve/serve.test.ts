/**
 * examples/cli-serve/README.md, "The same server from a test runner": `startMockRadio` (what the Playwright fixture
 * and `createGlobalSetup` run) serves examples/scenarios/busy-channel.yaml on ephemeral ports on the real clock, and a
 * real meshcore-ts session over TCP stands in for the app under test (the README's `page`).
 *
 * In your project, import from the package instead:
 *   import { startMockRadio } from '@andyshinn/meshcore-mock-radio/vitest'; // or the Playwright `mockRadio` fixture
 */
import { fileURLToPath } from 'node:url';
import { MeshCoreSession, Transports } from '@andyshinn/meshcore-ts';
import { expect, test, vi } from 'vitest';
import { startMockRadio } from '../../src/integrations/vitest.js';
import { toHex } from '../../src/util/bytes.js';

const SCENARIO = fileURLToPath(new URL('../scenarios/busy-channel.yaml', import.meta.url));

test('exec a DM, then wait for the push it causes', async () => {
  const mockRadio = await startMockRadio(SCENARIO);
  const transport = Transports.createTcp({ host: mockRadio.host, port: mockRadio.tcpPort as number });
  const session = new MeshCoreSession({ transport });
  try {
    // The app under test connects (frames, pushes included, only flow to connected clients).
    await transport.connect();
    session.start();
    await vi.waitFor(() => expect(session.getSyncProgress().phase).toBe('done'), { timeout: 15_000 });

    // README:start
    await mockRadio.exec('dm alice "hi"'); // the stdin grammar, programmatically: this only queues the DM
    await mockRadio.radio.waitForPush('MSG_WAITING', undefined, { since: 'now' }); // lands after alice's 2 hops
    // README:end

    // The session pulled it (SYNC_NEXT_MESSAGE) like the app would.
    const alice = `c:${toHex(mockRadio.nodes.alice?.publicKey ?? new Uint8Array())}`;
    await vi.waitFor(() => expect(session.state.getMessagesForKey(alice).map((m) => m.body)).toContain('hi'), {
      timeout: 10_000,
    });
  } finally {
    session.stop();
    await transport.close();
    await mockRadio.close();
  }
}, 30_000);

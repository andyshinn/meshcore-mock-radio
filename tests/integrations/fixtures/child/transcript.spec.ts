import { afterEach, beforeEach, describe, vi } from 'vitest';
import { DEFAULT_VIRTUAL_START_TIME } from '../../../../src/clock/index.js';
import { encodeCommand } from '../../../../src/codec/index.js';
import { DEFAULT_FAKE_TIMERS, expect, test } from '../../../../src/integrations/vitest.js';

test('fails with a transcript', async ({ world, radio, transport }) => {
  await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
  world.companion({ name: 'Alice' }).advert();
  expect(radio).toHavePushed('MSG_WAITING');
});

test('times out with a transcript', async ({ world, radio }) => {
  world.warn('test', 'about to wait forever');
  await radio.waitForPush('MSG_WAITING', undefined, { timeout: '1h' });
}, 200);

describe('transcript: false', () => {
  test.override({ mockRadioOptions: { transcript: false } });
  test('fails without a transcript', ({ radio }) => {
    expect(radio).toHaveReceivedCommand('APP_START');
  });
});

describe('transcript noise', () => {
  test('fails after a mark: the frames before it are hidden', async ({ radio, transport }) => {
    for (let i = 0; i < 40; i++) await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: i }));
    radio.frameLog.mark('handshake done');
    await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
    expect(radio).toHavePushed('MSG_WAITING');
  });

  describe("transcript: { since: 'start', omit, limit }", () => {
    test.override({ mockRadioOptions: { transcript: { since: 'start', omit: ['DEVICE_INFO'], limit: 2 } } });
    test('fails with every option applied', async ({ radio, transport }) => {
      await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
      for (let i = 0; i < 40; i++) await transport.send(encodeCommand({ type: 'GET_CHANNEL', channelIdx: i }));
      radio.frameLog.mark('handshake done');
      await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
      expect(radio).toHavePushed('MSG_WAITING');
    });
  });
});

describe('transcript header time', () => {
  // Fake time starts at DEFAULT_VIRTUAL_START_TIME (2026-01-01), far from the real time the child runs at.
  describe("clock: 'vitest' with the fixture's fake timers", () => {
    test.override({ mockRadioOptions: { clock: 'vitest' } });
    test('fails on fake time: the header shows when the test ended', async ({ world, radio, transport }) => {
      await vi.advanceTimersByTimeAsync(5_000);
      await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
      await world.advance('2s');
      expect(radio).toHavePushed('MSG_WAITING');
    });
  });

  describe("clock: 'vitest', fakeTimers: false, the test's own afterEach restores real timers", () => {
    // The test's fake timers are already on, so the fixture moves them to `startTime` (vi.setSystemTime).
    test.override({
      mockRadioOptions: {
        clock: 'vitest',
        fakeTimers: false,
        world: { clockOptions: { startTime: DEFAULT_VIRTUAL_START_TIME } },
      },
    });
    beforeEach(() => {
      vi.useFakeTimers(DEFAULT_FAKE_TIMERS);
    });
    afterEach(() => {
      vi.useRealTimers();
    });
    test('fails on fake time: the header shows the newest logged time', async ({ radio, transport }) => {
      await vi.advanceTimersByTimeAsync(5_000);
      await transport.send(encodeCommand({ type: 'DEVICE_QUERY', appTargetVer: 3 }));
      await vi.advanceTimersByTimeAsync(2_000);
      expect(radio).toHavePushed('MSG_WAITING');
    });
  });
});

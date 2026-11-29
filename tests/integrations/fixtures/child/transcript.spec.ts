import { describe } from 'vitest';
import { encodeCommand } from '../../../../src/codec/index.js';
import { expect, test } from '../../../../src/integrations/vitest.js';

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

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

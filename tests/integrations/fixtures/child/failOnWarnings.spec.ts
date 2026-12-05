import { describe, vi } from 'vitest';
import { expect, test } from '../../../../src/integrations/vitest.js';

// An oversize write: the in-process transport drops it with a warning (strict: `send` rejects).
const OVERSIZE = new Uint8Array(200);

describe('strict world', () => {
  test.override({ mockRadioOptions: { world: { strict: true } } });

  test('fails when the client swallows a strict-mode rejection', async ({ transport }) => {
    await transport.send(OVERSIZE).catch(() => undefined);
  });

  test('fails once when the StrictModeError reaches the test', async ({ transport }) => {
    await transport.send(OVERSIZE);
  });

  test('passes without warnings', async ({ world }) => {
    await world.advance('1s');
  });

  describe('failOnWarnings: false', () => {
    test.override({ mockRadioOptions: { world: { strict: true }, failOnWarnings: false } });
    test('passes and asserts world.warnings itself', async ({ world, transport }) => {
      await expect(transport.send(OVERSIZE)).rejects.toThrow(/client frame dropped/);
      expect(world.warnings).toHaveLength(1);
    });
  });
});

describe("strict world on clock: 'vitest'", () => {
  test.override({ mockRadioOptions: { clock: 'vitest', world: { strict: true } } });

  // The check and the transcript run after teardown restored real timers: the header must still show fake time.
  test('fails on fake time: the transcript header shows when the test ended', async ({ transport }) => {
    await vi.advanceTimersByTimeAsync(5_000);
    await transport.send(OVERSIZE).catch(() => undefined);
    await vi.advanceTimersByTimeAsync(2_000);
  });
});

describe('non-strict world', () => {
  test('passes with warnings (off by default)', ({ world }) => {
    world.warn('test', 'mock: not implemented: something');
    expect(world.warnings).toHaveLength(1);
  });

  describe('failOnWarnings: true', () => {
    test.override({ mockRadioOptions: { failOnWarnings: true, transcript: false } });
    test('fails listing every warning', ({ world }) => {
      world.warn('alice', 'first');
      world.warn('bob', 'second');
    });
  });
});

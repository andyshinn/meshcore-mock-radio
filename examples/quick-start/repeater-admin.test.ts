/**
 * The README "Repeater and sensor admin" snippet, verbatim apart from the import paths
 * (tests/integrations/readme.test.ts keeps the two in sync). In your project, import from
 * `@andyshinn/meshcore-mock-radio` and `@andyshinn/meshcore-mock-radio/vitest`.
 */
// README:start
import { MeshCoreSession } from '@andyshinn/meshcore-ts';
import { vi } from 'vitest';
import { toHex } from '../../src/index.js';
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';

const test = createMockRadioTest({ clock: 'vitest' });

test('my admin panel logs in to a repeater and runs CLI commands', async ({ world, radio, transport }) => {
  const hill = world.repeater({
    name: 'Hilltop',
    password: 'hunter2', // admin; guestPassword defaults to "" like firmware
    owner: 'Ops|ops@example.com',
    battMv: 4020,
    telemetry: [{ channel: 2, type: 'TEMPERATURE', value: 21.5 }],
    cli: { 'get bootloader.ver': '> 0.9.1' }, // canned reply for a command the mock cannot know
  });
  world.link(radio, hill, { snr: 9.5, rssi: -72 });
  radio.knows(hill);
  hill.onCli('neighbors', null); // null = never answer: test your client's timeout

  const session = new MeshCoreSession({ transport });
  session.start();
  await vi.advanceTimersByTimeAsync(5_000);
  const key = `c:${toHex(hill.publicKey)}`;

  const login = session.repeaterLogin(key, 'hunter2');
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(login).resolves.toMatchObject({ isAdmin: true, firmwareVerLevel: 2 });

  const reply = session.repeaterSendCli(key, 'get bootloader.ver');
  await vi.advanceTimersByTimeAsync(3_000);
  await expect(reply).resolves.toBe('> 0.9.1');
  expect(hill.cli('get owner.info')).toBe('> Ops|ops@example.com'); // the repeater's own console

  // A wrong password gets no answer at all, as on real firmware: the client times out.
  const wrong = expect(session.repeaterLogin(key, 'nope')).rejects.toThrow(/timed out/);
  await vi.advanceTimersByTimeAsync(20_000);
  await wrong;

  expect(radio).toHavePushed('LOGIN_SUCCESS', { aclPermissions: 3 });
  expect(hill.clients.map((c) => toHex(c.publicKey))).toEqual([toHex(radio.publicKey)]);
  session.stop();
});
// README:end

/**
 * The README's `forgets` snippet (section "Contacts: knows vs hears"), inside a test (tests/integrations/readme.test.ts
 * keeps the two in sync). In your project, import from `@andyshinn/meshcore-mock-radio/vitest`.
 */
import { createMockRadioTest, expect } from '../../src/integrations/vitest.js';

const test = createMockRadioTest({ clock: 'vitest' });

test('the README forgets snippet runs', async ({ world, radio, transport }) => {
  expect(transport.getState()).toBe('connected'); // your client, connected over the in-process transport
  // README:start
  const bob = world.companion({ name: 'Bob' });
  const carol = world.companion({ name: 'Carol' });
  radio.knows(bob); // the client syncs and lists Bob

  radio.forgets(bob).knows(carol); // another client removed Bob: no frames, the client still lists him
  expect(radio.state.findContact(bob.publicKey)).toBeUndefined();
  // RESET_PATH / REMOVE_CONTACT / a DM for Bob now get ERR NOT_FOUND; the next GET_CONTACTS lists only Carol
  // README:end

  expect(radio.state.contacts.map((c) => c.name)).toEqual(['Carol']);
  expect(radio.frames).toEqual([]);
});

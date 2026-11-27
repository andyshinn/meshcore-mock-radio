import { test } from '../../../src/integrations/playwright.js';

test('no scenario configured', async ({ mockRadio }) => {
  void mockRadio;
});

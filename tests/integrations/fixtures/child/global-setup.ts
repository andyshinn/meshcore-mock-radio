import { createGlobalSetup } from '../../../../src/integrations/vitest.js';

// Relative to the child project's root (this directory).
export default createGlobalSetup('../e2e.yaml', { tcp: 0, ws: 0 });

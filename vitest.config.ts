import { readFileSync } from 'node:fs';
import { defineConfig } from 'vitest/config';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as { version: string };

export default defineConfig({
  // src/index.ts VERSION, as the build inlines it (vite.config.ts).
  define: { __PKG_VERSION__: JSON.stringify(pkg.version) },
  test: {
    environment: 'node',
    include: ['tests/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**'],
      thresholds: {
        'src/codec/**': { lines: 90, functions: 90, branches: 80, statements: 90 },
        'src/packet/**': { lines: 90, functions: 90, branches: 80, statements: 90 },
        'src/crypto/**': { lines: 90, functions: 90, branches: 80, statements: 90 },
      },
    },
  },
});

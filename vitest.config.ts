import { defineConfig } from 'vitest/config';

export default defineConfig({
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

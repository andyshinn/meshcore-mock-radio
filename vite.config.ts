import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { defineConfig } from 'vite';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')) as {
  version: string;
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

// ESM-only Node library build. Type declarations are emitted separately by
// `tsc -p tsconfig.build.json` into dist/types.
const external = [
  ...builtinModules,
  ...builtinModules.map((m) => `node:${m}`),
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.peerDependencies ?? {}),
];

export default defineConfig({
  // src/index.ts VERSION. Read here at build time, so the release job's `pnpm version <tag>` reaches the bundle.
  define: { __PKG_VERSION__: JSON.stringify(pkg.version) },
  build: {
    target: 'node22',
    outDir: 'dist',
    emptyOutDir: true,
    sourcemap: true,
    minify: false,
    ssr: true,
    lib: {
      entry: {
        index: 'src/index.ts',
        vitest: 'src/integrations/vitest.ts',
        playwright: 'src/integrations/playwright.ts',
        cli: 'src/cli.ts',
      },
      formats: ['es'],
      fileName: (_format, name) => `${name}.js`,
    },
    rolldownOptions: {
      external: (id) => external.some((e) => id === e || id.startsWith(`${e}/`)),
      output: {
        chunkFileNames: 'chunks/[name].js',
        // One explicit group for the library itself (everything but the adapters and the bin). Without it the shared
        // chunk took the name of an arbitrary member module (`chunks/serve.js`), which misled stack traces and
        // source maps. Rolldown folds the group into the root entry, so `./vitest`, `./playwright` and the bin
        // import `./index.js`.
        codeSplitting: {
          groups: [
            {
              name: 'core',
              test: (id: string) =>
                id.includes('/src/') && !id.includes('/src/integrations/') && !id.endsWith('/src/cli.ts'),
            },
          ],
        },
      },
    },
  },
});

/**
 * Enforces the docs/IMPLEMENTATION.md source rules across src/: no global timers/clocks or
 * Math.random outside the clocks that wrap them, and no runtime import of the oracle libraries.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..');
const SRC = join(ROOT, 'src');

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : [],
  );
}

/** Drop comments and string/template contents so prose mentioning an API does not trip the scan. */
function codeOnly(src: string): string {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, "''");
}

const files = walk(SRC).map((f) => ({ rel: relative(ROOT, f).split('\\').join('/'), text: readFileSync(f, 'utf8') }));
const METHOD_DECL = /^\s*set(?:Timeout|Interval)\s*\(.*\)\s*:\s*[\w<>[\]| ]+[;{]\s*$/gm;
const CLOCK_IMPLS = new Set(['src/clock/real.ts', 'src/clock/vitest.ts']);

describe('src/ source rules', () => {
  it('finds source files', () => {
    expect(files.length).toBeGreaterThan(20);
  });

  it('uses no global timers, wall clock or Math.random outside the clock implementations', () => {
    const banned = [
      /(?<![.\w])setTimeout\s*\(/,
      /(?<![.\w])setInterval\s*\(/,
      /globalThis\.set(Timeout|Interval)/,
      /\bDate\.now\s*\(/,
      /\bnew\s+Date\s*\(\s*\)/,
      /\bMath\.random\s*\(/,
    ];
    const hits = files
      .filter((f) => !CLOCK_IMPLS.has(f.rel))
      .flatMap((f) => {
        // Clock method declarations (`setTimeout(fn, delay): TimerHandle {`) are not calls of the global.
        const code = codeOnly(f.text).replace(METHOD_DECL, '');
        return banned.filter((re) => re.test(code)).map((re) => `${f.rel}: ${re}`);
      });
    expect(hits).toEqual([]);
  });

  it('never imports the oracle libraries', () => {
    const oracle = /from\s+['"](@andyshinn\/meshcore-ts|@liamcottle\/meshcore\.js|@michaelhart\/meshcore-decoder)/;
    const dyn = /import\(\s*['"](@andyshinn\/meshcore-ts|@liamcottle\/meshcore\.js|@michaelhart\/meshcore-decoder)/;
    const hits = files.filter((f) => oracle.test(f.text) || dyn.test(f.text)).map((f) => f.rel);
    expect(hits).toEqual([]);
  });

  it('imports only allowed runtime dependencies', () => {
    const allowed = /^(\.|node:|@noble\/curves|@noble\/hashes|ws$|yaml$)/;
    // The test-runner adapters import their own optional peer (DESIGN §12a); nothing else may.
    const peerAllowed: Record<string, RegExp> = {
      'src/integrations/vitest.ts': /^vitest$/,
      'src/integrations/playwright.ts': /^@playwright\/test$/,
    };
    const hits = files.flatMap((f) =>
      [...f.text.matchAll(/^\s*(?:import|export)\b[^'"]*?from\s+['"]([^'"]+)['"]/gm)]
        .map((m) => m[1] as string)
        .filter((spec) => !allowed.test(spec) && !peerAllowed[f.rel]?.test(spec))
        .map((spec) => `${f.rel}: ${spec}`),
    );
    expect(hits).toEqual([]);
  });
});

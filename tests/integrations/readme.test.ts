/**
 * The README quick start and repeater-admin sections are the code of examples/quick-start (between `// README:start`
 * and `// README:end`, dedented, package import paths), so they run as part of the examples and cannot rot. The same
 * goes for the test-runner snippet of examples/cli-serve/README.md (examples/cli-serve/serve.test.ts).
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (rel: string): string => readFileSync(new URL(`../../${rel}`, import.meta.url), 'utf8');

/** The marked block of an example file, dedented, with the working-tree imports turned into package imports. */
function snippet(rel: string): string {
  const m = /\/\/ README:start\n([\s\S]*?)\n[ \t]*\/\/ README:end/.exec(read(rel));
  if (!m) throw new Error(`${rel}: no README:start / README:end markers`);
  const lines = (m[1] as string).split('\n');
  const indent = Math.min(...lines.filter((l) => l.trim() !== '').map((l) => /^ */.exec(l)?.[0].length ?? 0));
  return lines
    .map((l) => l.slice(indent))
    .join('\n')
    .replaceAll("'../../src/integrations/vitest.js'", "'@andyshinn/meshcore-mock-radio/vitest'")
    .replaceAll("'../../src/index.js'", "'@andyshinn/meshcore-mock-radio'");
}

/** A `## <title>` section of the README. */
function section(title: string): string {
  const readme = read('README.md');
  const start = readme.indexOf(`## ${title}`);
  expect(start, title).toBeGreaterThanOrEqual(0);
  const end = readme.indexOf('\n## ', start + 1);
  return readme.slice(start, end === -1 ? undefined : end);
}
const quickStart = () => section('Quick start');

describe('README quick start', () => {
  it.each(['examples/quick-start/quick-start.test.ts', 'examples/quick-start/world.test.ts'])('contains %s', (rel) => {
    expect(quickStart()).toContain(snippet(rel));
  });

  it('names only published entry points', () => {
    const imports = [...quickStart().matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.filter((i) => i?.startsWith('.'))).toEqual([]);
  });
});

describe('README contacts: knows vs hears', () => {
  it('contains examples/quick-start/hears.test.ts', () => {
    expect(section('Contacts: `knows` vs `hears`')).toContain(snippet('examples/quick-start/hears.test.ts'));
  });

  it('contains examples/quick-start/forgets.test.ts', () => {
    expect(section('Contacts: `knows` vs `hears`')).toContain(snippet('examples/quick-start/forgets.test.ts'));
  });
});

describe('README repeater and sensor admin', () => {
  it('contains examples/quick-start/repeater-admin.test.ts', () => {
    expect(section('Repeater and sensor admin')).toContain(snippet('examples/quick-start/repeater-admin.test.ts'));
  });

  it('names only published entry points', () => {
    const imports = [...section('Repeater and sensor admin').matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.filter((i) => i?.startsWith('.'))).toEqual([]);
  });
});

describe('examples/cli-serve README: the same server from a test runner', () => {
  it('contains examples/cli-serve/serve.test.ts (exec, then wait for the push)', () => {
    // The README shows the lines inside a Playwright test body: compare without indentation.
    const flat = (t: string) =>
      t
        .split('\n')
        .map((l) => l.trim())
        .join('\n');
    expect(flat(read('examples/cli-serve/README.md'))).toContain(flat(snippet('examples/cli-serve/serve.test.ts')));
  });
});

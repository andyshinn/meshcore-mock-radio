/**
 * Release-workflow invariants (.github/workflows/ci.yml). The jobs only run on a GitHub release, so these checks
 * are the only thing that catches a regression before it reaches origin.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  name?: string;
  run?: string;
}
interface Workflow {
  jobs: Record<string, { steps?: Step[] }>;
}

const workflow = parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8')) as Workflow;
const runLines = Object.entries(workflow.jobs).flatMap(([job, j]) =>
  (j.steps ?? []).flatMap((s) =>
    (s.run ?? '')
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l !== '' && !l.startsWith('#'))
      .map((line) => ({ job, line })),
  ),
);

describe('.github/workflows/ci.yml', () => {
  it('has run steps to check', () => {
    expect(runLines.some((r) => r.line.startsWith('pnpm version'))).toBe(true);
  });

  it('never lets `pnpm version` create a git tag (a stray v*-dev.0 tag on origin looks like a release)', () => {
    const tagging = runLines.filter((r) => r.line.startsWith('pnpm version') && !r.line.includes('--no-git-tag-version'));
    expect(tagging).toEqual([]);
  });

  it('never pushes tags', () => {
    const pushes = runLines.filter((r) => /\bgit push\b/.test(r.line));
    expect(pushes.length).toBeGreaterThan(0);
    expect(pushes.filter((r) => /--follow-tags|--tags\b/.test(r.line))).toEqual([]);
  });

  it('commits the dev-version bump it pushes', () => {
    const bump = runLines.filter((r) => r.job === 'bump-dev-version').map((r) => r.line);
    const bumpAt = bump.findIndex((l) => l.includes('prepatch --preid dev'));
    const commitAt = bump.findIndex((l) => l.startsWith('git commit'));
    const pushAt = bump.findIndex((l) => l.startsWith('git push'));
    expect(bumpAt).toBeGreaterThanOrEqual(0);
    expect(commitAt).toBeGreaterThan(bumpAt);
    expect(pushAt).toBeGreaterThan(commitAt);
  });
});

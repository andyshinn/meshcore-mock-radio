import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const TSX = fileURLToPath(new URL('../../node_modules/.bin/tsx', import.meta.url));

function run(...args: string[]) {
  const r = spawnSync(TSX, ['src/cli.ts', ...args], { cwd: ROOT, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe('meshcore-mock-radio CLI', () => {
  it('--help prints usage and exits 0', () => {
    const r = run('--help');
    expect(r.code).toBe(0);
    expect(r.stdout).toContain('Usage: meshcore-mock-radio <command>');
    expect(r.stdout).toContain('serve <scenario.yaml>');
  });

  it('--version prints the package VERSION', async () => {
    const { VERSION } = await import('../../src/index.js');
    const r = run('--version');
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe(VERSION);
  });

  it('no command prints usage and exits 1', () => {
    const r = run();
    expect(r.code).toBe(1);
    expect(r.stdout).toContain('Usage:');
  });

  it('serve is not implemented yet and exits 1', () => {
    const r = run('serve', 'scenario.yaml', '--tcp', '5000');
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('not implemented yet');
  });

  it('rejects unknown options and commands with exit 2', () => {
    expect(run('--bogus').code).toBe(2);
    const r = run('frobnicate');
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("unknown command 'frobnicate'");
  });
});

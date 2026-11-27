/**
 * The examples (examples/**\/*.test.ts) run green in their own Vitest run, so they cannot rot.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it } from 'vitest';

const CONFIG = fileURLToPath(new URL('../../examples/vitest.config.ts', import.meta.url));
const VITEST = join(createRequire(import.meta.url).resolve('vitest/package.json'), '..', 'vitest.mjs');

it('examples pass', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mmr-examples-'));
  try {
    const out = join(dir, 'report.json');
    const r = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG, '--reporter=json', `--outputFile=${out}`], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', CI: '1' },
      timeout: 90_000,
    });
    const report = JSON.parse(readFileSync(out, 'utf8')) as {
      numTotalTests: number;
      numFailedTests: number;
      testResults: { name: string; status: string; message: string }[];
    };
    const summary = report.testResults.map((t) => `${t.status} ${t.name} ${t.message}`).join('\n');
    expect(report.numFailedTests, `${summary}\n${r.stdout}\n${r.stderr}`).toBe(0);
    expect(report.numTotalTests).toBeGreaterThanOrEqual(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);

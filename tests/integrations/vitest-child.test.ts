/**
 * The parts of `/vitest` that only show in a real run, checked in a child Vitest process
 * (tests/integrations/fixtures/child): the global setup (import in a globalSetup file, `serve`, `provide` →
 * `injectMockRadio`, teardown) and the failure transcript appended to failing tests' errors.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';

interface JsonAssertion {
  title: string;
  status: 'passed' | 'failed' | 'skipped' | 'pending' | 'todo';
  failureMessages: string[];
}
interface JsonReport {
  numFailedTests: number;
  numPassedTests: number;
  testResults: { name: string; assertionResults: JsonAssertion[] }[];
}

const CONFIG = fileURLToPath(new URL('./fixtures/child/vitest.config.ts', import.meta.url));
const VITEST = join(createRequire(import.meta.url).resolve('vitest/package.json'), '..', 'vitest.mjs');

let report: JsonReport;
let output: string;

beforeAll(() => {
  const dir = mkdtempSync(join(tmpdir(), 'mmr-vitest-child-'));
  try {
    const out = join(dir, 'report.json');
    const r = spawnSync(process.execPath, [VITEST, 'run', '--config', CONFIG, '--reporter=json', `--outputFile=${out}`], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1', CI: '1' },
      timeout: 60_000,
    });
    output = `${r.stdout}\n${r.stderr}`;
    report = JSON.parse(readFileSync(out, 'utf8')) as JsonReport;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 90_000);

function result(title: string): JsonAssertion {
  const all = report.testResults.flatMap((f) => f.assertionResults);
  const hit = all.find((a) => a.title === title);
  if (!hit) throw new Error(`no result for "${title}" in:\n${output}`);
  return hit;
}

describe('child Vitest run', () => {
  it('runs every spec (the global-setup import does not break the run)', () => {
    expect(report.numPassedTests + report.numFailedTests).toBe(4);
  });

  it('createGlobalSetup → injectMockRadio: the test reached the served radio over WebSocket', () => {
    expect(result('the global setup provides the served address').status).toBe('passed');
  });

  it('a failing assertion carries the transcript: frames, on-air log, warnings', () => {
    const r = result('fails with a transcript');
    expect(r.status).toBe('failed');
    const msg = r.failureMessages.join('\n');
    expect(msg).toContain('expected radio "Base" to have pushed MSG_WAITING, but there were no MSG_WAITING pushes.');
    expect(msg).toContain('meshcore-mock-radio transcript: seed 1, profile fw-1.18, clock virtual');
    expect(msg).toMatch(/#1 @\d+ in {2}\[in-process-1\] command DEVICE_QUERY/);
    expect(msg).toMatch(/#2 @\d+ out \[in-process-1\] response DEVICE_INFO/);
    expect(msg).toMatch(/--- on air \(1\) ---\n#1 @\d+ alice FLOOD ADVERT/);
  });

  it('a timeout carries the transcript too', () => {
    const msg = result('times out with a transcript').failureMessages.join('\n');
    expect(msg).toContain('Test timed out in 200ms');
    expect(msg).toMatch(/--- warnings \(1\) ---\n@\d+ \[test\] about to wait forever/);
  });

  it('transcript: false leaves the error alone', () => {
    const msg = result('fails without a transcript').failureMessages.join('\n');
    expect(msg).toContain('there were no APP_START commands');
    expect(msg).not.toContain('meshcore-mock-radio transcript');
  });
});

/**
 * `/playwright`: the worker fixture in a real `@playwright/test` run (tests/integrations/playwright — no browser
 * is launched), and the fixture body (`runMockRadioFixture`) directly.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { MISSING_SCENARIO_MESSAGE, runMockRadioFixture } from '../../src/integrations/playwright.js';
import type { MockRadioServer } from '../../src/integrations/server.js';

const CONFIG = fileURLToPath(new URL('./playwright/playwright.config.ts', import.meta.url));
const SCENARIO = fileURLToPath(new URL('./fixtures/e2e.yaml', import.meta.url));
const PLAYWRIGHT_CLI = join(createRequire(import.meta.url).resolve('@playwright/test/package.json'), '..', 'cli.js');

interface PwResult {
  status: string;
  workerIndex: number;
  errors: { message?: string }[];
  stdout: { text?: string }[];
}
interface PwSuite {
  specs?: { title: string; tests: { projectName: string; results: PwResult[] }[] }[];
  suites?: PwSuite[];
}
interface PwReport {
  suites: PwSuite[];
  stats: { expected: number; unexpected: number };
  errors: unknown[];
}

function specs(report: PwReport): Map<string, { project: string; result: PwResult }> {
  const out = new Map<string, { project: string; result: PwResult }>();
  const walk = (s: PwSuite) => {
    for (const sp of s.specs ?? []) {
      for (const t of sp.tests) for (const r of t.results) out.set(sp.title, { project: t.projectName, result: r });
    }
    for (const c of s.suites ?? []) walk(c);
  };
  for (const s of report.suites) walk(s);
  return out;
}

describe('Playwright worker fixture (child @playwright/test run)', () => {
  let report: PwReport;
  let results: ReturnType<typeof specs>;
  let output: string;

  beforeAll(() => {
    const dir = mkdtempSync(join(tmpdir(), 'mmr-pw-'));
    try {
      const out = join(dir, 'report.json');
      const r = spawnSync(process.execPath, [PLAYWRIGHT_CLI, 'test', '--config', CONFIG], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PLAYWRIGHT_JSON_OUTPUT_NAME: out,
          MMR_PW_OUTPUT_DIR: join(dir, 'results'),
          FORCE_COLOR: '0',
          CI: '1',
        },
        timeout: 90_000,
      });
      output = `${r.stdout}\n${r.stderr}`;
      report = JSON.parse(readFileSync(out, 'utf8')) as PwReport;
      results = specs(report);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it('runs without browsers: three served specs pass, the unconfigured one fails', () => {
    expect(report.errors, output).toEqual([]);
    expect(report.stats).toMatchObject({ expected: 3, unexpected: 1 });
  });

  it('the fixture served the scenario over TCP and WebSocket', () => {
    const r = results.get('the worker fixture serves the scenario on ephemeral TCP + WS ports');
    expect(r?.result.status, JSON.stringify(r?.result.errors)).toBe('passed');
  });

  it('one server per worker: same worker → same port, different workers → different ports', () => {
    const seen = new Map<number, Set<string>>();
    for (const { project, result } of results.values()) {
      if (project !== 'served') continue;
      const line = result.stdout.map((s) => s.text ?? '').join('');
      const m = /SERVER (\d+) (\d+)/.exec(line);
      expect(m, line).not.toBeNull();
      const [, worker, port] = m as RegExpExecArray;
      const ports = seen.get(Number(worker)) ?? new Set<string>();
      ports.add(port as string);
      seen.set(Number(worker), ports);
    }
    for (const ports of seen.values()) expect(ports.size).toBe(1);
    const all = [...seen.values()].flatMap((p) => [...p]);
    expect(new Set(all).size).toBe(all.length);
  });

  it('a missing scenario fails the worker with a clear message', () => {
    const r = results.get('no scenario configured');
    expect(r?.result.status).toBe('failed');
    expect(r?.result.errors.map((e) => e.message ?? '').join('\n')).toContain(MISSING_SCENARIO_MESSAGE);
  });
});

describe('runMockRadioFixture', () => {
  it('starts the server for `use` and closes it afterwards, also when `use` throws', async () => {
    let server: MockRadioServer | undefined;
    await expect(
      runMockRadioFixture(SCENARIO, { tcp: 0 }, async (s) => {
        server = s;
        expect(s.tcpPort).toBeGreaterThan(0);
        expect(s.wsPort).toBeUndefined();
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const closed = server?.closed;
    await expect(closed).resolves.toBeUndefined();
    expect(server?.world.stopped).toBe(true);
  });

  it('rejects without a scenario', async () => {
    await expect(runMockRadioFixture(undefined, {}, async () => {})).rejects.toThrow(MISSING_SCENARIO_MESSAGE);
  });
});

/**
 * The committed firmware fixtures (tests/fixtures/firmware/*.json) must be what scripts/gen-firmware-fixtures.ts
 * derives from the pinned firmware. The sources are not in git: these checks run only when a tree has been fetched
 * (`pnpm firmware:fetch`, docs/firmware/PROVENANCE.md) and are skipped otherwise, so `pnpm test` stays offline.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  checksumMismatches,
  FIRMWARE_DIR,
  FIXTURE_DIR,
  firmwarePresent,
  recordedChecksums,
  renderFirmwareFixtures,
} from '../../scripts/gen-firmware-fixtures.js';

const present = firmwarePresent();
const suffix = present ? '' : ' (skipped: docs/firmware not fetched; run `pnpm firmware:fetch`)';

describe('firmware fixtures', () => {
  it('sources.tsv and SHA256SUMS list the same files', () => {
    const tsv = readFileSync(join(FIRMWARE_DIR, 'sources.tsv'), 'utf8')
      .split('\n')
      .filter((l) => l !== '' && !l.startsWith('#'))
      .map((l) => l.split('\t')[0]);
    expect(tsv.sort()).toEqual(Object.keys(recordedChecksums()).sort());
  });

  it.skipIf(!present)(`the fetched tree matches SHA256SUMS${suffix}`, () => {
    expect(checksumMismatches()).toEqual([]);
  });

  it.skipIf(!present)(`the committed fixtures match the fetched tree${suffix}`, () => {
    for (const [name, text] of Object.entries(renderFirmwareFixtures())) {
      expect(readFileSync(join(FIXTURE_DIR, name), 'utf8'), `${name} is stale; run \`pnpm firmware:fixtures\``).toBe(text);
    }
  });
});

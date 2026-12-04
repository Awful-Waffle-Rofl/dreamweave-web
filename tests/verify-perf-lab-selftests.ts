/**
 * The perf-lab tools' tsx selftests (tools/perf-*.selftest.ts) run nowhere else in CI: spawn each and require exit 0, and spawn the
 * symbolication selftest with its source map withheld (PERF_SELFTEST_DROP_MAP=1) and require it to FAIL, so the symbolication check
 * is proven to depend on the map, and spawn the perf-ab calibration with its early-stopping correction removed (PERF_AB_MUTANT=no-correction)
 * and require it to FAIL. Reads no packages source text.
 */
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const TOOLS = join(ROOT, 'tools');
const selftests = readdirSync(TOOLS).filter((f) => /^perf-.*\.selftest\.ts$/.test(f)).sort();
const run = (file: string, env: Record<string, string> = {}) =>
  spawnSync('npx', ['tsx', join(TOOLS, file)], { cwd: ROOT, encoding: 'utf8', timeout: 120_000, env: { ...process.env, ...env } });

describe('perf-lab selftests', () => {
  it('finds the selftests', () => {
    expect(selftests).toEqual(expect.arrayContaining(['perf-ab.selftest.ts', 'perf-frame-recorder.selftest.ts', 'perf-profile-lib.selftest.ts', 'perf-trace-diff.selftest.ts']));
  });
  for (const f of selftests) {
    it(`${f} exits 0`, () => {
      const r = run(f);
      expect(r.status, r.stdout + r.stderr).toBe(0);
    }, 150_000);
  }
  it('perf-profile-lib.selftest.ts exits 1 when the source map is withheld', () => {
    const r = run('perf-profile-lib.selftest.ts', { PERF_SELFTEST_DROP_MAP: '1' });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toMatch(/FAIL alpha/);
  }, 150_000);
  it('perf-ab.selftest.ts exits 1 when the early-stopping correction is removed (the plain rule exceeds the 5% false-positive bound)', () => {
    const r = run('perf-ab.selftest.ts', { PERF_AB_MUTANT: 'no-correction' });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toMatch(/FAIL A\/A false-positive rate of the whole procedure/);
  }, 150_000);
  it('perf-ab.selftest.ts exits 1 when the regime handling is removed (a noisier regime then exceeds the false-positive band among reported verdicts)', () => {
    const r = run('perf-ab.selftest.ts', { PERF_AB_MUTANT: 'no-regime' });
    expect(r.status, r.stdout + r.stderr).toBe(1);
    expect(r.stderr).toMatch(/FAIL x2 session sd: the false-positive rate among reported verdicts/);
  }, 150_000);
});

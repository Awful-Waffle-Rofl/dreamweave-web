import { configDefaults, defineConfig } from 'vitest/config';
import { cpus } from 'os';
import { resolve } from 'path';
import { publicTreeExcludes } from './tests/_harness/dreamweave-public-tree';
import ShardTimingSequencer from './tests/_harness/shard-sequencer';

/**
 * Memory budget (2026-09-30: eight concurrent full runs crashed a 36 GB Mac).
 * Measured on the M3 Max, full suite:
 *   default (~13 workers) 20.9 GB peak / 50 s; 4 workers 12.7 GB / 74 s;
 *   4 workers + 1.5 GB heap cap 9.6 GB / 78 s; 2 workers 8.2 GB / 148 s.
 * So: at most 4 workers (ACJS_TEST_WORKERS overrides), each worker's heap
 * capped at 1.5 GB (the heaviest file needs ~1 GB), and
 * tests/_harness/suite-guard.ts allows one run per machine at a time.
 */
/**
 * CI's per-PR test shards set ACJS_SKIP_PERF_SELFTESTS=1: tests/verify-perf-lab-selftests.ts spawns the perf-lab tsx selftests
 * (about 150 s, a third of the whole suite's test time) and runs in its own CI job only when perf-lab inputs change, plus nightly.
 * Unset (npm test, a plain `vitest run`) it stays in the suite.
 */
const SKIP_PERF_SELFTESTS = process.env.ACJS_SKIP_PERF_SELFTESTS === '1';

const WORKERS = Number(process.env.ACJS_TEST_WORKERS) || Math.max(1, Math.min(4, cpus().length - 1));

export default defineConfig({
  resolve: {
    alias: {
      '@ac/shared': resolve(__dirname, 'packages/shared/src'),
      '@ac/dat-parser': resolve(__dirname, 'packages/dat-parser/src'),
      '@ac/acgl2': resolve(__dirname, 'packages/acgl2/src'),
      '@ac/world-geom': resolve(__dirname, 'packages/world-geom/src'),
      '@ac/renderer': resolve(__dirname, 'packages/renderer/src'),
      '@ac/network': resolve(__dirname, 'packages/network/src'),
    },
  },
  test: {
    // A real RESTORE-OWED marker (perf-lab night step) makes every perf goto repair the account and delete the marker: tests must never see it.
    env: { PERF_RESTORE_OWED_FILE: '/nonexistent-dir/dw-restore-owed-vitest', PERF_GOD_OWED_FILE: '/nonexistent-dir/dw-god-owed-vitest' },
    testTimeout: 30000,
    // beforeAll hooks that import + construct the real GameUI under happy-dom
    // can exceed the 10 s default when the whole suite runs in parallel.
    hookTimeout: 60000,
    include: ['tests/**/*.ts', '**/*.{test,spec}.?(c|m)[jt]s?(x)'],
    // tests/_harness/ holds shared helpers imported BY tests (e.g. the
    // happy-dom loader) — never collect them as test files.
    exclude: [...configDefaults.exclude, 'tests/_harness/**', ...publicTreeExcludes(__dirname), ...(SKIP_PERF_SELFTESTS ? ['tests/verify-perf-lab-selftests.ts'] : [])],
    // --shard=i/N splits by measured duration (tests/_harness/shard-timings.json), not by file count.
    sequence: { sequencer: ShardTimingSequencer },
    globalSetup: ['tests/_harness/suite-guard.ts'],
    // GEO_ROUTE=0 runs every test file with AgentApi.GEO_ROUTE off (the walker's geometry-route tier, GeoPlan M2); unset, the setup does nothing.
    setupFiles: ['tests/_harness/geo-route-env.ts'],
    maxWorkers: WORKERS,
    execArgv: ['--max-old-space-size=1536'],
  },
});

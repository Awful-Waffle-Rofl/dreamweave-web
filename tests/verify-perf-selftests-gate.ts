/**
 * Guard for the PATHS gate in .github/workflows/perf-selftests.yml: the job runs the perf-lab selftests only when a
 * changed file matches PATHS, so PATHS must cover every repo file the selftests can reach. This bundles each
 * tools/perf-*.selftest.ts with esbuild (the same loader tsx uses), takes the metafile's input list, and requires
 * every input that is not under node_modules to match the PATHS regex read from the workflow itself. Narrowing PATHS
 * (dropping packages/, say) makes the test fail with the uncovered files named.
 */
import { buildSync } from 'esbuild';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/** The regex on the `PATHS='...'` line of the gate step (an ERE; this pattern uses nothing JS lacks). */
export function readGatePattern(yml: string): string {
  const m = /^\s*PATHS='([^']+)'/m.exec(yml);
  if (!m) throw new Error('no PATHS=... line in perf-selftests.yml');
  return m[1];
}

/** Repo-relative files the selftests bundle in (everything outside node_modules, entry points included). */
export function selftestInputs(): string[] {
  const entries = readdirSync(join(ROOT, 'tools')).filter((f) => /^perf-.*\.selftest\.ts$/.test(f)).map((f) => join(ROOT, 'tools', f));
  const inputs = new Set<string>();
  for (const entry of entries) {
    const r = buildSync({ entryPoints: [entry], bundle: true, write: false, metafile: true, packages: 'external', platform: 'node', format: 'esm', logLevel: 'silent' });
    for (const f of Object.keys(r.metafile.inputs)) if (!f.includes('node_modules') && !f.startsWith('<')) inputs.add(f.replace(/\\/g, '/'));
  }
  return [...inputs].sort();
}

describe('perf-selftests PATHS gate', () => {
  const pattern = readGatePattern(readFileSync(join(ROOT, '.github/workflows/perf-selftests.yml'), 'utf8'));
  const gate = new RegExp(pattern);
  const inputs = selftestInputs();

  it('finds the selftests inputs, including ones outside tools/', () => {
    expect(inputs.length).toBeGreaterThan(20);
    expect(inputs.some((f) => f.startsWith('packages/'))).toBe(true);
  });

  it('matches every file the selftests bundle in', () => {
    expect(inputs.filter((f) => !gate.test(f))).toEqual([]);
  });

  it('a narrowed gate is caught (the check can fail)', () => {
    const narrowed = new RegExp(pattern.replace('packages/|', '').replace('services/|', ''));
    expect(narrowed.source).not.toBe(gate.source);
    expect(inputs.filter((f) => !narrowed.test(f)).length).toBeGreaterThan(0);
  });
});

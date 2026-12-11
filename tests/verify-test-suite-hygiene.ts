/**
 * ASSESS: meta-test enforcing the 2026-06-10 "no new source-grep tests" rule
 * (CLAUDE.md "Never Break Tests"; docs/fresh-eyes-assessment-2026-06-10.md §tests).
 *
 * Background: 304+/543 test files imported nothing from packages/ and only
 * regex-matched source text read via readFileSync — a deliberate GameUI
 * display regression passed all 10,252 tests because nothing executed the
 * shipped code. New tests must import the real module and assert behavior
 * (or drive real parsers with hand-built bytes).
 *
 * What counts as a violation (deliberately conservative to avoid false
 * positives — only packages/**\/*.ts source reads count):
 *   1. fs read + a string literal pointing at packages/…/*.ts(x)
 *      (e.g. resolve(REPO, 'packages/renderer/src/main.ts')).
 *   2. fs read + a literal referencing packages (incl. join-style split
 *      segments: join(REPO, 'packages', 'renderer', 'src') + 'main.ts')
 *      + a literal ending in .ts/.tsx.
 *   3. fs dir-scan (readdirSync) under packages/ with zero imports from
 *      packages (no @ac/* or ../packages/* import specifiers).
 *
 * Explicitly FINE (not flagged): reading reference/ACE *.cs for parity
 * tests, reading JSON fixtures, reading dat/ binaries, reading tests/ files.
 *
 * Ratchet mechanics: tests/source-grep-baseline.json holds the grandfathered
 * offender list. This test FAILS if
 *   (a) a file NOT in the baseline violates (new source-grep test), or
 *   (b) a baseline entry no longer violates (it was fixed or deleted —
 *       remove it from the baseline so it can never regress).
 * To regenerate after legitimately fixing offenders:
 *   REGEN_SOURCE_GREP_BASELINE=1 npx vitest run tests/verify-test-suite-hygiene.ts
 */
import { describe, it, expect } from 'vitest';
import { writeFileSync } from 'node:fs';
import {
  BASELINE_PATH, classifyTestFile, currentOffenders, readBaseline,
  freshOffenders, staleBaselineEntries, freshMessage, staleMessage,
} from '../tools/lib/source-grep-detector.mjs';

// The detector and the baseline comparison live in
// tools/lib/source-grep-detector.mjs (plain JS) so the pre-push hook can run
// the same logic via tools/test-hygiene-scan.mjs. This file keeps the CI
// ratchet and the detector self-checks.

const offenders = currentOffenders();

if (process.env.REGEN_SOURCE_GREP_BASELINE === '1') {
  const regenerated = {
    comment: 'Grandfathered source-grep test files. Ratchet enforced by '
      + 'tests/verify-test-suite-hygiene.ts — entries may only be REMOVED '
      + '(when a test is rewritten to execute real code, delete its entry). '
      + 'Never add entries; new source-grep tests are banned (CLAUDE.md).',
    files: [...offenders.keys()].sort(),
  };
  writeFileSync(BASELINE_PATH, JSON.stringify(regenerated, null, 2) + '\n');
}

const baseline = readBaseline();

describe('test-suite hygiene — source-grep ratchet', () => {
  it('baseline file is sorted and duplicate-free', () => {
    expect(baseline.files).toEqual([...new Set(baseline.files)].sort());
  });

  it('no NEW test file source-greps packages/**/*.ts', () => {
    const fresh = freshOffenders(offenders, baseline);
    expect(fresh, freshMessage(fresh)).toEqual([]);
  });

  it('baseline only ratchets downward (stale entries must be removed)', () => {
    const stale = staleBaselineEntries(offenders, baseline);
    expect(stale, staleMessage(stale)).toEqual([]);
  });

  /* Detector self-checks — synthetic sources prove each rule fires (and
   * doesn't fire) where intended, so a future refactor can't silently
   * neuter the ratchet. */
  it('detector flags direct packages .ts reads', () => {
    expect(classifyTestFile(
      `import { readFileSync } from 'node:fs';\n`
      + `const src = readFileSync('packages/renderer/src/main.ts', 'utf-8');\n`,
    )).toMatch(/main\.ts/);
  });

  it('detector flags join-style split-path packages .ts reads', () => {
    expect(classifyTestFile(
      `import { readFileSync } from 'node:fs';\nimport { join } from 'node:path';\n`
      + `const SRC = join(__dirname, '..', 'packages', 'renderer', 'src');\n`
      + `const src = readFileSync(join(SRC, 'main.ts'), 'utf8');\n`,
    )).toMatch(/main\.ts/);
  });

  it('detector flags zero-import dir scans over packages/', () => {
    expect(classifyTestFile(
      `import { readFileSync, readdirSync } from 'fs';\n`
      + `for (const f of readdirSync('packages/network/src')) {\n`
      + `  const src = readFileSync(f, 'utf8');\n}\n`,
    )).toMatch(/dir-scans/);
  });

  it('detector does NOT flag ACE .cs parity reads or fixture reads', () => {
    expect(classifyTestFile(
      `import { readFileSync } from 'node:fs';\n`
      + `import { RadarColor } from '../packages/shared/src/game-types.js';\n`
      + `const cs = readFileSync('reference/ACE/Source/ACE.Entity/Enum/RadarColor.cs', 'utf-8');\n`,
    )).toBeNull();
    expect(classifyTestFile(
      `import { readFileSync } from 'node:fs';\n`
      + `const fixture = JSON.parse(readFileSync('verification/texture-index.json', 'utf-8'));\n`,
    )).toBeNull();
  });

  it('detector does NOT flag tests with no fs reads at all', () => {
    expect(classifyTestFile(
      `import { GameUI } from '../packages/renderer/src/ui/GameUI.js';\n`
      + `// mentions packages/renderer/src/main.ts only in this comment\n`,
    )).toBeNull();
  });
});

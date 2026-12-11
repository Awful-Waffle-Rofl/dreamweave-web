/**
 * Source-grep detector and ratchet logic (the 2026-06-10 "no new source-grep
 * tests" rule; CLAUDE.md "Never Break Tests").
 *
 * One source of truth, plain JS, runnable by bare `node`:
 *   - tests/verify-test-suite-hygiene.ts (vitest, CI) imports it;
 *   - tools/test-hygiene-scan.mjs (CLI, pre-push hook) executes it.
 *
 * What counts as a violation (deliberately conservative to avoid false
 * positives - only packages/**\/*.ts source reads count):
 *   1. fs read + a string literal pointing at packages/...*.ts(x)
 *      (e.g. resolve(REPO, 'packages/renderer/src/main.ts')).
 *   2. fs read + a literal referencing packages (incl. join-style split
 *      segments: join(REPO, 'packages', 'renderer', 'src') + 'main.ts')
 *      + a literal ending in .ts/.tsx.
 *   3. fs dir-scan (readdirSync) under packages/ with zero imports from
 *      packages (no @ac/* or ../packages/* import specifiers).
 *
 * Explicitly FINE (not flagged): reading reference/ACE *.cs for parity
 * tests, reading JSON fixtures, reading dat/ binaries, reading tests/ files.
 */
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const TESTS_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests');
export const BASELINE_PATH = join(TESTS_DIR, 'source-grep-baseline.json');
// Self-exclusion: the hygiene test's own error messages/regexes mention
// packages/ paths, and it legitimately fs-reads every tests/*.ts file.
export const SELF = 'verify-test-suite-hygiene.ts';

/* ------------------------------------------------------------------ */
/*  Lightweight TS scanner: strip comments, collect string literals    */
/* ------------------------------------------------------------------ */

/** Returns { code, strings }: code has comments removed and string contents
 *  replaced by 'STR'; strings holds every literal's contents (template exprs elided). */
export function scanSource(src) {
  const strings = [];
  let code = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const c = src[i];
    const c2 = src[i + 1];
    if (c === '/' && c2 === '/') {
      while (i < n && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && c2 === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      let s = '';
      while (i < n && src[i] !== quote) {
        if (src[i] === '\\') { s += src[i] + (src[i + 1] ?? ''); i += 2; continue; }
        if (quote === '`' && src[i] === '$' && src[i + 1] === '{') {
          // Template expression - skip to the matching brace (shallow nesting
          // is enough here; we only need the literal text segments).
          let depth = 1;
          i += 2;
          while (i < n && depth > 0) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            i++;
          }
          continue;
        }
        s += src[i];
        i++;
      }
      i++; // closing quote
      strings.push(s);
      code += quote + 'STR' + quote;
      continue;
    }
    code += c;
    i++;
  }
  return { code, strings };
}

/** Module specifiers from import/export-from/dynamic-import/require. */
export function importSpecifiers(src) {
  const specs = new Set();
  const re = /(?:import|export)\s[^;]*?from\s*['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|require\s*\(\s*['"]([^'"]+)['"]\s*\)|^\s*import\s+['"]([^'"]+)['"]/gm;
  let m;
  while ((m = re.exec(src)) !== null) {
    const s = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (s) specs.add(s);
  }
  return specs;
}

/** Returns a violation reason, or null when the file is clean. */
export function classifyTestFile(src) {
  const { code, strings } = scanSource(src);
  const specs = importSpecifiers(src);
  const hasFsRead = /\breadFileSync\s*\(|\breadFile\s*\(/.test(code);
  if (!hasFsRead) return null;
  // Import specifiers also appear in `strings`; exclude them so a file that
  // properly imports '../packages/.../Foo.js' isn't penalized for the import.
  const lits = strings.filter(s => !specs.has(s));
  const packagesTs = lits.find(s => s.includes('packages/') && /\.tsx?$/.test(s));
  if (packagesTs !== undefined) {
    return `fs-reads ${packagesTs}`;
  }
  const hasPackagesRef = lits.some(s => s.includes('packages/') || s === 'packages');
  const tsLit = lits.find(s => /\.tsx?$/.test(s));
  if (hasPackagesRef && tsLit !== undefined) {
    return `fs-reads a packages/ path joined with '${tsLit}'`;
  }
  const importsPackages = [...specs].some(s => s.startsWith('@ac/') || /(^|\/)packages\//.test(s));
  if (!importsPackages && hasPackagesRef && /\breaddirSync\s*\(/.test(code)) {
    return 'dir-scans packages/ sources with zero imports from packages';
  }
  return null;
}

/** Scans tests/*.ts (top level, minus SELF); returns Map<file, reason>. */
export function currentOffenders(testsDir = TESTS_DIR) {
  const offenders = new Map();
  const files = readdirSync(testsDir).filter(f => f.endsWith('.ts') && f !== SELF).sort();
  for (const f of files) {
    const reason = classifyTestFile(readFileSync(join(testsDir, f), 'utf-8'));
    if (reason !== null) offenders.set(f, reason);
  }
  return offenders;
}

export function readBaseline(path = BASELINE_PATH) {
  return JSON.parse(readFileSync(path, 'utf-8'));
}

/** Offenders not in the baseline, as "file - reason" lines. */
export function freshOffenders(offenders, baseline) {
  const baselineSet = new Set(baseline.files);
  return [...offenders.entries()]
    .filter(([f]) => !baselineSet.has(f))
    .map(([f, reason]) => `${f} - ${reason}`);
}

/** Baseline entries that no longer violate. */
export function staleBaselineEntries(offenders, baseline) {
  return baseline.files.filter(f => !offenders.has(f));
}

export const FRESH_MESSAGE_HEAD =
  'New tests must EXECUTE the shipped code (import the real module and '
  + 'assert behavior, or drive the real parser/handler with hand-built '
  + 'bytes) - regex-matching packages/ source text is banned (CLAUDE.md '
  + '"Never Break Tests", 2026-06-10). If the logic lives inside an '
  + 'un-importable monolith (e.g. main.ts), extract it into a small '
  + 'importable module and have the monolith call it. Offending files:\n';

export function freshMessage(fresh) {
  return FRESH_MESSAGE_HEAD + fresh.join('\n');
}

export function staleMessage(stale) {
  return 'These tests/source-grep-baseline.json entries no longer source-grep '
    + 'packages/ (rewritten or deleted) - delete the stale entries so the '
    + 'pattern can never creep back in. Or regenerate the baseline:\n'
    + '  REGEN_SOURCE_GREP_BASELINE=1 npx vitest run tests/verify-test-suite-hygiene.ts\n'
    + 'Stale entries:\n' + stale.join('\n');
}

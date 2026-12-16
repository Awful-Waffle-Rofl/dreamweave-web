/**
 * three.js removal ratchet: counts the source files that import `three` or `three/...` (static import, `import type`,
 * side-effect import, re-export, dynamic `import()`), in four buckets: packages/, tools/, tests/ and root (everything else:
 * services/, perf-lab/, verification/, top-level files).
 * Only import-statement lines are matched (never behaviour), so a mention in a comment or a string does not count.
 * tests/verify-three-import-ratchet.ts fails when a bucket rises above tools/three-import-baseline.json (below is fine; the lander lowers it with --write).
 *
 * Usage: npx tsx tools/three-import-count.ts            print the counts
 *        npx tsx tools/three-import-count.ts --list     also list the importing files
 *        npx tsx tools/three-import-count.ts --write    rewrite tools/three-import-baseline.json with the current counts
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BUCKETS = ['packages', 'tools', 'tests', 'root'] as const;
export type Bucket = (typeof BUCKETS)[number];
export type ThreeImportCounts = Record<Bucket, number>;

const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/;
// The counter and its ratchet test hold import lines as test fixtures.
const SELF = new Set(['tools/three-import-count.ts', 'tests/verify-three-import-ratchet.ts']);
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'build', 'coverage', 'vitest-report', 'test-results']);
// Strings are kept (so a `//` inside one is not a comment); block and line comments are dropped.
const COMMENT_OR_STRING = /("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`)|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g;
// One regex over the whole comment-free text: a `from` clause, a bare `import`, a dynamic `import(...)`, `require(...)` and `import T = require(...)` naming the module.
// The specifier may be quoted with ', " or a backtick; a `-x` suffixed package and a relative path do not match.
const THREE_IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s*)(['"`])three(?:\/[^'"`]*)?\1/m;

/** Pure: the text with comments removed (string literals kept). */
export function stripComments(text: string): string {
  return text.replace(COMMENT_OR_STRING, (m, str) => (str === undefined ? ' ' : m));
}

/** Pure: does this file's text import three (comments never count)? */
export function importsThree(text: string): boolean {
  if (!text.includes('three')) return false;
  return THREE_IMPORT.test(stripComments(text));
}

/** Pure: the bucket of a repo-relative, forward-slash path. */
export function bucketOf(path: string): Bucket {
  const top = path.split('/')[0];
  return top === 'packages' || top === 'tools' || top === 'tests' ? top : 'root';
}

function walk(root: string, rel: string, out: string[]): void {
  for (const e of readdirSync(join(root, rel), { withFileTypes: true })) {
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(root, rel ? `${rel}/${e.name}` : e.name, out);
    } else if (e.isFile()) out.push(rel ? `${rel}/${e.name}` : e.name);
  }
}

/** Tracked and new unignored files (git ls-files); a plain directory walk when git is unavailable (a source copy without .git). */
function listFiles(root: string): string[] {
  const r = spawnSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0 && r.stdout) return r.stdout.split('\0').filter(Boolean);
  const out: string[] = [];
  walk(root, '', out);
  return out;
}

/** The repo-relative paths of every source file under `root` that imports three, sorted. */
export function threeImporters(root: string): string[] {
  const hits: string[] = [];
  for (const f of listFiles(root)) {
    if (!SOURCE_EXT.test(f) || SELF.has(f)) continue;
    let text: string;
    try { text = readFileSync(join(root, f), 'utf8'); } catch { continue; }
    if (importsThree(text)) hits.push(f);
  }
  return hits.sort();
}

export function countByBucket(files: readonly string[]): ThreeImportCounts {
  const c: ThreeImportCounts = { packages: 0, tools: 0, tests: 0, root: 0 };
  for (const f of files) c[bucketOf(f)]++;
  return c;
}

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_FILE = join(repoRoot, 'tools', 'three-import-baseline.json');

export function readBaseline(): ThreeImportCounts {
  const j = JSON.parse(readFileSync(BASELINE_FILE, 'utf8')) as { counts: ThreeImportCounts };
  return j.counts;
}

/** Pure: the buckets above (`over`) or below (`under`) the baseline. */
export function compareToBaseline(now: ThreeImportCounts, base: ThreeImportCounts): { over: Bucket[]; under: Bucket[] } {
  return { over: BUCKETS.filter((b) => now[b] > base[b]), under: BUCKETS.filter((b) => now[b] < base[b]) };
}

function main(): number {
  const files = threeImporters(repoRoot);
  const counts = countByBucket(files);
  if (process.argv.includes('--write')) {
    const body = { comment: 'Files importing three, per bucket. A ratchet: tests/verify-three-import-ratchet.ts fails only when a count rises; the lander lowers it with `npx tsx tools/three-import-count.ts --write`.', counts };
    writeFileSync(BASELINE_FILE, JSON.stringify(body, null, 2) + '\n');
  }
  if (process.argv.includes('--list')) for (const f of files) console.log(f);
  console.log(JSON.stringify(counts));
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exit(main());

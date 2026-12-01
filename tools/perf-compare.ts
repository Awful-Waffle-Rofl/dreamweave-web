/**
 * perf-compare - two builds side by side, content size FIRST (PERF.p1-warm-timeline).
 *
 *   npx tsx tools/perf-compare.ts cost=verification/perf/login-hitch-*-cost*.json base=verification/perf/login-hitch-*-base*.json
 *   npx tsx tools/perf-compare.ts cost=verification/perf/hitch-*-cost*.json base=verification/perf/hitch-*-base*.json
 *
 * Reads perf-login-hitch and hitch-probe result files (one kind per run; mixed kinds are refused). For every measure it prints
 * each side's median and values, then the difference. Content measures (server objects, scene objects, landblock models,
 * textures, and the scene the first warm traversed) come first: when any differs by more than 10% between the sides, or when
 * neither side measured content (an older build, or a page without debug globals), it prints "content differs, not comparable"
 * and exits 3 - no difference below is called real. Two sides are required; a side takes every file named after `NAME=` up to
 * the next `NAME=` (globs are expanded by the shell). --json prints the comparison as JSON.
 */
import { readFileSync } from 'node:fs';
import { basename } from 'node:path';
import { compareRuns, parseSides, resultMeasures, type RunMeasures } from './lib/perf-measure-lib.ts';

const JSON_OUT = process.argv.includes('--json');
const sides = parseSides(process.argv.slice(2).filter((a) => a !== '--json'));
if (sides.length !== 2 || sides.some((s) => s.files.length === 0)) {
  console.error('usage: npx tsx tools/perf-compare.ts A=<files...> B=<files...> [--json]  (two sides, at least one file each)');
  process.exit(2);
}
const kinds = new Set<string>();
const load = (files: string[]): RunMeasures[] => files.map((f) => {
  const r = resultMeasures(JSON.parse(readFileSync(f, 'utf8')) as Record<string, unknown>);
  if (!r) { console.error(`[perf-compare] ${f}: not a perf-login-hitch or hitch-probe result file`); process.exit(2); }
  kinds.add(r.kind);
  return r.measures;
});
const [a, b] = sides;
const aRuns = load(a.files), bRuns = load(b.files);
if (kinds.size > 1) { console.error(`[perf-compare] mixed result kinds (${[...kinds].join(', ')}): compare like with like`); process.exit(2); }
const cmp = compareRuns(aRuns, bRuns);
if (JSON_OUT) {
  console.log(JSON.stringify({ sides: sides.map((s) => ({ name: s.name, files: s.files })), ...cmp }, null, 1));
  process.exit(cmp.comparable ? 0 : 3);
}
const fmt = (v: number | null) => (v === null ? '-' : Number.isInteger(v) ? String(v) : v.toFixed(1));
console.log(`${a.name}: ${a.files.map((f) => basename(f)).join(', ')}`);
console.log(`${b.name}: ${b.files.map((f) => basename(f)).join(', ')}`);
const w = Math.max(28, ...cmp.rows.map((r) => r.measure.length));
let header = false;
console.log('\n-- content size (must match within 10%) --');
for (const r of cmp.rows) {
  if (!r.content && !header) {
    header = true;
    console.log(cmp.comparable ? '\n-- cost measures --' : `\n!!!! ${cmp.reason}\n-- cost measures (NOT comparable: no difference below is real) --`);
  }
  const rel = r.relDelta === null ? '' : ` (${(r.relDelta * 100).toFixed(0)}%)`;
  console.log(`${r.measure.padEnd(w)}  ${a.name} ${fmt(r.a).padStart(9)} [${r.aValues.map(fmt).join(' ')}]  ${b.name} ${fmt(r.b).padStart(9)} [${r.bValues.map(fmt).join(' ')}]  diff ${fmt(r.delta)}${rel}`);
}
if (!cmp.comparable) { console.log(`\n${cmp.reason}`); process.exit(3); }

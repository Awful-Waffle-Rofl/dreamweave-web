/**
 * Re-report saved missing-census runs, no browser. Reads every <dir>/<label>/missing-census.json whose label starts with the prefix (default `missing-`), or every
 * <dir>/*.json when the directory holds trimmed fixtures (docs/acgl2-missing-census-data), re-joins the saved arms with the current rules of
 * tools/lib/acgl2-missing-census-lib.ts (so a rule fix re-reports without a live run) and prints one table set per scene.
 *
 *   npx tsx tools/acgl2-missing-census-report.ts runs-acgl2 [missing-]
 *   npx tsx tools/acgl2-missing-census-report.ts runs-acgl2 missing- --trim docs/acgl2-missing-census-data     (also write the trimmed, redacted copies)
 *
 * It imports only the lib, so it runs without the game's dependencies. The tables of docs/acgl2-missing-census.md are this output
 * (tests/verify-acgl2-missing-census.ts checks the doc against the committed trimmed runs).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { formatSceneReport, isSavedRun, reportOfRun, trimRun, type SavedRun } from './lib/acgl2-missing-census-lib.ts';

const dir = resolve(process.argv[2] ?? 'runs-acgl2'), prefix = process.argv[3] ?? 'missing-';
const ti = process.argv.indexOf('--trim');
const trimDir = ti >= 0 ? resolve(process.argv[ti + 1] ?? '') : null;
if (!existsSync(dir)) { console.error(`[missing-census-report] no such directory ${dir}`); process.exit(2); }
const runs: SavedRun[] = [];
const take = (file: string): void => {
  const v: unknown = JSON.parse(readFileSync(file, 'utf8'));
  if (isSavedRun(v)) runs.push(v); else console.error(`[missing-census-report] skipped ${file}: not a saved run (no scenario or arms)`);
};
for (const d of readdirSync(dir).sort()) {
  const full = join(dir, d);
  if (statSync(full).isFile() && d.endsWith('.json')) take(full);
  else if (d.startsWith(prefix) && existsSync(join(full, 'missing-census.json'))) take(join(full, 'missing-census.json'));
}
if (runs.length === 0) { console.error(`[missing-census-report] no runs under ${dir}`); process.exit(2); }
// Scene order: scenario name, then Classic before High.
runs.sort((a, b) => a.scenario.localeCompare(b.scenario) || (a.preset === b.preset ? 0 : a.preset === 'classic' ? -1 : 1));
if (trimDir) mkdirSync(trimDir, { recursive: true });
for (const r of runs) {
  console.log(formatSceneReport(reportOfRun(r)));
  console.log('');
  if (trimDir) writeFileSync(join(trimDir, `${r.scenario}-${r.preset}.json`), JSON.stringify(trimRun(r)) + '\n');
}

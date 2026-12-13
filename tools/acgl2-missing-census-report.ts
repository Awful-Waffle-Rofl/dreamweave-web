/**
 * Re-report saved missing-census runs, no browser: reads every <runs-dir>/<label>/missing-census.json whose label starts with the prefix (default `missing-`),
 * re-joins the saved arms with the current rules of tools/lib/acgl2-missing-census-lib.ts (so a rule fix re-reports without a live run) and prints one table set per scene.
 *
 *   npx tsx tools/acgl2-missing-census-report.ts runs-acgl2 [missing-]
 *
 * It imports only the lib, so it runs without the game's dependencies. docs/acgl2-missing-census.md is this output plus its header.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { buildSceneReport, formatSceneReport, type MissingArmData } from './lib/acgl2-missing-census-lib.ts';

interface SavedRun { scenario: string; preset: string; arms: MissingArmData[] }

const dir = resolve(process.argv[2] ?? 'runs-acgl2'), prefix = process.argv[3] ?? 'missing-';
if (!existsSync(dir)) { console.error(`[missing-census-report] no such directory ${dir}`); process.exit(2); }
const runs: SavedRun[] = [];
for (const d of readdirSync(dir).filter((n) => n.startsWith(prefix)).sort()) {
  const p = join(dir, d, 'missing-census.json');
  if (existsSync(p)) runs.push(JSON.parse(readFileSync(p, 'utf8')) as SavedRun);
}
if (runs.length === 0) { console.error(`[missing-census-report] no ${prefix}*/missing-census.json under ${dir}`); process.exit(2); }
// Scene order: scenario name, then Classic before High.
runs.sort((a, b) => a.scenario.localeCompare(b.scenario) || (a.preset === b.preset ? 0 : a.preset === 'classic' ? -1 : 1));
for (const r of runs) {
  const byName: Record<string, MissingArmData> = {};
  for (const a of r.arms) byName[a.arm] = a;
  console.log(formatSceneReport(buildSceneReport(r.scenario, r.preset, byName)));
  console.log('');
}

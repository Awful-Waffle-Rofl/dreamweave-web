/**
 * probe-doorway-defaults - live sanity check of the default flip (owner ruling 2026-12-06: the doorway flood, rule 1 and rule 2 are ON by default).
 *
 * Opens the page with NO doorway switch (pinnedSessionUrl carries only the scenario's pins), goes to each scenario (default town-40fps,town-noon,dungeon-1), lets live frames run,
 * and reads what acDebug reports for the flood, rule 1 and rule 2 (on, override, dry) and the cull's counts. The verdict is tools/lib/doorway-cull-ab-session.ts judgeDefaultsSnapshot:
 * all three on with no override, a town pose shows the flood hiding and rule 2 answering, a dungeon only the first (the cull stands down indoors). Exit 0 all pass, 1 a verdict failed.
 *
 * Output: ~/perf-lab/probes/doorway-cull-ab-<utc>-defaults-<TAG>.json. Open the page with `--param debug=1` on a production build (no window.__ac otherwise).
 * Usage (env): as tools/lib/game-session.ts; SCENARIOS=town-40fps,town-noon,dungeon-1; WAIT_MS=4000; TAG.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { judgeDefaultsSnapshot, pinnedSessionUrl, probeOutFile, type DefaultsSnapshot } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario } from './lib/perf-scenario.ts';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-40fps,town-noon,dungeon-1').split(',').map((x) => x.trim()).filter(Boolean);
const WAIT_MS = Number(process.env.WAIT_MS ?? 4000);
const TAG = process.env.TAG ?? 'defaults';

/** The page-side read: the three reports and the cull's counts, nothing is changed. */
export const SNAPSHOT_SCRIPT = `(() => {
  const d = window.acDebug;
  const rule = (x) => ({ on: !!x.on, override: x.override === undefined ? null : x.override, dry: !!x.dry });
  const f = d.setDoorwayFlood(), c = d.setDoorClose(), q = d.setDoorwayQuery();
  const qs = q.queries ? { watchdog: !!q.queries.watchdog, issued: q.queries.issued | 0, results: q.queries.results | 0, suspendedDraws: q.queries.suspendedDraws | 0, skippedForeign: q.queries.skippedForeign | 0 } : null;
  return { search: location.search, flood: rule(f), close: rule(c), query: rule(q), stats: { floodCulled: f.floodCulled | 0, culled: (f.culled | 0), deadGatesActual: f.deadGatesActual | 0, doorBlockedGates: c.doorBlockedGates | 0, queryHiddenGates: q.queryHiddenGates | 0 }, queries: qs, indoorView: window.__ac.sceneManager.indoorView !== null };
})()`;

if (process.argv[1]?.endsWith('probe-doorway-defaults.ts')) {
  const scenarios = SCENARIOS.map((n) => loadScenario(n));
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(scenarios[0]) });
  const rows: Array<Record<string, unknown>> = [];
  let code = 0;
  try {
    for (const sc of scenarios) {
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[defaults] ${sc.name}: FAIL not pinned or never arrived`); code = 1; rows.push({ scenario: sc.name, pass: false, why: ['not pinned or never arrived'] }); continue; }
      await page.waitForTimeout(WAIT_MS);
      const snap = await page.evaluate(SNAPSHOT_SCRIPT) as DefaultsSnapshot;
      const outdoors = !sc.name.startsWith('dungeon');
      const why = judgeDefaultsSnapshot(snap, outdoors);
      if (why.length) code = 1;
      console.log(`[defaults] ${sc.name}: ${why.length ? 'FAIL ' + why.join('; ') : 'PASS'} | flood ${JSON.stringify(snap.flood)} close ${JSON.stringify(snap.close)} query ${JSON.stringify(snap.query)} | ${JSON.stringify(snap.stats)} queries ${JSON.stringify(snap.queries)} indoorView ${snap.indoorView} search '${snap.search}'`);
      rows.push({ scenario: sc.name, pass: why.length === 0, why, snapshot: snap });
    }
  } finally {
    await browser.close();
  }
  const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: `defaults-${TAG}` });
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ rows }, null, 1));
  console.log('wrote', file, code === 0 ? 'ALL PASS' : 'FAILED');
  process.exit(code);
}

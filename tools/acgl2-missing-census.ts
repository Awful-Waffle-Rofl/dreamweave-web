/**
 * M6 step 10, the missing-content census: what the three.js frame shows that the three-off frame (`?acgl2threeoff=1`) does not, by category, each marked
 * drawn by acgl2 / absent by ruling (docs/acgl2-dropped-enhanced.md) / absent, unexpected. The join and the page tasks live in tools/lib/acgl2-missing-census-lib.ts.
 * Needs a debug build (acgl2 is installed only there), so run it through the live wrapper, which serves this worktree with Vite. One run is one scene at one tier;
 * the five arms (three, acgl2, threeoff, acgl2-knobs, threeoff-knobs) run in ONE page on one frozen game state, so the object set cannot differ between them:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-missing-census.ts --scenario eastham-square --preset classic --label missing-eastham-classic [--runs-dir runs-acgl2] [--frames 2] [--warm 30]
 *
 * --preset high|classic puts the scenario at that tier (the scenario's own preset when omitted): the committed -classic scenarios are used as they are, and a
 * scenario with no committed pair (dungeon-1) gets the same tier rows in memory.
 * Output: <runs-dir>/<label>/missing-census.json (every arm's draw rows, inventory and the joined report) and the scene's tables on stdout.
 *
 * Report mode, no browser: `npx tsx tools/acgl2-missing-census.ts --report-from <runs-dir> [--match missing-]` reads every <runs-dir>/<label>/missing-census.json
 * whose label starts with --match and prints the results markdown (docs/acgl2-missing-census.md is that output plus its header).
 */
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { ItemType, ObjectDescriptionFlag } from '@ac/shared';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS, UNINSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { censusTaskJs, type CensusFrameResult } from './lib/acgl2-three-census-lib.ts';
import { MISSING_ARMS, buildSceneReport, formatSceneReport, inventoryJs, knobsJs, scenarioAtPreset, type Inventory, type MissingArmData, type SceneReport } from './lib/acgl2-missing-census-lib.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

interface SavedRun { scenario: string; preset: string; at: string; frames: number; warm: number; arms: MissingArmData[]; report: SceneReport }

/** Report mode: the results markdown from saved runs. */
function reportFrom(dir: string, match: string): number {
  const root = resolve(dir);
  if (!existsSync(root)) { console.error(`[missing-census] no such directory ${root}`); return 2; }
  const runs: SavedRun[] = [];
  for (const d of readdirSync(root).filter((n) => n.startsWith(match)).sort()) {
    const p = join(root, d, 'missing-census.json');
    if (existsSync(p)) runs.push(JSON.parse(readFileSync(p, 'utf8')) as SavedRun);
  }
  if (runs.length === 0) { console.error(`[missing-census] no ${match}*/missing-census.json under ${root}`); return 2; }
  for (const r of runs) {
    // Re-join from the saved arms so a rule fix re-reports without a browser.
    const byName: Record<string, MissingArmData> = {};
    for (const a of r.arms) byName[a.arm] = a;
    console.log(formatSceneReport(buildSceneReport(r.scenario, r.preset, byName)));
    console.log('');
  }
  return 0;
}

async function main(): Promise<number> {
  const from = arg('report-from', '');
  if (from) return reportFrom(from, arg('match', 'missing-'));
  const scenarioName = arg('scenario', 'eastham-square');
  const wantPreset = arg('preset', '');
  if (wantPreset && wantPreset !== 'high' && wantPreset !== 'classic') { console.error(`[missing-census] --preset must be high or classic (got ${wantPreset})`); return 2; }
  const label = arg('label', `missing-${scenarioName}${wantPreset ? '-' + wantPreset : ''}`);
  const runsDir = resolve(arg('runs-dir', 'runs-acgl2'));
  const frames = Number(arg('frames', '2')), warm = Number(arg('warm', '30'));
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const base = deps.loadScenario(scenarioName);
  const scenario = wantPreset ? scenarioAtPreset(base, wantPreset) : base;
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[missing-census] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[missing-census] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean; seen: number };
      if (!fin.found) { log('[missing-census] game loop not found'); return 3; }
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[missing-census] acgl2 not built'); return 3; }
      const consts = { itemTypeCreature: ItemType.Creature as number, descFlagPlayer: ObjectDescriptionFlag.Player as number };
      const armData: MissingArmData[] = [];
      try {
        for (const spec of MISSING_ARMS) {
          const k = await page.evaluate(knobsJs({ threeOff: spec.threeOff, takeover: spec.takeover })) as { ok: boolean; why?: string; now?: unknown };
          if (!k.ok) { log(`[missing-census] ${spec.name}: ${k.why}`); return 3; }
          const r = await page.evaluate(censusTaskJs(spec.on, spec.name, warm, frames, 0)) as CensusFrameResult;
          if (!r.ok) { log(`[missing-census] ${spec.name}: ${r.why ?? 'failed'}`); return 3; }
          const iv = await page.evaluate(inventoryJs(consts)) as Inventory & { ok: boolean };
          const rows = r.rows ?? [];
          armData.push({ arm: spec.name, on: spec.on, threeOff: spec.threeOff, takeover: spec.takeover, census: { ok: r.ok, rows, probeSeen: r.probeSeen, enabledSeen: r.enabledSeen, stats: r.stats, frames: r.frames }, inventory: iv.ok ? iv : null });
          log(`[missing-census] ${spec.name}: ${rows.filter((x) => x.frame === 0).length} three draws in frame 0; objects ${iv.objectsTotal}; knobs ${JSON.stringify(k.now)}`);
          await page.waitForTimeout(300);
        }
      } finally {
        await page.evaluate(knobsJs('restore')).catch(() => undefined);
        await page.evaluate("window.acDebug && window.acDebug.setAcgl2 && window.acDebug.setAcgl2(false)").catch(() => undefined);
      }
      const byName: Record<string, MissingArmData> = {};
      for (const a of armData) byName[a.arm] = a;
      const report = buildSceneReport(scenarioName, scenario.preset, byName);
      const dir = join(runsDir, label);
      mkdirSync(dir, { recursive: true });
      const saved: SavedRun = { scenario: scenarioName, preset: scenario.preset, at: new Date().toISOString(), frames, warm, arms: armData, report };
      writeFileSync(join(dir, 'missing-census.json'), JSON.stringify(saved) + '\n');
      console.log(formatSceneReport(report));
      log(`[missing-census] wrote ${join(dir, 'missing-census.json')}`);
      return report.controls.ok ? 0 : 1;
    } finally {
      try { if (session) await session.page.evaluate(UNINSTALL_TWIN_JS).catch(() => undefined); } finally {
        try { await session?.close(); } finally { await deps.closeOwnPages(); }
      }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[missing-census] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

/**
 * probe-object-model - live proof that the acgl2 object-model read the material tools use (tools/lib/server-object-records.ts: the feed handle, the band's read-only
 * `debugModel`, the library's `chainSlots`) answers on a real page. perf-material-census and probe-object-materials launch their own browser, which a sim job has no copy of, so
 * this runs the VERY page expression of perf-material-census (MATERIAL_CENSUS_JS) in the attached session:
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/probe-object-model.ts --scenario eastham-square
 *
 * Exit: 0 at least one drawn remote object has parts and a distinct slot, 4 none did (the model read answers nothing), 3 the page or scenario was not usable.
 */
import { gotoFailureText } from './lib/perf-scenario.ts';
import { defaultDeps } from './perf-ablate.ts';
import { prebuildAcgl2 } from './perf-pixel-twin.ts';
import { MATERIAL_CENSUS_JS } from './lib/server-object-records.ts';

function arg(name: string, dflt: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : dflt;
}

async function main(): Promise<number> {
  const scenarioName = arg('scenario', 'eastham-square');
  const log = (s: string): void => { console.error(s); };
  const deps = defaultDeps(log, { argv: process.argv.slice(2), attended: false });
  const scenario = deps.loadScenario(scenarioName);
  return deps.runLive(async () => {
    let session: Awaited<ReturnType<typeof deps.openSession>> | null = null;
    try {
      session = await deps.openSession(scenario);
      const page = session.page;
      const went = await deps.goto(page, scenario);
      if (!went.arrived || !went.report || !went.report.held) { log(`[object-model] ${scenarioName}: ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(8000);
      const built = await prebuildAcgl2(page, log);
      if (built !== 'built') { log('[object-model] acgl2 not built'); return 3; }
      await page.waitForTimeout(5000);
      const rows = await page.evaluate(MATERIAL_CENSUS_JS) as Array<{ name: string; meshes: number; materials: number; inFrustum: boolean }>;
      const withParts = rows.filter((r) => r.meshes > 0), withSlots = rows.filter((r) => r.materials > 0), inView = rows.filter((r) => r.inFrustum);
      const top = [...rows].sort((a, b) => b.materials - a.materials).slice(0, 5).map((r) => `${r.name}: ${r.meshes} parts, ${r.materials} slots`);
      console.log(`object-model: ${rows.length} drawn remote objects, ${withParts.length} with parts, ${withSlots.length} with a surface slot, ${inView.length} in the frustum; top: ${JSON.stringify(top)}`);
      const ok = withParts.length > 0 && withSlots.length > 0;
      console.log(`OBJECT_MODEL_VERDICT ${ok ? 'held' : 'FAILED'}`);
      return ok ? 0 : 4;
    } finally {
      try { await session?.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

void main().catch((e: unknown) => { console.error(`[object-model] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
  const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
  await exitAfterClosingOwnPages(code);
});

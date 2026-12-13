/**
 * acgl2-threeoff-walk-probe: what the host's per-frame matrix walk costs under `knobs.threeOff`, by top-level scene child (M6 step 9 recon).
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-threeoff-walk-probe.ts [--scenario eastham-square] [--label walk-probe] [--runs-dir runs-acgl2]
 *
 * Switches acgl2 on with threeOff forced, lets the world stream in, then for every top-level child of the world scene reports its class, name, visibility, node count and
 * the time of `child.updateMatrixWorld(false)` (mean of 200 calls; a call re-composes every matrixAutoUpdate node, which is what the frame's walk does). It refreshes matrixWorld on
 * every scene node, hidden ones included; puts the knob back; run in a throwaway session. Output: <runs-dir>/<label>/walk-probe.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';

const PROBE_JS = `(async () => {
  const ac = window.__ac, sm = ac.sceneManager, scene = sm.scene, knobs = ac.acgl2.knobs;
  const had = knobs.threeOff; knobs.threeOff = true;
  try {
    await new Promise((r) => setTimeout(r, 4000));
    const rows = [];
    const N = 200;
    for (const c of scene.children) {
      let nodes = 0, auto = 0, meshes = 0, hiddenBelow = 0;
      c.traverse((o) => { nodes++; if (o.matrixAutoUpdate) auto++; if (o.isMesh) meshes++; if (!o.visible) hiddenBelow++; });
      const t0 = performance.now();
      for (let i = 0; i < N; i++) c.updateMatrixWorld(false);
      const ms = (performance.now() - t0) / N;
      rows.push({ type: c.type + '/' + (c.constructor && c.constructor.name), name: c.name || '', visible: c.visible, nodes, auto, meshes, hiddenBelow, ownedWalk: c.updateMatrixWorld !== Object.getPrototypeOf(c).updateMatrixWorld, ms: Math.round(ms * 10000) / 10000, userDataKeys: Object.keys(c.userData || {}).slice(0, 6) });
    }
    const t1 = performance.now();
    for (let i = 0; i < N; i++) scene.updateMatrixWorld();
    const sceneMs = (performance.now() - t1) / N;
    rows.sort((a, b) => b.ms - a.ms);
    return { threeOffSeen: knobs.threeOff, children: scene.children.length, sceneWalkMs: Math.round(sceneMs * 10000) / 10000, top: rows.slice(0, 40), visibleTotals: { nodes: rows.filter((r) => r.visible).reduce((s, r) => s + r.nodes, 0), ms: Math.round(rows.filter((r) => r.visible).reduce((s, r) => s + r.ms, 0) * 1000) / 1000 }, hiddenTotals: { nodes: rows.filter((r) => !r.visible).reduce((s, r) => s + r.nodes, 0) } };
  } finally { knobs.threeOff = had; }
})()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'eastham-square'), label = flag('label', 'walk-probe');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[walk-probe] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2 && window.__ac.acgl2.knobs)`);
      if (!has) { log('[walk-probe] the page has no acgl2 knobs (a player build)'); return 3; }
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      await page.waitForTimeout(8000);
      const res = await page.evaluate(PROBE_JS);
      writeFileSync(join(dir, 'walk-probe.json'), JSON.stringify({ scenario: scenarioName, built, res }, null, 1) + '\n');
      log(`[walk-probe] wrote ${join(dir, 'walk-probe.json')} (built ${built})`);
      return built ? 0 : 3;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-threeoff-walk-probe\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[walk-probe] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

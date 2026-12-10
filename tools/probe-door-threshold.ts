/**
 * probe-door-threshold - the third-person camera against a building's walls and doorways: which cell the frame is drawn from, and what it costs.
 *
 *   npx tsx tools/probe-door-threshold.ts --out <dir> [--label L] [--preset high|classic] [--xs 104,102,100.5,99.5,98.5]
 *       [--cell 0xa9b40163 --y 36 --heading 90 --pitch 0] [--pop live|hidden] [--force-outdoor [--lit]] [--attended]
 *
 * One login (perf account, under runLive). Per x the scenario's goto teleports the character to (x, --y) on the --cell floor, facing --heading (compass degrees), and the settled
 * frame is recorded: the camera's cell, the viewer cell the frame was drawn from (sceneManager.indoorView), the viewer light, the frame recorder's phase costs, the draw census and
 * draw calls, and a screenshot. The defaults are the Holtburg inn's ground-floor room (landblock 0xA9B4, cell 0x163, floor 94 m), facing east so the boom trails west toward the
 * west door. --force-outdoor then records the same camera again with the outdoor viewer's state forced (no indoor view: the single ordinary pass; viewer light off, or on with --lit), the cost
 * comparison at one camera. Hold-a-key walking was tried and does not move the character under this driver, so every state here is a pose. It never sends combat; it changes
 * nothing on the server but the character's position.
 *
 * Exit codes: 0 done, 2 usage / preflight error, 3 the scenario did not arrive, 10 preflight skipped.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadScenario, gotoFailureText, gotoScenarioTask, needsLocalOnly, telelocFor, type PerfScenario } from './lib/perf-scenario.ts';
import { assertLocalCrowdTarget, CrowdTargetError } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';
import { DRAW_CENSUS_SRC } from './lib/scene-census.ts';
import { installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type RecordedFrame } from './lib/perf-frame-recorder.ts';

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const WORK_PHASES = ['anim', 'fx', 'stream', 'lod', 'render', 'hud', 'radar'];
let PITCH = 0;
let FORCE_OUT = false;
/** --lit: the forced outdoor viewer with the viewer light ON - the state after the fix when the boom leaves by a doorway with the player still inside (the light follows the player's cell). */
let FORCE_LIT = false;
/** The outdoor-viewer state at the SAME camera: the viewer light off (updateViewer's outdoor branch) and the single ordinary pass (no indoorView). Diagnostics only. */
const forceOutJs = () => `(() => { const ac = window.__ac, sm = ac.sceneManager; window.__doorSavedIv = Object.getOwnPropertyDescriptor(sm, 'indoorView'); window.__doorSavedLv = ac.viewerLightOverride;
  let cur = null; Object.defineProperty(sm, 'indoorView', { configurable: true, get() { return null; }, set(v) { cur = v; } }); ac.viewerLightOverride = ${FORCE_LIT ? 'true' : 'false'}; })()`;
const UNFORCE_JS = `(() => { const ac = window.__ac, sm = ac.sceneManager; delete sm.indoorView; if (window.__doorSavedIv) Object.defineProperty(sm, 'indoorView', window.__doorSavedIv); ac.viewerLightOverride = window.__doorSavedLv ?? null; })()`;
let POP: 'live' | 'hidden' = 'live';
let INN_CELL = 0xa9b40163;
const FLOOR_Z = 94;
let Y = 36;
let HEADING = 90;

const mean = (fr: RecordedFrame[], f: (x: RecordedFrame) => number | undefined): number | null => {
  const v = fr.map(f).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const r = (n: number | null, d = 2): string => (n === null ? '-' : n.toFixed(d));

/** The scenario the poses run under: town-noon's pins and tier, the inn's cell. */
function sceneAt(preset: string, x: number, pop: 'live' | 'hidden' = POP): PerfScenario {
  const base = loadScenario('town-noon');
  return {
    ...base, name: 'door-threshold', teleport: telelocFor(INN_CELL, x, Y, FLOOR_Z, HEADING), heading: HEADING, pitch: PITCH, cameraDistance: 0,
    preset: preset as PerfScenario['preset'], population: { mode: pop }, measure: { ...base.measure, settleMs: 2500 },
    source: { capturedFrom: 'local', buildId: 'seed', at: '2026-12-10T00:00:00.000Z' }, notes: undefined,
  };
}

/** A page string (tsx's __name helper does not exist in the page): the state of the frame just drawn. */
const STATE_JS = `(() => {
  const ac = window.__ac, sm = ac.sceneManager, oc = ac.outdoorCollision, m = sm.camera.matrixWorld.elements;
  const cx = m[12], cy = m[13], cz = m[14];
  const pm = ac.playerModel ? ac.playerModel.position : null;
  const cell = (x, y, z) => oc.findCellContaining(x, z, y);
  const iv = sm.indoorView;
  let shown = 0, hidden = 0;
  try { const st = window.acDebug.surfaceCellState(); shown = st.visibleCells; hidden = st.hiddenCells; } catch (e) { /* diag only */ }
  return {
    cam: [cx - 0, cz, cy].map((v) => Math.round(v * 100) / 100),
    camCell: cell(cx, cy, cz) & 0xffff,
    playerCell: pm ? cell(pm.x, pm.y + 0.4, pm.z) & 0xffff : -1,
    player: pm ? [pm.x, pm.z, pm.y].map((v) => Math.round(v * 100) / 100) : null,
    indoorView: !!iv, viewerCell: iv ? iv.viewerCell : 0, pvs: iv ? iv.cells.size : 0,
    viewerLight: ac.viewerLight.visible, landscape: ac.landblockObjects.landscapeVisible,
    calls: sm.renderer.info.render.calls, tris: sm.renderer.info.render.triangles, shownCells: shown, hiddenCells: hidden,
  };
})()`;

async function run(label: string, preset: string, xs: number[], outDir: string): Promise<number> {
  mkdirSync(outDir, { recursive: true });
  const first = sceneAt(preset, xs[0]);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await perfLoginUrl('probe-door-threshold');
  if (needsLocalOnly(first)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'probe-door-threshold', needsStaff: true, viewport: { width: 1280, height: 800 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const rows: unknown[] = [];
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    await page.evaluate(installFrameRecorderTask());
    {
      for (const x of xs) {
        const went = await gotoScenarioTask(pp, sceneAt(preset, x), { spawn: false });
        if (!went.arrived || !went.report) { console.error(`[door] x=${x}: ${gotoFailureText(went)}`); return 3; }
        await page.waitForTimeout(1500);
        const states: Array<[string, string | null]> = [['in', null], ['out', forceOutJs()]];
        for (const [tag, forceJs] of states) {
          if (tag === 'out' && !FORCE_OUT) continue;
          if (forceJs) { await page.evaluate(forceJs); await page.waitForTimeout(1200); }
          await page.evaluate(resetFrameRecorderTask());
          await page.waitForTimeout(2500);
          const rec = await page.evaluate(readFrameRecorderTask()) as { frames: RecordedFrame[] } | null;
          const fr = rec?.frames ?? [];
          const ph = (k: string) => mean(fr, (f) => (f.cost as Record<string, number | undefined>)[k]);
          const work = WORK_PHASES.reduce((n, k) => n + (ph(k) ?? 0), 0);
          const st = await page.evaluate(STATE_JS) as Record<string, unknown>;
          const census = await page.evaluate(`(async () => { const ac = window.__ac, r = ac.sceneManager.renderer; const next = () => new Promise((res) => requestAnimationFrame(() => res())); return await (${DRAW_CENSUS_SRC})(r, 30, next); })()`) as { drawsPerFrame: number; byCategory: Record<string, number> };
          const phases: Record<string, number | null> = {};
          for (const k of new Set(fr.flatMap((f) => Object.keys(f.cost)))) phases[k] = ph(k);
          const row = { phases, census, tag,
            x, frames: fr.length, interval: ph('interval') ?? ph('frameIntervalMs'), raf: ph('rafIntervalMs'), render: ph('render'), submit: ph('render.submit'), gpuMs: ph('gpuMs'), work,
            drawCalls: mean(fr, (f) => f.context.drawCalls as number | undefined), triangles: mean(fr, (f) => f.context.triangles as number | undefined), state: st,
          };
          rows.push(row);
          await page.screenshot({ path: join(outDir, `${label}-pose-x${String(x).replace('.', '_')}-${tag}.png`) });
          console.log(`      [${tag}] phases ${Object.entries(phases).filter(([, v]) => v !== null && v > 0.05).map(([k, v]) => `${k}:${(v as number).toFixed(2)}`).join(' ')}\n      census ${census.drawsPerFrame} ${Object.entries(census.byCategory).slice(0, 10).map(([k, v]) => `${k}:${v}`).join(' ')}`);
          console.log(`x=${String(x).padStart(6)} ${tag} cam ${JSON.stringify(st.cam)} camCell ${(st.camCell as number).toString(16)} playerCell ${(st.playerCell as number).toString(16)} indoorView ${st.indoorView} viewer ${(st.viewerCell as number).toString(16)} light ${st.viewerLight} | rafMs ${r(row.raf)} render ${r(row.render)} gpu ${r(row.gpuMs)} work ${r(work)} calls ${r(row.drawCalls, 0)} tris ${r(row.triangles, 0)}`);
        }
        if (FORCE_OUT) await page.evaluate(UNFORCE_JS);
      }
    }
    writeFileSync(join(outDir, `${label}.json`), JSON.stringify({ label, preset, rows }, null, 1));
    await page.evaluate(uninstallFrameRecorderTask());
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const attended = argv.includes('--attended');
  if (!attended) { const bad = idleOverrideProblem(); if (bad) { console.error(`probe-door-threshold: ${bad}`); return 2; } }
  const out = arg('--out');
  if (!out) { console.error('usage: probe-door-threshold --out <dir> [--label L] [--preset high|classic] [--xs a,b] [--cell id --y N --heading N --pitch N] [--pop live|hidden] [--force-outdoor] [--attended]'); return 2; }
  const xs = (arg('--xs') ?? '104,102,100.5,99.5,98.5').split(',').map(Number);
  if (arg('--cell')) INN_CELL = Number(arg('--cell')) >>> 0;
  if (arg('--y')) Y = Number(arg('--y'));
  if (arg('--heading')) HEADING = Number(arg('--heading'));
  if (xs.some((x) => !Number.isFinite(x) || (!arg('--cell') && (x < 98.2 || x > 104.8)))) { console.error('--xs: metres inside the inn room, 98.2 to 104.8'); return 2; }
  if (arg('--pop') === 'hidden') POP = 'hidden';
  PITCH = Number(arg('--pitch') ?? 0);
  FORCE_OUT = argv.includes('--force-outdoor');
  FORCE_LIT = argv.includes('--lit');
  const label = arg('--label') ?? 'run';
  loadScenario('town-noon');
  try { return await runLive(() => run(label, arg('--preset') ?? 'high', xs, out), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`probe-door-threshold: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /probe-door-threshold\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

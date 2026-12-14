/**
 * probe-indoor-hidden-objects - what an indoor (dungeon) frame spends on server objects the viewer cannot see (perf/indoor-waste).
 *
 *   npx tsx tools/probe-indoor-hidden-objects.ts --scenario <name> [--headings 0,45,90,...] [--settle-ms 1500] [--rec-ms 3000] [--attended] [--json <file>]
 *
 * One login (as the perf account, under runLive), the scenario's own goto (realm, prep, teleport), then for each heading: turn the camera
 * (acDebug.setPlayerYaw), let the view settle, record `--rec-ms` of frames with the perf frame recorder (phase times, draw calls, triangles), and
 * take a page census of what stands in view:
 *   - the dungeon's PVS (what the game draws: DungeonRenderer.applyPortalVisibility) and the camera's portal FLOOD (`__ac.cellVisibility()`,
 *     scene/IndoorView.ts floodIndoorView), side by side;
 *   - every remote server object: its cell, whether it draws (mesh.visible after the game's own pass), whether its root is inside the camera frustum,
 *     whether the flood reaches its cell, its part (mesh) count and whether it animates;
 *   - the live particle emitters (SpellEffects) with the cell each anchor stands in and whether the flood reaches it.
 * "Hidden-behind" below means: drawn by the game, inside the frustum, and in a cell the flood does not reach (a retail draw would not submit it).
 * This is a census plus phase means, not an ablation: the ablation rows (tools/lib/ablations.ts objects.occluded.*) price the waste.
 *
 * Exit codes: 0 done, 2 usage / preflight error, 3 the scenario did not arrive, 10 preflight skipped.
 */
import { writeFileSync } from 'node:fs';
import { loadScenario, gotoFailureText, gotoScenarioTask, needsLocalOnly, yawForCompass } from './lib/perf-scenario.ts';
import { assertLocalCrowdTarget, CrowdTargetError } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';
import { FRAME_PHASES } from '../packages/renderer/src/telemetry/MainThreadCost.ts';
import { installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type RecordedFrame } from './lib/perf-frame-recorder.ts';

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };

/** Page task: the census (read on demand; one scene walk). A string, not a function: tsx's __name helper does not exist in the page. */
export const CENSUS_JS = `(() => {
  const ac = window.__ac, sm = ac.sceneManager, cam = sm.camera, som = ac.serverObjectManager;
  cam.updateMatrixWorld();
  const vp = cam.projectionMatrix.clone().multiply(cam.matrixWorldInverse).elements; // column-major
  // Gribb-Hartmann planes: row i of the matrix, +/- row 3.
  const row = (i) => [vp[i], vp[i + 4], vp[i + 8], vp[i + 12]];
  const r3 = row(3), planes = [];
  for (const i of [0, 1, 2]) { const r = row(i); planes.push(r3.map((v, k) => v + r[k]), r3.map((v, k) => v - r[k])); }
  const inFrustum = (x, y, z, rad) => { for (const p of planes) { const l = Math.hypot(p[0], p[1], p[2]); if ((p[0] * x + p[1] * y + p[2] * z + p[3]) / l < -rad) return false; } return true; };
  const cv = ac.cellVisibility ? ac.cellVisibility() : null;
  const flood = new Set(cv && cv.flood ? cv.flood : []), pvs = new Set(cv ? cv.pvs : []);
  const lowCell = (c) => (c >>> 0) & 0xffff;
  const meshCount = (root) => { let n = 0; root.traverse((o) => { if (o.isMesh) n++; }); return n; };
  const me = som.localPlayerGuid;
  const objs = [];
  for (const o of som.getAllObjects().values()) {
    if (!o || !o.mesh || o.guid === me || o.wielderId || o.outOfWorld) continue;
    const m = o.mesh; const cell = lowCell((o.physics && o.physics.inCell ? o.physics.cell : o.objCellId) || 0);
    const p = m.position; const dx = p.x - cam.position.x, dz = p.z - cam.position.z;
    objs.push({
      guid: o.guid >>> 0, wcid: o.weenieClassId ?? o.wcid ?? null, name: o.name || '', cell, inPvs: pvs.has(cell), inFlood: flood.has(cell),
      visible: m.visible === true, culledByCell: !!o._culledByCell, inFrustum: inFrustum(p.x, p.y + 0.9, p.z, 2.0),
      meshes: meshCount(m), animated: som.animatedObjects.has(o.guid), dist: Math.hypot(dx, dz),
    });
  }
  const drawn = objs.filter((o) => o.visible);
  const sel = (f) => drawn.filter(f);
  const sum = (a, k) => a.reduce((n, o) => n + o[k], 0);
  const hid = sel((o) => o.inFrustum && !o.inFlood);
  const agg = (a) => ({ objects: a.length, meshes: sum(a, 'meshes'), animated: a.filter((o) => o.animated).length });
  // Emitters: SpellEffects' live systems and the cell each anchor stands in.
  const dc = ac.dungeonCollision, lb = cv && cv.camCell ? (cv.camCell >>> 0) : 0;
  const ems = [];
  try {
    for (const ps of ac.spellEffects.activeParticleSystems) {
      const n = ps.parent, sy = ps.system; const V = cam.position.constructor; const anchor = n.userData && n.userData.indoorAnchor; const a = anchor && anchor(new V()); const w = a || n.getWorldPosition(new V());
      const c = dc && lb ? lowCell(dc.findCellContaining(w.x, w.z, w.y + 0.5, lb)) : 0;
      const drawn = sy.isDegradedOut ? 0 : sy.activeCount; // acgl2 draws every live particle of a system that is not degraded out
      ems.push({ name: n.name, ws: !!sy.isWorldSpace, anchored: !!a, drawn, drawRootVisible: !sy.isDegradedOut, cell: c, inFlood: flood.has(c), inPvs: pvs.has(c), inFrustum: inFrustum(w.x, w.y, w.z, 2.0), dist: Math.round(Math.hypot(w.x - cam.position.x, w.y - cam.position.y, w.z - cam.position.z)), pos: [Math.round(w.x), Math.round(w.y), Math.round(w.z)] });
    }
  } catch (e) { ems.push({ error: String(e) }); }
  const emNames = {}; for (const e of ems) { const k = (e.name || '?') + (e.anchored ? ' [anchored]' : ' [local]'); const b = emNames[k] || (emNames[k] = { n: 0, drawing: 0, drawnInstances: 0, inFrustum: 0, inFlood: 0 }); b.n++; if (e.drawRootVisible) b.drawing++; b.drawnInstances += e.drawn || 0; if (e.inFrustum) b.inFrustum++; if (e.inFlood) b.inFlood++; }
  const info = sm.renderer.info;
  const lights = ac.datLightBudget ? ac.datLightBudget.census() : null;
  return {
    cellVisibility: cv ? { camCell: cv.camCell, pvs: cv.pvs.length, flood: cv.flood ? cv.flood.length : null, graphCells: cv.graphCells } : null,
    dungeon: { drawnCells: ac.dungeonRenderer.drawnCellCount, streamedCells: ac.dungeonRenderer.streamCellCount },
    objects: { total: objs.length, drawn: drawn.length, culledByCell: objs.filter((o) => o.culledByCell).length, animated: objs.filter((o) => o.animated).length, meshesAll: sum(objs, 'meshes'),
      drawnAgg: agg(drawn), drawnInFrustum: agg(sel((o) => o.inFrustum)), drawnInFrustumInFlood: agg(sel((o) => o.inFrustum && o.inFlood)), hiddenBehind: agg(hid), drawnOutsideFrustum: agg(sel((o) => !o.inFrustum)),
      notInPvsButDrawn: agg(sel((o) => !o.inPvs)) },
    hiddenBehindList: hid.map((o) => ({ guid: o.guid.toString(16), wcid: o.wcid, cell: o.cell.toString(16), d: Math.round(o.dist * 10) / 10, meshes: o.meshes, animated: o.animated })),
    emitters: { total: ems.length, drawing: ems.filter((e) => e.drawRootVisible).length, drawnInstances: ems.reduce((n, e) => n + (e.drawn || 0), 0), inFrustum: ems.filter((e) => e.inFrustum).length, hiddenBehind: ems.filter((e) => e.inFrustum && !e.inFlood).length, drawingNotInFlood: ems.filter((e) => e.drawRootVisible && !e.inFlood).length, byName: emNames, sample: ems.slice(0, 6) },
    fx: ac.physicsScriptPlayer && ac.physicsScriptPlayer.fxState ? ac.physicsScriptPlayer.fxState() : null,
    renderer: { calls: info.render.calls, triangles: info.render.triangles, programs: info.programs ? info.programs.length : null },
    lights,
    gfx: (() => { try { return ac.gfx && ac.gfx.info ? ac.gfx.info() : null; } catch (e) { return String(e); } })(),
  };
})()`;

/** Page task: a per-frame draw census over \`frames\` frames, by what the draw belongs to (server object reached / unreached by the flood, particles, cells, other). A string, not a function. */
export const DRAWS_JS = (frames: number): string => `(async () => {
  const ac = window.__ac, sm = ac.sceneManager, r = sm.renderer, som = ac.serverObjectManager;
  const cv = ac.cellVisibility ? ac.cellVisibility() : null; const flood = new Set(cv && cv.flood ? cv.flood : []);
  const low = (c) => (c >>> 0) & 0xffff;
  const roots = new Map(); for (const o of som.getAllObjects().values()) if (o && o.mesh) roots.set(o.mesh, o);
  const memo = new WeakMap(); const censusCat = (o) => { let n = o; while (n && !n.name) n = n.parent; return ((n && n.name) || '?').replace(/[0-9a-fx]{6,}/g, '#').replace(/part_\\d+/, 'part'); };
  const classify = (obj) => {
    for (let n = obj; n; n = n.parent) {
      const so = roots.get(n); if (so) { const c = low((so.physics && so.physics.inCell ? so.physics.cell : so.objCellId) || 0); return so.guid === som.localPlayerGuid ? 'player' : flood.has(c) ? 'object.reached' : 'object.unreached'; }
      const nm = n.name || '';
      if (nm.startsWith('particles_') || nm.startsWith('particle_gfx')) return 'particles';
      if (nm.startsWith('envcell_')) return 'cell';
    }
    return 'other:' + censusCat(obj);
  };
  const by = {}; let main = 0, shadow = 0, f = 0;
  const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect;
  r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    if (scene === null) shadow++;
    else { let c = memo.get(object); if (c === undefined) { c = classify(object); memo.set(object, c); } by[c] = (by[c] || 0) + 1; main++; }
    return orig.call(this, camera, scene, geometry, material, object, group);
  };
  const next = () => new Promise((res) => requestAnimationFrame(() => res()));
  try { await next(); for (const k in by) delete by[k]; main = 0; shadow = 0; for (let i = 0; i < ${frames}; i++) { await next(); f++; } }
  finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
  const out = {}; for (const [k, v] of Object.entries(by)) out[k] = Math.round((v / f) * 10) / 10;
  return { frames: f, mainPerFrame: Math.round((main / f) * 10) / 10, shadowPerFrame: Math.round((shadow / f) * 10) / 10, by: Object.fromEntries(Object.entries(out).sort((a, b) => b[1] - a[1])) };
})()`;

/** Mean of a cost key over the recorded frames, ms (null when no frame carries it). */
function mean(frames: RecordedFrame[], key: string): number | null {
  const v = frames.map((f) => (key === 'work' ? FRAME_PHASES.reduce((n, p) => n + (f.cost[p] ?? 0), 0) : f.cost[key])).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
}
function median(frames: RecordedFrame[], key: string): number | null {
  const v = frames.map((f) => f.cost[key]).filter((x): x is number => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  return v.length ? v[Math.floor(v.length / 2)] : null;
}
const r = (n: number | null, d = 2): string => (n === null ? '-' : n.toFixed(d));

async function run(name: string, headings: number[], settleMs: number, recMs: number, jsonOut: string | undefined): Promise<number> {
  const s = loadScenario(name);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await perfLoginUrl('probe-indoor-hidden-objects');
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'probe-indoor-hidden-objects', needsStaff: true, viewport: { width: 1280, height: 800 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const out: unknown[] = [];
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const went = await gotoScenarioTask(pp, s, { spawn: false });
    if (!went.arrived || !went.report) { console.error(`[probe-indoor] ${s.name}: ${gotoFailureText(went)}`); return 3; }
    await page.evaluate(installFrameRecorderTask());
    for (const h of headings) {
      await page.evaluate(`window.acDebug.setPlayerYaw(${JSON.stringify(yawForCompass(h))})`);
      await page.waitForTimeout(settleMs);
      await page.evaluate(resetFrameRecorderTask());
      await page.waitForTimeout(recMs);
      const rec = await page.evaluate(readFrameRecorderTask()) as { frames: RecordedFrame[] } | null;
      const census = await page.evaluate(CENSUS_JS) as Record<string, any>;
      census.draws = await page.evaluate(DRAWS_JS(30));
      const fr = rec?.frames ?? [];
      const row = {
        heading: h, frames: fr.length,
        ms: { work: mean(fr, 'work'), anim: mean(fr, 'anim'), fx: mean(fr, 'fx'), stream: mean(fr, 'stream'), lod: mean(fr, 'lod'), render: mean(fr, 'render'), matrix: mean(fr, 'render.matrix'), submit: mean(fr, 'render.submit'), hud: mean(fr, 'hud'), radar: mean(fr, 'radar'), gpu: mean(fr, 'gpuMs'), gpuMedian: median(fr, 'gpuMs'), interval: median(fr, 'frameIntervalMs') },
        drawCalls: mean(fr.map((f) => ({ ...f, cost: { ...f.cost, drawCalls: (f.context.drawCalls ?? NaN) as number } })), 'drawCalls'),
        triangles: mean(fr.map((f) => ({ ...f, cost: { ...f.cost, t: (f.context.triangles ?? NaN) as number } })), 't'),
        census,
      };
      out.push(row);
      const c = census;
      console.log(`h=${String(h).padStart(3)} frames=${fr.length} draws=${r(row.drawCalls, 0)} tris=${r(row.triangles, 0)} | phases ms: anim ${r(row.ms.anim)} fx ${r(row.ms.fx)} lod ${r(row.ms.lod)} render ${r(row.ms.render)} (matrix ${r(row.ms.matrix)} submit ${r(row.ms.submit)}) gpu ${r(row.ms.gpu)} interval ${r(row.ms.interval)}`);
      console.log(`      cells: camCell ${c.cellVisibility ? (c.cellVisibility.camCell >>> 0).toString(16) : '-'} pvs ${c.cellVisibility?.pvs} flood ${c.cellVisibility?.flood} drawnCells ${c.dungeon.drawnCells}/${c.dungeon.streamedCells} | objects ${c.objects.total} drawn ${c.objects.drawn} animated ${c.objects.animated} | drawn in frustum ${c.objects.drawnInFrustum.objects} (${c.objects.drawnInFrustum.meshes} meshes), of which flood-reached ${c.objects.drawnInFrustumInFlood.objects}, HIDDEN-BEHIND ${c.objects.hiddenBehind.objects} (${c.objects.hiddenBehind.meshes} meshes, ${c.objects.hiddenBehind.animated} animated) | emitters ${c.emitters.total} (drawing ${c.emitters.drawing}, instances ${c.emitters.drawnInstances}, drawing-not-in-flood ${c.emitters.drawingNotInFlood})`);
      console.log(`      draws/frame main ${c.draws.mainPerFrame} shadow ${c.draws.shadowPerFrame}: ${JSON.stringify(c.draws.by)}`);
    }
    if (jsonOut) { writeFileSync(jsonOut, JSON.stringify({ scenario: s.name, rows: out }, null, 1)); console.log(`wrote ${jsonOut}`); }
    await page.evaluate(uninstallFrameRecorderTask());
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const attended = argv.includes('--attended');
  if (!attended) { const bad = idleOverrideProblem(); if (bad) { console.error(`probe-indoor-hidden-objects: ${bad}`); return 2; } }
  const name = arg('--scenario');
  if (!name) { console.error('usage: probe-indoor-hidden-objects --scenario <name> [--headings 0,90,...] [--settle-ms N] [--rec-ms N] [--attended] [--json file]'); return 2; }
  const headings = (arg('--headings') ?? '0,45,90,135,180,225,270,315').split(',').map(Number);
  if (headings.some((h) => !Number.isFinite(h) || h < 0 || h >= 360)) { console.error('--headings: compass degrees in [0, 360)'); return 2; }
  loadScenario(name); // a bad name fails before the preflight and the lock
  try { return await runLive(() => run(name, headings, Number(arg('--settle-ms') ?? 1500), Number(arg('--rec-ms') ?? 3000), arg('--json')), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`probe-indoor-hidden-objects: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /probe-indoor-hidden-objects\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

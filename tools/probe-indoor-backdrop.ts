/**
 * probe-indoor-backdrop - what a SURFACE-building interior frame draws of the outdoors, with the backdrop clip on and off (perf/indoor-waste, the tent case).
 *
 *   npx tsx tools/probe-indoor-backdrop.ts --scenario tent-a1a4 [--headings 24,39,...] [--clip on,off] [--skips off,back,empty,both] [--settle-ms 1200] [--rec-ms 2500] [--attended] [--json <file>]
 *
 * One login (perf account, under runLive), the scenario's own goto, then for each heading and each clip state (acDebug.setBackdropClip(true|false)): turn the camera,
 * settle, record frames with the perf frame recorder (phase times, draw calls, triangles) and count the draws of 30 frames per scene-census category
 * (tools/lib/scene-census.ts DRAW_CENSUS_SRC: every renderBufferDirect call of the indoor view's passes, the landscape backdrop pass included).
 * It also reads the clip's own stats (openings found, backdrop meshes evaluated / hidden / kept unbounded). The clip is put back to the page default at the end.
 * This is the tent-case twin of tools/probe-indoor-hidden-objects.ts; it prices nothing by itself, it shows what the frame submits.
 *
 * Exit codes: 0 done, 2 usage / preflight error, 3 the scenario did not arrive, 10 preflight skipped.
 */
import { writeFileSync } from 'node:fs';
import { loadScenario, gotoFailureText, gotoScenarioTask, needsLocalOnly, yawForCompass } from './lib/perf-scenario.ts';
import { assertLocalCrowdTarget, CrowdTargetError } from './lib/crowd-spawn.ts';
import { idleOverrideProblem, runLive } from './lib/perf-preflight.ts';
import { perfLoginUrl } from './lib/perf-login-url.ts';
import { resetLiveOpts } from './perf-world-reset.ts';
import { DRAW_CENSUS_SRC } from './lib/scene-census.ts';
import { installFrameRecorderTask, readFrameRecorderTask, resetFrameRecorderTask, uninstallFrameRecorderTask, type RecordedFrame } from './lib/perf-frame-recorder.ts';

const argv = process.argv.slice(2);
const arg = (k: string): string | undefined => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : undefined; };
const WORK_PHASES = ['anim', 'fx', 'stream', 'lod', 'render', 'hud', 'radar'];

const mean = (fr: RecordedFrame[], f: (x: RecordedFrame) => number | undefined): number | null => {
  const v = fr.map(f).filter((n): n is number => typeof n === 'number' && Number.isFinite(n));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
};
const r = (n: number | null, d = 2): string => (n === null ? '-' : n.toFixed(d));

/** Page task: the draw census over 30 frames, and where the camera stands (cell, indoors?). A string: tsx's __name helper does not exist in the page. */
const CENSUS_JS = `(async () => {
  const ac = window.__ac, sm = ac.sceneManager, r = sm.renderer;
  const next = () => new Promise((res) => requestAnimationFrame(() => res()));
  const dc = await (${DRAW_CENSUS_SRC})(r, 30, next);
  // Estimated triangles per census category over 30 frames (index or position count, the draw range or material group, times the instance count): an estimate, not renderer.info.
  const cat = (o) => { let n = o; while (n && !n.name) n = n.parent; return ((n && n.name) || '?').replace(/[0-9a-fx]{6,}/g, '#').replace(/part_\\d+/, 'part'); };
  const tris = {}; let total = 0; const memo = new WeakMap(); let shDraws = 0, shTris = 0;
  const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect;
  r.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    let c = memo.get(object); if (c === undefined) { c = cat(object); memo.set(object, c); }
    const full = geometry.index ? geometry.index.count : (geometry.attributes.position ? geometry.attributes.position.count : 0);
    let n = group ? group.count : full; const dr = geometry.drawRange; if (dr && Number.isFinite(dr.count)) n = Math.min(n, dr.count);
    const t = (n / 3) * (object.isInstancedMesh ? object.count : 1);
    if (material && (material.isMeshDepthMaterial || material.isMeshDistanceMaterial)) { shDraws++; shTris += t; } else { tris[c] = (tris[c] || 0) + t; total += t; }
    return orig.call(this, camera, scene, geometry, material, object, group);
  };
  try { for (let i = 0; i < 30; i++) await next(); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
  const per = Object.fromEntries(Object.entries(tris).map(([k, v]) => [k, Math.round(v / 30)]).sort((a, b) => b[1] - a[1]).slice(0, 14));
  const clip = window.acDebug.setBackdropClip();
  return { draws: dc, shadowDrawsPerFrame: Math.round(shDraws / 30), shadowTrisPerFrame: Math.round(shTris / 30), trisPerFrame: Math.round(total / 30), trisByCategory: per, clip: { on: clip.on, frames: clip.frames, framesBounded: clip.framesBounded, openings: clip.openings, evaluated: clip.evaluated, culled: clip.culled, unbounded: clip.unbounded, pvsKept: clip.pvsKept, seen: clip.seen }, indoorView: !!sm.indoorView };
})()`;

/** Page task: one frame of the backdrop clip's own trace (IndoorView backdropTrace): what the openings are and how much of the screen they cover. */
const TRACE_JS = `(async () => {
  const d = window.acDebug; d.backdropClipTrace(true, true);
  await new Promise((res) => setTimeout(res, 400));
  const t = d.backdropClipTrace(false, false).frames; const f = t[t.length - 1];
  if (!f) return null;
  const area = (r) => Math.max(0, r.x1 - r.x0) * Math.max(0, r.y1 - r.y0) / 4;
  const rnd = (r) => [r.x0, r.y0, r.x1, r.y1].map((v) => Math.round(v * 1000) / 1000);
  return { bounded: f.bounded, why: f.why, viewerCell: f.viewerCell, flooded: f.flooded.length,
    openings: f.openings.map((o) => ({ source: o.source, cell: o.cell, other: o.other, rect: rnd(o.rect), area: Math.round(area(o.rect) * 1000) / 1000 })),
    merged: f.merged.map((r) => ({ rect: rnd(r), area: Math.round(area(r) * 1000) / 1000 })), tagged: f.tagged.length,
    portals: f.portals.map((p) => ({ cell: p.cell, other: p.other, d: p.d === null ? null : Math.round(p.d * 100) / 100, open: p.open, floodedOther: p.floodedOther, drawnOther: p.drawnOther, result: p.result })),
    floodedCells: f.flooded.map((c) => ({ cell: c.cell, rect: rnd(c.rect), drawn: c.drawn })) };
})()`;

async function run(name: string, headings: number[], clips: boolean[], skips: string[], settleMs: number, recMs: number, jsonOut: string | undefined): Promise<number> {
  const s = loadScenario(name);
  const { closeOwnPageWithBrowser, enterWorld, sessionArgs } = await import('./lib/game-session.ts');
  const url = await perfLoginUrl('probe-indoor-backdrop');
  if (needsLocalOnly(s)) assertLocalCrowdTarget(url);
  const { browser, page } = await enterWorld({ url, role: 'perf', cb: 'probe-indoor-backdrop', needsStaff: true, viewport: { width: 1280, height: 800 }, ...sessionArgs() });
  closeOwnPageWithBrowser(browser, page);
  const out: unknown[] = [];
  try {
    const pp = { evaluate: (js: string) => page.evaluate(js), waitForTimeout: (ms: number) => page.waitForTimeout(ms) };
    const went = await gotoScenarioTask(pp, s, { spawn: false });
    if (!went.arrived || !went.report) { console.error(`[probe-backdrop] ${s.name}: ${gotoFailureText(went)}`); return 3; }
    await page.evaluate(installFrameRecorderTask());
    for (const h of headings) {
      await page.evaluate(`window.acDebug.setPlayerYaw(${JSON.stringify(yawForCompass(h))})`);
      for (const sk of skips) for (const on of clips) {
        await page.evaluate(`window.acDebug.setBackdropClip(${on})`);
        await page.evaluate(`window.acDebug.setBackdropSkips?.({ skipEmpty: ${sk === 'empty' || sk === 'both'}, backPortals: ${sk === 'back' || sk === 'both'} })`); // absent on a build without the skips (perf/indoor-backdrop-skip)
        await page.waitForTimeout(settleMs);
        await page.evaluate(resetFrameRecorderTask());
        await page.waitForTimeout(recMs);
        const rec = await page.evaluate(readFrameRecorderTask()) as { frames: RecordedFrame[] } | null;
        const census = await page.evaluate(CENSUS_JS) as { draws: { drawsPerFrame: number; byCategory: Record<string, number> }; trisPerFrame: number; trisByCategory: Record<string, number>; clip: Record<string, number | boolean>; indoorView: boolean };
        const fr = rec?.frames ?? [];
        const ph = (k: string) => mean(fr, (f) => (f.cost as Record<string, number | undefined>)[k]);
        const ms = Object.fromEntries(['anim', 'fx', 'stream', 'lod', 'render', 'render.matrix', 'render.submit', 'gpuMs', 'interval'].map((k) => [k, ph(k)]));
        const work = WORK_PHASES.reduce((n, k) => n + (ph(k) ?? 0), 0);
        const row = {
          heading: h, clip: on, skips: sk, frames: fr.length, ms: { ...ms, work },
          drawCalls: mean(fr, (f) => f.context.drawCalls as number | undefined), triangles: mean(fr, (f) => f.context.triangles as number | undefined), census,
        };
        const trace = on ? await page.evaluate(TRACE_JS) as unknown : null;
        (row as Record<string, unknown>).trace = trace;
        out.push(row);
        const top = Object.entries(census.draws.byCategory).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(' ');
        console.log(`h=${String(h).padStart(3)} clip=${on ? 'on ' : 'off'} skips=${sk} frames=${fr.length} draws=${r(row.drawCalls, 0)} (census ${census.draws.drawsPerFrame}) tris=${r(row.triangles, 0)} | ms work ${r(work)} render ${r(ms.render)} (matrix ${r(ms['render.matrix'])} submit ${r(ms['render.submit'])}) gpu ${r(ms.gpuMs)} interval ${r(ms.interval)} | indoorView ${census.indoorView} clip openings ${census.clip.openings} eval ${census.clip.evaluated} culled ${census.clip.culled} unbounded ${census.clip.unbounded}`);
        console.log(`      ${top}`);
        console.log(`      est colour-pass tris/frame ${census.trisPerFrame} (depth-material draws ${(census as unknown as { shadowDrawsPerFrame: number }).shadowDrawsPerFrame}, tris ${(census as unknown as { shadowTrisPerFrame: number }).shadowTrisPerFrame}): ${Object.entries(census.trisByCategory).slice(0, 8).map(([k, v]) => `${k}:${v}`).join(' ')}`);
        if (trace) console.log(`      trace: ${JSON.stringify(trace)}`);
      }
    }
    await page.evaluate(`window.acDebug.setBackdropClip(null)`);
    await page.evaluate(`window.acDebug.setBackdropSkips?.({ skipEmpty: null, backPortals: null })`);
    if (jsonOut) { writeFileSync(jsonOut, JSON.stringify({ scenario: s.name, rows: out }, null, 1)); console.log(`wrote ${jsonOut}`); }
    await page.evaluate(uninstallFrameRecorderTask());
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

async function main(): Promise<number> {
  const skips = (arg('--skips') ?? 'off').split(',');
  const attended = argv.includes('--attended');
  if (!attended) { const bad = idleOverrideProblem(); if (bad) { console.error(`probe-indoor-backdrop: ${bad}`); return 2; } }
  const name = arg('--scenario');
  if (!name) { console.error('usage: probe-indoor-backdrop --scenario <name> [--headings 24,39,...] [--clip on,off] [--settle-ms N] [--rec-ms N] [--attended] [--json file]'); return 2; }
  const headings = (arg('--headings') ?? '0,45,90,135,180,225,270,315').split(',').map(Number);
  if (headings.some((h) => !Number.isFinite(h) || h < 0 || h >= 360)) { console.error('--headings: compass degrees in [0, 360)'); return 2; }
  const clips = (arg('--clip') ?? 'on,off').split(',').map((x) => x === 'on');
  loadScenario(name);
  try { return await runLive(() => run(name, headings, clips, skips, Number(arg('--settle-ms') ?? 1200), Number(arg('--rec-ms') ?? 2500), arg('--json')), { ...resetLiveOpts(), ...(attended ? { idleMinSecs: 0 } : {}) }); }
  catch (e) { if (e instanceof CrowdTargetError) { console.error(`probe-indoor-backdrop: refused: ${e.message}`); return 2; } throw e; }
}

if (process.argv[1] && /probe-indoor-backdrop\.ts$/.test(process.argv[1])) main().then((c) => process.exit(c), (e) => { console.error(e); process.exit(2); });

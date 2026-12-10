/**
 * probe-far-interior-shots - pictures of the far-interior rule (dreamweave/world/farBuildingInterior.ts, retail gap 7).
 *
 * At a scenario's pose it renders A (`acDebug.setFarInterior(false)`: every open doorway shows its rooms, whatever the distance) and B (`setFarInterior(true)`: a building whose
 * current degrade level has no doorway polygon shows its solid exterior only) the same way probe-doorway-rule1-shots does (clocks frozen, Math.random reseeded, warm renders, the
 * frame read back from the default framebuffer), and writes into OUT (default ~/perf-lab/probes/far-interior-shots/):
 *   1-A-full.png, 2-B-full.png: the whole frame.   3-diffmap.png: A darkened, every differing pixel magenta, a cyan box around each region.
 *   4-region-N-crop.png: a window around the region at ZOOM x (default 6), nearest neighbour, A | B | |A-B| x 4 side by side.
 *   5-region-N-context.png: a wider window at 2x, the same panels.
 *   far-interior-shots.json: the regions (screen px, top-left origin), the doorways of both frames with their camera distance and cells drawn, the rule's stats and the page's degrade prefs.
 * Regions are the diff pixels merged when closer than MERGE_PX (default 40); the biggest TOP (default 4) are written. Env: SCENARIO, OUT, MERGE_PX, ZOOM, TOP.
 * Open the page with `--param debug=1` on a production build (the wrapper's VITE_ACJS_URL_OVERRIDES build does).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario } from './lib/perf-scenario.ts';
import { diffPixels, regionsOf, topDown, triptych, type Frame } from './probe-doorway-rule1-shots.ts';
import { PNG } from 'pngjs';

const SCENARIO = process.env.SCENARIO ?? 'holtburg-town-view';
const OUT = process.env.OUT ?? join(homedir(), 'perf-lab', 'probes', 'far-interior-shots');
const MERGE_PX = Number(process.env.MERGE_PX ?? 40);
const ZOOM = Number(process.env.ZOOM ?? 6);
const TOP = Number(process.env.TOP ?? 4);

/** The page-side capture (a string: it runs in the game page). Answers both frames as base64 RGBA (GL row order) and what the rule did. */
export function shotsTask(): string {
  return `(() => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), d = window.acDebug;
  if (typeof d.setFarInterior !== 'function') throw new Error('acDebug.setFarInterior is missing: the page predates the rule');
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  const was = d.setFarInterior().override;
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < 3; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const cam = sm.camera;
  const doorways = () => { cam.updateMatrixWorld(); return d.doorways().map((g) => ({ ...g, camM: Math.round(Math.hypot(g.x - cam.position.x, g.y - cam.position.z, g.z - cam.position.y) * 10) / 10 })); };
  try {
    d.setFarInterior(false); grab(); d.setFarInterior(true); grab(); // warm both sides
    d.setFarInterior(false); const A = grab(); const dwA = doorways(); const sa = d.setFarInterior();
    d.setFarInterior(true); const B = grab(); const dwB = doorways(); const sb = d.setFarInterior();
    const prefs = window.__ac.degradeLod ? { ...window.__ac.degradeLod.prefs, bias: window.__ac.degradeLod.bias } : null;
    cam.updateMatrixWorld();
    return { w, h, camPos: [cam.position.x, cam.position.y, cam.position.z], a: b64(A), b: b64(B), dwA, dwB, statsA: sa, statsB: sb, prefs, glVersion: gl.getParameter(gl.VERSION) };
  } finally {
    if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom;
    d.setFarInterior(was === undefined ? null : was);
  }
})()`;
}

const save = (png: PNG, file: string): void => { mkdirSync(OUT, { recursive: true }); writeFileSync(join(OUT, file), PNG.sync.write(png)); };

if (import.meta.url === `file://${process.argv[1]}`) {
  const sc = loadScenario(SCENARIO);
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(sc) });
  let code = 0;
  try {
    const g = await gotoScenarioTask(page, sc);
    if (!g.arrived || !g.report?.held) { console.log(`[far-interior-shots] ${SCENARIO}: not pinned`); process.exit(1); }
    await page.waitForTimeout(3000);
    const r = await page.evaluate(shotsTask()) as { w: number; h: number; camPos: number[]; a: string; b: string; dwA: unknown[]; dwB: unknown[]; statsA: Record<string, unknown>; statsB: Record<string, unknown>; prefs: unknown; glVersion: string };
    const A: Frame = { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.a, 'base64')) }, B: Frame = { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.b, 'base64')) };
    const diff = diffPixels(A, B), regions = regionsOf(diff, MERGE_PX);
    const At = topDown(A), Bt = topDown(B);
    save(At, '1-A-full.png'); save(Bt, '2-B-full.png');
    const dm = topDown(A);
    for (let i = 0; i < dm.data.length; i += 4) { dm.data[i] = Math.round(dm.data[i] * 0.3); dm.data[i + 1] = Math.round(dm.data[i + 1] * 0.3); dm.data[i + 2] = Math.round(dm.data[i + 2] * 0.3); }
    for (const p of diff) { const o = ((A.h - 1 - p.y) * A.w + p.x) * 4; dm.data[o] = 255; dm.data[o + 1] = 0; dm.data[o + 2] = 255; }
    save(dm, '3-diffmap.png');
    const info = regions.slice(0, TOP).map((reg, i) => {
      const n = i + 1, cx = (reg.x0 + reg.x1) / 2, cyTop = A.h - 1 - (reg.y0 + reg.y1) / 2;
      const crop = triptych(At, Bt, cx, cyTop, Math.max(48, Math.min(160, reg.x1 - reg.x0 + 48)), Math.max(32, Math.min(100, reg.y1 - reg.y0 + 32)), ZOOM, 4);
      save(crop.png, `4-region-${n}-crop.png`);
      const wide = triptych(At, Bt, cx, cyTop, 240, 140, 2, 4);
      save(wide.png, `5-region-${n}-context.png`);
      return { region: n, pixelCount: reg.pixels.length, maxDelta: reg.maxDelta, boxTopLeftPx: { x0: reg.x0, y0: A.h - 1 - reg.y1, x1: reg.x1, y1: A.h - 1 - reg.y0 }, cropWindowTopLeftPx: crop.win, contextWindowTopLeftPx: wide.win };
    });
    writeFileSync(join(OUT, 'far-interior-shots.json'), JSON.stringify({ scenario: SCENARIO, width: A.w, height: A.h, diffPixels: diff.length, regionCount: regions.length, regions: info, cameraPos: r.camPos, prefs: r.prefs, statsRuleOff: r.statsA, statsRuleOn: r.statsB, doorwaysRuleOff: r.dwA, doorwaysRuleOn: r.dwB, glVersion: r.glVersion, zoom: ZOOM, at: new Date().toISOString() }, null, 1));
    console.log(`[far-interior-shots] ${SCENARIO}: ${diff.length} diff pixels in ${regions.length} regions; rule stats ${JSON.stringify(r.statsB)}; wrote ${OUT}`);
    if (diff.length === 0) code = 3;
  } finally { await browser.close(); }
  process.exit(code);
}

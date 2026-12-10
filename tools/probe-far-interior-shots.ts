/**
 * probe-far-interior-shots - pictures of the far-interior rule (dreamweave/world/farBuildingInterior.ts, retail gap 7).
 *
 * Variants of the same pose, each rendered the way probe-doorway-rule1-shots does it (clocks frozen, Math.random reseeded, warm renders, the frame read back from the
 * default framebuffer) after real frames have run with the variant's switches set (the doorway gates and the building pool's level pick update in the frame loop, not in render):
 *   A "gate-off":      acDebug.setFarInterior(false): every open doorway shows its rooms, whatever the distance (the behaviour before the rule).
 *   B "new":           setFarInterior(true), setBuildingPartDistance(true): the shipped rule. Gate and exterior shell pick ONE level, from the part's sort-centre distance.
 *   C "old-exterior":  setFarInterior(true), setBuildingPartDistance(false): the rule's gate with the building shell picked by the land-cell / object-origin distance the pool used
 *                      before (retail gap 7's first cut). Between the two rules' switch distances the gate has closed while the shell still has its doorway opening.
 *
 * MODE=ab (default): the scenario's own pose; A vs B only.   Writes into OUT (default ~/perf-lab/probes/far-interior-shots/):
 *   1-A-full.png, 2-B-full.png, 3-diffmap.png, 4-region-N-crop.png, 5-region-N-context.png, far-interior-shots.json (regions merged within MERGE_PX, default 40; the biggest TOP, default 4).
 * MODE=switch: one scenario pose per standoff along a line from a doorway (SWITCH_POSES below, or env POSES = a JSON list of {label, cell, x, y, z, compass, pitch, door:[x,y,z]}),
 *   each rendered A, B and C. Writes <label>-A-gate-off.png, <label>-B-new.png, <label>-C-old-exterior.png (full frames), <label>-door-crop.png (A | B | C around the doorway, ZOOM x,
 *   default 4) and switch-shots.json (camera position, the doorway's camera distance and screen position, the gates' drawn cells and the pool's per-level counts per variant, pixel diffs).
 * Env: SCENARIO, OUT, MODE, MERGE_PX, ZOOM, TOP, POSES, PITCHES (MODE=switch: degrees up per pose, default 34,42). Open the page with `--param debug=1` on a production build (the wrapper's VITE_ACJS_URL_OVERRIDES build does).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario, telelocFor, type PerfScenario } from './lib/perf-scenario.ts';
import { diffPixels, regionsOf, topDown, triptych, type Frame } from './probe-doorway-rule1-shots.ts';
import { PNG } from 'pngjs';

const SCENARIO = process.env.SCENARIO ?? 'holtburg-town-view';
const OUT = process.env.OUT ?? join(homedir(), 'perf-lab', 'probes', 'far-interior-shots');
const MODE = process.env.MODE ?? 'ab';
const MERGE_PX = Number(process.env.MERGE_PX ?? 40);
const ZOOM = Number(process.env.ZOOM ?? (MODE === 'switch' ? 4 : 6));
const TOP = Number(process.env.TOP ?? 4);

export interface Variant { name: string; farInterior: boolean; partDistance: boolean }
export const VARIANTS_AB: Variant[] = [
  { name: 'A', farInterior: false, partDistance: true },
  { name: 'B', farInterior: true, partDistance: true },
];
export const VARIANTS_SWITCH: Variant[] = [
  { name: 'A-gate-off', farInterior: false, partDistance: true },
  { name: 'B-new', farInterior: true, partDistance: true },
  { name: 'C-old-exterior', farInterior: true, partDistance: false },
];

/** A scenario pose for MODE=switch: a landblock-local spot (cell id as for @teleloc), the compass heading and pitch that face the doorway, and the doorway's AC world position. */
export interface SwitchPose { label: string; cell: number; x: number; y: number; z: number; compass: number; pitch: number; door: [number, number, number] }
/**
 * Holtburg building 0x0100081c (landblock 0xA9B4), its doorway at AC world (32576.3, 34718.2, 73.5), seen up the hill from the north-west, 30 degrees off the doorway's normal: at the
 * Classic row's Degrade Distance 25 and bias 1 its level 0 ends 73 m out. Along this line the pool's old land-cell rule switches the shell 9.5 m after the part-distance rule does
 * (60.3 m new, 69.8 m old, measured in a dat probe over the terrain heights); the poses stand 3 m inside both, mid-band and 3 m outside both.
 */
export const SWITCH_POSES: SwitchPose[] = [
  { label: '1-inside-both', cell: 0xa9b50021, x: 113.42, y: 21.62, z: 37.39, compass: 165, pitch: 26, door: [32576.3, 34718.2, 73.5] },
  { label: '2-between-the-switches', cell: 0xa9b50022, x: 111.42, y: 29.09, z: 34.3, compass: 165, pitch: 26, door: [32576.3, 34718.2, 73.5] },
  { label: '3-outside-both', cell: 0xa9b50022, x: 109.41, y: 36.56, z: 31.81, compass: 165, pitch: 25, door: [32576.3, 34718.2, 73.5] },
];

/** The page-side capture (a string: it runs in the game page). Answers every variant's frame as base64 RGBA (GL row order) and what the rule did. */
export function shotsTask(variants: Variant[], door: [number, number, number] | null): string {
  return `(async () => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), d = window.acDebug;
  if (typeof d.setFarInterior !== 'function') throw new Error('acDebug.setFarInterior is missing: the page predates the rule');
  if (typeof d.setBuildingPartDistance !== 'function') throw new Error('acDebug.setBuildingPartDistance is missing: the page predates the exterior switch');
  const variants = ${JSON.stringify(variants)}, door = ${JSON.stringify(door)};
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  const freeze = () => { const t0 = realNow(), d0 = realDate(); Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded; };
  const thaw = () => { if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom; };
  const was = d.setFarInterior().override, wasPart = d.setBuildingPartDistance().on;
  const frames = (n) => new Promise((res) => { const step = (k) => (k <= 0 ? res() : requestAnimationFrame(() => step(k - 1))); step(n); });
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < 3; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const cam = sm.camera;
  const proj = (x, y, z) => { const e = cam.matrixWorldInverse.elements, p = cam.projectionMatrix.elements; const vx = e[0] * x + e[4] * y + e[8] * z + e[12], vy = e[1] * x + e[5] * y + e[9] * z + e[13], vz = e[2] * x + e[6] * y + e[10] * z + e[14], vw = e[3] * x + e[7] * y + e[11] * z + e[15]; const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw, cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw, cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw; return cw > 0 ? [cx / cw, cy / cw] : null; };
  const doorways = () => { cam.updateMatrixWorld(); return d.doorways().map((g) => ({ ...g, camM: Math.round(Math.hypot(g.x - cam.position.x, g.y - cam.position.z, g.z - cam.position.y) * 10) / 10 })); };
  const apply = async (v) => { d.setFarInterior(v.farInterior); d.setBuildingPartDistance(v.partDistance); await frames(4); };
  try {
    for (const v of variants) { await apply(v); freeze(); try { grab(); } finally { thaw(); } } // warm every side (shaders, the pool re-pick)
    const out = [];
    for (const v of variants) {
      await apply(v); freeze();
      let px; try { px = grab(); } finally { thaw(); }
      const dw = doorways();
      cam.updateMatrixWorld();
      const stats = d.setFarInterior(), part = d.setBuildingPartDistance();
      let doorInfo = null;
      if (door) {
        const near = dw.map((g) => ({ g, m: Math.hypot(g.x - door[0], g.y - door[1], g.z - door[2]) })).sort((a, b) => a.m - b.m).slice(0, 4);
        const p = proj(door[0], door[2], door[1]);
        doorInfo = { camToDoorM: Math.round(Math.hypot(door[0] - cam.position.x, door[2] - cam.position.y, door[1] - cam.position.z) * 10) / 10, ndc: p, px: p ? [Math.round((p[0] * 0.5 + 0.5) * w), Math.round((0.5 - p[1] * 0.5) * h)] : null,
          nearGates: near.map((q) => ({ offDoorM: Math.round(q.m * 10) / 10, camM: q.g.camM, cellsDrawn: q.g.drawn, cells: q.g.cells.length, clipped: q.g.clipped })) };
      }
      out.push({ name: v.name, farInterior: v.farInterior, partDistance: v.partDistance, pixels: b64(px), stats, buildingLevels: part.levels, doorInfo, doorways: door ? undefined : dw });
    }
    const prefs = window.__ac.degradeLod ? { ...window.__ac.degradeLod.prefs, bias: window.__ac.degradeLod.bias } : null;
    return { w, h, camPos: [cam.position.x, cam.position.y, cam.position.z], variants: out, prefs, glVersion: gl.getParameter(gl.VERSION) };
  } finally {
    thaw();
    d.setFarInterior(was === undefined ? null : was); d.setBuildingPartDistance(wasPart);
  }
})()`;
}

interface PageVariant { name: string; farInterior: boolean; partDistance: boolean; pixels: string; stats: Record<string, unknown>; buildingLevels: unknown; doorInfo: ({ px: [number, number] | null } & Record<string, unknown>) | null; doorways?: unknown }
interface PageResult { w: number; h: number; camPos: number[]; variants: PageVariant[]; prefs: unknown; glVersion: string }

const save = (png: PNG, file: string): void => { mkdirSync(OUT, { recursive: true }); writeFileSync(join(OUT, file), PNG.sync.write(png)); };
const frameOf = (r: PageResult, v: PageVariant): Frame => ({ w: r.w, h: r.h, px: new Uint8Array(Buffer.from(v.pixels, 'base64')) });

/** Equal windows of the top-down frames around (cx, cy), nearest-neighbour at `scale`, side by side with a gap. */
export function panels(frames: PNG[], cx: number, cy: number, cw: number, ch: number, scale: number): { png: PNG; win: { x0: number; y0: number; w: number; h: number } } {
  const W = frames[0].width, H = frames[0].height;
  const x0 = Math.max(0, Math.min(W - cw, Math.round(cx - cw / 2))), y0 = Math.max(0, Math.min(H - ch, Math.round(cy - ch / 2)));
  const gap = 8, pw = cw * scale, ph = ch * scale;
  const png = new PNG({ width: pw * frames.length + gap * (frames.length - 1), height: ph });
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 24; png.data[i + 1] = 24; png.data[i + 2] = 24; png.data[i + 3] = 255; }
  frames.forEach((f, k) => {
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
      const si = ((y0 + Math.floor(y / scale)) * W + x0 + Math.floor(x / scale)) * 4, o = (y * png.width + k * (pw + gap) + x) * 4;
      png.data[o] = f.data[si]; png.data[o + 1] = f.data[si + 1]; png.data[o + 2] = f.data[si + 2]; png.data[o + 3] = 255;
    }
  });
  return { png, win: { x0, y0, w: cw, h: ch } };
}

const sceneAt = (base: PerfScenario, p: SwitchPose): PerfScenario => ({ ...base, teleport: telelocFor(p.cell, p.x, p.y, p.z, p.compass), heading: p.compass, pitch: p.pitch });

if (import.meta.url === `file://${process.argv[1]}`) {
  const sc = loadScenario(SCENARIO);
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(sc) });
  let code = 0;
  try {
    if (MODE === 'switch') {
      const poses: SwitchPose[] = process.env.POSES ? JSON.parse(process.env.POSES) as SwitchPose[] : SWITCH_POSES;
      const report: unknown[] = [];
      // The default camera is a boom behind the avatar and the doorway sits up a hill, so every pose is shot at each pitch in PITCHES (degrees up, default 34 and 42): the one that keeps the doorway in the frame is the picture.
      const pitches = (process.env.PITCHES ?? '34,42').split(',').map(Number);
      for (const pose0 of poses.flatMap((q) => pitches.map((pitch) => ({ ...q, pitch, label: `${q.label}-p${pitch}` })))) {
        const pose = pose0;
        const g = await gotoScenarioTask(page, sceneAt(sc, pose));
        if (!g.arrived || !g.report?.held) { console.log(`[far-interior-shots] ${pose.label}: not pinned`); code = 1; continue; }
        await page.waitForTimeout(6000);
        const r = await page.evaluate(shotsTask(VARIANTS_SWITCH, pose.door)) as PageResult;
        const tops = r.variants.map((v) => topDown(frameOf(r, v)));
        r.variants.forEach((v, i) => save(tops[i], `${pose.label}-${v.name}.png`));
        const dpx = r.variants[0].doorInfo?.px ?? [Math.round(r.w / 2), Math.round(r.h / 2)];
        const crop = panels(tops, dpx[0], dpx[1], 200, 120, ZOOM);
        save(crop.png, `${pose.label}-door-crop.png`);
        const diffs = Object.fromEntries([[0, 1], [1, 2], [0, 2]].map(([a, b]) => [`${r.variants[a].name} vs ${r.variants[b].name}`, diffPixels(frameOf(r, r.variants[a]), frameOf(r, r.variants[b])).length]));
        report.push({ pose, cameraPos: r.camPos, cropWindowTopLeftPx: crop.win, zoom: ZOOM, panels: r.variants.map((v) => v.name), diffPixels: diffs, variants: r.variants.map((v) => ({ name: v.name, farInterior: v.farInterior, partDistance: v.partDistance, stats: v.stats, buildingLevels: v.buildingLevels, doorInfo: v.doorInfo })), prefs: r.prefs, glVersion: r.glVersion });
        console.log(`[far-interior-shots] ${pose.label}: door at ${JSON.stringify(r.variants[0].doorInfo?.px)} camera-to-door ${String(r.variants[0].doorInfo?.camToDoorM)} m; pixel diffs ${JSON.stringify(diffs)}`);
      }
      mkdirSync(OUT, { recursive: true });
      writeFileSync(join(OUT, 'switch-shots.json'), JSON.stringify({ scenario: SCENARIO, poses: report, at: new Date().toISOString() }, null, 1));
      console.log(`[far-interior-shots] wrote ${OUT}`);
    } else {
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[far-interior-shots] ${SCENARIO}: not pinned`); process.exit(1); }
      await page.waitForTimeout(3000);
      const r = await page.evaluate(shotsTask(VARIANTS_AB, null)) as PageResult;
      const [VA, VB] = r.variants;
      const A = frameOf(r, VA), B = frameOf(r, VB);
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
      writeFileSync(join(OUT, 'far-interior-shots.json'), JSON.stringify({ scenario: SCENARIO, width: A.w, height: A.h, diffPixels: diff.length, regionCount: regions.length, regions: info, cameraPos: r.camPos, prefs: r.prefs, statsRuleOff: VA.stats, statsRuleOn: VB.stats, doorwaysRuleOff: VA.doorways, doorwaysRuleOn: VB.doorways, glVersion: r.glVersion, zoom: ZOOM, at: new Date().toISOString() }, null, 1));
      console.log(`[far-interior-shots] ${SCENARIO}: ${diff.length} diff pixels in ${regions.length} regions; rule stats ${JSON.stringify(VB.stats)}; wrote ${OUT}`);
      if (diff.length === 0) code = 3;
    }
  } finally { await browser.close(); }
  process.exit(code);
}

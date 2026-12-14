/**
 * probe-doorway-rule1-shots - pictures of the rule 1 (closed opaque door) pixel difference (docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md).
 *
 * At the scenario's pose (default town-40fps, the pose of probe-doorway-rule1-diff) with the doorway flood on, it renders A (`setDoorClose` off) and B (on) the same
 * way that probe does (clocks frozen, Math.random reseeded, warm renders, the frame read back from the default framebuffer), and writes into OUT
 * (default ~/perf-lab/probes/rule1-shots/):
 *   1. A-full.png and 2. B-full.png: the whole frame.
 *   3. diffmap.png: the A frame darkened to 30%, every differing pixel magenta, a cyan box around each region.
 *   4. region-N-crop-12x.png: about 64x32 px around the region, nearest neighbour, 12x, A | B | |A-B| x 20 side by side.
 *   5. region-N-context-3x.png: about 200x120 px around it at 3x, the same three panels (the A panel carries a thin yellow outline of the crop above).
 *   rule1-shots.json: region boxes (screen px, origin top-left as in the PNGs, and the bottom-up GL rows the probes use), nearest door by its projected box, the camera-to-door
 *   distance, the pixels with their A and B colours, and the max per-channel delta.
 * The verdict against the accepted residual (tools/lib/rule1-residual.ts RULE1_PIXEL_BOUND: at most 32 differing pixels, max channel delta 12, every one in the bottom rows of a
 * closed door) is written to rule1-shots.json as `rule1Bound` and printed; the probe exits 5 when it fails (3 when nothing differs, as before). The census allow-list excuse relies on it.
 * Regions are the diff pixels merged when closer than MERGE_PX (default 24). Env: SCENARIO (town-40fps), OUT, MERGE_PX. Open the page with `--param debug=1` on a production build.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { PNG } from 'pngjs';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario } from './lib/perf-scenario.ts';
import { RESTORE_RULES_JS, RULE1_SWITCH_JS } from './lib/doorway-cull-ab-scripts.ts';
import { RULE1_PIXEL_BOUND, RULE1_TRIAGE_DOC, rule1PixelBound, type PixelBoundVerdict } from './lib/rule1-residual.ts';

const SCENARIO = process.env.SCENARIO ?? 'town-40fps';
const OUT = process.env.OUT ?? join(homedir(), 'perf-lab', 'probes', 'rule1-shots');
const MERGE_PX = Number(process.env.MERGE_PX ?? 24);

/** The page-side capture. A string: it runs in the game page. Answers both frames as base64 RGBA (GL row order, bottom row first) and the door boxes. */
export function shotsTask(): string {
  return `(() => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), d = window.acDebug;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  ${RULE1_SWITCH_JS}
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < 3; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  try {
    setRule(true); grab(); setRule(false); grab(); // warm both sides
    setRule(false); const A = grab();
    setRule(true); const B = grab();
    // Door boxes: each door root a gate paired, its world box projected (the rule1-diff probe's doorBoxes), and the gate's own distance.
    render(); const gates = d.doorwayGateDiag(); setRule(false); render();
    const names = new Map(); for (const g of gates) for (const nm of g.doorRoots || []) if (!names.has(nm)) names.set(nm, g.dist);
    const cam = sm.camera; cam.updateMatrixWorld();
    const camPos = [cam.position.x, cam.position.y, cam.position.z];
    const proj = (x, y, z) => { const e = cam.matrixWorldInverse.elements, p = cam.projectionMatrix.elements; const vx = e[0] * x + e[4] * y + e[8] * z + e[12], vy = e[1] * x + e[5] * y + e[9] * z + e[13], vz = e[2] * x + e[6] * y + e[10] * z + e[14], vw = e[3] * x + e[7] * y + e[11] * z + e[15]; const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw, cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw, cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw; return cw > 0 ? [cx / cw, cy / cw] : null; };
    const doorBoxes = [];
    sm.scene.traverse((o) => { if (names.has(o.name) && o.parent && !doorBoxes.some((q) => q.name === o.name)) {
      let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
      o.updateWorldMatrix(true, true);
      o.traverse((m) => { if (m.isMesh && m.geometry) { if (!m.geometry.boundingBox) m.geometry.computeBoundingBox(); const bb = m.geometry.boundingBox; for (const cx of [bb.min.x, bb.max.x]) for (const cy of [bb.min.y, bb.max.y]) for (const cz of [bb.min.z, bb.max.z]) { const e = m.matrixWorld.elements; const wx = e[0] * cx + e[4] * cy + e[8] * cz + e[12], wy = e[1] * cx + e[5] * cy + e[9] * cz + e[13], wz = e[2] * cx + e[6] * cy + e[10] * cz + e[14]; x0 = Math.min(x0, wx); y0 = Math.min(y0, wy); z0 = Math.min(z0, wz); x1 = Math.max(x1, wx); y1 = Math.max(y1, wy); z1 = Math.max(z1, wz); } } });
      if (x0 < 1e8) { let nx0 = 9, ny0 = 9, nx1 = -9, ny1 = -9; for (const X of [x0, x1]) for (const Y of [y0, y1]) for (const Z of [z0, z1]) { const q = proj(X, Y, Z); if (q) { nx0 = Math.min(nx0, q[0]); ny0 = Math.min(ny0, q[1]); nx1 = Math.max(nx1, q[0]); ny1 = Math.max(ny1, q[1]); } }
        const c = [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2];
        doorBoxes.push({ name: o.name, worldBox: [x0, y0, z0, x1, y1, z1].map((n) => Math.round(n * 100) / 100), cameraToCentreM: Math.round(Math.hypot(c[0] - camPos[0], c[1] - camPos[1], c[2] - camPos[2]) * 100) / 100, gateDistM: names.get(o.name), px: [Math.round((nx0 + 1) / 2 * w), Math.round((ny0 + 1) / 2 * h), Math.round((nx1 + 1) / 2 * w), Math.round((ny1 + 1) / 2 * h)] }); } } });
    return { w, h, camPos, doorBoxes, a: b64(A), b: b64(B), renderer: gl.getParameter(gl.VERSION) };
  } finally {
    if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom;
    try { ${RESTORE_RULES_JS} } catch (e) { /* restoring */ }
  }
})()`;
}

// ---- host-side image work (pure; exported for the test)
export interface Frame { w: number; h: number; /** RGBA, GL order: row 0 is the BOTTOM row. */ px: Uint8Array }
export interface DiffPixel { x: number; y: number; a: [number, number, number]; b: [number, number, number]; d: number }
export interface Region { x0: number; y0: number; x1: number; y1: number; pixels: DiffPixel[]; maxDelta: number }

/** Every pixel whose RGB differs between the frames (x from the left, y from the BOTTOM, as readPixels returns them). */
export function diffPixels(A: Frame, B: Frame): DiffPixel[] {
  const out: DiffPixel[] = [];
  for (let i = 0, p = 0; i < A.px.length; i += 4, p++) {
    let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(A.px[i + k] - B.px[i + k]));
    if (d) out.push({ x: p % A.w, y: Math.floor(p / A.w), a: [A.px[i], A.px[i + 1], A.px[i + 2]], b: [B.px[i], B.px[i + 1], B.px[i + 2]], d });
  }
  return out;
}

/** Merge diff pixels into regions: two pixels join when both axis distances are within `gap` (single linkage). */
export function regionsOf(px: DiffPixel[], gap: number): Region[] {
  const parent = px.map((_, i) => i);
  const find = (i: number): number => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
  for (let i = 0; i < px.length; i++) for (let j = i + 1; j < px.length; j++) {
    if (Math.abs(px[i].x - px[j].x) <= gap && Math.abs(px[i].y - px[j].y) <= gap) parent[find(i)] = find(j);
  }
  const by = new Map<number, DiffPixel[]>();
  px.forEach((p, i) => { const r = find(i); (by.get(r) ?? by.set(r, []).get(r)!).push(p); });
  return [...by.values()].map((ps) => ({
    x0: Math.min(...ps.map((p) => p.x)), y0: Math.min(...ps.map((p) => p.y)), x1: Math.max(...ps.map((p) => p.x)), y1: Math.max(...ps.map((p) => p.y)),
    pixels: ps, maxDelta: Math.max(...ps.map((p) => p.d)),
  })).sort((p, q) => q.pixels.length - p.pixels.length);
}

/** A top-left-origin RGBA image from a frame (flips the rows). */
export function topDown(f: Frame): PNG {
  const png = new PNG({ width: f.w, height: f.h });
  for (let y = 0; y < f.h; y++) {
    const src = (f.h - 1 - y) * f.w * 4;
    for (let x = 0; x < f.w * 4; x += 4) {
      const o = (y * f.w) * 4 + x;
      png.data[o] = f.px[src + x]; png.data[o + 1] = f.px[src + x + 1]; png.data[o + 2] = f.px[src + x + 2]; png.data[o + 3] = 255;
    }
  }
  return png;
}

const setPx = (png: PNG, x: number, y: number, c: [number, number, number]): void => {
  if (x < 0 || y < 0 || x >= png.width || y >= png.height) return;
  const o = (y * png.width + x) * 4; png.data[o] = c[0]; png.data[o + 1] = c[1]; png.data[o + 2] = c[2]; png.data[o + 3] = 255;
};
const boxOutline = (png: PNG, x0: number, y0: number, x1: number, y1: number, c: [number, number, number]): void => {
  for (let x = x0; x <= x1; x++) { setPx(png, x, y0, c); setPx(png, x, y1, c); }
  for (let y = y0; y <= y1; y++) { setPx(png, x0, y, c); setPx(png, x1, y, c); }
};

/** The A frame darkened to 30%, differing pixels magenta, a cyan box (6 px margin) around each region. */
export function diffMap(A: Frame, diff: DiffPixel[], regions: Region[]): PNG {
  const png = topDown(A);
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = Math.round(png.data[i] * 0.3); png.data[i + 1] = Math.round(png.data[i + 1] * 0.3); png.data[i + 2] = Math.round(png.data[i + 2] * 0.3); }
  for (const p of diff) setPx(png, p.x, A.h - 1 - p.y, [255, 0, 255]);
  for (const r of regions) boxOutline(png, r.x0 - 6, A.h - 1 - r.y1 - 6, r.x1 + 6, A.h - 1 - r.y0 + 6, [0, 255, 255]);
  return png;
}

/**
 * A | B | amplified |A-B| of a (cw x ch) window centred on (cx, cy) (top-left coordinates), each pixel scaled `scale` times by nearest neighbour, 8 px gaps.
 * The window is clamped inside the frame. `outline` draws a yellow rectangle (window coordinates of the frame, top-left) onto the A panel only.
 */
export function triptych(At: PNG, Bt: PNG, cx: number, cy: number, cw: number, ch: number, scale: number, amp: number, outline?: { x0: number; y0: number; x1: number; y1: number }): { png: PNG; win: { x0: number; y0: number; w: number; h: number } } {
  const x0 = Math.max(0, Math.min(At.width - cw, Math.round(cx - cw / 2))), y0 = Math.max(0, Math.min(At.height - ch, Math.round(cy - ch / 2)));
  const gap = 8, pw = cw * scale, ph = ch * scale;
  const png = new PNG({ width: pw * 3 + gap * 2, height: ph });
  for (let i = 0; i < png.data.length; i += 4) { png.data[i] = 24; png.data[i + 1] = 24; png.data[i + 2] = 24; png.data[i + 3] = 255; }
  for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) {
    const sx = x0 + Math.floor(x / scale), sy = y0 + Math.floor(y / scale), si = (sy * At.width + sx) * 4;
    const put = (panel: number, r: number, g: number, b: number): void => { const o = (y * png.width + panel * (pw + gap) + x) * 4; png.data[o] = r; png.data[o + 1] = g; png.data[o + 2] = b; png.data[o + 3] = 255; };
    put(0, At.data[si], At.data[si + 1], At.data[si + 2]);
    put(1, Bt.data[si], Bt.data[si + 1], Bt.data[si + 2]);
    put(2, Math.min(255, Math.abs(At.data[si] - Bt.data[si]) * amp), Math.min(255, Math.abs(At.data[si + 1] - Bt.data[si + 1]) * amp), Math.min(255, Math.abs(At.data[si + 2] - Bt.data[si + 2]) * amp));
  }
  if (outline) {
    const ox0 = (outline.x0 - x0) * scale, oy0 = (outline.y0 - y0) * scale, ox1 = (outline.x1 + 1 - x0) * scale - 1, oy1 = (outline.y1 + 1 - y0) * scale - 1;
    const sub = new PNG({ width: pw, height: ph });
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const o = (y * png.width + x) * 4, q = (y * pw + x) * 4; sub.data[q] = png.data[o]; sub.data[q + 1] = png.data[o + 1]; sub.data[q + 2] = png.data[o + 2]; sub.data[q + 3] = 255; }
    boxOutline(sub, ox0, oy0, ox1, oy1, [255, 255, 0]);
    for (let y = 0; y < ph; y++) for (let x = 0; x < pw; x++) { const o = (y * png.width + x) * 4, q = (y * pw + x) * 4; png.data[o] = sub.data[q]; png.data[o + 1] = sub.data[q + 1]; png.data[o + 2] = sub.data[q + 2]; }
  }
  return { png, win: { x0, y0, w: cw, h: ch } };
}

const save = (png: PNG, file: string): void => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, PNG.sync.write(png)); };

export interface DoorBox { name: string; worldBox: number[]; cameraToCentreM: number; gateDistM?: number; px: number[] }

/** The door whose projected box (bottom-up px) is nearest to the region: 0 when the region touches the box. */
export function nearestDoor(r: Region, doors: DoorBox[]): { door: DoorBox; pxGap: number } | null {
  let best: { door: DoorBox; pxGap: number } | null = null;
  for (const d of doors) {
    if (!d.px || d.px.length < 4) continue;
    const dx = Math.max(d.px[0] - r.x1, 0, r.x0 - d.px[2]), dy = Math.max(d.px[1] - r.y1, 0, r.y0 - d.px[3]);
    const gap = Math.hypot(dx, dy);
    if (!best || gap < best.pxGap) best = { door: d, pxGap: Math.round(gap * 10) / 10 };
  }
  return best;
}

/** Writes every picture and the JSON for two frames; returns the JSON. */
export function writeShots(out: string, A: Frame, B: Frame, doors: DoorBox[], extra: Record<string, unknown>): Record<string, unknown> {
  const diff = diffPixels(A, B), regions = regionsOf(diff, MERGE_PX);
  const At = topDown(A), Bt = topDown(B);
  save(At, join(out, '1-A-full.png'));
  save(Bt, join(out, '2-B-full.png'));
  save(diffMap(A, diff, regions), join(out, '3-diffmap.png'));
  const info = regions.map((r, i) => {
    const n = i + 1, cx = (r.x0 + r.x1) / 2, cyTop = A.h - 1 - (r.y0 + r.y1) / 2;
    const crop = triptych(At, Bt, cx, cyTop, 64, 32, 12, 20);
    save(crop.png, join(out, `4-region-${n}-crop-12x.png`));
    const wide = triptych(At, Bt, cx, cyTop, 200, 120, 3, 20, { x0: crop.win.x0, y0: crop.win.y0, x1: crop.win.x0 + crop.win.w - 1, y1: crop.win.y0 + crop.win.h - 1 });
    save(wide.png, join(out, `5-region-${n}-context-3x.png`));
    const nd = nearestDoor(r, doors);
    return {
      region: n, pixelCount: r.pixels.length, maxDelta: r.maxDelta,
      boxTopLeftPx: { x0: r.x0, y0: A.h - 1 - r.y1, x1: r.x1, y1: A.h - 1 - r.y0 }, boxGlRowsBottomUp: { x0: r.x0, y0: r.y0, x1: r.x1, y1: r.y1 },
      nearestDoor: nd ? { name: nd.door.name, pxGapToProjectedBox: nd.pxGap, projectedBoxBottomUpPx: nd.door.px, cameraToCentreM: nd.door.cameraToCentreM, gateDistM: nd.door.gateDistM ?? null } : null,
      cropWindowTopLeftPx: crop.win, contextWindowTopLeftPx: wide.win,
      files: [`4-region-${n}-crop-12x.png`, `5-region-${n}-context-3x.png`],
      pixels: r.pixels.map((p) => ({ x: p.x, yTopLeft: A.h - 1 - p.y, a: p.a, b: p.b, delta: p.d })),
    };
  });
  const rule1Bound = rule1PixelBound(diff.map((p) => ({ x: p.x, y: p.y, d: p.d })), doors.map((d) => ({ name: d.name, px: d.px })));
  const res = { scenario: SCENARIO, width: A.w, height: A.h, diffPixels: diff.length, maxDelta: diff.reduce((m, p) => Math.max(m, p.d), 0), mergePx: MERGE_PX, rule1Bound, boundDoc: RULE1_TRIAGE_DOC, regions: info,
    files: ['1-A-full.png', '2-B-full.png', '3-diffmap.png'], notes: 'A = flood on, doorclose off; B = flood on, doorclose on. Crops are A | B | |A-B| x20 (nearest neighbour). The context panel A carries a yellow outline of the crop window.', ...extra };
  writeFileSync(join(out, 'rule1-shots.json'), JSON.stringify(res, null, 1));
  return res;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const sc = loadScenario(SCENARIO);
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(sc) });
  let code = 0;
  try {
    const g = await gotoScenarioTask(page, sc);
    if (!g.arrived || !g.report?.held) { console.log(`[rule1-shots] ${SCENARIO}: not pinned`); process.exit(1); }
    await page.waitForTimeout(3000);
    const r = await page.evaluate(shotsTask()) as { w: number; h: number; camPos: number[]; doorBoxes: DoorBox[]; a: string; b: string; renderer: string };
    const A: Frame = { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.a, 'base64')) }, B: Frame = { w: r.w, h: r.h, px: new Uint8Array(Buffer.from(r.b, 'base64')) };
    const res = writeShots(OUT, A, B, r.doorBoxes, { cameraPos: r.camPos, doorBoxes: r.doorBoxes, glVersion: r.renderer, at: new Date().toISOString() });
    console.log(`[rule1-shots] ${SCENARIO}: ${res.diffPixels} diff pixels (max ${res.maxDelta}) in ${(res.regions as unknown[]).length} regions; wrote ${OUT}`);
    const bound = res.rule1Bound as PixelBoundVerdict;
    console.log(`[rule1-shots] ${SCENARIO}: pixel bound (${RULE1_PIXEL_BOUND.maxPixels} px, delta ${RULE1_PIXEL_BOUND.maxDelta}, door-bottom rows): ${bound.ok ? 'OK' : `FAILED: ${bound.problems.join('; ')}`}`);
    if (res.diffPixels === 0) code = 3;
    else if (!bound.ok) code = 5;
  } finally { await browser.close(); }
  process.exit(code);
}

/**
 * probe-terrain-cull-shots - pixel A/B of terrain frustum culling (dreamweave-web PR #310), flag off (A) vs on (B), at the same pose in the same page.
 *
 * For each scenario in SCENARIOS (default town-noon town-40fps a9b4-census holtburg-town-view holtburg-away) it teleports to the scenario's spot, then turns the
 * camera to YAWS (default 8) evenly spaced compass headings starting at the scenario's own. At each heading it renders A (terrainRenderer.setTerrainFrustumCull(false))
 * and B (true) the way probe-doorway-rule1-shots does (clocks frozen, Math.random reseeded, warm renders, frame read back from the default framebuffer) and writes into OUT:
 *   <scenario>-h<heading>-AB.png      A on the left, B on the right (full frames, a 12 px gap)
 *   <scenario>-h<heading>-diff.png    only when a pixel differs: A darkened to 30%, differing pixels magenta
 *   summary.json                      per pose: differing pixels, max channel delta, pool draw counts A and B (renderBufferDirect calls of the pool meshes)
 * Exit 0 when done (the verdict is the pictures; the counts are in the log), 1 when a scenario could not be pinned.
 * Env: SCENARIOS, YAWS, OUT. Run under the live-stack lock by the caller.
 * The URL switch (`?terraincull=`) is not set: the probe flips culling itself with setTerrainFrustumCull and restores what it found, so it works whatever the page opened with.
 * Reusable for the other sweep items (B, H): swap the two setTerrainFrustumCull calls in shotTask for that item's on/off handle.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { PNG } from 'pngjs';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario, yawForCompass } from './lib/perf-scenario.ts';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-noon town-40fps a9b4-census holtburg-town-view holtburg-away').split(/\s+/).filter(Boolean);
const YAWS = Number(process.env.YAWS ?? 8);
const OUT = process.env.OUT ?? join(homedir(), 'perf-lab', 'probes', 'r1a-shots');

export function shotTask(): string {
  return `(() => {
  const sm = window.__ac.sceneManager, tr = window.__ac.terrainRenderer, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < 3; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const pool = new Set(tr.poolMeshes());
  const countPool = () => {
    const r = sm.renderer; const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0;
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) { if (scene !== null && pool.has(object)) n++; return orig.call(this, camera, scene, geometry, material, object, group); };
    try { render(); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
    return n;
  };
  const was = tr.poolMeshes().some((m) => m.frustumCulled);
  try {
    tr.setTerrainFrustumCull(true); grab(); tr.setTerrainFrustumCull(false); grab(); // warm both sides
    tr.setTerrainFrustumCull(false); const A = grab(); const drawsA = countPool();
    tr.setTerrainFrustumCull(true); const B = grab(); const drawsB = countPool();
    return { w, h, wasOn: was, poolMeshes: pool.size, drawsA, drawsB, a: b64(A), b: b64(B) };
  } finally { tr.setTerrainFrustumCull(was); if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom; }
})()`;
}

const top = (px: Uint8Array, w: number, h: number, y: number): number => (h - 1 - y) * w * 4;

if (import.meta.url === `file://${process.argv[1]}`) {
  mkdirSync(OUT, { recursive: true });
  const first = loadScenario(SCENARIOS[0]);
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(first) });
  const summary: unknown[] = [];
  let code = 0;
  try {
    for (const name of SCENARIOS) {
      const sc = loadScenario(name);
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[r1a-shots] ${name}: not pinned`); code = 1; continue; }
      await page.waitForTimeout(3000);
      for (let k = 0; k < YAWS; k++) {
        const heading = Math.round((sc.heading + (360 / YAWS) * k) % 360);
        await page.evaluate(`window.acDebug.setPlayerYaw(${JSON.stringify(yawForCompass(heading))})`);
        await page.waitForTimeout(1500);
        const r = await page.evaluate(shotTask()) as { w: number; h: number; wasOn: boolean; poolMeshes: number; drawsA: number; drawsB: number; a: string; b: string };
        const A = new Uint8Array(Buffer.from(r.a, 'base64')), B = new Uint8Array(Buffer.from(r.b, 'base64'));
        const { w, h } = r;
        const ab = new PNG({ width: w * 2 + 12, height: h }), dm = new PNG({ width: w, height: h });
        for (let i = 0; i < ab.data.length; i += 4) { ab.data[i] = 24; ab.data[i + 1] = 24; ab.data[i + 2] = 24; ab.data[i + 3] = 255; }
        let diff = 0, maxD = 0;
        for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
          const s = top(A, w, h, y) + x * 4, o = (y * w + x) * 4, o2 = (y * ab.width + w + 12 + x) * 4, o1 = (y * ab.width + x) * 4;
          for (let c = 0; c < 3; c++) { ab.data[o1 + c] = A[s + c]; ab.data[o2 + c] = B[s + c]; }
          ab.data[o1 + 3] = 255; ab.data[o2 + 3] = 255;
          const d = Math.max(Math.abs(A[s] - B[s]), Math.abs(A[s + 1] - B[s + 1]), Math.abs(A[s + 2] - B[s + 2]));
          if (d > 0) { diff++; maxD = Math.max(maxD, d); dm.data[o] = 255; dm.data[o + 1] = 0; dm.data[o + 2] = 255; } else { dm.data[o] = Math.round(A[s] * 0.3); dm.data[o + 1] = Math.round(A[s + 1] * 0.3); dm.data[o + 2] = Math.round(A[s + 2] * 0.3); }
          dm.data[o + 3] = 255;
        }
        const stem = `${name}-h${String(heading).padStart(3, '0')}`;
        writeFileSync(join(OUT, `${stem}-AB.png`), PNG.sync.write(ab));
        if (diff > 0) writeFileSync(join(OUT, `${stem}-diff.png`), PNG.sync.write(dm));
        const row = { scenario: name, heading, width: w, height: h, diffPixels: diff, maxChannelDelta: maxD, poolDrawsOff: r.drawsA, poolDrawsOn: r.drawsB, poolMeshes: r.poolMeshes, pageFlagWasOn: r.wasOn };
        summary.push(row);
        console.log(`[r1a-shots] ${stem}: diff ${diff} px (max ${maxD}/255), pool draws off ${r.drawsA} on ${r.drawsB} of ${r.poolMeshes}${r.wasOn ? ' (PAGE FLAG WAS ON)' : ''}`);
      }
    }
    writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), scenarios: SCENARIOS, yaws: YAWS, poses: summary }, null, 1));
  } finally { await browser.close(); }
  process.exit(code);
}

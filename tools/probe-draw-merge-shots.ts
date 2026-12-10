/**
 * probe-draw-merge-shots - pixel A/B of the perf/draw-merge switches (overlay texture-array merge, opaque program sort, scenery fold), switch off (A) vs on (B), at the same pose in the same page.
 *
 * Built on probe-terrain-cull-shots: for each scenario in SCENARIOS it teleports to the scenario's spot, turns the camera to YAWS evenly spaced compass headings, and at each heading renders A and B
 * with the clocks frozen and Math.random reseeded, reads the default framebuffer back and writes into OUT:
 *   <scenario>-h<heading>-AB.png      A on the left, B on the right (full frames, a 12 px gap)
 *   <scenario>-h<heading>-diff.png    only when a pixel differs: A darkened to 30%, differing pixels magenta
 *   summary.json                      per pose: differing pixels, max channel delta, the switch's draw counts A and B (renderBufferDirect calls of the category's meshes), and the page's total draws per side
 * Exit 0 when done (the verdict is the numbers and the pictures), 1 when a scenario could not be pinned or a pose differs while EXPECT_IDENTICAL=1.
 * Env: SWITCH (overlay | sort | scenery, default overlay), SCENARIOS, YAWS, OUT, EXPECT_IDENTICAL, CLUSTER (overlay: landblocks per side of a group's cluster cell, default the page's), PO_OFF=1 (polygon offset off on the overlay
 * materials in BOTH arms: the experiment that tells whether the overlay differences are draw order at silhouettes). Run under the live-stack lock by the caller.
 * The URL switches are not set: the probe flips each one itself through its runtime handle and restores what it found, so it works whatever the page opened with.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { PNG } from 'pngjs';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario, yawForCompass } from './lib/perf-scenario.ts';

/** Per switch: the page-side handles. `set(on)` flips the switch and returns after it applied; `was()` reads it; `counted()` lists the meshes whose draws the probe counts. */
const SWITCHES: Record<string, { set: string; was: string; counted: string }> = {
  overlay: {
    set: '(on) => { window.acDebug.setOverlayArray(on); }',
    was: '() => window.acDebug.setOverlayArray()',
    counted: '() => new Set(tr.poolMeshes())',
  },
  sort: {
    set: '(on) => { window.acDebug.setOpaqueProgramSort(on); }',
    was: '() => window.acDebug.setOpaqueProgramSort()',
    counted: '() => null',
  },
  scenery: {
    set: '(on) => { window.acDebug.setSceneryFold(on); }',
    was: '() => window.acDebug.setSceneryFold()',
    counted: '() => null',
  },
};
const SWITCH = process.env.SWITCH ?? 'overlay';
/** SWITCH may list several (`overlay,sort`): each pose is rendered once per switch, in one session. */
const SWITCH_LIST = SWITCH.split(',').map((x) => x.trim()).filter(Boolean);
const EXPECT_IDENTICAL = process.env.EXPECT_IDENTICAL === '1';
const CLUSTER = process.env.CLUSTER === undefined ? null : Number(process.env.CLUSTER);
const PO_OFF = process.env.PO_OFF === '1';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-noon town-40fps a9b4-census holtburg-town-view holtburg-away tent-a1a4').split(/\s+/).filter(Boolean);
const YAWS = Number(process.env.YAWS ?? 8);
/** Real time to let the camera settle after a turn (it eases frame by frame; a pose grabbed mid-turn fails the A vs A2 control). */
const YAW_WAIT_MS = Number(process.env.YAW_WAIT_MS ?? 6000);
const OUT = process.env.OUT ?? join(homedir(), 'perf-lab', 'probes', `draw-merge-${SWITCH.replace(/,/g, '-')}-shots`);

export function shotTask(swName = SWITCH): string {
  const def = SWITCHES[swName];
  return `(async () => {
  const SW_tr = window.__ac.terrainRenderer; const tr = SW_tr;
  const SW = { set: ${def.set}, was: ${def.was}, counted: ${def.counted} };
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  // The clocks stay frozen for the whole task, and the task yields to the page between a switch flip and a grab: asynchronous program compiles (the water mirror gates its proxies on them) need real time to settle, and with the clocks frozen the page's own loop advances nothing meanwhile. The A vs A2 count below proves that.
  const freeze = () => { Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded; };
  const thaw = () => { if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom; };
  const settle = (ms) => new Promise((res) => setTimeout(res, ms));
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < 3; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const b64 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const sw = SW;
  const countPool = () => {
    const pool = sw.counted();
    const r = sm.renderer; const own = Object.prototype.hasOwnProperty.call(r, 'renderBufferDirect'); const orig = r.renderBufferDirect; let n = 0, all = 0, sw2 = 0, prev = -1, tri = 0;
    r.renderBufferDirect = function (camera, scene, geometry, material, object, group) { if (scene !== null) { all++; if (pool && pool.has(object)) { n++; tri += (geometry.index ? geometry.index.count : geometry.attributes.position.count) / 3; } const pr = r.properties.get(material); const id = pr && pr.currentProgram ? pr.currentProgram.id : 0; if (prev !== -1 && id !== prev) sw2++; prev = id; } return orig.call(this, camera, scene, geometry, material, object, group); };
    try { render(); render(); } finally { if (own) r.renderBufferDirect = orig; else delete r.renderBufferDirect; }
    // Two consecutive renders, averaged: the water mirror renders every 2nd frame, so one frame alone swings the totals by about 80 draws.
    return { n: n / 2, all: all / 2, sw: sw2 / 2, tri: tri / 2 };
  };
  const was0 = sw.was(); const was = was0.override, wasOn = was0.on;
  try {
    // The water mirror and the sky capture re-render only every few frames; a pose grabbed at another phase differs in the reflection alone, so both run at full rate for the probe (as probe-furniture-clip-shots does).
    const gd = window.__ac.gfxDebug; const gset = (on) => { for (const k of ['waterMirrorFullRate', 'waterSkyFullRate']) { try { if (gd && typeof gd.set === 'function') gd.set(k, on); } catch {} } };
    gset(true);
    ${CLUSTER === null ? '' : `if (window.acDebug.setOverlayArrayCluster) window.acDebug.setOverlayArrayCluster(${CLUSTER});`}
    ${PO_OFF ? 'window.acDebug.setOverlayPolygonOffset(false);' : ''}
    freeze();
    const SETTLE = ${process.env.SETTLE_MS ?? 2500};
    sw.set(false); await settle(SETTLE); const A = grab(); const cA = countPool();
    sw.set(true); await settle(SETTLE); const B = grab(); const cB = countPool();
    // Determinism control: render the OFF side again. A nonzero A vs A2 count is renderer noise (not the switch).
    sw.set(false); await settle(SETTLE); const A2 = grab(); let noise = 0; for (let i = 0; i < A.length; i += 4) if (A[i] !== A2[i] || A[i + 1] !== A2[i + 1] || A[i + 2] !== A2[i + 2]) noise++;
    return { w, h, wasOn, poolMeshes: 0, drawsA: cA.n, drawsB: cB.n, allA: cA.all, allB: cB.all, swA: cA.sw, swB: cB.sw, noise, triA: cA.tri, triB: cB.tri, a: b64(A), b: b64(B) };
  } finally { thaw(); sw.set(was); ${PO_OFF ? 'try { window.acDebug.setOverlayPolygonOffset(true); } catch {}' : ''} try { const gd2 = window.__ac.gfxDebug; if (gd2 && typeof gd2.set === 'function') { gd2.set('waterMirrorFullRate', false); gd2.set('waterSkyFullRate', false); } } catch {} }
})()`;
}

const top = (px: Uint8Array, w: number, h: number, y: number): number => (h - 1 - y) * w * 4;

if (import.meta.url === `file://${process.argv[1]}`) {
  for (const n of SWITCH_LIST) mkdirSync(join(OUT, n), { recursive: true });
  const first = loadScenario(SCENARIOS[0]);
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(first) });
  const summary: unknown[] = [];
  let code = 0;
  try {
    for (const name of SCENARIOS) {
      const sc = loadScenario(name);
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[draw-merge-shots] ${name}: not pinned`); code = 1; continue; }
      await page.waitForTimeout(3000);
      for (let k = 0; k < YAWS; k++) {
        const heading = Math.round((sc.heading + (360 / YAWS) * k) % 360);
        await page.evaluate(`window.acDebug.setPlayerYaw(${JSON.stringify(yawForCompass(heading))})`);
        await page.waitForTimeout(YAW_WAIT_MS);
        for (const swName of SWITCH_LIST) {
        const r = await page.evaluate(shotTask(swName)) as { w: number; h: number; wasOn: boolean; poolMeshes: number; drawsA: number; drawsB: number; allA: number; allB: number; swA: number; swB: number; noise: number; triA: number; triB: number; a: string; b: string };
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
        const stem = `${swName}/${name}-h${String(heading).padStart(3, '0')}`;
        writeFileSync(join(OUT, `${stem}-AB.png`), PNG.sync.write(ab));
        if (diff > 0) writeFileSync(join(OUT, `${stem}-diff.png`), PNG.sync.write(dm));
        const row = { switch: swName, scenario: name, heading, width: w, height: h, diffPixels: diff, maxChannelDelta: maxD, categoryDrawsOff: r.drawsA, categoryDrawsOn: r.drawsB, totalDrawsOff: r.allA, totalDrawsOn: r.allB, noiseDiffPixels: r.noise, programChangesOff: r.swA, programChangesOn: r.swB, categoryTrianglesOff: r.triA, categoryTrianglesOn: r.triB, pageFlagWasOn: r.wasOn };
        summary.push(row);
        console.log(`[draw-merge-${swName}] ${stem}: diff ${diff} px (max ${maxD}/255), category draws off ${r.drawsA} on ${r.drawsB}, total draws off ${r.allA} on ${r.allB}, program changes off ${r.swA} on ${r.swB}, category triangles off ${r.triA} on ${r.triB}, A-vs-A2 noise ${r.noise} px${r.wasOn ? ' (switch was on at start)' : ''}`);
        if (EXPECT_IDENTICAL && diff > 0) code = 1;
        }
      }
    }
    writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ at: new Date().toISOString(), switch: SWITCH, scenarios: SCENARIOS, yaws: YAWS, poses: summary }, null, 1));
  } finally { await browser.close(); }
  process.exit(code);
}

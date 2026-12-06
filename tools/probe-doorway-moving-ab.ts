/**
 * probe-doorway-moving-ab - rule 2 (doorway queries) under a MOVING camera, every frame diffed (review F2, docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md).
 *
 * The static pixel A/B of probe-doorway-cull-ab.ts lets the query answers settle (QUERY_SETTLE_MS) at each pose, so it cannot see a doorway that is wrongly
 * hidden for the few frames it takes an answer to arrive. This probe runs the game's own frame loop (nothing is rendered by the probe) while a script sweeps the camera
 * yaw (the camera orbits the player, so a turn is also a move) across the scenario's doorways, round trip, at two speeds, and records every rendered frame:
 *   pass A1: the rule off (flood on); pass B: the rule on; pass A2: the rule off again (the noise control: A1 against A2 is the scene moving by itself).
   (The diff is masked to the doorway rectangles of the frame, padded 2 samples: whole-frame diffs carry scene noise of ~3 percent of the frame, which hides a doorway 70 m away.
 * A positive control, a pass at the first speed that skips every cell-geometry draw, must be detected by the same comparison.)
 * After a settle at the start pose (so the rule has hidden what it hides at rest), each pass steps SPEED degrees per animation frame. A frame is stored once per camera
 * pose, as a 1-in-STRIDE sample of the default framebuffer; the camera lags the yaw the probe sets, so a frame of B is matched to the A1 (and A2) frame whose camera is nearest (within
 * 0.05 degrees and 0.05 m, else the frame is not compared and counted as unmatched). The page's clocks are stopped and Math.random is reseeded before every render, so only the rule differs. A1 is compared with B and with A2 frame by frame. A frame of B whose differing
 * samples exceed max(FLOOR, 3 x the largest A1-vs-A2 diff of that speed) is a MISSING-INTERIOR FRAME: a doorway whose interior was not drawn when it should have been.
 * The report also carries the query latency histogram, the number of query-hidden doorways per B frame, and how many frames the rule hid anything.
 * Exit 0: no missing-interior frame at any speed AND the rule hid something in at least one frame (else it proves nothing); 1 otherwise; 2 the page lacks the hooks.
 * Output: ~/perf-lab/probes/doorway-cull-ab-<utc>-moving-<scenario>.json. Open the page with `--param debug=1` on a production build.
 * Env: SCENARIOS=town-40fps; SPAN=70 (degrees, total sweep); SPEEDS=0.4,2.5 (degrees per frame); SETTLE_FRAMES=90; STRIDE=4; FLOOR=8 (sampled pixels, inside the doorway rectangles); THRESH=8 (channel delta).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl, probeOutFile } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario, yawForCompass } from './lib/perf-scenario.ts';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-40fps').split(',').map((x) => x.trim()).filter(Boolean);
const SPAN = Number(process.env.SPAN ?? 70);
const SPEEDS = (process.env.SPEEDS ?? '0.4,2.5').split(',').map(Number);
const SETTLE_FRAMES = Number(process.env.SETTLE_FRAMES ?? 90);
const STRIDE = Number(process.env.STRIDE ?? 4);
const FLOOR = Number(process.env.FLOOR ?? 8);
const THRESH = Number(process.env.THRESH ?? 8);

export interface MovingConfig { yaw0: number; spanDeg: number; speeds: number[]; settleFrames: number; stride: number; floor: number; thresh: number }

/** The page-side sweep (a string: it runs in the game page). Resolves to the report. */
export function movingTask(c: MovingConfig): string {
  return `(async () => {
  const sm = window.__ac.sceneManager, d = window.acDebug, gl = sm.renderer.getContext();
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, S = ${c.stride}, THRESH = ${c.thresh};
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const full = new Uint8Array(w * h * 4);
  const sw = Math.floor(w / S), sh = Math.floor(h / S);
  const dirv = { x: 0, y: 0, z: 0 };
  let cap = null;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  const origRender = sm.render.bind(sm);
  sm.render = function (...a) {
    reseed();
    const r = origRender(...a);
    if (cap) {
      const e = sm.camera.matrixWorld.elements;
      gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, full);
      const s = new Uint8Array(sw * sh * 3);
      for (let y = 0, o = 0; y < sh; y++) for (let x = 0; x < sw; x++, o += 3) { const i = ((y * S) * w + x * S) * 4; s[o] = full[i]; s[o + 1] = full[i + 1]; s[o + 2] = full[i + 2]; }
      const f = { ang: Math.atan2(-e[8], -e[10]) * 180 / Math.PI, x: e[12], y: e[13], z: e[14], s, hid: 0 };
      const gd = d.doorwayGateDiag();
      f.rects = gd.filter((g) => g.ndc).map((g) => [Math.max(0, Math.floor((g.ndc[0] + 1) / 2 * sw) - PAD), Math.max(0, Math.floor((g.ndc[1] + 1) / 2 * sh) - PAD), Math.min(sw - 1, Math.ceil((g.ndc[2] + 1) / 2 * sw) + PAD), Math.min(sh - 1, Math.ceil((g.ndc[3] + 1) / 2 * sh) + PAD)]);
      f.hid = gd.filter((g) => g.queryHidden === true).length;
      cap.frames.push(f);
    }
    return r;
  };
  const nearest = (frames, f) => { let best = null, bd = 1e9; for (const g of frames) { const da = Math.abs(g.ang - f.ang); if (da > 0.05) continue; const dp = Math.hypot(g.x - f.x, g.y - f.y, g.z - f.z); if (dp > 0.05) continue; const dd = da / 0.05 + dp / 0.05; if (dd < bd) { bd = dd; best = g; } } return best; };
  const PAD = 2;
  // The doorway rectangles are where an interior is drawn: a missing interior is a diff inside them. Whole-frame diffs carry scene noise (sky, water, particles) that swamps a doorway 70 m away.
  const diffMasked = (p, q, rects) => { let n = 0, m = 0; for (const r of rects) for (let y = r[1]; y <= r[3]; y++) for (let x = r[0]; x <= r[2]; x++) { const i = (y * sw + x) * 3; const dd = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])); if (dd > THRESH) n++; if (dd > m) m = dd; } return { n, m }; };
  const diff = (p, q) => { let n = 0, m = 0; for (let i = 0; i < p.length; i += 3) { const dd = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])); if (dd > THRESH) n++; if (dd > m) m = dd; } return { n, m }; };
  const rule = (on) => { d.setDoorwayFlood(true, false); d.setDoorwayQuery(on ? true : false, false); };
  // Positive control: a pass that skips every cell-geometry draw (the interiors the rule would wrongly hide) must be seen by the same masked comparison.
  const R = sm.renderer; const origRbd = R.renderBufferDirect; let skipCells = false;
  R.renderBufferDirect = function (camera, scene, geometry, material, object, group) { if (skipCells && object.userData && object.userData.cellGeometry === true) return; return origRbd.call(this, camera, scene, geometry, material, object, group); };
  const pass = async (on, speed, collectHid, ctl) => {
    rule(on); skipCells = !!ctl;
    const start = ${c.yaw0} - ${c.spanDeg} * Math.PI / 360;
    d.setPlayerYaw(start);
    cap = null;
    for (let i = 0; i < ${c.settleFrames}; i++) await raf();
    const m = { frames: [], collectHid }; cap = m;
    const steps = Math.ceil(${c.spanDeg} / speed);
    let frames = 0;
    for (const dir of [1, -1]) for (let i = 0; i <= steps; i++) { d.setPlayerYaw(start + (dir === 1 ? i : steps - i) * speed * Math.PI / 180); frames++; await raf(); }
    cap = null; skipCells = false;
    return { map: m, frames };
  };
  const out = { w, h, stride: S, thresh: THRESH, speeds: [] };
  try {
    d.freezeTimeOfDay(window.__movingTime ?? 0.5);
    for (const speed of ${JSON.stringify(c.speeds)}) {
      const a1 = await pass(false, speed, false);
      const b = await pass(true, speed, true);
      const qstats = d.setDoorwayQuery();
      const a2 = await pass(false, speed, false);
      const ctl = speed === ${JSON.stringify(c.speeds)}[0] ? await pass(false, speed, false, true) : null;
      const rows = []; let maxNoise = 0; let unmatched = 0;
      for (const f of b.map.frames) { const t = nearest(a1.map.frames, f), t2 = nearest(a2.map.frames, f); if (t && t2) maxNoise = Math.max(maxNoise, diffMasked(t.s, t2.s, f.rects).n); }
      const limit = Math.max(${c.floor}, 3 * maxNoise);
      let missing = 0, comparedFrames = 0, hidFrames = 0, maxHid = 0, worst = 0;
      for (const f of b.map.frames) {
        const t = nearest(a1.map.frames, f);
        if (f.hid > 0) hidFrames++; if (f.hid > maxHid) maxHid = f.hid;
        if (!t) { unmatched++; continue; }
        comparedFrames++;
        const dd = diffMasked(t.s, f.s, f.rects); const t2 = nearest(a2.map.frames, f); const nz = t2 ? diffMasked(t.s, t2.s, f.rects) : null;
        if (dd.n > worst) worst = dd.n;
        if (dd.n > limit) missing++;
        if (dd.n > 0) rows.push({ yawDeg: Math.round(f.ang * 100) / 100, diffSamples: dd.n, maxDelta: dd.m, noiseSamples: nz ? nz.n : null, queryHiddenGates: f.hid });
      }
      let ctlDetected = null, ctlMax = null;
      if (ctl) { ctlDetected = 0; ctlMax = 0; for (const f of b.map.frames) { const t = nearest(a1.map.frames, f), u = nearest(ctl.map.frames, f); if (!t || !u || f.rects.length === 0) continue; const dd = diffMasked(t.s, u.s, f.rects).n; if (dd > limit) ctlDetected++; if (dd > ctlMax) ctlMax = dd; } }
      out.speeds.push({ positiveControl: ctl ? { framesDetected: ctlDetected, maxMaskedDiff: ctlMax } : null, speed, framesA1: a1.map.frames.length, framesB: b.map.frames.length, framesA2: a2.map.frames.length, steps: a1.frames, compared: comparedFrames, unmatchedBFrames: unmatched, maxNoiseSamples: maxNoise, limit, missingInteriorFrames: missing, worstDiffSamples: worst, framesRuleHidAnything: hidFrames, maxQueryHiddenGates: maxHid, queryStats: qstats.queries, rows: rows.sort((p, q) => q.diffSamples - p.diffSamples).slice(0, 40) });
    }
  } finally {
    sm.render = origRender; R.renderBufferDirect = origRbd; if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom; try { d.setDoorwayQuery(null); d.setDoorwayFlood(null); d.freezeTimeOfDay(null); } catch (e) { /* restoring */ }
  }
  return out;
})()`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const scenarios = SCENARIOS.map((n) => loadScenario(n));
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 600000, url: pinnedSessionUrl(scenarios[0]) });
  let code = 0;
  try {
    for (const sc of scenarios) {
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[moving] ${sc.name}: not pinned`); code = 1; continue; }
      await page.waitForTimeout(3000);
      await page.evaluate(`window.__movingTime = ${sc.pins.timeOfDay}`);
      const res = await page.evaluate(movingTask({ yaw0: yawForCompass(sc.heading), spanDeg: SPAN, speeds: SPEEDS, settleFrames: SETTLE_FRAMES, stride: STRIDE, floor: FLOOR, thresh: THRESH })) as { speeds: Array<Record<string, unknown>> };
      const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: `moving-${sc.name}` });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(res, null, 1));
      let hid = 0;
      for (const s of res.speeds) {
        const q = s.queryStats as Record<string, unknown> | null;
        console.log(`[moving] ${sc.name} ${s.speed} deg/frame: ${s.compared} frames compared, noise max ${s.maxNoiseSamples} samples, limit ${s.limit}, MISSING-INTERIOR frames ${s.missingInteriorFrames}, positive control ${JSON.stringify(s.positiveControl)}, worst diff ${s.worstDiffSamples}, rule hid something in ${s.framesRuleHidAnything} frames (max ${s.maxQueryHiddenGates} gates); latency ${JSON.stringify(q?.latency)} issued ${q?.issued} droppedMoved ${q?.droppedMoved} reopenedMoved ${q?.reopenedMoved} expired ${q?.expired}`);
        if (Number(s.missingInteriorFrames) > 0) code = 1;
        hid += Number(s.framesRuleHidAnything);
      }
      if (hid === 0) { console.log(`[moving] ${sc.name}: the rule hid nothing in any frame, so a zero says nothing`); code = 1; }
      console.log(`[moving] ${sc.name}: wrote ${file}`);
    }
  } finally { await browser.close(); }
  process.exit(code);
}

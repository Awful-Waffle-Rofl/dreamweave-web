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
 * MODE=emerge: the F1-F3 path (see emergeTask): a virtual camera starts where a terrain-hidden doorway is hidden by the rule, turns away until its punch is off screen, moves (without a cut) to a nearby spot
 * with a clear line to the doorway, and turns back. Frame-lockstep A1/B/A2 passes; the missing-interior test is masked to that doorway's rectangle; exit 3 when no emerge pose exists.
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
const MODE = process.env.MODE ?? 'sweep';
const MAX_LAT = Number(process.env.MAX_LAT ?? 24);
const MAX_UP = Number(process.env.MAX_UP ?? 16);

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

export interface EmergeConfig { settleFrames: number; stride: number; floor: number; thresh: number; maxLat: number; maxUp: number; turnDeg: number; turnPerFrame: number; stepM: number; holdFrames: number }

/**
 * The emerge path (review F1/F3): the page-side script. A virtual camera (the camera's updateMatrixWorld applies a scripted pose, so the cull update and the render both see it) goes
 *   S (a terrain-hidden doorway is hidden by the rule) -> turn away in TURN_PER_FRAME steps until the punch is off screen -> move in STEP_M steps (no cut) to V, a spot with a clear
 *   terrain line to the doorway centre and centre + 1 m, found by ray march from S raised and shifted sideways -> turn back -> hold.
 * Passes A1 (rule off), B (rule on), A2 (rule off, noise) run the same frame-indexed path; a frame is compared with the same index of A1, masked to the target doorway's rectangle.
 * Reported per B frame once the doorway is back: the state of the doorway (hidden), whether its line is clear, the masked diff, and the noise. A STALE-HIDE frame is one where B holds
 * the doorway hidden while its line is clear and its punch is on screen (the mechanism, independent of how many pixels it changes).
 */
export function emergeTask(c: EmergeConfig): string {
  return `(async () => {
  const sm = window.__ac.sceneManager, d = window.acDebug, gl = sm.renderer.getContext(), cam = sm.camera;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, S = ${c.stride}, THRESH = ${c.thresh}, PAD = 2;
  const sw = Math.floor(w / S), sh = Math.floor(h / S);
  const raf = () => new Promise((r) => requestAnimationFrame(() => r()));
  const full = new Uint8Array(w * h * 4);
  if (cam.parent && cam.parent.matrixWorld.elements.some((v, i) => Math.abs(v - (i % 5 === 0 ? 1 : 0)) > 1e-9)) return { error: 'the camera has a transformed parent' };
  const qmul = (a, b) => ({ x: a.w * b.x + a.x * b.w + a.y * b.z - a.z * b.y, y: a.w * b.y - a.x * b.z + a.y * b.w + a.z * b.x, z: a.w * b.z + a.x * b.y - a.y * b.x + a.z * b.w, w: a.w * b.w - a.x * b.x - a.y * b.y - a.z * b.z });
  const rot = (q, v) => { const t = { x: 2 * (q.y * v.z - q.z * v.y), y: 2 * (q.z * v.x - q.x * v.z), z: 2 * (q.x * v.y - q.y * v.x) }; return { x: v.x + q.w * t.x + (q.y * t.z - q.z * t.y), y: v.y + q.w * t.y + (q.z * t.x - q.x * t.z), z: v.z + q.w * t.z + (q.x * t.y - q.y * t.x) }; };
  const yawQ = (deg) => { const a = deg * Math.PI / 360; return { x: 0, y: Math.sin(a), z: 0, w: Math.cos(a) }; };
  const proj = (x, y, z) => { cam.updateMatrixWorld(true); const e = cam.matrixWorldInverse.elements, p = cam.projectionMatrix.elements; const vx = e[0] * x + e[4] * y + e[8] * z + e[12], vy = e[1] * x + e[5] * y + e[9] * z + e[13], vz = e[2] * x + e[6] * y + e[10] * z + e[14], vw = e[3] * x + e[7] * y + e[11] * z + e[15]; const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw, cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw, cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw; return cw > 0 ? [cx / cw, cy / cw] : null; };
  // The scripted pose is applied inside updateMatrixWorld: the game's frame loop runs the cull update (which calls it) before sceneManager.render().
  let pose = null;
  const origUMW = cam.updateMatrixWorld;
  cam.updateMatrixWorld = function (force) { if (pose) { this.position.set(pose.px, pose.py, pose.pz); this.quaternion.set(pose.qx, pose.qy, pose.qz, pose.qw); } return origUMW.call(this, force); };
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  const R = sm.renderer; const origRbd = R.renderBufferDirect; let skipCells = false;
  R.renderBufferDirect = function (camera, scene, geometry, material, object, group) { if (skipCells && object.userData && object.userData.cellGeometry === true) return; return origRbd.call(this, camera, scene, geometry, material, object, group); };
  const origRender = sm.render.bind(sm);
  let run = null; // { path, step, frames, target }
  sm.render = function (...a) {
    reseed();
    const r = origRender(...a);
    if (run) {
      const i = run.step;
      const f = { i };
      if (i >= ${c.settleFrames}) {
        const gd = d.doorwayGateDiag();
        const tg = gd.find((g) => Math.abs(g.center[0] - run.target[0]) < 0.3 && Math.abs(g.center[1] - run.target[1]) < 0.3 && Math.abs(g.center[2] - run.target[2]) < 0.3);
        f.present = !!tg; f.onScreen = !!(tg && tg.onScreen); f.hidden = tg ? tg.queryHidden === true : null; f.zeros = tg ? tg.queryZeros : null;
        f.rect = tg && tg.ndc ? [Math.max(0, Math.floor((tg.ndc[0] + 1) / 2 * sw) - PAD), Math.max(0, Math.floor((tg.ndc[1] + 1) / 2 * sh) - PAD), Math.min(sw - 1, Math.ceil((tg.ndc[2] + 1) / 2 * sw) + PAD), Math.min(sh - 1, Math.ceil((tg.ndc[3] + 1) / 2 * sh) + PAD)] : null;
        const lo = d.terrainBlocksLine([run.target, [run.target[0], run.target[1] + 1, run.target[2]]]);
        f.losClear = lo[0] === -1 && lo[1] === -1;
        gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, full);
        const s = new Uint8Array(sw * sh * 3);
        for (let y = 0, o = 0; y < sh; y++) for (let x = 0; x < sw; x++, o += 3) { const j = ((y * S) * w + x * S) * 4; s[o] = full[j]; s[o + 1] = full[j + 1]; s[o + 2] = full[j + 2]; }
        f.s = s;
      }
      run.frames.push(f);
      run.step++;
      pose = run.path[Math.min(run.step, run.path.length - 1)];
    }
    return r;
  };
  const diffMasked = (p, q, rect) => { let n = 0, m = 0; if (!rect) return { n, m }; for (let y = rect[1]; y <= rect[3]; y++) for (let x = rect[0]; x <= rect[2]; x++) { const i = (y * sw + x) * 3; const dd = Math.max(Math.abs(p[i] - q[i]), Math.abs(p[i + 1] - q[i + 1]), Math.abs(p[i + 2] - q[i + 2])); if (dd > THRESH) n++; if (dd > m) m = dd; } return { n, m }; };
  const rule = (on) => { d.setDoorwayFlood(true, false); d.setDoorwayQuery(on ? true : false, false); };
  const out = { w, h };
  try {
    d.freezeTimeOfDay(window.__movingTime ?? 0.5);
    // 1. settle at S with the rule on: which doorways does it hide?
    rule(true);
    cam.updateMatrixWorld(true);
    const S0 = { px: cam.position.x, py: cam.position.y, pz: cam.position.z, qx: cam.quaternion.x, qy: cam.quaternion.y, qz: cam.quaternion.z, qw: cam.quaternion.w };
    pose = S0;
    for (let i = 0; i < ${c.settleFrames}; i++) await raf();
    const gates = d.doorwayGateDiag();
    const hiddenGates = gates.filter((g) => g.queryHidden === true && g.onScreen);
    out.startGates = gates.length; out.startHidden = hiddenGates.length;
    const q0 = { x: S0.qx, y: S0.qy, z: S0.qz, w: S0.qw };
    const right = rot(q0, { x: 1, y: 0, z: 0 });
    // 2. the emerge spot: shift sideways and raise S until the terrain no longer blocks the line to the doorway centre or centre + 1 m, and the doorway is still on screen facing S's way.
    let best = null;
    const here = { x: S0.px, y: S0.py, z: S0.pz };
    for (const g of hiddenGates) {
      for (let lat = -${c.maxLat}; lat <= ${c.maxLat}; lat += 4) for (let up = 0; up <= ${c.maxUp}; up += 1) {
        pose = null; cam.position.set(here.x + right.x * lat, here.y + up, here.z + right.z * lat);
        const lo = d.terrainBlocksLine([g.center, [g.center[0], g.center[1] + 1, g.center[2]]]);
        if (lo[0] !== -1 || lo[1] !== -1) continue;
        pose = { px: cam.position.x, py: cam.position.y, pz: cam.position.z, qx: S0.qx, qy: S0.qy, qz: S0.qz, qw: S0.qw };
        cam.quaternion.set(S0.qx, S0.qy, S0.qz, S0.qw);
        const n = proj(g.center[0], g.center[1], g.center[2]);
        if (!n || Math.abs(n[0]) > 0.8 || Math.abs(n[1]) > 0.8) continue;
        const cost = Math.abs(lat) * 0.5 + up + g.dist * 0.05;
        if (!best || cost < best.cost) best = { cost, lat, up, gate: g, pos: { x: cam.position.x, y: cam.position.y, z: cam.position.z } };
      }
    }
    pose = S0; cam.position.set(S0.px, S0.py, S0.pz); cam.quaternion.set(S0.qx, S0.qy, S0.qz, S0.qw);
    if (!best) { out.error = 'no emerge pose: no hidden doorway has a clear line within ' + ${c.maxLat} + ' m sideways and ' + ${c.maxUp} + ' m up'; return out; }
    out.target = { center: best.gate.center, dist: best.gate.dist, cellIds: best.gate.cellIds.length, lateral: best.lat, up: best.up, from: here, to: best.pos };
    // 3. the path: hold S, turn away, move to V, turn back, hold.
    const tgt = best.gate.center;
    const path = [];
    const at = (pos, yawDeg) => { const q = qmul(yawQ(yawDeg), q0); return { px: pos.x, py: pos.y, pz: pos.z, qx: q.x, qy: q.y, qz: q.z, qw: q.w }; };
    for (let i = 0; i < ${c.settleFrames}; i++) path.push(at(here, 0));
    const turnFrames = Math.ceil(${c.turnDeg} / ${c.turnPerFrame});
    for (let i = 1; i <= turnFrames; i++) path.push(at(here, i * ${c.turnPerFrame}));
    const dist = Math.hypot(best.pos.x - here.x, best.pos.y - here.y, best.pos.z - here.z);
    const moveFrames = Math.max(1, Math.ceil(dist / ${c.stepM}));
    for (let i = 1; i <= moveFrames; i++) { const f = i / moveFrames; path.push(at({ x: here.x + (best.pos.x - here.x) * f, y: here.y + (best.pos.y - here.y) * f, z: here.z + (best.pos.z - here.z) * f }, ${c.turnDeg})); }
    for (let i = turnFrames - 1; i >= 0; i--) path.push(at(best.pos, i * ${c.turnPerFrame}));
    for (let i = 0; i < ${c.holdFrames}; i++) path.push(at(best.pos, 0));
    out.pathFrames = path.length; out.settleFrames = ${c.settleFrames}; out.turnFrames = turnFrames; out.moveFrames = moveFrames; out.moveDistance = dist;
    const pass = async (on, ctl) => {
      rule(on); skipCells = !!ctl;
      pose = path[0]; run = { path, step: 0, frames: [], target: tgt };
      while (run.step < path.length) await raf();
      const fr = run.frames; run = null; skipCells = false;
      return fr;
    };
    const a1 = await pass(false), b = await pass(true), qstats = d.setDoorwayQuery(), a2 = await pass(false), ctl = await pass(false, true);
    let noise = 0;
    for (let i = ${c.settleFrames}; i < path.length; i++) if (a1[i] && a2[i] && a1[i].s && a2[i].s && a1[i].rect) noise = Math.max(noise, diffMasked(a1[i].s, a2[i].s, a1[i].rect).n);
    const limit = Math.max(${c.floor}, 3 * noise);
    const rows = []; let missing = 0, stale = 0, gapFrames = 0, ctlDetected = 0, reentry = null, framesVisible = 0;
    const moveEnd = ${c.settleFrames} + turnFrames + moveFrames;
    for (let i = ${c.settleFrames}; i < path.length; i++) {
      const A = a1[i], B = b[i], C = ctl[i];
      if (!A || !B) continue;
      if (!B.present) gapFrames++;
      const dd = A.rect && B.s && A.s ? diffMasked(A.s, B.s, A.rect) : { n: 0, m: 0 };
      const nz = A.rect && a2[i] && a2[i].s ? diffMasked(A.s, a2[i].s, A.rect) : { n: 0, m: 0 };
      const cd = A.rect && C && C.s ? diffMasked(A.s, C.s, A.rect).n : 0;
      const post = i >= moveEnd;
      const isStale = B.present && B.onScreen && B.hidden === true && A.losClear === true;
      if (post && A.onScreen) framesVisible++;
      if (post && A.onScreen && dd.n > limit) missing++;
      if (post && isStale) stale++;
      if (post && A.onScreen && cd > limit) ctlDetected++;
      if (post && A.onScreen && reentry === null) reentry = { i, hiddenInB: B.hidden, zerosInB: B.zeros, losClear: A.losClear, diffSamples: dd.n };
      if (post || !B.present) rows.push({ i, post, present: B.present, onScreen: B.onScreen, hidden: B.hidden, zeros: B.zeros, losClear: A.losClear, diffSamples: dd.n, noiseSamples: nz.n, controlSamples: cd });
    }
    out.result = { maxNoiseSamples: noise, limit, framesBackOnScreen: framesVisible, framesGapOffScreen: gapFrames, missingInteriorFrames: missing, staleHideFrames: stale, positiveControlDetected: ctlDetected, firstFrameBack: reentry, queryStats: qstats.queries };
    out.rows = rows.slice(0, 120);
  } finally {
    pose = null; run = null; skipCells = false;
    cam.updateMatrixWorld = origUMW; sm.render = origRender; R.renderBufferDirect = origRbd;
    if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom;
    try { d.setDoorwayQuery(null); d.setDoorwayFlood(null); d.freezeTimeOfDay(null); } catch (e) { /* restoring */ }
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
      if (MODE === 'emerge') {
        const er = await page.evaluate(emergeTask({ settleFrames: SETTLE_FRAMES, stride: STRIDE, floor: FLOOR, thresh: THRESH, maxLat: MAX_LAT, maxUp: MAX_UP, turnDeg: 100, turnPerFrame: 2.5, stepM: 0.25, holdFrames: 40 })) as Record<string, unknown>;
        const efile = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: `emerge-${sc.name}` });
        mkdirSync(dirname(efile), { recursive: true });
        writeFileSync(efile, JSON.stringify(er, null, 1));
        if (er.error) { console.log(`[emerge] ${sc.name}: ${er.error}`); code = 3; continue; }
        const r = er.result as Record<string, unknown>;
        console.log(`[emerge] ${sc.name}: target ${JSON.stringify(er.target)}; path ${er.pathFrames} frames (turn ${er.turnFrames}, move ${er.moveFrames} over ${(er.moveDistance as number).toFixed(1)} m); ${er.startHidden} of ${er.startGates} doorways hidden at the start`);
        console.log(`[emerge] ${sc.name}: frames off screen ${r.framesGapOffScreen}, frames back on screen ${r.framesBackOnScreen}, STALE-HIDE frames ${r.staleHideFrames}, MISSING-INTERIOR frames ${r.missingInteriorFrames} (limit ${r.limit}, noise ${r.maxNoiseSamples}), positive control detected in ${r.positiveControlDetected}; first frame back ${JSON.stringify(r.firstFrameBack)}`);
        console.log(`[emerge] ${sc.name}: wrote ${efile}`);
        if (Number(r.missingInteriorFrames) > 0 || Number(r.staleHideFrames) > 0) code = 1;
        continue;
      }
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

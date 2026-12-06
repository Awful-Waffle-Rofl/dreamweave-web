/**
 * probe-doorway-rule1-diff - what is visible past a closed door (docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md, rule 1).
 *
 * At the scenario's pose (default town-40fps) with the flood on and every frozen render identical, it renders A (the closed-door rule off) and B (on),
 * lists every pixel that differs and, for each (up to LIMIT): its final colours, the draw that leaves it at its final value in A (a render limited to the first k
 * draws, binary-searched, as tools/lib/inline-ab.ts does) with the object's path, id, userData cell keys, the material and, for a ShaderMaterial, its
 * uniforms and sampler names; the same in B; whether that object drew in B; the doorway punches whose screen rectangle holds the pixel (with their cells
 * and the doors the rule paired); and the objects drawn in A but not in B near it (what the rule hid). Then, per object the rule hid, the number of pixels
 * of the A render that change when only that object is hidden in A: 0 means the hide removes no pixel (the census sample was overdrawn).
 * Output: ~/perf-lab/probes/doorway-cull-ab-<utc>-rule1-diff-<scenario>.json. Open the page with `--param debug=1` on a production build.
 * Env: SCENARIOS=town-40fps; LIMIT=40 (pixels analysed).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { enterWorld, sessionArgs } from './lib/game-session.ts';
import { pinnedSessionUrl, probeOutFile } from './lib/doorway-cull-ab-session.ts';
import { gotoScenarioTask, loadScenario } from './lib/perf-scenario.ts';

const SCENARIOS = (process.env.SCENARIOS ?? 'town-40fps').split(',').map((x) => x.trim()).filter(Boolean);
const LIMIT = Number(process.env.LIMIT ?? 40);
const TRACE = Number(process.env.TRACE ?? 2);

/** The page-side analysis. A string: it runs in the game page, where none of this file's identifiers exist. */
export function rule1DiffTask(limit: number, trace = 2): string {
  return `(() => {
  const sm = window.__ac.sceneManager, gl = sm.renderer.getContext(), R = sm.renderer, d = window.acDebug;
  const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
  const perf = window.performance, realNow = perf.now.bind(perf), realDate = Date.now, realRandom = Math.random;
  const t0 = realNow(), d0 = realDate();
  let seed = 0; const reseed = () => { seed = 0x9e3779b9; };
  const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true }); Date.now = () => d0; Math.random = seeded;
  const setRule = (b) => { d.setDoorwayFlood(true, false); d.setDoorClose(b ? true : false, false); };
  const PRE = 3;
  const render = () => { reseed(); sm.render(); };
  const grab = () => { for (let i = 0; i < PRE; i++) render(); render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return px; };
  const chain = (o) => { const p = []; for (let q = o; q && p.length < 7; q = q.parent) p.unshift((q.name || q.type) + '#' + q.id); return p.join('/'); };
  const matInfo = (m) => {
    if (!m) return null;
    const out = { type: m.type, name: m.name || '', transparent: m.transparent, depthTest: m.depthTest, depthWrite: m.depthWrite, blending: m.blending, stencilWrite: m.stencilWrite, stencilFunc: m.stencilFunc };
    if (m.isShaderMaterial) {
      out.uniforms = Object.keys(m.uniforms || {}).slice(0, 40);
      const fs = m.fragmentShader || '';
      out.samplers = [...new Set((fs.match(/uniform\\s+(?:highp\\s+|mediump\\s+|lowp\\s+)?sampler\\w+\\s+\\w+/g) || []).map((s) => s.replace(/uniform\\s+(highp\\s+|mediump\\s+|lowp\\s+)?/, '')))].slice(0, 20);
      out.fragCoord = /gl_FragCoord/.test(fs); out.fragLen = fs.length;
      out.head = fs.slice(0, 160).replace(/\\s+/g, ' ');
    }
    return out;
  };
  const objInfo = (o, material) => {
    if (!o) return null;
    const u = {}; for (const k of Object.keys(o.userData || {}).slice(0, 12)) { const v = o.userData[k]; u[k] = typeof v === 'object' ? '[obj]' : v; }
    let cellKey = null; for (let q = o; q && cellKey === null; q = q.parent) { const c = q.userData && (q.userData.objCellId ?? q.userData.cellId); if (c !== undefined) cellKey = c; }
    return { id: o.id, path: chain(o), type: o.type, renderOrder: o.renderOrder, castShadow: o.castShadow === true, userData: u, cellKey, material: matInfo(material) };
  };
  // Draw lists: every renderBufferDirect call of one render, in order.
  const rbd = R.renderBufferDirect;
  let limit = Infinity, n = 0; const order = []; const skip = new Set();
  R.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
    // Hiding an object by its draw (not by .visible: the doorway cull rewrites .visible at every render's update, so a flag set from here is undone before the draw).
    if (skip.size > 0 && skip.has(object)) return;
    const k = n++;
    if (limit === Infinity) order.push({ object, material, target: R.getRenderTarget() });
    if (k < limit) return rbd.call(this, camera, scene, geometry, material, object, group);
  };
  const drawList = () => { order.length = 0; limit = Infinity; n = 0; render(); return order.slice(); };
  // The scene is drawn into an offscreen target and a full-screen grade pass writes the default framebuffer last, so the default framebuffer's last writer is always that pass.
  // The scene's own writers are found on the target most draws went to.
  const mainTarget = (list) => { const c = new Map(); for (const e of list) if (e.target) c.set(e.target, (c.get(e.target) || 0) + 1); let best = null, bn = 0; for (const [t, k] of c) if (k > bn) { best = t; bn = k; } return best; };
  const half = (v) => { const e = (v >> 10) & 31, m = v & 1023, sg = (v >> 15) ? -1 : 1; return e === 0 ? sg * Math.pow(2, -14) * (m / 1024) : e === 31 ? (m ? NaN : sg * Infinity) : sg * Math.pow(2, e - 15) * (1 + m / 1024); };
  const rtBuf = (T, count) => T.texture.type === 1016 ? new Uint16Array(count * 4) : T.texture.type === 1015 ? new Float32Array(count * 4) : new Uint8Array(count * 4);
  const rtVal = (T, buf, i) => T.texture.type === 1016 ? [half(buf[i]), half(buf[i + 1]), half(buf[i + 2])].map((v) => Math.round(v * 255)) : T.texture.type === 1015 ? [buf[i], buf[i + 1], buf[i + 2]].map((v) => Math.round(v * 255)) : [buf[i], buf[i + 1], buf[i + 2]];
  const readRT = (T) => { const buf = rtBuf(T, T.width * T.height); R.readRenderTargetPixels(T, 0, 0, T.width, T.height, buf); return buf; };
  try {
    setRule(true); grab(); setRule(false); grab(); // warm both sides
    setRule(false); const A = grab(); const listA = drawList();
    setRule(true); const B = grab(); const listB = drawList();
    setRule(false);
    const diff = [];
    for (let i = 0, p = 0; i < A.length; i += 4, p++) {
      let dd = 0; for (let k = 0; k < 3; k++) dd = Math.max(dd, Math.abs(A[i + k] - B[i + k]));
      if (dd) diff.push({ x: p % w, y: (p / w) | 0, a: [A[i], A[i + 1], A[i + 2]], b: [B[i], B[i + 1], B[i + 2]], d: dd });
    }
    const drawnA = new Set(listA.map((e) => e.object.id)), drawnB = new Set(listB.map((e) => e.object.id));
    const TA = mainTarget(listA), TB = mainTarget(listB);
    let rtInfo = null; let rtA = null, rtB = null;
    if (TA && TB && TA === TB) {
      setRule(false); render(); rtA = readRT(TA);
      setRule(true); render(); rtB = readRT(TB);
      setRule(false);
      const rtd = []; let x0 = 1e9, y0 = 1e9, x1 = -1, y1 = -1;
      for (let i = 0, p = 0; i < rtA.length; i += 4, p++) {
        if (rtA[i] !== rtB[i] || rtA[i + 1] !== rtB[i + 1] || rtA[i + 2] !== rtB[i + 2]) { const x = p % TA.width, y = (p / TA.width) | 0; if (rtd.length < 4000) rtd.push([x, y]); x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y); }
      }
      rtInfo = { width: TA.width, height: TA.height, type: TA.texture.type, samples: TA.samples, diffPixels: rtd.length, bbox: rtd.length ? [x0, y0, x1, y1] : null, firstDiff: rtd.slice(0, 40) };
    }
    const hiddenObjs = []; const seen = new Set();
    for (const e of listA) if (!drawnB.has(e.object.id) && !seen.has(e.object.id)) { seen.add(e.object.id); hiddenObjs.push(e.object); }
    const shownObjs = []; const seen2 = new Set();
    for (const e of listB) if (!drawnA.has(e.object.id) && !seen2.has(e.object.id)) { seen2.add(e.object.id); shownObjs.push(e.object); }
    // The doorway punches (gate diag) for the pixel -> gate map.
    setRule(true); render();
    const gates = d.doorwayGateDiag();
    setRule(false); render();
    const eq = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
    const one = new Uint8Array(4);
    const pixelAt = (x, y, k) => { limit = k; n = 0; reseed(); sm.render(); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one); return [one[0], one[1], one[2]]; };
    const writer = (x, y) => {
      order.length = 0; limit = Infinity; n = 0;
      reseed(); sm.render(); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one);
      const fin = [one[0], one[1], one[2]]; const seq = order.slice(); const total = seq.length;
      let lo = 0, hi = total;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (eq(pixelAt(x, y, mid), fin)) hi = mid; else lo = mid + 1; }
      limit = Infinity;
      const wr = lo > 0 ? seq[lo - 1] : null;
      return { draws: total, k: lo, final: fin, before: lo > 0 ? pixelAt(x, y, lo - 1) : null, writer: wr ? objInfo(wr.object, wr.material) : null, writerDrawnInOther: null, _obj: wr ? wr.object : null };
    };
    const rtPixelAt = (T, x, y, k) => { limit = k; n = 0; reseed(); sm.render(); const buf = rtBuf(T, 1); R.readRenderTargetPixels(T, x, y, 1, 1, buf); return rtVal(T, buf, 0); };
    const rtWriter = (T, x, y) => {
      order.length = 0; limit = Infinity; n = 0; reseed(); sm.render();
      const seq = order.slice(); const total = seq.length;
      const buf = rtBuf(T, 1); R.readRenderTargetPixels(T, x, y, 1, 1, buf); const fin = rtVal(T, buf, 0);
      let lo = 0, hi = total;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (eq(rtPixelAt(T, x, y, mid), fin)) hi = mid; else lo = mid + 1; }
      limit = Infinity;
      const wr = lo > 0 ? seq[lo - 1] : null;
      return { draws: total, k: lo, final: fin, before: lo > 0 ? rtPixelAt(T, x, y, lo - 1) : null, writer: wr ? objInfo(wr.object, wr.material) : null, _obj: wr ? wr.object : null };
    };
    const rows = [];
    const pick = diff.length <= ${limit} ? diff : diff.filter((_, i) => i % Math.ceil(diff.length / ${limit}) === 0);
    for (const p of pick) {
      const nx = (p.x + 0.5) / w * 2 - 1, ny = (p.y + 0.5) / h * 2 - 1;
      setRule(false); const wa = writer(p.x, p.y);
      setRule(true); const wb = writer(p.x, p.y);
      setRule(false);
      let rt = null;
      if (TA && TA === TB) {
        const rx = Math.min(TA.width - 1, Math.floor((p.x + 0.5) * TA.width / w)), ry = Math.min(TA.height - 1, Math.floor((p.y + 0.5) * TA.height / h));
        const i = (ry * TA.width + rx) * 4;
        setRule(false); const ra = rtWriter(TA, rx, ry);
        setRule(true); const rb = rtWriter(TB, rx, ry);
        setRule(false);
        rt = { x: rx, y: ry, a: rtVal(TA, rtA, i), b: rtVal(TB, rtB, i), same: eq(rtVal(TA, rtA, i), rtVal(TB, rtB, i)), writerA: ra.writer, kA: ra.k + '/' + ra.draws, beforeA: ra.before,
          writerB: rb.writer, kB: rb.k + '/' + rb.draws, sameWriter: !!(ra.writer && rb.writer && ra.writer.id === rb.writer.id), writerDrawnInB: ra._obj ? drawnB.has(ra._obj.id) : null };
      }
      const inGates = gates.filter((g) => g.ndc && nx >= g.ndc[0] && nx <= g.ndc[2] && ny >= g.ndc[1] && ny <= g.ndc[3]).map((g) => ({ i: g.i, dist: g.dist, doorBlocked: g.doorBlocked, doorRoots: g.doorRoots, cellIds: g.cellIds, ndc: g.ndc }));
      rows.push({ x: p.x, y: p.y, a: p.a, b: p.b, d: p.d, nearestGateNdcDist: gates.length ? Math.min(...gates.filter((g) => g.ndc).map((g) => Math.max(g.ndc[0] - nx, nx - g.ndc[2], g.ndc[1] - ny, ny - g.ndc[3], 0))) : null,
        writerA: wa.writer, beforeA: wa.before, kA: wa.k + '/' + wa.draws, writerB: wb.writer, beforeB: wb.before, kB: wb.k + '/' + wb.draws,
        sameWriter: !!(wa.writer && wb.writer && wa.writer.id === wb.writer.id), writerDrawnInB: wa._obj ? drawnB.has(wa._obj.id) : null, rt, gates: inGates });
    }
    // Per target: how many draws each pass made in A and B (a shadow pass, the scene, the post passes), and what B drew into a target that A did not (or the reverse).
    const perTarget = (list) => { const m = new Map(); for (const e of list) { const k = e.target ? (e.target.name || 'rt' + e.target.width + 'x' + e.target.height + 's' + e.target.samples) : 'screen'; m.set(k, (m.get(k) || 0) + 1); } return Object.fromEntries(m); };
    const targets = { A: perTarget(listA), B: perTarget(listB) };
    const keyOf = (e) => (e.target ? e.target.uuid : 'screen') + ':' + e.object.id;
    const setA = new Set(listA.map(keyOf)), setB = new Set(listB.map(keyOf));
    const passDiff = { onlyA: listA.filter((e) => !setB.has(keyOf(e))).slice(0, 80).map((e) => ({ target: e.target ? (e.target.name || e.target.width + 'x' + e.target.height) : 'screen', path: chain(e.object) })),
      onlyB: listB.filter((e) => !setA.has(keyOf(e))).slice(0, 80).map((e) => ({ target: e.target ? (e.target.name || e.target.width + 'x' + e.target.height) : 'screen', path: chain(e.object) })) };
    // A write trace of the first TRACE diff pixels on the scene target: every draw after which the pixel's value changed, in A and in B.
    const traces = [];
    if (TA && TA === TB && rtInfo && rtInfo.firstDiff.length) {
      const picks = [rtInfo.firstDiff[0], rtInfo.firstDiff[rtInfo.firstDiff.length - 1]].slice(0, ${trace});
      for (const [tx, ty] of picks) {
        const one2 = {};
        for (const side of ['A', 'B']) {
          setRule(side === 'B');
          order.length = 0; limit = Infinity; n = 0; reseed(); sm.render(); const seq = order.slice();
          const chg = []; let prev = null;
          for (let k = 0; k <= seq.length; k++) {
            const v = rtPixelAt(TA, tx, ty, k);
            if (!prev || !eq(v, prev)) { const e = k > 0 ? seq[k - 1] : null; chg.push({ k, v, target: e && e.target ? (e.target === TA ? 'scene' : e.target.name || e.target.width + 'x' + e.target.height) : null, path: e ? chain(e.object) : null, ro: e ? e.object.renderOrder : null }); prev = v; }
          }
          limit = Infinity; one2[side] = { draws: seq.length, changes: chg.slice(-14) };
        }
        setRule(false);
        traces.push({ x: tx, y: ty, ...one2 });
      }
    }
    // Per object the rule hid: the pixels of the A render that change when only it is hidden in A.
    setRule(false); const base = grab(); const rtBase = TA && TA === TB ? readRT(TA) : null;
    const effects = [];
    for (const o of hiddenObjs.slice(0, 80)) {
      skip.clear(); skip.add(o);
      let g2, rtCh = null;
      try { g2 = grab(); if (rtBase) { const q = readRT(TA); rtCh = 0; for (let i = 0; i < q.length; i += 4) if (q[i] !== rtBase[i] || q[i + 1] !== rtBase[i + 1] || q[i + 2] !== rtBase[i + 2]) rtCh++; } } finally { skip.clear(); }
      let ch = 0; for (let i = 0; i < base.length; i += 4) if (base[i] !== g2[i] || base[i + 1] !== g2[i + 1] || base[i + 2] !== g2[i + 2]) ch++;
      effects.push({ id: o.id, path: chain(o), cellKey: objInfo(o, null).cellKey, pixelsChanged: ch, sceneTargetPixelsChanged: rtCh });
    }
    // All of the rule's hidden objects hidden together in A (by draw): the diff against A, and how many of the A-vs-B diff pixels it reproduces exactly.
    let together = null;
    { skip.clear(); for (const o of hiddenObjs) skip.add(o); let g3, q3 = null;
      try { g3 = grab(); if (rtBase) q3 = readRT(TA); } finally { skip.clear(); }
      let ch = 0, same = 0; for (let i = 0; i < base.length; i += 4) { if (base[i] !== g3[i] || base[i + 1] !== g3[i + 1] || base[i + 2] !== g3[i + 2]) ch++; }
      for (const p of diff) { const i = (p.y * w + p.x) * 4; if (g3[i] === B[i] && g3[i + 1] === B[i + 1] && g3[i + 2] === B[i + 2]) same++; }
      let rc = null, rsame = null; if (q3) { rc = 0; for (let i = 0; i < q3.length; i += 4) if (q3[i] !== rtBase[i] || q3[i + 1] !== rtBase[i + 1] || q3[i + 2] !== rtBase[i + 2]) rc++; rsame = 0; for (const [tx, ty] of rtInfo.firstDiff) { const i = (ty * TA.width + tx) * 4; if (q3[i] === rtB[i] && q3[i + 1] === rtB[i + 1] && q3[i + 2] === rtB[i + 2]) rsame++; } }
      together = { pixelsChanged: ch, diffPixelsReproducedExactly: same, ofDiffPixels: diff.length, sceneTargetPixelsChanged: rc, sceneTargetDiffReproduced: rsame, ofSceneTargetDiff: rtInfo ? rtInfo.firstDiff.length : null }; }
    // Where the doors are on the screen: each door root a gate paired (its world box projected), for the pixel-in-door-box question.
    const doorBoxes = [];
    try {
      const names = new Set(); for (const g of gates) for (const nm of g.doorRoots || []) names.add(nm);
      const cam = sm.camera; const v = { x: 0, y: 0, z: 0 };
      const proj = (x, y, z) => { const e = cam.matrixWorldInverse.elements, p = cam.projectionMatrix.elements; const vx = e[0] * x + e[4] * y + e[8] * z + e[12], vy = e[1] * x + e[5] * y + e[9] * z + e[13], vz = e[2] * x + e[6] * y + e[10] * z + e[14], vw = e[3] * x + e[7] * y + e[11] * z + e[15]; const cx = p[0] * vx + p[4] * vy + p[8] * vz + p[12] * vw, cy = p[1] * vx + p[5] * vy + p[9] * vz + p[13] * vw, cw = p[3] * vx + p[7] * vy + p[11] * vz + p[15] * vw; return cw > 0 ? [cx / cw, cy / cw] : null; };
      cam.updateMatrixWorld(); const scene = sm.scene;
      if (scene) scene.traverse((o) => { if (names.has(o.name) && o.parent && !doorBoxes.some((q) => q.name === o.name)) {
        let x0 = 1e9, y0 = 1e9, z0 = 1e9, x1 = -1e9, y1 = -1e9, z1 = -1e9;
        o.updateWorldMatrix(true, true);
        o.traverse((m) => { if (m.isMesh && m.geometry) { if (!m.geometry.boundingBox) m.geometry.computeBoundingBox(); const bb = m.geometry.boundingBox; for (const cx of [bb.min.x, bb.max.x]) for (const cy of [bb.min.y, bb.max.y]) for (const cz of [bb.min.z, bb.max.z]) { const e = m.matrixWorld.elements; const wx = e[0] * cx + e[4] * cy + e[8] * cz + e[12], wy = e[1] * cx + e[5] * cy + e[9] * cz + e[13], wz = e[2] * cx + e[6] * cy + e[10] * cz + e[14]; x0 = Math.min(x0, wx); y0 = Math.min(y0, wy); z0 = Math.min(z0, wz); x1 = Math.max(x1, wx); y1 = Math.max(y1, wy); z1 = Math.max(z1, wz); } } });
        if (x0 < 1e8) { let nx0 = 9, ny0 = 9, nx1 = -9, ny1 = -9; for (const X of [x0, x1]) for (const Y of [y0, y1]) for (const Z of [z0, z1]) { const q = proj(X, Y, Z); if (q) { nx0 = Math.min(nx0, q[0]); ny0 = Math.min(ny0, q[1]); nx1 = Math.max(nx1, q[0]); ny1 = Math.max(ny1, q[1]); } }
          doorBoxes.push({ name: o.name, worldBox: [x0, y0, z0, x1, y1, z1].map((n) => Math.round(n * 100) / 100), ndc: [nx0, ny0, nx1, ny1].map((n) => Math.round(n * 1000) / 1000), px: [Math.round((nx0 + 1) / 2 * w), Math.round((ny0 + 1) / 2 * h), Math.round((nx1 + 1) / 2 * w), Math.round((ny1 + 1) / 2 * h)] }); } } });
    } catch (e) { doorBoxes.push({ error: String(e) }); }
    // Which of the A-vs-B diff pixels does hiding all of the rule's hidden objects together reproduce (they are B's diff by construction); and does hiding none of them reproduce it?
    return { w, h, rtInfo, targets, passDiff, traces, together, doorBoxes, diffPixels: diff.length, maxD: diff.reduce((m, p) => Math.max(m, p.d), 0), analysed: rows.length, hiddenObjects: hiddenObjs.length, shownObjects: shownObjs.length,
      hiddenSample: hiddenObjs.slice(0, 30).map((o) => objInfo(o, null)), rows, effects: effects.sort((p, q) => q.pixelsChanged - p.pixelsChanged), gates: gates.map((g) => ({ i: g.i, dist: g.dist, doorBlocked: g.doorBlocked, doorRoots: g.doorRoots, cellIds: g.cellIds, ndc: g.ndc })) };
  } finally {
    R.renderBufferDirect = rbd; limit = Infinity;
    if (Object.prototype.hasOwnProperty.call(perf, 'now')) delete perf.now; Date.now = realDate; Math.random = realRandom;
    try { d.setDoorClose(null); d.setDoorwayFlood(null); } catch (e) { /* restoring */ }
  }
})()`;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const scenarios = SCENARIOS.map((n) => loadScenario(n));
  const { browser, page } = await enterWorld({ gpu: true, attach: sessionArgs().attach, timeoutMs: 420000, url: pinnedSessionUrl(scenarios[0]) });
  let code = 0;
  try {
    for (const sc of scenarios) {
      const g = await gotoScenarioTask(page, sc);
      if (!g.arrived || !g.report?.held) { console.log(`[rule1-diff] ${sc.name}: not pinned`); code = 1; continue; }
      await page.waitForTimeout(3000);
      const res = await page.evaluate(rule1DiffTask(LIMIT, TRACE)) as Record<string, unknown>;
      const file = probeOutFile({ stamp: new Date().toISOString().replace(/[:.]/g, '-'), tag: `rule1-diff-${sc.name}` });
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(res, null, 1));
      console.log(`[rule1-diff] ${sc.name}: ${res.diffPixels} diff pixels (max ${res.maxD}), ${res.analysed} analysed, the rule hid ${res.hiddenObjects} objects (showed ${res.shownObjects}); wrote ${file}`);
    }
  } finally { await browser.close(); }
  process.exit(code);
}

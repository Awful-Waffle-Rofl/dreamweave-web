/**
 * acgl2-live-lightdump: dump every lighting input and term for a few env-cell vertices on BOTH renderers of the live client (debug build), so the first
 * input where three.js and acgl2 diverge can be read off one JSON file.
 *
 *   bash tools/acgl2-live-twin.sh npx tsx tools/acgl2-live-lightdump.ts [--scenario inn-a9b4] [--label innlight] [--runs-dir runs-acgl2] [--settle-ms 8000]
 *
 * Sequence: goto + settle, then with acgl2 OFF (three draws) and the viewer light on / forced off, dump the nearest wall, floor and ceiling vertices of the
 * env cells around the camera: world position and normal, the ambient the cell program holds (`ambientLightColor` x `acAmbientScale`), every enabled point
 * light with its class (static / viewer / other dynamic) and its term at the vertex, the sums and the clamped result. Then with acgl2 ON, the same vertices
 * (matched by cell id and world position in the bake cache): the baked colour the arena holds, the Frame ambient, the static pool, the viewer light, the
 * recomputed static sum (a check of the bake) and the clamped result. The per-light formulas here are the shaders' (retail `calc_point_light` @ 0059c8b0 for a
 * static light, `config_hardware_light` @ 0059ad30 for a dynamic one), written out once more so a bug in a shared helper cannot hide.
 * Output: `<runs-dir>/<label>/lightdump.json`. Exit 0, or 3 when the page has no acgl2 contract. Needs `__ac.acgl2.debugInstance` (a debug page).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DEFAULT_RUNS_DIR, defaultDeps } from './perf-ablate.ts';
import { gotoFailureText } from './lib/perf-scenario.ts';
import { FINISH_INSTALL_JS, INSTALL_TWIN_JS } from './lib/pixel-twin-lib.ts';

/** The retail terms as page JS (shared by both dumps). `L` = { pos, col (raw 0..1), intensity, falloff }; vectors are plain arrays. */
export const TERMS_JS = `
const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a) => Math.sqrt(dot(a, a));
const clamp01 = (x) => Math.min(1, Math.max(0, x));
const staticTerm = (v, n, L) => {
  const D = sub(L.pos, v), d = len(D), range = L.falloff * 1.3;
  if (!(d < range) || d <= 0) return [0, 0, 0];
  const wrap = (dot(n, D) / d + 0.5) / 1.5;
  if (!(wrap > 0)) return [0, 0, 0];
  const f = (1 - d / range) * L.intensity * wrap / (d * d > 1 ? d * d : 1);
  return [Math.min(L.col[0], f * L.col[0]), Math.min(L.col[1], f * L.col[1]), Math.min(L.col[2], f * L.col[2])];
};
const hardTerm = (v, n, L) => {
  const D = sub(L.pos, v), d = len(D);
  if (!(d < L.falloff * 1.5) || d <= 0) return [0, 0, 0];
  const f = L.intensity * Math.max(0, dot(n, D) / d) / d;
  return [L.col[0] * f, L.col[1] * f, L.col[2] * f];
};
const add3 = (a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
`;

/** Three side. Picks the nearest camera-facing wall / floor / ceiling vertex (1.5..10 m) of the env cell meshes and computes every term from the scene's own lights. */
export const THREE_DUMP_JS = `(() => {
  ${TERMS_JS}
  const ac = window.__ac, sm = ac.sceneManager, scene = sm.scene, cam = sm.camera;
  const ce = cam.matrixWorld.elements, camPos = [ce[12], ce[13], ce[14]];
  const vis = (o) => { for (let n = o; n; n = n.parent) if (!n.visible) return false; return true; };
  const lights = [];
  const ambients = [];
  scene.traverse((o) => {
    if (o.isAmbientLight) ambients.push({ name: o.name, col: [o.color.r, o.color.g, o.color.b], intensity: o.intensity, visible: vis(o) });
    if (!o.isPointLight) return;
    const p = o.getWorldPosition(o.position.clone());
    const on = vis(o) && o.intensity > 0 && o.distance > 0;
    const cls = o.userData.viewerLight ? 'viewer' : (o.decay < 0 ? 'static' : 'dynamic');
    lights.push({ cls, on, pos: [p.x, p.y, p.z], col: [o.color.r, o.color.g, o.color.b], intensity: cls === 'static' ? -o.decay : o.intensity, falloff: o.distance / 1.5, decay: o.decay, name: o.name });
  });
  const live = lights.filter((l) => l.on);
  const cats = { wall: null, floor: null, ceiling: null };
  const meshInfo = [];
  let ambientU = null;
  scene.traverse((g) => {
    if (!g.name || !/^envcell_[0-9a-f]{8}$/.test(g.name)) return;
    g.updateWorldMatrix(true, true);
    g.traverse((m) => {
      if (!m.isMesh || m.isInstancedMesh || !m.geometry || !m.geometry.attributes.position || !m.geometry.attributes.normal) return;
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      let u = null;
      for (const mat of mats) { const pr = mat && sm.renderer.properties.get(mat); if (pr && pr.uniforms && pr.uniforms.ambientLightColor) { u = pr.uniforms; break; } }
      const isCell = m.userData.cellGeometry === true;
      if (isCell && u && u.ambientLightColor && !ambientU) ambientU = { ambientLightColor: Array.from(u.ambientLightColor.value), acAmbientScale: u.acAmbientScale ? u.acAmbientScale.value : null };
      if (!isCell || !vis(m)) return;
      const P = m.geometry.attributes.position, N = m.geometry.attributes.normal, e = m.matrixWorld.elements;
      meshInfo.push({ cell: g.name, mesh: m.name, verts: P.count, uniformsSeen: !!u });
      for (let i = 0; i < P.count; i++) {
        const x = P.getX(i), y = P.getY(i), z = P.getZ(i), nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
        const w = [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
        let n = [e[0] * nx + e[4] * ny + e[8] * nz, e[1] * nx + e[5] * ny + e[9] * nz, e[2] * nx + e[6] * ny + e[10] * nz];
        const nl = len(n); if (!(nl > 0)) continue; n = [n[0] / nl, n[1] / nl, n[2] / nl];
        const toCam = sub(camPos, w), d = len(toCam);
        if (d < 1.5 || d > 10 || dot(n, toCam) <= 0) continue;
        const cat = Math.abs(n[1]) < 0.15 ? 'wall' : (n[1] > 0.9 ? 'floor' : (n[1] < -0.9 ? 'ceiling' : null));
        if (!cat) continue;
        if (!cats[cat] || d < cats[cat].d) cats[cat] = { d, cell: g.name, mesh: m.name, index: i, pos: w, normal: n };
      }
    });
  });
  const amb = ambientU ? ambientU.ambientLightColor : null, scale = ambientU && ambientU.acAmbientScale != null ? ambientU.acAmbientScale : 1;
  // EVERY cell-geometry vertex of the cells within 80 m of the camera, kept in the page for the acgl2 dump to compare against (world position, static sum, viewer term, clamped result).
  const store = {};
  const ambT = amb ? [amb[0] * scale, amb[1] * scale, amb[2] * scale] : [0, 0, 0];
  scene.traverse((g) => {
    if (!g.name || !/^envcell_[0-9a-f]{8}$/.test(g.name)) return;
    const gp = g.getWorldPosition(g.position.clone()); if (len(sub([gp.x, gp.y, gp.z], camPos)) > 80) return;
    g.traverse((m) => {
      if (!m.isMesh || m.userData.cellGeometry !== true) return;
      const P = m.geometry.attributes.position, N = m.geometry.attributes.normal, e = m.matrixWorld.elements;
      if (store[g.name]) return; // the bands of one cell share the position / normal arrays: one pass per cell
      const n = P.count, pos = new Float64Array(n * 3), st = new Float32Array(n * 3), vw = new Float32Array(n * 3), fin = new Float32Array(n * 3);
      for (let i = 0; i < n; i++) {
        const x = P.getX(i), y = P.getY(i), z = P.getZ(i), nx = N.getX(i), ny = N.getY(i), nz = N.getZ(i);
        const w = [e[0] * x + e[4] * y + e[8] * z + e[12], e[1] * x + e[5] * y + e[9] * z + e[13], e[2] * x + e[6] * y + e[10] * z + e[14]];
        let nn = [e[0] * nx + e[4] * ny + e[8] * nz, e[1] * nx + e[5] * ny + e[9] * nz, e[2] * nx + e[6] * ny + e[10] * nz];
        const nl = len(nn); nn = nl > 0 ? [nn[0] / nl, nn[1] / nl, nn[2] / nl] : nn;
        let s3 = [0, 0, 0], v3 = [0, 0, 0], d3 = [0, 0, 0];
        for (const l of live) { const t = l.cls === 'static' ? staticTerm(w, nn, l) : hardTerm(w, nn, l); if (l.cls === 'static') s3 = add3(s3, t); else if (l.cls === 'viewer') v3 = add3(v3, t); else d3 = add3(d3, t); }
        const f = add3(add3(add3(ambT, s3), v3), d3);
        for (let k = 0; k < 3; k++) { pos[i * 3 + k] = w[k]; st[i * 3 + k] = s3[k]; vw[i * 3 + k] = v3[k]; fin[i * 3 + k] = clamp01(f[k]); }
      }
      store[g.name] = { pos, st, vw, fin, n };
    });
  });
  // OBJECTS in the cells (stabs: rug, furniture, torches): the 14 nearest instances / meshes, each as a point (its bounding-sphere centre) with an up normal, lit the way the three.js
  // cellobject program lights a part: ambient x scale + every enabled point light that reaches the part's drawing sphere (acPartLit), hardware term.
  const objs = [];
  const toW = (e, c) => [e[0] * c[0] + e[4] * c[1] + e[8] * c[2] + e[12], e[1] * c[0] + e[5] * c[1] + e[9] * c[2] + e[13], e[2] * c[0] + e[6] * c[1] + e[10] * c[2] + e[14]];
  const mul = (a, b) => { const o = new Array(16).fill(0); for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) for (let k = 0; k < 4; k++) o[c * 4 + r] += a[k * 4 + r] * b[c * 4 + k]; return o; };
  scene.traverse((g) => {
    if (!g.name || !/^envcell_[0-9a-f]{8}$/.test(g.name)) return;
    g.traverse((m) => {
      if (!m.isMesh || m.userData.cellGeometry === true || !vis(m) || !m.geometry) return;
      m.updateWorldMatrix(true, false);
      if (!m.geometry.boundingSphere) m.geometry.computeBoundingSphere();
      const bs = m.geometry.boundingSphere; if (!bs) return;
      let ps = null;
      for (const mat of (Array.isArray(m.material) ? m.material : [m.material])) { const pr = mat && sm.renderer.properties.get(mat); if (pr && pr.uniforms && pr.uniforms.acPartSphere) { const v = pr.uniforms.acPartSphere.value; ps = [v.x, v.y, v.z, v.w]; break; } }
      const base = Array.from(m.matrixWorld.elements);
      const mats = [];
      if (m.isInstancedMesh) { for (let i = 0; i < Math.min(m.count, 60); i++) mats.push(mul(base, Array.from(m.instanceMatrix.array.subarray(i * 16, i * 16 + 16)))); } else mats.push(base);
      for (const e of mats) {
        const sc = Math.hypot(e[0], e[1], e[2]);
        const c = toW(e, [bs.center.x, bs.center.y, bs.center.z]);
        objs.push({ cell: g.name, name: m.name || m.type, instanced: !!m.isInstancedMesh, centre: c, radius: bs.radius * sc, sphereUniform: ps, dist: len(sub(c, camPos)) });
      }
    });
  });
  objs.sort((a, b) => a.dist - b.dist);
  const objOut = [];
  for (const o of objs.slice(0, 14)) {
    const n = [0, 1, 0];
    let sum = ambT.slice(); const used = [], skipped = [];
    for (const l of live) {
      const t = hardTerm(o.centre, n, l);
      const gate = o.sphereUniform && o.sphereUniform[3] >= 0 ? (() => { const dc = sub(l.pos, o.centre), f = l.falloff, r = o.radius; return dot(dc, dc) - (f + r) * (f + r) < 0.0002; })() : true;
      if (t[0] + t[1] + t[2] > 0) (gate ? used : skipped).push({ cls: l.cls, pos: l.pos, intensity: l.intensity, falloff: l.falloff, term: t });
      if (gate) sum = add3(sum, t);
    }
    objOut.push({ cell: o.cell, name: o.name, instanced: o.instanced, centre: o.centre, radius: o.radius, sphereUniform: o.sphereUniform, dist: o.dist, ambient: ambT, lightsUsed: used, lightsGatedOut: skipped, final: sum.map(clamp01), sumBeforeClamp: sum });
  }
  window.__ldThree = { store, ambT, objs: objOut };
  const out = { objects: window.__ldThree ? window.__ldThree.objs : null, camPos, ambients, ambientUniform: ambientU, lightsTotal: lights.length, lightsOn: live.length, classCounts: {}, meshInfo: meshInfo.slice(0, 40), vertices: {} };
  for (const l of live) out.classCounts[l.cls] = (out.classCounts[l.cls] || 0) + 1;
  for (const k of Object.keys(cats)) {
    const c = cats[k]; if (!c) { out.vertices[k] = null; continue; }
    let st = [0, 0, 0], vw = [0, 0, 0], dyn = [0, 0, 0];
    const perLight = [];
    for (const l of live) {
      const t = l.cls === 'static' ? staticTerm(c.pos, c.normal, l) : hardTerm(c.pos, c.normal, l);
      if (t[0] + t[1] + t[2] > 0) perLight.push({ cls: l.cls, pos: l.pos, intensity: l.intensity, falloff: l.falloff, term: t });
      if (l.cls === 'static') st = add3(st, t); else if (l.cls === 'viewer') vw = add3(vw, t); else dyn = add3(dyn, t);
    }
    const ambTerm = amb ? [amb[0] * scale, amb[1] * scale, amb[2] * scale] : [0, 0, 0];
    const sum = add3(add3(add3(ambTerm, st), vw), dyn);
    out.vertices[k] = { cell: c.cell, mesh: c.mesh, index: c.index, pos: c.pos, normal: c.normal, dist: c.d, ambientTerm: ambTerm, staticSum: st, staticSumClamped: st.map(clamp01), viewerTerm: vw, otherDynamic: dyn, perLight, sumBeforeClamp: sum, final: sum.map(clamp01) };
  }
  return out;
})()`;

/** acgl2 side: the same vertices (by cell id and world position) in the bake cache, and everything the cell program is fed. */
export const acgl2DumpJs = (targets: unknown): string => `(() => {
  ${TERMS_JS}
  const h = window.__ac.acgl2, inst = h && h.debugInstance && h.debugInstance();
  if (!inst) return { err: 'no instance' };
  const targets = ${JSON.stringify(targets)};
  const pool = inst.staticLights, pd = pool.data, lights = [];
  for (let i = 0; i < pool.count; i++) lights.push({ pos: [pd[i * 8], pd[i * 8 + 1], pd[i * 8 + 2]], col: [pd[i * 8 + 3], pd[i * 8 + 4], pd[i * 8 + 5]], intensity: pd[i * 8 + 6], falloff: pd[i * 8 + 7] });
  const w = inst.world, ub = w && w.uboIn;
  const vl = Array.from(inst.viewerLight), viewer = { on: !!inst.viewerLightOn, pos: vl.slice(0, 3), col: vl.slice(3, 6), intensity: vl[6], falloff: vl[7] };
  const ambient = ub ? Array.from(ub.ambient).slice(0, 3) : null;
  const out = { poolCount: pool.count, maxStatic: inst.maxStatic, cellFrameMode: w ? w.cellFrameMode : null, ambient, ambientOverride: w && w.ambientOverride ? Array.from(w.ambientOverride) : null,
    objectAmbientScale: ub ? ub.objectAmbientScale : null, viewer, bakeStats: inst.cellBake ? JSON.parse(JSON.stringify(inst.cellBake.stats)) : null, vertices: {} };
  const rot = (q, v) => { const u = [q[0], q[1], q[2]], t = [2 * (u[1] * v[2] - u[2] * v[1]), 2 * (u[2] * v[0] - u[0] * v[2]), 2 * (u[0] * v[1] - u[1] * v[0])];
    return [v[0] + q[3] * t[0] + (u[1] * t[2] - u[2] * t[1]), v[1] + q[3] * t[1] + (u[2] * t[0] - u[0] * t[2]), v[2] + q[3] * t[2] + (u[0] * t[1] - u[1] * t[0])]; };
  for (const k of Object.keys(targets)) {
    const t = targets[k]; if (!t) { out.vertices[k] = null; continue; }
    const id = parseInt(t.cell.slice(8), 16) | 0, e = inst.cellBake.entries.get(id);
    if (!e) { out.vertices[k] = { err: 'cell not in bake cache', cell: t.cell }; continue; }
    const P = e.src.positions, N = e.src.normals, o = e.src.origin, q = e.src.orientation;
    let best = -1, bd = 1e9;
    for (let i = 0; i < P.length / 3; i++) {
      const wp = rot(q, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]); const p = [wp[0] + o[0], wp[1] + o[1], wp[2] + o[2]];
      const n = rot(q, [N[i * 3], N[i * 3 + 1], N[i * 3 + 2]]);
      const d = len(sub(p, t.pos)); if (d < bd && dot(n, t.normal) > 0.9) { bd = d; best = i; }
    }
    if (best < 0) { out.vertices[k] = { err: 'no vertex matched', cell: t.cell }; continue; }
    const wp = rot(q, [P[best * 3], P[best * 3 + 1], P[best * 3 + 2]]), pos = [wp[0] + o[0], wp[1] + o[1], wp[2] + o[2]];
    const n = rot(q, [N[best * 3], N[best * 3 + 1], N[best * 3 + 2]]);
    const word = e.result.colors[best], baked = [(word & 255) / 255, ((word >>> 8) & 255) / 255, ((word >>> 16) & 255) / 255];
    let st = [0, 0, 0]; const perLight = [];
    for (const L of lights) { const tt = staticTerm(pos, n, L); if (tt[0] + tt[1] + tt[2] > 0) perLight.push({ pos: L.pos, intensity: L.intensity, falloff: L.falloff, term: tt }); st = add3(st, tt); }
    const vt = viewer.on ? hardTerm(pos, n, viewer) : [0, 0, 0];
    const sum = add3(add3(baked, ambient || [0, 0, 0]), vt);
    out.vertices[k] = { cell: t.cell, matchDist: bd, index: best, pos, normal: n, bakedCount: e.result.bakedCount, baked, recomputedStaticSum: st, recomputedStaticClamped: st.map(clamp01), ambientTerm: ambient, viewerTerm: vt, perLight, sumBeforeClamp: sum, final: sum.map(clamp01) };
  }
  // ALL vertices of the cells the three dump stored: acgl2's baked colour against three's clamped static sum (the bake / pool check), and acgl2's final (ambient x scale, and the
  // old unscaled ambient) against three's final.
  const T = window.__ldThree;
  if (T) {
    const A = ambient || [0, 0, 0], sc = ub ? ub.objectAmbientScale : 1;
    const agg = { cells: 0, vertices: 0, mismatchedCells: 0, posMismatch: 0, bakeDiffOver002: 0, bakeMeanAbs: 0, finalNewMeanAbs: 0, finalOldMeanAbs: 0, finalNewMeanSigned: 0, finalOldMeanSigned: 0, over005New: 0 };
    const worstBake = [], worstFinal = [], perCell = [];
    for (const name of Object.keys(T.store)) {
      const st = T.store[name], id = parseInt(name.slice(8), 16) | 0, e = inst.cellBake.entries.get(id);
      if (!e) continue;
      const P = e.src.positions, o = e.src.origin, q = e.src.orientation, n = P.length / 3;
      if (n !== st.n) { agg.mismatchedCells++; continue; }
      agg.cells++;
      let cellSum = 0;
      for (let i = 0; i < n; i++) {
        const wp = rot(q, [P[i * 3], P[i * 3 + 1], P[i * 3 + 2]]), p = [wp[0] + o[0], wp[1] + o[1], wp[2] + o[2]];
        if (len(sub(p, [st.pos[i * 3], st.pos[i * 3 + 1], st.pos[i * 3 + 2]])) > 0.01) { agg.posMismatch++; continue; }
        const word = e.result.colors[i], baked = [(word & 255) / 255, ((word >>> 8) & 255) / 255, ((word >>> 16) & 255) / 255];
        const nrm = rot(q, [e.src.normals[i * 3], e.src.normals[i * 3 + 1], e.src.normals[i * 3 + 2]]);
        const vt = viewer.on ? hardTerm(p, nrm, viewer) : [0, 0, 0];
        let bd = 0, fdN = 0, fdO = 0, sN = 0, sO = 0;
        for (let k = 0; k < 3; k++) {
          const threeStatic = clamp01(st.st[i * 3 + k]);
          bd += Math.abs(baked[k] - threeStatic) / 3;
          const fNew = clamp01(baked[k] + A[k] * sc + vt[k]), fOld = clamp01(baked[k] + A[k] + vt[k]), fT = st.fin[i * 3 + k];
          fdN += Math.abs(fNew - fT) / 3; fdO += Math.abs(fOld - fT) / 3; sN += (fNew - fT) / 3; sO += (fOld - fT) / 3;
        }
        agg.vertices++; agg.bakeMeanAbs += bd; agg.finalNewMeanAbs += fdN; agg.finalOldMeanAbs += fdO; agg.finalNewMeanSigned += sN; agg.finalOldMeanSigned += sO; cellSum += fdN;
        if (bd > 0.02) agg.bakeDiffOver002++;
        if (fdN > 0.05) agg.over005New++;
        const rec = { cell: name, index: i, pos: p, normal: nrm, bakeDiff: bd, finalDiffNew: fdN, acgl2: { baked, viewer: vt, final: [0, 1, 2].map((k) => clamp01(baked[k] + A[k] * sc + vt[k])) }, three: { staticSum: [st.st[i * 3], st.st[i * 3 + 1], st.st[i * 3 + 2]], viewer: [st.vw[i * 3], st.vw[i * 3 + 1], st.vw[i * 3 + 2]], final: [st.fin[i * 3], st.fin[i * 3 + 1], st.fin[i * 3 + 2]] } };
        if (worstBake.length < 8 || bd > worstBake[worstBake.length - 1].bakeDiff) { worstBake.push(rec); worstBake.sort((a, b) => b.bakeDiff - a.bakeDiff); if (worstBake.length > 8) worstBake.pop(); }
        if (worstFinal.length < 8 || fdN > worstFinal[worstFinal.length - 1].finalDiffNew) { worstFinal.push(rec); worstFinal.sort((a, b) => b.finalDiffNew - a.finalDiffNew); if (worstFinal.length > 8) worstFinal.pop(); }
      }
      perCell.push({ cell: name, meanAbsNew: cellSum / n, n });
    }
    for (const k of ['bakeMeanAbs', 'finalNewMeanAbs', 'finalOldMeanAbs', 'finalNewMeanSigned', 'finalOldMeanSigned']) agg[k] = agg.vertices ? agg[k] / agg.vertices : 0;
    perCell.sort((a, b) => b.meanAbsNew - a.meanAbsNew);
    out.allVertices = { agg, ambientScaleUsed: sc, threeAmbientTerm: T.ambT, worstBake, worstFinal, worstCells: perCell.slice(0, 8) };
    // The same objects as the three dump took, lit as the cell program lights an object: ambient x scale + the lights of the object's CELL set (as the Lights block holds them now).
    const lt = inst.lightTable, f32 = new Float32Array(lt.bytes.buffer), i32 = new Int32Array(lt.bytes.buffer), cam = Array.from(lt.camera);
    const objs = [];
    for (const o of (T.objs || [])) {
      const id = parseInt(o.cell.slice(8), 16) | 0;
      let k = -1; for (let j = 0; j < w.drawnCellCount; j++) if (w.drawnCellKey(j) === id) { k = j; break; }
      const set = k >= 0 ? w.cellSetOf[k] : -2;
      const rel = sub(o.centre, cam);
      let sum = A.map((x) => x * sc); const used = [], skipped = [];
      if (set >= 0) for (let e = 0; e < 8; e++) {
        const li = i32[(8208 >> 2) + set * 8 + e]; if (li < 0) continue;
        const b = (16 >> 2) + li * 8;
        const L = { pos: [f32[b], f32[b + 1], f32[b + 2]], col: [f32[b + 4], f32[b + 5], f32[b + 6]], intensity: 1, falloff: f32[b + 3] / 1.5, isStatic: f32[b + 7] > 0.5 };
        const t = hardTerm(rel, [0, 1, 0], L);
        sum = add3(sum, t); used.push({ index: li, static: L.isStatic, posWorld: add3(L.pos, cam), falloff: L.falloff, term: t });
      }
      objs.push({ cell: o.cell, name: o.name, set, cellDrawn: k >= 0, lightsUsed: used, ambient: A.map((x) => x * sc), final: sum.map(clamp01), sumBeforeClamp: sum });
    }
    out.objects = objs;
  }
  return out;
})()`;

const FRAMES_JS = (n: number): string => `(() => { const T = window.__twin; if (!T || typeof T.loop !== 'function') return false; const realRaf = window.requestAnimationFrame;
  for (let i = 0; i < ${n}; i++) { window.requestAnimationFrame = () => 0; try { T.loop(performance.now()); } finally { window.requestAnimationFrame = realRaf; } } return true; })()`;

export async function main(argv: string[]): Promise<number> {
  const log = (s: string): void => { console.error(s); };
  const flag = (n: string, dflt: string): string => { const i = argv.indexOf(`--${n}`); return i >= 0 && argv[i + 1] ? argv[i + 1]! : dflt; };
  const scenarioName = flag('scenario', 'inn-a9b4'), label = flag('label', 'lightdump');
  const runsDir = flag('runs-dir', DEFAULT_RUNS_DIR), settleMs = Number(flag('settle-ms', '8000'));
  const deps = defaultDeps(log, { argv });
  const scenario = deps.loadScenario(scenarioName);
  const dir = join(resolve(runsDir), label);
  mkdirSync(dir, { recursive: true });
  return deps.runLive(async () => {
    const session = await deps.openSession(scenario);
    const page = session.page;
    const out: Record<string, unknown> = { scenario: scenarioName };
    try {
      const went = await deps.goto(page, scenario);
      if (!went.arrived) { log(`[lightdump] ${gotoFailureText(went)}`); return 3; }
      await page.waitForTimeout(settleMs);
      const has = await page.evaluate(`!!(window.acDebug && typeof window.acDebug.setAcgl2 === 'function' && window.__ac && window.__ac.acgl2)`);
      if (!has) { log('[lightdump] the page has no acgl2 contract'); return 3; }
      const inst = await page.evaluate(INSTALL_TWIN_JS) as { ok: boolean; why?: string };
      if (!inst.ok) { log(`[lightdump] ${inst.why}`); return 3; }
      await page.waitForTimeout(1500);
      const fin = await page.evaluate(FINISH_INSTALL_JS) as { found: boolean };
      if (!fin.found) { log('[lightdump] the game loop callback was not found'); return 3; }
      const arms: Array<{ name: string; viewer: boolean | null }> = [{ name: 'viewer-on', viewer: null }, { name: 'viewer-off', viewer: false }];
      const three: Record<string, { vertices: Record<string, unknown> }> = {};
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      for (const a of arms) {
        await page.evaluate(`window.__ac.viewerLightOverride = ${a.viewer === null ? 'null' : String(a.viewer)}`);
        await page.waitForTimeout(1500);
        await page.evaluate(FRAMES_JS(6));
        three[a.name] = await page.evaluate(THREE_DUMP_JS) as { vertices: Record<string, unknown> };
        await page.evaluate(`(window.__ldArms = window.__ldArms || {})[${JSON.stringify(a.name)}] = window.__ldThree; true`);
      }
      out.three = three;
      const targets = three['viewer-on']!.vertices;
      await page.evaluate(`window.acDebug.setAcgl2(true)`);
      let built = false;
      for (let i = 0; i < 40 && !built; i++) {
        await page.waitForTimeout(1000);
        built = await page.evaluate(`(() => { const i = window.acDebug.acgl2Info(); return !!(i && i.built && i.healthOk); })()`) as boolean;
      }
      out.built = built;
      await page.waitForTimeout(8000);
      const acgl2: Record<string, unknown> = {};
      for (const a of arms) {
        await page.evaluate(`window.__ac.viewerLightOverride = ${a.viewer === null ? 'null' : String(a.viewer)}`);
        await page.waitForTimeout(1500);
        await page.evaluate(FRAMES_JS(6));
        await page.evaluate(`window.__ldThree = window.__ldArms[${JSON.stringify(a.name)}]; true`);
        acgl2[a.name] = await page.evaluate(acgl2DumpJs(targets));
      }
      out.acgl2 = acgl2;
      await page.evaluate(`window.__ac.viewerLightOverride = null`);
      await page.evaluate(`window.acDebug.setAcgl2(false)`);
      writeFileSync(join(dir, 'lightdump.json'), JSON.stringify(out, null, 2) + '\n');
      log(`[lightdump] wrote ${join(dir, 'lightdump.json')}`);
      return 0;
    } finally {
      try { await session.close(); } finally { await deps.closeOwnPages(); }
    }
  });
}

if (process.argv[1] && /acgl2-live-lightdump\.ts$/.test(process.argv[1])) {
  void main(process.argv.slice(2)).catch((e: unknown) => { console.error(`[lightdump] ${(e as Error).stack ?? String(e)}`); return 1; }).then(async (code) => {
    const { exitAfterClosingOwnPages } = await import('./lib/game-session.ts');
    await exitAfterClosingOwnPages(code);
  });
}

/**
 * In-session A/B helpers (PERF passes, docs/perf-pass-2026-11-15.md): a probe installs
 * `window.__abSet(b: boolean)` in the page, switching the scene between its A (false) and
 * B (true) structure, and these measure the two in the same session:
 *  - pixelAB: at each heading, render A, read back, switch, render B, read back, switch, render A
 *    again (the repeat must match A, or the scene was not still), and count differing pixels. With
 *    `freeze`, the page's clocks (performance.now, Date.now) stand still and Math.random replays one
 *    seeded stream for every render, so nothing that reads them inside a render can move between
 *    the three; with `locate`, a row whose repeat or diff is nonzero also reports WHERE: the changed
 *    pixels clustered on a 32 px grid, a pure-repeat control (A rendered twice with no B between:
 *    separates a scene that moves by itself from state left over by the B render), the drawn
 *    meshes whose screen-projected bounding sphere covers each cluster (smallest sphere first: a
 *    sphere is a coarse cover, and the huge merged terrain meshes cover every pixel), a JS state
 *    fingerprint diff of the scene between A and A' (what the B render left changed, if anything
 *    JS-visible), and, when the probe's B hides meshes tagged with `locateHiddenKey`, which of them
 *    puts A's pixels back when shown alone in the B state; and for the two largest A-vs-B clusters the
 *    RGB of both frames and the draw that last writes the pixel (draw-count binary search) in A and in B;
 *  - speedAB: under CDP CPU throttling while the character circles (W+D), the two alternate every
 *    sliceMs; frameStep (window.__ac.framePhases), renderer.render and rAF frame times are kept per side.
 */
import type { Page } from 'playwright';

/**
 * Particle objects by name: the particle half of the census's calibration exclusion
 * (tools/lib/draw-census-lib.ts CALIBRATION_EXCLUDE): `particles_<id>` emitter groups and
 * `particle_gfx<n>` meshes. Neither is a scene node any more (C5c: the emitters are the handles of `spellEffects.forEachSystem`,
 * which the tasks below walk as well), the names still catch an older build.
 */
export const PARTICLE_NAME_SOURCE = '^(particles?_|particle_gfx)';

/**
 * Page task: hide every visible particle object (PARTICLE_NAME_SOURCE) and remember it in window.__abParticlesHidden
 * (added to on each call: emitters spawned since are caught by the next). Returns how many it hid now.
 */
export function hideParticlesTask(): string {
  return `(() => {
    const re = new RegExp(${JSON.stringify(PARTICLE_NAME_SOURCE)});
    const held = window.__abParticlesHidden ??= new Set();
    let n = 0;
    if (window.__ac.sceneManager.scene) window.__ac.sceneManager.scene.traverse((o) => { if (o.visible && re.test(o.name)) { o.visible = false; held.add(o); n++; } });
    // C5c: an emitter is no scene node; the handle SpellEffects lists is what acgl2's world particle pass gates on (visible).
    const fx = window.__ac.spellEffects;
    if (fx && fx.forEachSystem) fx.forEachSystem((_s, o) => { if (o.visible) { o.visible = false; held.add(o); n++; } });
    return n;
  })()`;
}

/** Page task: show again every particle object hideParticlesTask hid. Returns how many. */
export function restoreParticlesTask(): string {
  return `(() => {
    const held = window.__abParticlesHidden; if (!held) return 0;
    let n = 0; for (const o of held) { o.visible = true; n++; }
    held.clear(); return n;
  })()`;
}

/**
 * Page task: run `body` (a JS function expression `(reseed) => value`) with the page's clocks stopped and Math.random
 * replaying one seeded stream (call `reseed()` before each render so every render draws the same numbers), then put
 * performance.now, Date.now and Math.random back. The same freeze pixelAB's `freeze` uses, for captures that need
 * their own body (tools/probe-furniture-clip-shots.ts).
 */
export function frozenTask(body: string): string {
  return `(() => {
    const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
    const realDateNow = Date.now, realRandom = Math.random, t0 = perf.now(), d0 = Date.now();
    let seed = 0;
    const reseed = () => { seed = 0x9e3779b9; };
    Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
    Date.now = () => d0;
    Math.random = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    try { reseed(); return (${body})(reseed); }
    finally {
      if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
      Date.now = realDateNow; Math.random = realRandom;
    }
  })()`;
}

/** A 32 px grid cell of changed pixels (GL origin: x right, y up from the bottom row). */
export interface PixelCluster { x0: number; y0: number; x1: number; y1: number; n: number; maxD: number;
  /** Up to 12 changed pixels with both frames' RGB (first = second argument of the comparison). */
  pixels: Array<{ x: number; y: number; first: number[]; second: number[] }>;
  /**
   * diff clusters only (the two largest): the draw that leaves the first changed pixel at its final value, in the A
   * state and in the B state - the smallest draw count k whose partial frame (draws 1..k) already reads the final
   * value there (binary search; approximate when a later draw restores an equal value).
   */
  lastWriter?: { a: LastWriter | null; b: LastWriter | null };
  /** Drawn meshes whose projected bounding sphere covers the cluster centre, nearest first (at most 6). */
  under: Array<{ path: string; type: string; material: string; depth: number; radius: number; flags: string[] }> }

export interface LastWriter { x: number; y: number; draws: number; k: number; path: string; material: string; renderOrder: number; before: number[]; final: number[] }

/** `locate` output for one heading. */
export interface PixelLocate {
  /** A rendered twice with no B between: changed pixels (nonzero = the scene moves by itself, not B's leftovers). */
  pureRepeatDiff: number;
  /** Clusters of A vs A' (the repeat) and of A vs B, the largest first (at most 8 each). */
  repeatClusters: PixelCluster[];
  diffClusters: PixelCluster[];
  /** JS state that differs between A and A' (object / material / geometry fields; at most 30), and how many in all. */
  stateDiff: string[];
  stateDiffCount: number;
  /**
   * With `locateHiddenKey`: the B-hidden meshes, shown one at a time in the B state, that turn pixels of the A-vs-B
   * diff back to A's values (`restored` of `of`), at most 12, most first; `tried` meshes in all, `anyEffect` how many
   * changed any diff pixel. Every mesh restoring the same pixels points away from the meshes themselves.
   */
  hiddenShown?: { tried: number; anyEffect: number; of: number; top: Array<{ path: string; restored: number; material: string }> };
  /**
   * With a diff: three's sorted render lists (renderer.renderLists, the scene's first list) after an A render and
   * after a B render. Per list: items, sort keys that are not finite (groupOrder / renderOrder / z: a comparator that
   * returns NaN is not a total order, so the sorted order then depends on what else is in the list), adjacent pairs
   * the stock comparator puts out of order, and the position and keys of each last-writer object.
   */
  sortCheck?: Record<'a' | 'b', Record<'opaque' | 'transparent', { items: number; nonFinite: string[]; nonFiniteCount: number; outOfOrder: number;
    writers: Array<{ id: number; index: number; groupOrder: number; renderOrder: number; z: number }> }>>;
}

export interface PixelResult { yaw: number; px: number; nonBlackPct: number; diff: number; maxD: number; sameModeRepeatDiff: number; callsA: number; callsB: number; frozen?: boolean; locate?: PixelLocate }

export interface PixelABOptions {
  /** Stop the page's clocks and replay one Math.random stream for each of the renders (restored after). */
  freeze?: boolean;
  /** On a nonzero repeat or diff, report where the pixels changed and what is drawn there. */
  locate?: boolean;
  /** userData key the B side sets on each mesh it hides (the doorway cull: 'dwDoorwayCullEpoch'). */
  locateHiddenKey?: string;
  /**
   * Extra renders before each of the A, B and repeat captures (default 0: one render per capture). A cadenced effect (the far shadow cascade,
   * every SH_FAR_EVERY renders) only redraws on some renders, so a capture straight after a switch can sample the other side's map; with this many
   * renders under the new state first, at least one of them is a cadence render.
   */
  rendersBeforeGrab?: number;
  /** Run after the heading is set and settled, before the capture (a control builds its B side for the heading). */
  beforeCapture?: (yaw: number) => Promise<void>;
}

/** The capture task (page side). Exported for the self-check in tests (it must parse as a script). */
export function pixelAbTask(o: PixelABOptions): string {
  return `(() => {
      const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext();
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const PRE = ${Math.max(0, Math.floor(o.rendersBeforeGrab ?? 0))};
      const FREEZE = ${o.freeze === true}, LOCATE = ${o.locate === true}, HIDDEN_KEY = ${JSON.stringify(o.locateHiddenKey ?? '')};
      const perf = window.performance, ownNow = Object.prototype.hasOwnProperty.call(perf, 'now') ? perf.now : null;
      const realNow = perf.now.bind(perf), realDateNow = Date.now, realRandom = Math.random;
      const t0 = realNow(), d0 = realDateNow();
      let seed = 0;
      const reseed = () => { seed = 0x9e3779b9; };
      const seeded = () => { seed = (seed + 0x6d2b79f5) | 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      if (FREEZE) {
        Object.defineProperty(perf, 'now', { value: () => t0, configurable: true, writable: true });
        Date.now = () => d0; Math.random = seeded;
      }
      try {
        const grab = () => { for (let i = 0; i < PRE; i++) { reseed(); sm.render(); } reseed(); sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return { px, calls: sm.renderer.info.render.calls }; };
        // JS state the draw reads, per object / material / geometry (only taken with LOCATE).
        const fingerprint = () => {
          const out = new Map();
          const r6 = (v) => Math.round(v * 1e6) / 1e6;
          const mat = (m) => [m.version, m.alphaTest, m.transparent, m.opacity, m.blending, m.depthTest, m.depthWrite, m.depthFunc, m.colorWrite, m.side,
            m.stencilWrite, m.stencilFunc, m.stencilRef, m.stencilFuncMask, m.stencilWriteMask, m.stencilFail, m.stencilZFail, m.stencilZPass,
            m.polygonOffset, m.polygonOffsetFactor, m.polygonOffsetUnits, m.alphaToCoverage, m.visible].join(',');
          const walk = (o, path) => {
            const name = path + '/' + (o.name || o.type) + '#' + o.id;
            let e = o.matrixWorld.elements, ms = 0; for (let i = 0; i < 16; i++) ms += e[i] * (i + 1);
            out.set('obj ' + name, [o.visible, o.renderOrder, o.frustumCulled, r6(ms), o.layers.mask, Object.keys(o.userData).sort().join('|')].join(','));
            if (o.isInstancedMesh) out.set('inst ' + name, [o.count, o.instanceMatrix.version].join(','));
            const g = o.geometry;
            if (g) {
              let av = 0; for (const k in g.attributes) av += g.attributes[k].version;
              out.set('geo ' + name, [g.drawRange.start, g.drawRange.count, av, g.index ? g.index.version : -1].join(','));
            }
            if (o.material) for (const m of (Array.isArray(o.material) ? o.material : [o.material])) if (m) out.set('mat ' + (m.name || m.type) + '#' + m.id, mat(m));
            for (const c of o.children) walk(c, name.length > 200 ? '...' : name);
          };
          if (sm.scene) walk(sm.scene, '');
          return out;
        };
        // Warm both sides first (a first draw may compile or upload).
        window.__abSet(true); reseed(); sm.render(); window.__abSet(false); reseed(); sm.render();
        const a = grab(); const fpA = LOCATE ? fingerprint() : null; window.__abSet(true); const b = grab(); window.__abSet(false); const c = grab();
        let diff = 0, maxD = 0, nonBlack = 0, repeat = 0;
        for (let i = 0; i < a.px.length; i += 4) {
          let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(a.px[i + k] - b.px[i + k]));
          if (d) { diff++; maxD = Math.max(maxD, d); }
          if (a.px[i] + a.px[i + 1] + a.px[i + 2] > 30) nonBlack++;
          if (a.px[i] !== c.px[i] || a.px[i + 1] !== c.px[i + 1] || a.px[i + 2] !== c.px[i + 2]) repeat++;
        }
        const r = { px: w * h, nonBlackPct: +(100 * nonBlack / (w * h)).toFixed(1), diff, maxD, sameModeRepeatDiff: repeat, callsA: a.calls, callsB: b.calls };
        if (FREEZE) r.frozen = true;
        if (!LOCATE || (diff === 0 && repeat === 0)) return r;
        // Pure-repeat control: A twice in a row (c is the A state already drawn after B; draw A once more, then again).
        const c2 = grab(), c3 = grab();
        let pure = 0;
        for (let i = 0; i < c2.px.length; i += 4) if (c2.px[i] !== c3.px[i] || c2.px[i + 1] !== c3.px[i + 1] || c2.px[i + 2] !== c3.px[i + 2]) pure++;
        // What is drawn where: every visible mesh's world bounding sphere, projected (column-major matrices).
        const camRec = sm.cameraRecord;
        const V = camRec.view, P = camRec.projection;
        const drawn = [];
        const visit = (o, path) => {
          if (!o.visible) return;
          const name = path ? path + '/' + (o.name || o.type) : (o.name || o.type);
          if (o.isMesh || o.isPoints || o.isLine || o.isSprite) {
            const g = o.geometry;
            let sph = null;
            if (o.isInstancedMesh) { if (o.count > 0) { if (!o.boundingSphere) o.computeBoundingSphere(); sph = o.boundingSphere; } }
            else if (g) { if (!g.boundingSphere) g.computeBoundingSphere(); sph = g.boundingSphere; }
            if (sph && sph.radius >= 0) {
              const e = o.matrixWorld.elements, c = sph.center;
              const wx = e[0] * c.x + e[4] * c.y + e[8] * c.z + e[12], wy = e[1] * c.x + e[5] * c.y + e[9] * c.z + e[13], wz = e[2] * c.x + e[6] * c.y + e[10] * c.z + e[14];
              const sc = Math.max(Math.hypot(e[0], e[1], e[2]), Math.hypot(e[4], e[5], e[6]), Math.hypot(e[8], e[9], e[10]));
              const vx = V[0] * wx + V[4] * wy + V[8] * wz + V[12], vy = V[1] * wx + V[5] * wy + V[9] * wz + V[13], vz = V[2] * wx + V[6] * wy + V[10] * wz + V[14];
              const rad = sph.radius * sc, depth = -vz;
              if (depth + rad > 0) {
                const mats = Array.isArray(o.material) ? o.material : [o.material];
                const flags = [];
                if (o.isPoints) flags.push('points'); if (o.isSprite) flags.push('sprite'); if (o.isInstancedMesh) flags.push('instanced:' + o.count);
                for (const m of mats) { if (!m) continue; if (m.transparent) flags.push('transparent'); if (m.alphaToCoverage) flags.push('a2c'); if (m.stencilWrite) flags.push('stencil'); if (m.depthWrite === false) flags.push('noDepthWrite'); if (m.blending !== 1) flags.push('blending:' + m.blending); }
                if (o.renderOrder) flags.push('renderOrder:' + o.renderOrder);
                drawn.push({ o, name, vx, vy, depth, rad, type: o.type, material: mats.map((m) => m ? m.type + (m.name ? '(' + m.name + ')' : '') : '?').join(','), flags: [...new Set(flags)] });
              }
            }
          }
          for (const ch of o.children) visit(ch, name);
        };
        if (sm.scene) visit(sm.scene, '');
        const covers = (cx, cy) => {
          // The pixel centre to a view-space ray; a sphere covers it when the ray passes within its radius.
          const nx = (cx + 0.5) / w * 2 - 1, ny = (cy + 0.5) / h * 2 - 1;
          const rx = nx / P[0], ry = ny / P[5]; // perspective: view ray (rx, ry, -1)
          const out = [];
          for (const d of drawn) {
            const len2 = rx * rx + ry * ry + 1;
            const t = (d.vx * rx + d.vy * ry + d.depth) / len2;
            const px = rx * t - d.vx, py = ry * t - d.vy, pz = -t + d.depth;
            if (t > 0 && px * px + py * py + pz * pz <= d.rad * d.rad) out.push({ path: d.name.slice(-120), type: d.type, material: d.material, depth: +d.depth.toFixed(2), radius: +d.rad.toFixed(2), flags: d.flags });
          }
          out.sort((p, q) => p.radius - q.radius);
          return out.slice(0, 6);
        };
        const clusters = (x, y) => {
          const cells = new Map();
          for (let i = 0, p = 0; i < x.px.length; i += 4, p++) {
            let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(x.px[i + k] - y.px[i + k]));
            if (!d) continue;
            const px = p % w, py = (p / w) | 0, key = ((py >> 5) << 16) | (px >> 5);
            let cl = cells.get(key);
            if (!cl) { cl = { x0: px, y0: py, x1: px, y1: py, n: 0, maxD: 0, pixels: [] }; cells.set(key, cl); }
            cl.x0 = Math.min(cl.x0, px); cl.x1 = Math.max(cl.x1, px); cl.y0 = Math.min(cl.y0, py); cl.y1 = Math.max(cl.y1, py); cl.n++; cl.maxD = Math.max(cl.maxD, d);
            if (cl.pixels.length < 12) cl.pixels.push({ x: px, y: py, first: [x.px[i], x.px[i + 1], x.px[i + 2]], second: [y.px[i], y.px[i + 1], y.px[i + 2]] });
          }
          return [...cells.values()].sort((p, q) => q.n - p.n).slice(0, 8).map((cl) => ({ ...cl, under: covers((cl.x0 + cl.x1) / 2, (cl.y0 + cl.y1) / 2) }));
        };
        const fpC = fingerprint(), stateDiff = [];
        for (const [k, v] of fpC) if (fpA.get(k) !== v) stateDiff.push(k + ': ' + (fpA.has(k) ? fpA.get(k) : '(absent)') + ' -> ' + v);
        for (const k of fpA.keys()) if (!fpC.has(k)) stateDiff.push(k + ': ' + fpA.get(k) + ' -> (absent)');
        r.locate = { pureRepeatDiff: pure, repeatClusters: repeat ? clusters(a, c) : [], diffClusters: diff ? clusters(a, b) : [], stateDiff: stateDiff.slice(0, 30), stateDiffCount: stateDiff.length };
        if (diff) {
          // Which draw leaves the pixel at its final value: a render limited to the first k draws, binary-searched.
          const R = sm.renderer, rbd = R.renderBufferDirect;
          let limit = Infinity, n = 0; const order = [];
          R.renderBufferDirect = function (camera, scene, geometry, material, object, group) {
            const k = n++;
            if (limit === Infinity) order.push({ object, material });
            if (k < limit) return rbd.call(this, camera, scene, geometry, material, object, group);
          };
          const one = new Uint8Array(4);
          const pixelAt = (x, y, k) => { limit = k; n = 0; reseed(); sm.render(); gl.readPixels(x, y, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, one); return [one[0], one[1], one[2]]; };
          const eq = (p, q) => p[0] === q[0] && p[1] === q[1] && p[2] === q[2];
          const search = (x, y) => {
            order.length = 0;
            const fin = pixelAt(x, y, Infinity);
            const total = order.length, seq = order.slice();
            let lo = 0, hi = total;
            while (lo < hi) { const mid = (lo + hi) >> 1; if (eq(pixelAt(x, y, mid), fin)) hi = mid; else lo = mid + 1; }
            const before = lo > 0 ? pixelAt(x, y, lo - 1) : [];
            const w = lo > 0 ? seq[lo - 1] : null;
            const o = w ? w.object : null;
            const path = []; for (let q = o; q && path.length < 4; q = q.parent) path.unshift((q.name || q.type) + '#' + q.id);
            return { x, y, draws: total, k: lo, path: path.join('/'), material: w ? (w.material.type + (w.material.name ? '(' + w.material.name + ')' : '')) : '(clear)', renderOrder: o ? o.renderOrder : 0, before, final: fin };
          };
          try {
            for (const cl of r.locate.diffClusters.slice(0, 2)) {
              const p0 = cl.pixels[0];
              window.__abSet(false); const la = search(p0.x, p0.y);
              window.__abSet(true); const lb = search(p0.x, p0.y);
              window.__abSet(false);
              cl.lastWriter = { a: la, b: lb };
            }
          } finally { R.renderBufferDirect = rbd; limit = Infinity; }
          // The render lists' sort keys, A then B.
          const writerIds = new Set();
          for (const cl of r.locate.diffClusters.slice(0, 2)) for (const lw of [cl.lastWriter && cl.lastWriter.a, cl.lastWriter && cl.lastWriter.b]) {
            if (lw && lw.path) { const m = /#(\\d+)$/.exec(lw.path); if (m) writerIds.add(+m[1]); }
          }
          const fin = (v) => typeof v === 'number' && Number.isFinite(v);
          const painter = (p, q) => p.groupOrder !== q.groupOrder ? p.groupOrder - q.groupOrder : p.renderOrder !== q.renderOrder ? p.renderOrder - q.renderOrder
            : p.material.id !== q.material.id ? p.material.id - q.material.id : p.materialVariant !== q.materialVariant ? p.materialVariant - q.materialVariant
            : p.z !== q.z ? p.z - q.z : p.id - q.id; // three r186 WebGLRenderLists painterSortStable
          const reverse = (p, q) => p.groupOrder !== q.groupOrder ? p.groupOrder - q.groupOrder : p.renderOrder !== q.renderOrder ? p.renderOrder - q.renderOrder
            : p.z !== q.z ? q.z - p.z : p.id - q.id;
          const listKeys = () => {
            const rl = sm.scene && sm.renderer.renderLists && sm.renderer.renderLists.get(sm.scene, 0);
            const out = {};
            for (const [name, cmp] of [['opaque', painter], ['transparent', reverse]]) {
              const items = rl ? rl[name] : [];
              const bad = []; let badN = 0, ooo = 0; const writers = [];
              items.forEach((it, i) => {
                if (!fin(it.groupOrder) || !fin(it.renderOrder) || !fin(it.z)) { badN++; if (bad.length < 8) bad.push((it.object.name || it.object.type) + '#' + it.object.id + ' g' + it.groupOrder + ' r' + it.renderOrder + ' z' + it.z); }
                if (i > 0 && !(cmp(items[i - 1], it) <= 0)) ooo++;
                if (writerIds.has(it.object.id)) writers.push({ id: it.object.id, index: i, groupOrder: it.groupOrder, renderOrder: it.renderOrder, z: it.z });
              });
              out[name] = { items: items.length, nonFinite: bad, nonFiniteCount: badN, outOfOrder: ooo, writers };
            }
            return out;
          };
          window.__abSet(false); grab(); const ka = listKeys();
          window.__abSet(true); grab(); const kb = listKeys();
          window.__abSet(false);
          r.locate.sortCheck = { a: ka, b: kb };
          grab();
        }
        if (HIDDEN_KEY && diff) {
          // The A-vs-B diff pixels; in the B state show each B-hidden mesh alone and count those that return to A.
          const idx = [];
          for (let i = 0, p = 0; i < a.px.length; i += 4, p++) if (a.px[i] !== b.px[i] || a.px[i + 1] !== b.px[i + 1] || a.px[i + 2] !== b.px[i + 2]) { idx.push(i); if (idx.length >= 4096) break; }
          window.__abSet(true);
          const hidden = [];
          if (sm.scene) sm.scene.traverse((o) => { if (o.userData && o.userData[HIDDEN_KEY] !== undefined && !o.visible) hidden.push(o); });
          const top = []; let anyEffect = 0;
          for (const m of hidden.slice(0, 64)) {
            let s;
            m.visible = true;
            try { s = grab(); } finally { m.visible = false; }
            let restored = 0, changed = 0;
            for (const i of idx) {
              const same = s.px[i] === b.px[i] && s.px[i + 1] === b.px[i + 1] && s.px[i + 2] === b.px[i + 2];
              if (!same) changed++;
              if (s.px[i] === a.px[i] && s.px[i + 1] === a.px[i + 1] && s.px[i + 2] === a.px[i + 2]) restored++;
            }
            if (changed) anyEffect++;
            if (restored) top.push({ path: (m.parent ? (m.parent.name || m.parent.type) + '#' + m.parent.id + '/' : '') + (m.name || m.type) + '#' + m.id, restored,
              material: (Array.isArray(m.material) ? m.material : [m.material]).map((x) => x ? x.type + ' sW' + x.stencilWrite + ' f' + x.stencilFunc + ' wm' + x.stencilWriteMask + ' ops' + [x.stencilFail, x.stencilZFail, x.stencilZPass].join('/') : '?').join(',') });
          }
          top.sort((p, q) => q.restored - p.restored);
          r.locate.hiddenShown = { tried: Math.min(hidden.length, 64), anyEffect, of: idx.length, top: top.slice(0, 12) };
        }
        return r;
      } finally {
        // Whatever threw, the page is left on the A side (the probe's own A/B toggle).
        try { window.__abSet(false); } catch (e) { /* the toggle itself failed: nothing more to restore here */ }
        if (FREEZE) {
          if (ownNow) Object.defineProperty(perf, 'now', { value: ownNow, configurable: true, writable: true }); else delete perf.now;
          Date.now = realDateNow; Math.random = realRandom;
        }
      }
    })()`;
}

export async function pixelAB(page: Page, yaws: number[], log = (s: string) => console.log(s), opts: PixelABOptions = {}): Promise<PixelResult[]> {
  const out: PixelResult[] = [];
  const task = pixelAbTask(opts);
  for (const yaw of yaws) {
    await page.evaluate(`window.acDebug.setPlayerYaw(${yaw * Math.PI / 180})`);
    await page.waitForTimeout(2500);
    if (opts.beforeCapture) await opts.beforeCapture(yaw);
    const r = await page.evaluate(task) as Omit<PixelResult, 'yaw'>;
    const { locate, ...head } = r;
    log(`PX ${yaw} ${JSON.stringify(head)}`);
    if (locate) {
      log(`   pureRepeatDiff ${locate.pureRepeatDiff} (A drawn twice, no B between)`);
      log(`   stateDiff ${locate.stateDiffCount} (JS state changed between A and A')`);
      for (const d of locate.stateDiff) log(`     ${d}`);
      if (locate.sortCheck) {
        for (const side of ['a', 'b'] as const) {
          for (const list of ['opaque', 'transparent'] as const) {
            const k = locate.sortCheck[side][list];
            log(`   sort ${side.toUpperCase()} ${list}: ${k.items} items, ${k.nonFiniteCount} non-finite keys, ${k.outOfOrder} adjacent pairs out of order${k.nonFinite.length ? ' e.g. ' + k.nonFinite.join('; ') : ''}`);
            for (const w of k.writers) log(`     writer #${w.id} at ${w.index}: g ${w.groupOrder} r ${w.renderOrder} z ${w.z}`);
          }
        }
      }
      if (locate.hiddenShown) {
        const hs = locate.hiddenShown;
        log(`   hiddenShown: ${hs.anyEffect}/${hs.tried} B-hidden meshes changed a diff pixel when shown alone; ${hs.top.length} put any of the ${hs.of} back`);
        for (const t of hs.top) log(`     restored ${t.restored}/${hs.of} ${t.path} ${t.material}`);
      }
      for (const [label, list] of [['repeat', locate.repeatClusters], ['diff', locate.diffClusters]] as const) {
        for (const cl of list) {
          log(`   ${label} px [${cl.x0}..${cl.x1}]x[${cl.y0}..${cl.y1}] n ${cl.n} maxD ${cl.maxD}`);
          log(`     rgb ${cl.pixels.map((q) => `(${q.x},${q.y}) ${q.first.join(',')}|${q.second.join(',')}`).join(' ')}`);
          if (cl.lastWriter) {
            for (const [side, lw] of [['A', cl.lastWriter.a], ['B', cl.lastWriter.b]] as const) {
              if (lw) log(`     last writer ${side} at (${lw.x},${lw.y}): draw ${lw.k}/${lw.draws} ${lw.material} renderOrder ${lw.renderOrder} ${lw.before.join(',')} -> ${lw.final.join(',')} ${lw.path}`);
            }
          }
          for (const u of cl.under) log(`     r ${u.radius} d ${u.depth} ${u.type} ${u.material} [${u.flags.join(' ')}] ${u.path}`);
        }
      }
    }
    out.push({ yaw, ...r });
  }
  return out;
}

export interface SideStats { n: number; mean: number; p50: number; p95: number }

export async function speedAB(page: Page, opts: { throttle: number; rounds: number; sliceMs: number; labels: [string, string] }): Promise<Record<string, { frameStep: SideStats; render: SideStats; frame: SideStats }>> {
  const [la, lb] = opts.labels;
  await page.evaluate(`(() => {
    const ac = window.__ac; const r = ac.sceneManager.renderer; const fp = ac.framePhases;
    window.__mode = ${JSON.stringify(la)}; window.__drop = 2;
    window.__ab = { ${JSON.stringify(la)}: { work: [], render: [], frames: [] }, ${JSON.stringify(lb)}: { work: [], render: [], frames: [] } };
    let lastFp = -1, last = -1;
    const ro = r.render; r.render = function (a, b) { const t = performance.now(); const o = ro.call(this, a, b); if (a === ac.sceneManager.scene && window.__drop <= 0) window.__ab[window.__mode].render.push(performance.now() - t); return o; };
    requestAnimationFrame(function tick(t) {
      if (window.__drop > 0) { window.__drop--; last = t; lastFp = fp.frames; requestAnimationFrame(tick); return; }
      if (last >= 0) window.__ab[window.__mode].frames.push(t - last); last = t;
      if (fp.frames !== lastFp) { if (lastFp >= 0) { let w = 0; for (const v of fp.frameMs) w += v; window.__ab[window.__mode].work.push(w); } lastFp = fp.frames; }
      requestAnimationFrame(tick); });
  })()`);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: opts.throttle });
  await page.keyboard.down('KeyW'); await page.keyboard.down('KeyD');
  for (let i = 0; i < opts.rounds * 2; i++) {
    const b = i % 2 === 1;
    await page.evaluate(`window.__abSet(${b}); window.__mode = ${JSON.stringify(b ? lb : la)}; window.__drop = 2`);
    await page.waitForTimeout(opts.sliceMs);
  }
  await page.keyboard.up('KeyD'); await page.keyboard.up('KeyW');
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 1 });
  const ab = await page.evaluate('window.__ab') as Record<string, { work: number[]; render: number[]; frames: number[] }>;
  const st = (v: number[]): SideStats => { const s = [...v].sort((a, b) => a - b); const m = v.reduce((a, b) => a + b, 0) / Math.max(1, v.length); return { n: v.length, mean: +m.toFixed(2), p50: +(s[Math.floor(s.length / 2)] ?? 0).toFixed(2), p95: +(s[Math.floor(s.length * 0.95)] ?? 0).toFixed(2) }; };
  return Object.fromEntries(Object.entries(ab).map(([k, v]) => [k, { frameStep: st(v.work), render: st(v.render), frame: st(v.frames) }]));
}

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
 *    separates a scene that moves by itself from state left over by the B render), and the drawn
 *    meshes whose screen-projected bounding sphere covers each cluster, nearest first;
 *  - speedAB: under CDP CPU throttling while the character circles (W+D), the two alternate every
 *    sliceMs; frameStep (window.__ac.framePhases), renderer.render and rAF frame times are kept per side.
 */
import type { Page } from 'playwright';

/** A 32 px grid cell of changed pixels (GL origin: x right, y up from the bottom row). */
export interface PixelCluster { x0: number; y0: number; x1: number; y1: number; n: number; maxD: number;
  /** Drawn meshes whose projected bounding sphere covers the cluster centre, nearest first (at most 6). */
  under: Array<{ path: string; type: string; material: string; depth: number; flags: string[] }> }

/** `locate` output for one heading. */
export interface PixelLocate {
  /** A rendered twice with no B between: changed pixels (nonzero = the scene moves by itself, not B's leftovers). */
  pureRepeatDiff: number;
  /** Clusters of A vs A' (the repeat) and of A vs B, the largest first (at most 8 each). */
  repeatClusters: PixelCluster[];
  diffClusters: PixelCluster[];
}

export interface PixelResult { yaw: number; px: number; nonBlackPct: number; diff: number; maxD: number; sameModeRepeatDiff: number; callsA: number; callsB: number; frozen?: boolean; locate?: PixelLocate }

export interface PixelABOptions {
  /** Stop the page's clocks and replay one Math.random stream for each of the renders (restored after). */
  freeze?: boolean;
  /** On a nonzero repeat or diff, report where the pixels changed and what is drawn there. */
  locate?: boolean;
}

/** The capture task (page side). Exported for the self-check in tests (it must parse as a script). */
export function pixelAbTask(o: PixelABOptions): string {
  return `(() => {
      const sm = window.__ac.sceneManager; const gl = sm.renderer.getContext();
      const w = gl.drawingBufferWidth, h = gl.drawingBufferHeight;
      const FREEZE = ${o.freeze === true}, LOCATE = ${o.locate === true};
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
        const grab = () => { reseed(); sm.render(); const px = new Uint8Array(w * h * 4); gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px); return { px, calls: sm.renderer.info.render.calls }; };
        // Warm both sides first (a first draw may compile or upload).
        window.__abSet(true); reseed(); sm.render(); window.__abSet(false); reseed(); sm.render();
        const a = grab(); window.__abSet(true); const b = grab(); window.__abSet(false); const c = grab();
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
        const cam = sm.camera; cam.updateMatrixWorld();
        const V = cam.matrixWorldInverse.elements, P = cam.projectionMatrix.elements;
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
        visit(sm.scene, '');
        const covers = (cx, cy) => {
          // The pixel centre to a view-space ray; a sphere covers it when the ray passes within its radius.
          const nx = (cx + 0.5) / w * 2 - 1, ny = (cy + 0.5) / h * 2 - 1;
          const rx = nx / P[0], ry = ny / P[5]; // perspective: view ray (rx, ry, -1)
          const out = [];
          for (const d of drawn) {
            const len2 = rx * rx + ry * ry + 1;
            const t = (d.vx * rx + d.vy * ry + d.depth) / len2;
            const px = rx * t - d.vx, py = ry * t - d.vy, pz = -t + d.depth;
            if (t > 0 && px * px + py * py + pz * pz <= d.rad * d.rad) out.push({ path: d.name.slice(-120), type: d.type, material: d.material, depth: +d.depth.toFixed(2), flags: d.flags });
          }
          out.sort((p, q) => p.depth - q.depth);
          return out.slice(0, 6);
        };
        const clusters = (x, y) => {
          const cells = new Map();
          for (let i = 0, p = 0; i < x.px.length; i += 4, p++) {
            let d = 0; for (let k = 0; k < 3; k++) d = Math.max(d, Math.abs(x.px[i + k] - y.px[i + k]));
            if (!d) continue;
            const px = p % w, py = (p / w) | 0, key = ((py >> 5) << 16) | (px >> 5);
            let cl = cells.get(key);
            if (!cl) { cl = { x0: px, y0: py, x1: px, y1: py, n: 0, maxD: 0 }; cells.set(key, cl); }
            cl.x0 = Math.min(cl.x0, px); cl.x1 = Math.max(cl.x1, px); cl.y0 = Math.min(cl.y0, py); cl.y1 = Math.max(cl.y1, py); cl.n++; cl.maxD = Math.max(cl.maxD, d);
          }
          return [...cells.values()].sort((p, q) => q.n - p.n).slice(0, 8).map((cl) => ({ ...cl, under: covers((cl.x0 + cl.x1) / 2, (cl.y0 + cl.y1) / 2) }));
        };
        r.locate = { pureRepeatDiff: pure, repeatClusters: repeat ? clusters(a, c) : [], diffClusters: diff ? clusters(a, b) : [] };
        return r;
      } finally {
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
    const r = await page.evaluate(task) as Omit<PixelResult, 'yaw'>;
    const { locate, ...head } = r;
    log(`PX ${yaw} ${JSON.stringify(head)}`);
    if (locate) {
      log(`   pureRepeatDiff ${locate.pureRepeatDiff} (A drawn twice, no B between)`);
      for (const [label, list] of [['repeat', locate.repeatClusters], ['diff', locate.diffClusters]] as const) {
        for (const cl of list) {
          log(`   ${label} px [${cl.x0}..${cl.x1}]x[${cl.y0}..${cl.y1}] n ${cl.n} maxD ${cl.maxD}`);
          for (const u of cl.under) log(`     d ${u.depth} ${u.type} ${u.material} [${u.flags.join(' ')}] ${u.path}`);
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

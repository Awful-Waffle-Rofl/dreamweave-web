/**
 * tools/lib/inline-ab.ts pixelAB page task: `freeze` stops the page's clocks and replays one Math.random stream for
 * every render of a heading (and puts them back after), and `locate` reports where changed pixels are and which
 * drawn mesh covers them. Run against a fake page whose frame depends on performance.now() at one pixel and on
 * Math.random() at another, so a render that reads either moves between the A and A' captures unless frozen.
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { CameraRecord } from '@ac/world-geom/records/camera.js';
import { PARTICLE_NAME_SOURCE, frozenTask, hideParticlesTask, pixelAbTask, restoreParticlesTask, type PixelLocate } from '../tools/lib/inline-ab.js';
import { CALIBRATION_EXCLUDE } from '../tools/lib/draw-census-lib.js';

const W = 64, H = 64;
/** Pixel (40, 40) (GL origin) follows the clock; (20, 20) follows Math.random. */
const CLOCK_PX = 40 * W + 40, RANDOM_PX = 20 * W + 20;

class FakePerformance { t = 0; now(): number { return ++this.t; } }

function fakePage(opts: { bDiffers?: boolean; hides?: boolean; leaks?: boolean; still?: boolean; throwOnShow?: boolean } = {}) {
  const perf = new FakePerformance();
  let dateT = 1000;
  const date = { now: () => ++dateT };
  const math = Object.create(Math) as Math & { random: () => number };
  let r = 0;
  math.random = () => ((r += 37) % 250) / 250;
  let b = false;
  let frame = new Uint8Array(W * H * 4);
  let calls = 0;
  const scene = new THREE.Scene();
  const mover = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  mover.name = 'mover';
  // Pixel 40 -> NDC (40.5 / 64) * 2 - 1 = 0.265625; at depth 10 with a 90 degree fov that is y = 2.65625, and x = -2.65625 because the world camera's projection carries the CORE.18 mirror (x reflected).
  mover.position.set(-2.65625, 2.65625, -10);
  const other = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  other.name = 'other';
  other.position.set(-6, -6, -10);
  const wall = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial());
  wall.name = 'wall';
  wall.position.set(-50, 0, -10); // off screen; only its visibility feeds the fake frame
  const leaky = new THREE.MeshBasicMaterial();
  leaky.name = 'leaky';
  const sticky = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), leaky);
  sticky.position.set(-50, 0, -10);
  scene.add(mover, other, wall, sticky);
  scene.updateMatrixWorld(true);
  const camera = new THREE.PerspectiveCamera(90, 1, 0.1, 1000);
  const cameraRecord = new CameraRecord();
  cameraRecord.setPose(0, 0, 0, 0, 0, 0, 1);
  cameraRecord.setLens(90, 1, 0.1, 1000);
  cameraRecord.update();
  const gl = {
    drawingBufferWidth: W, drawingBufferHeight: H, RGBA: 0x1908, UNSIGNED_BYTE: 0x1401,
    readPixels: (x: number, y: number, w: number, h: number, _f: number, _t: number, px: Uint8Array) => {
      for (let r = 0; r < h; r++) px.set(frame.subarray(((y + r) * W + x) * 4, ((y + r) * W + x + w) * 4), r * w * 4);
    },
  };
  const sm = {
    scene, camera, cameraRecord,
    renderer: {
      getContext: () => gl, info: { render: { get calls() { return calls; } } },
      // A three-shaped render list of the visible objects (the wall's z is NaN: a key no comparator can order).
      renderLists: { get: () => ({
        opaque: [],
        transparent: [other, wall, sticky].filter((o) => o.visible).map((o, i) => ({ object: o, id: o.id, groupOrder: 0, renderOrder: 0, z: o === wall ? NaN : 10 - i, material: o.material })),
      }) },
      renderBufferDirect: (_c: unknown, _s: unknown, _g: unknown, _m: unknown, o: THREE.Object3D, _group?: unknown) => {
        if (o === wall) frame[(10 * W + 10) * 4] = 200;
        if (o === sticky) frame[(30 * W + 30) * 4] = leaky.version % 2 ? 50 : 60;
      },
    },
    render: () => {
      if (opts.throwOnShow && b && wall.visible) throw new Error('render failed');
      frame = new Uint8Array(W * H * 4).fill(128);
      if (!opts.still) {
        frame[CLOCK_PX * 4] = Math.floor(perf.now() + date.now()) % 251;
        frame[RANDOM_PX * 4] = Math.floor(math.random() * 250);
      }
      // The draws, through renderBufferDirect as three issues them (a probe may wrap it): only some write a pixel.
      for (const o of [other, mover, wall, sticky]) if (o.visible) sm.renderer.renderBufferDirect(camera, scene, o.geometry, o.material, o, null);
      if (b && opts.bDiffers) frame[(5 * W + 5) * 4] = 0;
      calls = b ? 90 : 100;
    },
  };
  const abSet = (v: boolean) => {
    b = v;
    if (opts.hides) { if (v) { wall.visible = false; wall.userData.hiddenByB = 1; } else { wall.visible = true; delete wall.userData.hiddenByB; } }
    if (opts.leaks && v) leaky.needsUpdate = true; // B leaves the material changed (bumps its version)
  };
  const window = { __ac: { sceneManager: sm }, __abSet: abSet, performance: perf };
  return { window, perf, date, math, wall, isB: () => b };
}

function run(page: ReturnType<typeof fakePage>, o: { freeze?: boolean; locate?: boolean; locateHiddenKey?: string; rendersBeforeGrab?: number }): {
  diff: number; sameModeRepeatDiff: number; callsA: number; callsB: number; frozen?: boolean; locate?: PixelLocate;
} {
  // eslint-disable-next-line @typescript-eslint/no-implied-eval
  return new Function('window', 'Date', 'Math', `return ${pixelAbTask(o)}`)(page.window, page.date, page.math);
}

describe('pixelAB freeze', () => {
  it('without it, a render that reads the clock or Math.random moves between A and the repeat', () => {
    const r = run(fakePage(), {});
    expect(r.sameModeRepeatDiff).toBe(2);
    expect(r.frozen).toBeUndefined();
  });

  it('with it, A and the repeat match, and the clocks and Math.random are the page\'s own again afterwards', () => {
    const page = fakePage();
    const { now: realDateNow } = page.date;
    const realRandom = page.math.random;
    const r = run(page, { freeze: true });
    expect(r.frozen).toBe(true);
    expect([r.diff, r.sameModeRepeatDiff]).toEqual([0, 0]);
    expect(r.callsB).toBeLessThan(r.callsA);
    expect(Object.prototype.hasOwnProperty.call(page.perf, 'now')).toBe(false);
    const t = page.perf.now();
    expect(page.perf.now()).toBe(t + 1);
    expect(page.date.now).toBe(realDateNow);
    expect(page.math.random).toBe(realRandom);
  });

  it('rendersBeforeGrab: each capture is preceded by that many renders under the same side, so a cadenced pass (the far shadow cascade, every 4th render) has run on it', () => {
    const longestRun = (pre: number | undefined): { a: number; b: number } => {
      const page = fakePage();
      const sm = (page.window.__ac as { sceneManager: { render(): void } }).sceneManager;
      const render = sm.render;
      const sides: boolean[] = [];
      sm.render = () => { sides.push(page.isB()); render(); };
      run(page, { freeze: true, rendersBeforeGrab: pre });
      // Longest run of consecutive renders under each side.
      let best = { a: 0, b: 0 }, n = 0;
      for (let i = 0; i < sides.length; i++) {
        n = i > 0 && sides[i] === sides[i - 1] ? n + 1 : 1;
        if (sides[i]) best = { ...best, b: Math.max(best.b, n) }; else best = { ...best, a: Math.max(best.a, n) };
      }
      return best;
    };
    // The warm render under A sits right before the A capture, so A's run is one longer than B's.
    expect(longestRun(undefined)).toEqual({ a: 2, b: 1 });
    expect(longestRun(4)).toEqual({ a: 6, b: 5 });
  });

  it('does not hide a real A/B difference', () => {
    const r = run(fakePage({ bDiffers: true }), { freeze: true });
    expect([r.diff, r.sameModeRepeatDiff]).toEqual([1, 0]);
  });
});

describe('pixelAB locate', () => {
  it('reports the changed-pixel clusters, the pure-repeat control and the mesh drawn there', () => {
    const r = run(fakePage(), { locate: true });
    const loc = r.locate!;
    expect(loc.pureRepeatDiff).toBe(2);
    const clock = loc.repeatClusters.find((c) => c.x0 === 40 && c.y0 === 40)!;
    expect(clock).toBeDefined();
    expect(clock.under.map((u) => u.path.split('/').pop())).toEqual(['mover']);
    const random = loc.repeatClusters.find((c) => c.x0 === 20 && c.y0 === 20)!;
    expect(random.under).toEqual([]);
    // Unfrozen, the same two pixels also move between A and B: the diff reports them too.
    expect(loc.diffClusters.map((c) => [c.x0, c.y0]).sort()).toEqual([[20, 20], [40, 40]]);
  });

  it('stays silent on a clean heading', () => {
    expect(run(fakePage(), { freeze: true, locate: true }).locate).toBeUndefined();
  });
});

describe('pixelAB locate: what the B render leaves behind, and which hidden mesh matters', () => {
  it('names JS state B changed (A vs A\') while A twice in a row stays identical', () => {
    const r = run(fakePage({ still: true, leaks: true }), { locate: true });
    expect(r.sameModeRepeatDiff).toBe(1);
    expect(r.locate!.pureRepeatDiff).toBe(0);
    expect(r.locate!.stateDiff.some((d) => d.startsWith('mat leaky#'))).toBe(true);
  });

  it('a clean B leaves no state diff', () => {
    const r = run(fakePage({ still: true, hides: true }), { locate: true, locateHiddenKey: 'hiddenByB' });
    expect(r.sameModeRepeatDiff).toBe(0);
    expect(r.locate!.stateDiffCount).toBe(0);
  });

  it('shows each B-hidden mesh alone in the B state and reports the one that puts A\'s pixels back', () => {
    const r = run(fakePage({ still: true, hides: true }), { locate: true, locateHiddenKey: 'hiddenByB' });
    expect(r.diff).toBe(1);
    const hs = r.locate!.hiddenShown!;
    expect(hs.tried).toBe(1);
    expect(hs.anyEffect).toBe(1);
    expect(hs.top.map((t) => [t.path.split('/').pop()!.split('#')[0], t.restored])).toEqual([['wall', 1]]);
  });
});

describe('pixelAB locate: the pixels and the draw that writes them', () => {
  it('dumps both frames\' RGB and finds the last-writing draw in A (the wall, draw 3 of 4) and in B (the clear)', () => {
    const r = run(fakePage({ still: true, hides: true }), { locate: true });
    const cl = r.locate!.diffClusters[0];
    expect(cl.pixels).toEqual([{ x: 10, y: 10, first: [200, 128, 128], second: [128, 128, 128] }]);
    const { a, b } = cl.lastWriter!;
    expect([a!.k, a!.draws, a!.path.split('/').pop()!.split('#')[0], a!.before, a!.final]).toEqual([3, 4, 'wall', [128, 128, 128], [200, 128, 128]]);
    expect([b!.k, b!.draws, b!.material]).toEqual([0, 3, '(clear)']);
  });
});

describe('particle hiding for the A/B (PARTICLES=hide)', () => {
  it('hides every visible particle object by name, catches later emitters, and restores exactly what it hid', () => {
    const scene = new THREE.Scene();
    const mk = (name: string, visible = true) => { const o = new THREE.Group(); o.name = name; o.visible = visible; scene.add(o); return o; };
    const emitter = mk('particles_32000829'), gfx = mk('particle_gfx3'), off = mk('particles_3200002f', false), wall = mk('envcell_a9b40106');
    const page = { __ac: { sceneManager: { scene } } } as Record<string, unknown>;
    const run = (t: string): number => new Function('window', `return ${t}`)(page);
    expect(run(hideParticlesTask())).toBe(2);
    expect([emitter.visible, gfx.visible, off.visible, wall.visible]).toEqual([false, false, false, true]);
    const late = mk('particles_3200046a');
    expect(run(hideParticlesTask())).toBe(1);
    expect(run(restoreParticlesTask())).toBe(3);
    expect([emitter.visible, gfx.visible, late.visible, off.visible, wall.visible]).toEqual([true, true, true, false, true]); // off stays off
    expect(run(restoreParticlesTask())).toBe(0);
  });

  it('matches only names the census already excludes as particles', () => {
    const re = new RegExp(PARTICLE_NAME_SOURCE);
    for (const n of ['particles_32000829', 'particle_gfx0', 'particle_x']) {
      expect(re.test(n)).toBe(true);
      expect(CALIBRATION_EXCLUDE.test(n)).toBe(true);
    }
    for (const n of ['envcell_a9b40106', 'blendmerge', 'static_script_1', 'nameparticles_1']) expect(re.test(n)).toBe(false);
  });
});

describe('pixelAB locate: render-list sort keys', () => {
  it('reports non-finite sort keys and where each last writer sits, after A and after B', () => {
    const r = run(fakePage({ still: true, hides: true }), { locate: true });
    const sc = r.locate!.sortCheck!;
    expect(sc.a.transparent.items).toBe(3);
    expect(sc.a.transparent.nonFiniteCount).toBe(1);
    expect(sc.a.transparent.nonFinite[0]).toMatch(/^wall#\d+ g0 r0 zNaN$/);
    expect(sc.a.transparent.writers.map((w) => w.index)).toEqual([1]);
    expect(sc.b.transparent.items).toBe(2); // B hides the wall
    expect(sc.b.transparent.nonFiniteCount).toBe(0);
  });
});

describe('frozenTask', () => {
  it('runs the body with stopped clocks and a replayable random stream, then restores them', () => {
    const page = fakePage();
    const realDateNow = page.date.now, realRandom = page.math.random;
    const out = new Function('window', 'Date', 'Math', `return ${frozenTask(`(reseed) => {
      const t1 = window.performance.now(), t2 = window.performance.now(), d1 = Date.now(), d2 = Date.now();
      const r1 = Math.random(); reseed(); const r2 = Math.random();
      return [t1 === t2, d1 === d2, r1 === r2];
    }`)}`)(page.window, page.date, page.math);
    expect(out).toEqual([true, true, true]);
    expect(Object.prototype.hasOwnProperty.call(page.perf, 'now')).toBe(false);
    expect(page.date.now).toBe(realDateNow);
    expect(page.math.random).toBe(realRandom);
  });
});

describe('pixelAB locate: a failure leaves the page on the A side', () => {
  it('a render that throws while a hidden mesh is shown: the mesh is hidden again, then the page is put back to A', () => {
    const page = fakePage({ still: true, hides: true, throwOnShow: true });
    expect(() => run(page, { freeze: true, locate: true, locateHiddenKey: 'hiddenByB' })).toThrow('render failed');
    expect(page.isB()).toBe(false);
    expect(page.wall.visible).toBe(true); // A shows it
    expect(page.wall.userData.hiddenByB).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(page.perf, 'now')).toBe(false); // the freeze is undone too
  });
});

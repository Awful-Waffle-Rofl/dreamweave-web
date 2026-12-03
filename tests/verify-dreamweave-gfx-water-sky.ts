/**
 * Enhanced water: the real sky reflection's capture (gfx/water/skyCapture.ts). The schedule, the face cameras, the
 * renderer state it puts back, mipmaps on the last face only, the gates and weights, and no allocation per frame.
 * Runs on a stub renderer (no GL): the look is gfx-ab's (tools/lib/gfx-ab-expect/water.ts).
 */
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  WATER_SKY_COMPILE_TIMEOUT_S, WATER_SKY_CYCLE_S, WATER_SKY_MAX_FAILURES, WATER_SKY_MOVE_M, WATER_SKY_SIZE, WATER_SKY_TOD_JUMP, WaterSkyCapture, WaterSkySchedule, type WaterSkySink,
} from '../packages/renderer/src/dreamweave/gfx/water/skyCapture.js';
import { createVeilObjects } from '../packages/renderer/src/dreamweave/gfx/sky/veil.js';
import { NULL_ENV, type GfxWorldEnv } from '../packages/renderer/src/dreamweave/gfx/env.js';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import type { GfxFrameContext } from '../packages/renderer/src/dreamweave/gfx/GfxPipeline.js';
import { mathObjectsMadeBy } from './_harness/allocCounter.js';
import { createStubRenderer } from './_harness/stubGl.js';

describe('water sky: schedule', () => {
  const step = (s: WaterSkySchedule, t: number, o: { tod?: number; group?: number; sig?: number; x?: number } = {}) =>
    s.next(t, o.tod ?? 0.3, o.group ?? 1, o.sig ?? 7, o.x ?? 0, 2, 0);

  it('the first call is full; a frozen clock and a still camera never refresh again', () => {
    expect([WATER_SKY_CYCLE_S, WATER_SKY_TOD_JUMP, WATER_SKY_MOVE_M, WATER_SKY_SIZE]).toEqual([0.5, 0.01, 100, 128]);
    const s = new WaterSkySchedule();
    expect(step(s, 10)).toBe('full');
    for (let i = 0; i < 200; i++) expect(step(s, 10)).toBe('none');
  });

  it('a 0.5 s cycle renders faces 0..5 on six frames, then waits for the next one', () => {
    const s = new WaterSkySchedule();
    expect(step(s, 0)).toBe('full');
    const seen: unknown[] = [];
    for (let i = 1; i <= 40; i++) seen.push(step(s, i * 0.05)); // 20 fps on the cloud clock
    // t 0.05..0.45 none; 0.50 starts the cycle (faces on 0.50..0.75); then none until 1.0.
    expect(seen.slice(0, 9)).toEqual(Array(9).fill('none'));
    expect(seen.slice(9, 15)).toEqual([0, 1, 2, 3, 4, 5]);
    expect(seen.slice(15, 19)).toEqual(Array(4).fill('none'));
    expect(seen.slice(19, 25)).toEqual([0, 1, 2, 3, 4, 5]); // t 1.0: 0.5 s after the cycle began
  });

  it('every jump trigger is a full refresh, and a small step is not', () => {
    const fresh = () => { const s = new WaterSkySchedule(); step(s, 0); return s; };
    expect(step(fresh(), 0.1, { group: 2 })).toBe('full');
    expect(step(fresh(), 0.1, { sig: 8 })).toBe('full');
    expect(step(fresh(), 0.1, { tod: 0.3 + 0.011 })).toBe('full');
    expect(step(fresh(), 0.1, { tod: 0.3 + 0.005 })).toBe('none');
    expect(step(fresh(), 0.1, { x: WATER_SKY_MOVE_M + 1 })).toBe('full');
    expect(step(fresh(), 0.1, { x: WATER_SKY_MOVE_M - 1 })).toBe('none');
    const back = new WaterSkySchedule(); step(back, 5);
    expect(step(back, 4.9)).toBe('full'); // the cloud clock ran backwards
    // A full refresh cancels a running cycle and restarts its clock.
    const s = fresh();
    expect(step(s, 0.5)).toBe(0);
    expect(step(s, 0.55, { group: 3 })).toBe('full');
    expect(step(s, 0.6, { group: 3 })).toBe('none');
    const r = fresh(); r.reset();
    expect(step(r, 0.1)).toBe('full');
  });
});

/** A stub renderer recording what the capture does. */
function stubRenderer() {
  const calls: Array<{ target: unknown; face: number; mip: number; root: THREE.Object3D; cam: THREE.Camera; mips: boolean; clear: number; alpha: number; autoClear: boolean; xr: boolean; starScale: number | null }> = [];
  let target: unknown = 'frameTarget'; let face = 3; let mip = 1;
  const clear = new THREE.Color(0.1, 0.2, 0.3); let alpha = 0.5;
  let veilPoints: THREE.Points | null = null;
  // compileAsync models three's program cache: a visible material with no program for (version, light count) gets one,
  // unlinked until its compile settles; a material it already has a program for is linked at once (cached). By default
  // a compile settles when its `then` is registered (after the capture's own same-frame readiness check), so a rig
  // primed with one frame has linked programs; `defer` holds each compile until the test settles it.
  const compiles: Array<{ target: unknown; face: number; root: THREE.Object3D; cam: THREE.Camera; settle: (ok?: boolean) => void }> = [];
  // `khr`: the renderer has KHR_parallel_shader_compile (the gate runs only then). `linking`: materials whose programs
  // still report isReady() false (three's properties.get(m).programs).
  const ctl = { defer: false, khr: true, linking: new Set<THREE.Material>(), onCompile: null as (() => void) | null };
  const made = new Map<THREE.Material, Set<string>>();
  const unlinked = new Set<THREE.Material>();
  /** The driver finishes a material's link on its own (its compile's promise not yet settled). */
  const link = (m: THREE.Material): void => { unlinked.delete(m); };
  const r = {
    info: { render: { calls: 11, triangles: 22, points: 33, lines: 44, frame: 55 } },
    autoClear: false, autoClearColor: false, autoClearDepth: false, autoClearStencil: false,
    xr: { enabled: true },
    getRenderTarget: () => target,
    getActiveCubeFace: () => face,
    getActiveMipmapLevel: () => mip,
    setRenderTarget(t: unknown, f = 0, m = 0) { target = t; face = f; mip = m; },
    getClearColor: (out: THREE.Color) => out.copy(clear),
    getClearAlpha: () => alpha,
    setClearColor(c: THREE.Color, a = 1) { clear.copy(c); alpha = a; },
    extensions: { has: (name: string) => name === 'KHR_parallel_shader_compile' && ctl.khr },
    properties: { get: (m: THREE.Material) => (made.has(m) ? { programs: new Map([['k', { isReady: () => !ctl.linking.has(m) && !unlinked.has(m) }]]) } : {}) },
    compileAsync(root: THREE.Object3D, cam: THREE.Camera) {
      ctl.onCompile?.();
      let lights = 0;
      root.traverseVisible((o) => { if ((o as THREE.Light).isLight) lights++; });
      const fresh: THREE.Material[] = [];
      root.traverseVisible((o) => {
        const m = (o as THREE.Mesh).material as THREE.Material | undefined;
        if (!m || Array.isArray(m)) return;
        const key = `${m.version}:${lights}`;
        let keys = made.get(m);
        if (!keys) { keys = new Set(); made.set(m, keys); }
        if (!keys.has(key)) { keys.add(key); unlinked.add(m); fresh.push(m); }
      });
      let cbs: Array<[() => void, () => void]> = [];
      let state: 'pending' | 'ok' | 'fail' = ctl.defer ? 'pending' : 'ok';
      const settle = (ok = true) => { state = ok ? 'ok' : 'fail'; for (const m of fresh) unlinked.delete(m); const run = cbs; cbs = []; for (const [a, b] of run) (ok ? a : b)(); };
      compiles.push({ target, face, root, cam, settle });
      return { then(a: () => void, b: () => void) { if (state === 'pending') cbs.push([a, b]); else { for (const m of fresh) unlinked.delete(m); (state === 'ok' ? a : b)(); } } };
    },
    getDrawingBufferSize: (out: THREE.Vector2) => out.set(1600, 1000),
    getPixelRatio: () => 2,
    render(root: THREE.Object3D, cam: THREE.Camera) {
      const t = target as THREE.WebGLCubeRenderTarget;
      const u = veilPoints ? ((veilPoints.material as THREE.ShaderMaterial).uniforms.uVeilPixelRatio as { value: number }).value : null;
      calls.push({ target, face, mip, root, cam, mips: t.texture.generateMipmaps, clear: clear.getHex(), alpha, autoClear: r.autoClear, xr: r.xr.enabled, starScale: u });
      r.info.render.calls += 5; r.info.render.triangles += 100;
    },
  };
  return { r, calls, compiles, ctl, link, clear, state: () => ({ target, face, mip, alpha, clear: clear.getHex() }), watchStars: (p: THREE.Points) => { veilPoints = p; } };
}

function veilObjects() {
  const size = 2;
  const faces = Array.from({ length: 6 }, () => new Uint8Array(size * size * 4));
  const stars = { count: 1, dir: new Float32Array([0, 1, 0]), color: new Float32Array([1, 1, 1]), sigma: new Float32Array([1]), halo: new Float32Array([0]) };
  const obj = createVeilObjects(stars, faces, size);
  obj.update({ timeOfDay: 0.02, opacity: 1, renderOrder: 3, pixelRatio: 2 });
  obj.root.visible = true;
  return obj;
}

function rig(o: { water?: boolean; primed?: boolean; renderer?: THREE.WebGLRenderer } = {}) {
  const scene = new THREE.Scene();
  const sky = new THREE.Group(); sky.name = 'sky';
  const weather = new THREE.Object3D(); weather.userData.skyWeather = true; sky.add(weather);
  const gradient = new THREE.Mesh();
  const veil = veilObjects();
  scene.add(gradient, sky, veil.root);
  const camera = new THREE.PerspectiveCamera(60, 1.6, 0.1, 1000);
  camera.position.set(10, 20, 30);
  scene.add(camera);
  const st = { t: 0, tod: 0.3, sealed: false, override: false, transition: 0, sky: sky as THREE.Object3D | null, water: o.water ?? true };
  const bg = new THREE.Color(0.25, 0.5, 0.75);
  const env: GfxWorldEnv = {
    ...NULL_ENV,
    skyObjects: () => st.sky, skyGradient: () => gradient, skyBackground: () => bg, cloudTime: () => st.t, timeOfDay: () => st.tod,
    sealedInterior: () => st.sealed, fogOverrideActive: () => st.override, fogOverrideTransition: () => st.transition, dayGroup: () => 4,
  };
  const sink: WaterSkySink = { cube: { value: null }, on: { value: 0 } };
  const clk = { ms: 0 }; // the capture's clock: 0.25 ms per read
  const cap = new WaterSkyCapture({ sink, waterPresent: () => st.water, now: () => (clk.ms += 0.25) });
  const s = stubRenderer();
  s.watchStars(veil.points);
  let frame = 0;
  const renderer = o.renderer ?? (s.r as unknown as THREE.WebGLRenderer);
  const ctx = (): GfxFrameContext => ({ renderer, scene, camera, effects: NO_EFFECTS, env, frame: ++frame });
  // Prime: the first capture frame compiles the programs (nothing rendered); the rig's compile settles at once, so the
  // next capture frame is the first full refresh. `primed: false` leaves the compile to the test.
  if (o.primed !== false) cap.before(ctx(), 2);
  return { scene, sky, weather, gradient, veil, camera, st, env, sink, cap, s, ctx, bg, clk };
}

describe('water sky: capture', () => {
  it('face cameras follow three\'s WebGL cube convention', () => {
    const { cap } = rig();
    cap.cubeCamera.position.set(0, 0, 0); cap.cubeCamera.updateMatrixWorld();
    const want: Array<[number[], number[]]> = [
      [[1, 0, 0], [0, 1, 0]], [[-1, 0, 0], [0, 1, 0]], [[0, 1, 0], [0, 0, -1]],
      [[0, -1, 0], [0, 0, 1]], [[0, 0, 1], [0, 1, 0]], [[0, 0, -1], [0, 1, 0]],
    ];
    const dir = new THREE.Vector3(), up = new THREE.Vector3();
    cap.faceCameras.forEach((c, i) => {
      c.getWorldDirection(dir);
      up.setFromMatrixColumn(c.matrixWorld, 1);
      expect(dir.toArray().map((v) => Math.round(v) + 0)).toEqual(want[i][0]);
      expect(up.toArray().map((v) => Math.round(v) + 0)).toEqual(want[i][1]);
    });
  });

  it('the cube holds display-encoded bytes: sRGB tag, RGBA8, isXRRenderTarget, mipmapped, no depth', () => {
    const { cap } = rig();
    const t = cap.target as THREE.WebGLCubeRenderTarget & { isXRRenderTarget?: boolean };
    expect([t.texture.colorSpace, t.texture.internalFormat, t.isXRRenderTarget, t.depthBuffer, t.texture.generateMipmaps, t.texture.minFilter, t.width])
      .toEqual([THREE.SRGBColorSpace, 'RGBA8', true, false, true, THREE.LinearMipmapLinearFilter, WATER_SKY_SIZE]);
  });

  it('a full refresh renders six faces at the camera, mipmaps on face 5 only, and puts every renderer state back', () => {
    const { cap, s, ctx, sink, bg, camera, veil } = rig();
    cap.before(ctx(), 2);
    expect(s.calls.map((c) => [c.face, c.mip, c.mips, c.target === cap.target, c.root === cap.view.root])).toEqual(
      [0, 1, 2, 3, 4, 5].map((f) => [f, 0, f === 5, true, true]));
    for (const c of s.calls) expect([c.clear, c.alpha, c.autoClear, c.xr]).toEqual([bg.getHex(), 1, true, false]);
    expect(cap.cubeCamera.position.toArray()).toEqual(camera.position.toArray());
    // Star scale: frame focal length 1000 / (2 tan 30 deg) device px against the face's 64 px, times the pixel ratio 2.
    const want = 2 * 64 / (1000 / (2 * Math.tan(Math.PI / 6)));
    expect(s.calls[0].starScale).toBeCloseTo(want, 12);
    expect(((veil.points.material as THREE.ShaderMaterial).uniforms.uVeilPixelRatio as { value: number }).value).toBe(2);
    expect(s.state()).toEqual({ target: 'frameTarget', face: 3, mip: 1, alpha: 0.5, clear: new THREE.Color(0.1, 0.2, 0.3).getHex() });
    expect([s.r.autoClear, s.r.autoClearColor, s.r.autoClearDepth, s.r.autoClearStencil, s.r.xr.enabled]).toEqual([false, false, false, false, true]);
    expect(s.r.info.render).toEqual({ calls: 11, triangles: 22, points: 33, lines: 44, frame: 55 });
    expect(cap.target.texture.generateMipmaps).toBe(true);
    expect([sink.cube.value, sink.on.value]).toEqual([cap.texture, 1]);
    expect(cap.report()).toMatchObject({ reason: 'captured', refreshes: 1, faces: 6, size: WATER_SKY_SIZE });
    cap.after();
    expect(sink.on.value).toBe(0);
  });

  it('the capture borrows the haze layer list with the water exclusions: weather hidden for the call only', () => {
    const { cap, s, ctx, weather, gradient, sky, veil } = rig();
    let seen: { kids: THREE.Object3D[]; weather: boolean } | null = null;
    const render = s.r.render;
    s.r.render = (root, cam) => { seen ??= { kids: root.children.slice(), weather: weather.visible }; render(root, cam); };
    cap.before(ctx(), 3);
    expect(seen!.kids).toEqual(expect.arrayContaining([gradient, sky, veil.root]));
    expect(seen!.weather).toBe(false);
    expect(weather.visible).toBe(true);
    expect(cap.view.root.children).toHaveLength(2);
  });

  it('cycles one face per frame on the cloud clock; nothing while it stands still', () => {
    const { cap, s, ctx, st } = rig();
    cap.before(ctx(), 2);
    s.calls.length = 0;
    for (let i = 0; i < 30; i++) cap.before(ctx(), 2);
    expect(s.calls).toHaveLength(0);
    expect(cap.report().reason).toBe('held');
    st.t = 0.5;
    const faces: number[] = [];
    for (let i = 0; i < 8; i++) { s.calls.length = 0; cap.before(ctx(), 2); faces.push(...s.calls.map((c) => c.face)); }
    expect(faces).toEqual([0, 1, 2, 3, 4, 5]);
  });

  it('gates: active below 2, the switch, no sky, hidden sky, sealed and no water render nothing and weigh 0', () => {
    const cases: Array<[string, (r: ReturnType<typeof rig>) => number]> = [
      ['off', () => 1],
      ['switch', (r) => { r.cap.setSwitches({ capture: false }); return 2; }],
      ['no-sky', (r) => { r.st.sky = null; return 2; }],
      ['sky-hidden', (r) => { r.sky.visible = false; return 3; }],
      ['sealed', (r) => { r.st.sealed = true; return 3; }],
      ['nowater', (r) => { r.st.water = false; return 2; }],
    ];
    for (const [reason, set] of cases) {
      const r = rig();
      r.cap.before(r.ctx(), 2); // a cube exists
      r.s.calls.length = 0;
      const lvl = set(r);
      r.cap.before(r.ctx(), lvl);
      expect([reason, r.s.calls.length, r.sink.on.value, r.cap.report().reason]).toEqual([reason, 0, 0, reason]);
    }
  });

  it('an environs override fades the last cube by its blend with no refresh, and the frame after it refreshes in full', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2);
    r.s.calls.length = 0;
    r.st.override = true; r.st.transition = 0.25; r.st.t = 3; // the clock moved: still no capture during the override
    r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason]).toEqual([0, 0.75, 'override']);
    r.st.transition = 1.5;
    r.cap.before(r.ctx(), 2);
    expect(r.sink.on.value).toBe(0);
    r.st.override = false;
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
  });

  it('the probe clears every face magenta with nothing drawn, refreshed in full when it is switched', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2);
    r.s.calls.length = 0;
    r.cap.setSwitches({ probe: true });
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
    for (const c of r.s.calls) { expect(c.clear).toBe(0xff00ff); expect(c.root.children).toHaveLength(0); }
    expect([r.sink.on.value, r.cap.report().reason]).toEqual([1, 'probe']);
    r.s.calls.length = 0;
    r.cap.setSwitches({ probe: false });
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
  });

  it('full rate renders six faces every frame', () => {
    const r = rig();
    r.cap.setSwitches({ fullRate: true });
    for (let i = 0; i < 3; i++) r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(18);
    expect(r.cap.report().refreshes).toBe(3);
  });

  // mathObjectsMadeBy counts Vector3, Color and Matrix4 constructions only (not arrays or closures): the reused
  // arrays are pinned by identity in the capture view's own test.
  it('constructs no Vector3, Color or Matrix4 per frame over 50 frames (cycles and a full refresh included)', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2); // warm
    const ctxs = Array.from({ length: 50 }, () => r.ctx());
    const made = mathObjectsMadeBy(() => {
      for (let i = 0; i < 50; i++) {
        r.st.t = i * 0.1;
        if (i === 25) r.st.tod = 0.6; // a full refresh mid-run
        r.cap.before(ctxs[i], 2);
        r.cap.after();
      }
    });
    expect(made).toEqual({ vector3: 0, color: 0, matrix4: 0 });
    expect(r.s.calls.length).toBeGreaterThan(20);
  });

  it('a capture that throws is retried in full on the next frame; three in a row stop it', () => {
    const r = rig();
    const render = r.s.r.render;
    let throws = 1;
    r.s.r.render = (root, cam) => { if (throws > 0) { throws--; throw new Error('lost context'); } render(root, cam); };
    const warn = console.warn; console.warn = () => {};
    try {
      r.cap.before(r.ctx(), 2); // the first full refresh throws on its first face
      expect([r.sink.on.value, r.cap.report().reason, r.cap.report().refreshes]).toEqual([0, 'error', 0]);
      r.cap.before(r.ctx(), 2); // the cloud clock has not moved: only the reset schedule makes this a full refresh
      expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().refreshes]).toEqual([6, 1, 'captured', 1]);
      // Three failures in a row: dead, no more renders, weight 0.
      expect(WATER_SKY_MAX_FAILURES).toBe(3);
      const r2 = rig();
      const render2 = r2.s.r.render;
      let n2 = 0;
      r2.s.r.render = (root, cam) => { n2++; if (n2 <= 3) throw new Error('lost context'); render2(root, cam); };
      for (let i = 0; i < 3; i++) r2.cap.before(r2.ctx(), 2);
      expect(n2).toBe(3);
      for (let i = 0; i < 5; i++) r2.cap.before(r2.ctx(), 2);
      expect([n2, r2.sink.on.value, r2.cap.report().reason]).toEqual([3, 0, 'error']);
      // A success in between resets the count: fail, succeed, fail, fail is still alive.
      const r3 = rig();
      const render3 = r3.s.r.render;
      let fail = false;
      r3.s.r.render = (root, cam) => { if (fail) throw new Error('x'); render3(root, cam); };
      fail = true; r3.cap.before(r3.ctx(), 2); // 1 failure
      fail = false; r3.cap.before(r3.ctx(), 2); // success: the count goes back to 0
      expect(r3.cap.report().reason).toBe('captured');
      fail = true; r3.st.tod = 0.6; r3.cap.before(r3.ctx(), 2); r3.cap.before(r3.ctx(), 2); // 2 failures in a row
      expect(r3.cap.report().reason).toBe('error');
      fail = false;
      r3.cap.before(r3.ctx(), 2);
      expect([r3.sink.on.value, r3.cap.report().reason]).toEqual([1, 'captured']);
    } finally { console.warn = warn; }
  });

  it('the Veil turning visible changes the sky signature: a full refresh; an unchanged Veil is not one', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2);
    r.s.calls.length = 0;
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(0); // unchanged
    r.veil.root.visible = false;
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
    r.s.calls.length = 0;
    r.veil.root.visible = true;
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
  });

  it('waterSkyWallClock: the schedule runs on the wall clock, so cycles run while the cloud clock is frozen', () => {
    const r = rig(); // its `now` advances 0.25 ms per read; the cloud clock (st.t) stays 0
    r.cap.before(r.ctx(), 2);
    r.s.calls.length = 0;
    for (let i = 0; i < 40; i++) r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(0); // frozen cloud clock: no cycle
    r.cap.setSwitches({ wallClock: true });
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6); // switching the clock is a full refresh
    r.s.calls.length = 0;
    // 0.5 s of wall clock is 2000 reads of the rig's clock: bump it by driving frames until a cycle shows up.
    let frames = 0;
    while (r.s.calls.length === 0 && frames < 3000) { r.cap.before(r.ctx(), 2); frames++; }
    expect(r.s.calls.map((c) => c.face)).toEqual([0]);
    expect(frames).toBeGreaterThan(100);
  });

  it('the first capture compiles its programs with the cube bound and renders nothing until they are ready: the gradient meanwhile', () => {
    const r = rig({ primed: false });
    r.s.ctl.defer = true;
    r.cap.before(r.ctx(), 2);
    expect(r.s.compiles).toHaveLength(1);
    const c = r.s.compiles[0];
    expect([c.target === r.cap.target, c.face, c.root === r.cap.view.root, c.cam === r.cap.cubeCamera.children[0]]).toEqual([true, 0, true, true]);
    expect(r.s.state()).toEqual({ target: 'frameTarget', face: 3, mip: 1, alpha: 0.5, clear: new THREE.Color(0.1, 0.2, 0.3).getHex() });
    expect([r.s.calls.length, r.sink.on.value, r.sink.cube.value]).toEqual([0, 0, null]);
    expect(r.cap.report()).toMatchObject({ reason: 'compiling', pendingCompiles: 1, compiles: 1, refreshes: 0, faces: 0 });
    r.st.t = 2; // the clock moves while it compiles: still nothing, and no second compile
    for (let i = 0; i < 3; i++) r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length, r.s.calls.length, r.sink.on.value, r.cap.report().reason]).toEqual([1, 0, 0, 'compiling']);
    c.settle();
    expect(r.cap.report().pendingCompiles).toBe(1); // known done only at the next capture frame's poll
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length, r.s.calls.length, r.sink.on.value, r.sink.cube.value]).toEqual([1, 6, 1, r.cap.texture]);
    expect(r.cap.report()).toMatchObject({ reason: 'captured', refreshes: 1, compiles: 1, pendingCompiles: 0 });
    // A failed compile does not wedge it: the capture goes ahead (three compiles on first draw, as before the gate).
    const r2 = rig({ primed: false });
    r2.s.ctl.defer = true;
    r2.cap.before(r2.ctx(), 2);
    r2.s.compiles[0].settle(false);
    r2.cap.before(r2.ctx(), 2);
    expect([r2.s.calls.length, r2.sink.on.value, r2.cap.report().pendingCompiles]).toEqual([6, 1, 0]);
  });

  it('a material new to the capture compiles first while the old cube stays bound; the frame after it is ready refreshes in full', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2); // the first cube
    r.s.calls.length = 0;
    r.s.ctl.defer = true;
    const moon = new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial());
    r.sky.add(moon);
    r.st.t = 0.5; // a cycle is due
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length, r.s.calls.length, r.sink.on.value, r.sink.cube.value, r.cap.report().reason]).toEqual([2, 0, 1, r.cap.texture, 'compiling']);
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length, r.s.calls.length, r.sink.on.value]).toEqual([2, 0, 1]);
    r.s.compiles[1].settle();
    r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length, r.cap.report().reason, r.cap.report().refreshes]).toEqual([6, 'captured', 2]);
  });

  it('a recompiled material (version bump) or a new light set compiles again; a known material hidden and shown does not', () => {
    const r = rig();
    const mat = new THREE.MeshBasicMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    r.cap.before(r.ctx(), 2); // compiles the mesh (settles at once)
    r.cap.before(r.ctx(), 2); // full refresh
    const n = r.s.compiles.length;
    // The check runs on capture frames only (a held frame draws nothing): step the clock so a cycle is due each time.
    mat.needsUpdate = true;
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length - n, r.cap.report().reason]).toEqual([1, 'compiling']);
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('captured');
    const light = new THREE.DirectionalLight();
    r.sky.add(light);
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length - n, r.cap.report().reason]).toEqual([2, 'compiling']);
    r.cap.before(r.ctx(), 2);
    r.s.calls.length = 0;
    r.veil.root.visible = false; // a signature change: a full refresh, with no compile
    r.cap.before(r.ctx(), 2);
    r.veil.root.visible = true;
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length - n, r.s.calls.length, r.cap.report().reason]).toEqual([2, 12, 'captured']);
  });

  it('a settled compile waits until every program three holds for its materials is linked', () => {
    const r = rig({ primed: false });
    const mat = new THREE.MeshLambertMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    r.s.ctl.linking.add(mat);
    r.cap.before(r.ctx(), 2); // compile starts; the stub's promise settles at once
    for (let i = 0; i < 3; i++) r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().pendingCompiles]).toEqual([0, 0, 'compiling', 1]);
    r.s.ctl.linking.delete(mat);
    r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().pendingCompiles]).toEqual([6, 1, 'captured', 0]);
  });

  it('real three: the main frame drawing a shared material with its own lights settles compileAsync early; the capture still waits for its own program', async () => {
    // Reviewer's case on three's own code: KHR on, every program the capture's compile makes held unlinked. three's
    // compileAsync polls properties.get(m).currentProgram, which the main frame's render (an extra point light: another
    // program variant, linked) overwrites, so its promise resolves while the capture's variant still links.
    const held = new Set<object>();
    let holding = false;
    const { renderer, stub } = createStubRenderer(64, 64, { extensions: ['KHR_parallel_shader_compile'], completionStatus: (p) => !held.has(p) });
    const gl = stub.gl as unknown as { createProgram: () => object };
    const create = gl.createProgram;
    gl.createProgram = () => { const p = create(); if (holding) held.add(p); return p; };
    const r = rig({ primed: false, renderer });
    const mat = new THREE.MeshLambertMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BoxGeometry(), mat));
    r.scene.add(new THREE.PointLight(0xffffff, 1));
    let settled = false;
    const compileAsync = renderer.compileAsync.bind(renderer);
    renderer.compileAsync = (...a: Parameters<typeof compileAsync>) => { const p = compileAsync(...a); p.then(() => { settled = true; }); return p; };
    holding = true;
    r.cap.before(r.ctx(), 2);
    holding = false;
    expect([held.size > 0, r.cap.report().reason]).toEqual([true, 'compiling']);
    r.scene.traverse((o) => { o.frustumCulled = false; }); // the main frame draws every object (three sets currentProgram on a draw)
    renderer.render(r.scene, r.camera); // the main frame: its own variant of each shared material, linked
    await new Promise((res) => setTimeout(res, 40)); // three re-polls every 10 ms
    expect(settled).toBe(true); // three's promise: done
    stub.reset();
    r.cap.before(r.ctx(), 2);
    expect([r.cap.report().reason, r.cap.report().pendingCompiles, r.cap.report().refreshes, stub.log.linkWaits]).toEqual(['compiling', 1, 0, 0]);
    held.clear(); // the capture's programs finish linking
    r.cap.before(r.ctx(), 2);
    expect([r.cap.report().reason, r.cap.report().pendingCompiles, r.cap.report().refreshes]).toEqual(['captured', 0, 1]);
  });

  it('no KHR_parallel_shader_compile: no gate (a wait would only add latency); the first capture renders at once', () => {
    const r = rig({ primed: false });
    r.s.ctl.khr = false;
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length, r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().compiles]).toEqual([0, 6, 1, 'captured', 0]);
  });

  it('compileMs is the slowest synchronous part of a gate compile', () => {
    const r = rig({ primed: false });
    r.s.ctl.onCompile = () => { r.clk.ms += 5; };
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().compileMs).toBeCloseTo(5.25, 9); // 5 ms in the call, plus the 0.25 ms clock read
    r.s.ctl.onCompile = () => { r.clk.ms += 1; };
    r.cap.before(r.ctx(), 2);
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2);
    expect([r.cap.report().compiles, r.cap.report().compileMs]).toEqual([2, 5.25]);
  });

  it('a compile that never settles: after WATER_SKY_COMPILE_TIMEOUT_S the capture renders anyway, and three timeouts in a row stop it', () => {
    const r = rig({ primed: false });
    r.s.ctl.defer = true; // nothing ever settles
    r.cap.setSwitches({ fullRate: true }); // every frame a full capture, so each one after a timeout compiles again
    expect(WATER_SKY_COMPILE_TIMEOUT_S).toBe(2);
    r.cap.before(r.ctx(), 2);
    const start = r.clk.ms;
    let frames = 0;
    while (r.cap.report().reason === 'compiling' && frames < 100000) { r.cap.before(r.ctx(), 2); frames++; }
    expect(r.clk.ms - start).toBeGreaterThanOrEqual(2000);
    expect(r.clk.ms - start).toBeLessThan(2010);
    expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().compileTimeouts, r.cap.report().pendingCompiles]).toEqual([6, 1, 'captured', 1, 0]);
    for (let i = 0; i < 100000 && r.cap.report().compileTimeouts < 3; i++) r.cap.before(r.ctx(), 2);
    expect(r.cap.report().compileTimeouts).toBe(3);
    const n = r.s.calls.length;
    for (let i = 0; i < 5; i++) r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length - n, r.sink.on.value, r.cap.report().reason]).toEqual([0, 0, 'error']);
  });

  it('a light set change recompiles a material known under the old one, even one hidden while the new set compiled', () => {
    const r = rig();
    const mat = new THREE.MeshLambertMaterial();
    const mesh = new THREE.Mesh(new THREE.BufferGeometry(), mat);
    r.sky.add(mesh);
    r.st.t += 0.5; r.cap.before(r.ctx(), 2); // compiles mat under no lights
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('captured');
    mesh.visible = false;
    r.sky.add(new THREE.DirectionalLight());
    r.st.t += 0.5; r.cap.before(r.ctx(), 2); // the new light set compiles without mat
    r.cap.before(r.ctx(), 2);
    const n = r.s.compiles.length;
    mesh.visible = true; // known only under the old light set
    r.st.t += 0.5; r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length - n, r.cap.report().reason]).toEqual([1, 'compiling']);
  });

  it('a hidden weather material (the capture hides weather) never triggers a compile', () => {
    const r = rig();
    const n = r.s.compiles.length;
    r.weather.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2);
    r.st.tod = 0.6;
    r.cap.before(r.ctx(), 2);
    expect([r.s.compiles.length - n, r.cap.report().reason]).toEqual([0, 'captured']);
  });

  it('a capture rebuilt over programs three already linked renders on its first frame; one over unlinked programs waits', () => {
    const r = rig(); // primed: its programs are linked
    r.cap.before(r.ctx(), 2);
    expect(r.s.calls).toHaveLength(6);
    r.cap.dispose();
    r.s.calls.length = 0;
    const cap2 = new WaterSkyCapture({ sink: r.sink, waterPresent: () => true, now: () => (r.clk.ms += 0.25) });
    cap2.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, cap2.report().reason, cap2.report().compiles, cap2.report().pendingCompiles]).toEqual([6, 1, 'captured', 1, 0]);
    // A material new to three (no program yet) is not linked: the rebuilt capture waits for it.
    cap2.dispose();
    r.s.calls.length = 0;
    r.s.ctl.defer = true;
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial()));
    const cap3 = new WaterSkyCapture({ sink: r.sink, waterPresent: () => true, now: () => (r.clk.ms += 0.25) });
    cap3.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, cap3.report().reason]).toEqual([0, 0, 'compiling']);
  });

  it('the timed-out compile\'s late promise is not the new compile\'s: with the new programs linked, it still waits for its own', () => {
    const r = rig({ primed: false });
    r.s.ctl.defer = true;
    r.cap.before(r.ctx(), 2); // compile A
    for (let i = 0; i < 100000 && r.cap.report().compileTimeouts === 0; i++) r.cap.before(r.ctx(), 2);
    const mat = new THREE.MeshBasicMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2); // compile B
    expect([r.s.compiles.length, r.cap.report().reason]).toEqual([2, 'compiling']);
    r.s.link(mat); // B's new program links on the driver; B's promise has not settled
    r.s.compiles[0].settle(); // A's promise, late
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('compiling');
    r.s.compiles[1].settle();
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('captured');
  });

  it('waterSkySyncCompile (gfx-ab capture task): no gate, the capture draws at once; a compile in flight is abandoned', () => {
    const r = rig({ primed: false });
    r.s.ctl.defer = true; // nothing would ever settle
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('compiling');
    r.cap.setSwitches({ syncCompile: true });
    r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length, r.sink.on.value, r.cap.report().reason, r.cap.report().pendingCompiles]).toEqual([6, 1, 'captured', 0]);
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('held'); // what the capture task reads after its grab frame
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), new THREE.MeshBasicMaterial())); // a new material: still no wait
    r.st.t += 0.5;
    const n = r.s.calls.length;
    r.cap.before(r.ctx(), 2);
    expect([r.s.calls.length - n, r.cap.report().reason, r.s.compiles.length]).toEqual([1, 'captured', 1]);
    r.s.compiles[0].settle(); // the abandoned compile's late promise changes nothing
    expect(r.cap.report().pendingCompiles).toBe(0);
  });

  it('a timed-out compile whose promise settles late does not release the compile started after it', () => {
    const r = rig({ primed: false });
    r.s.ctl.defer = true;
    const mat = new THREE.MeshBasicMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), mat));
    r.cap.before(r.ctx(), 2); // compile 1 (never settles on its own)
    let frames = 0;
    while (r.cap.report().compileTimeouts === 0 && frames < 100000) { r.cap.before(r.ctx(), 2); frames++; }
    expect(r.cap.report().reason).toBe('captured'); // rendered anyway after the timeout
    const mat2 = new THREE.MeshBasicMaterial();
    r.sky.add(new THREE.Mesh(new THREE.BufferGeometry(), mat2));
    r.st.t += 0.5;
    r.cap.before(r.ctx(), 2); // compile 2 starts: mat (still unlinked) and mat2
    expect([r.s.compiles.length, r.cap.report().reason]).toEqual([2, 'compiling']);
    r.s.ctl.linking.add(mat2); // compile 2's own program still links after compile 1 settles
    r.s.compiles[0].settle(); // compile 1's promise, late
    r.cap.before(r.ctx(), 2);
    expect([r.cap.report().reason, r.cap.report().pendingCompiles]).toEqual(['compiling', 1]);
    r.s.compiles[1].settle();
    r.cap.before(r.ctx(), 2);
    expect(r.cap.report().reason).toBe('compiling'); // settled, but mat2 is still linking
    r.s.ctl.linking.delete(mat2);
    r.cap.before(r.ctx(), 2);
    expect([r.cap.report().reason, r.cap.report().pendingCompiles]).toEqual(['captured', 0]);
  });

  it('dispose forgets every compiled program', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2);
    expect((r.cap as unknown as { compiled: Map<number, number> }).compiled.size).toBeGreaterThan(0);
    r.cap.dispose();
    expect((r.cap as unknown as { compiled: Map<number, number> }).compiled.size).toBe(0);
  });

  it('dispose releases the cube from the sink', () => {
    const r = rig();
    r.cap.before(r.ctx(), 2);
    r.cap.dispose();
    expect([r.sink.cube.value, r.sink.on.value]).toEqual([null, 0]);
  });
});

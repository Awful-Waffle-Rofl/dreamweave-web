/**
 * PERF.4 — first-look hitch: the renderer prewarm (scene/RendererWarmup).
 *
 * three.js compiles programs and uploads textures / geometry on first draw,
 * so the first camera sweep after login / teleport stalled (real GPU, M3 Max:
 * 2-3 frames over 100 ms, max 375 ms, turning phase only). The warmup pays
 * that cost while the opaque portal-space overlay covers the world canvas:
 * initTexture for every material texture, compileAsync(scene, camera), then
 * one 1x1-scissor render per frame at WARM_HEADINGS yaw headings plus a
 * look-down pass. During visible play newly streamed subtrees get
 * compileAsync (only with KHR_parallel_shader_compile, non-blocking) and one
 * 1x1 unlit draw that uploads their geometry.
 *
 * These tests drive the REAL RendererWarmup against a recording fake
 * renderer and a real three.js scene/camera.
 */
import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import { threeOffGate } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import * as THREE from 'three';
import {
  RendererWarmup, type WarmupRenderer, type WarmupProgram,
  WARM_HEADINGS, QUIET_MS, MAX_WAIT_MS, PARALLEL_COMPILE_EXT, UPLOAD_HALF_EXTENT, PLAY_WARM_MAX_DRAWABLES,
} from '../packages/renderer/src/scene/RendererWarmup.js';
import { loadDomWindow, installDomGlobals } from './_harness/dom.js';
import {
  DatLightBudget, fixedPointLightTotal, attachedAndVisible, RETAIL_STARTUP_LIGHT_CAPS, RETAIL_MAX_LIGHT_CAPS,
  DEFAULT_RESERVED_EXTERNAL_LIGHTS, DEFAULT_FILLER_STEP,
} from '../packages/renderer/src/effects/DatLightBudget.js';
import { degradeLevelDerived } from '../packages/renderer/src/models/DegradeLod.js';
import {
  CATCH_UP_SCAN_TICKS, COVER_SLICE_BUDGET_MS, COVER_BATCH_FIRST_SIZE, SWEEP_READY_MAX_WAIT_MS,
} from '../packages/renderer/src/scene/RendererWarmup.js';
import { perfSwitchOn, WARM_SLICE_DREAMWEAVE_DEFAULT } from '../packages/renderer/src/dreamweave/perf/perfSwitch.js';
import { setDebugGlobalsEnabledForTest } from '../packages/renderer/src/utils/debugGlobals.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { applyRetailLighting, setCellLighting } from '../packages/renderer/src/models/RetailLighting.js';
import { markSharedMaterial } from '../packages/renderer/src/models/MaterialOwnership.js';
import { fadedMaterialVariant, PHYSICS_STATE_KEY } from '../packages/renderer/src/models/ObjectTranslucency.js';

interface Call { op: string; args: unknown[]; target: unknown; scissorTest: boolean; scissor: number[] }

class FakeRenderer implements WarmupRenderer {
  calls: Call[] = [];
  target: THREE.WebGLRenderTarget | null;
  scissorTest = false;
  scissor = new THREE.Vector4(3, 4, 500, 400);
  exts: Set<string>;
  pendingCompiles: Array<() => void> = [];
  readonly extensions = { has: (n: string) => this.exts.has(n) };
  readonly info = { programs: [] as Array<{ getUniforms(): unknown }> };
  constructor(opts: { parallel?: boolean; target?: THREE.WebGLRenderTarget | null } = {}) {
    this.exts = new Set(opts.parallel ? [PARALLEL_COMPILE_EXT] : []);
    this.target = opts.target ?? null;
  }
  private rec(op: string, args: unknown[]): void {
    this.calls.push({ op, args, target: this.target, scissorTest: this.scissorTest, scissor: this.scissor.toArray() });
  }
  compile(scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null): unknown {
    const items: THREE.Object3D[] = [];
    scene.traverse(o => { items.push(o); });
    this.rec('compile', [scene, camera, targetScene, items]);
    return new Set();
  }
  compileAsync(scene: THREE.Object3D, camera: THREE.Camera, targetScene?: THREE.Scene | null): Promise<unknown> {
    this.rec('compileAsync', [scene, camera, targetScene, [...scene.children]]);
    return new Promise(res => this.pendingCompiles.push(() => res(scene)));
  }
  initTexture(t: THREE.Texture): void { this.rec('initTexture', [t]); }
  render(scene: THREE.Object3D, camera: THREE.Camera): void {
    const c = camera as THREE.PerspectiveCamera;
    this.rec('render', [scene, camera, c.position.clone(), c.rotation.clone(), c.fov,
      [...scene.children], (scene as THREE.Scene).overrideMaterial]);
  }
  getRenderTarget() { return this.target; }
  setRenderTarget(t: THREE.WebGLRenderTarget | null) { this.target = t; }
  getScissor(v: THREE.Vector4) { return v.copy(this.scissor); }
  setScissor(x: number, y: number, w: number, h: number) { this.scissor.set(x, y, w, h); }
  getScissorTest() { return this.scissorTest; }
  setScissorTest(b: boolean) { this.scissorTest = b; }
  ops(op: string) { return this.calls.filter(c => c.op === op); }
  resolveCompiles() { for (const r of this.pendingCompiles.splice(0)) r(); }
}

function tex(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array(4), 1, 1);
  t.needsUpdate = true;
  return t;
}

function world() {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(100, 12, 200);
  camera.rotation.set(-0.1, 0.7, 0, 'YXZ');
  camera.updateMatrixWorld(true);
  const texA = tex(), texB = tex(), texHidden = tex(), texUniform = tex();
  const a = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texA }));
  const b = new THREE.Mesh(new THREE.BoxGeometry(), [
    new THREE.MeshLambertMaterial({ map: texB }), new THREE.MeshLambertMaterial({ map: texA }),
  ]);
  // A degrade / LOD level not drawn yet — its texture must still be warmed.
  const hidden = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: texHidden }));
  hidden.visible = false;
  const shader = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.ShaderMaterial({ uniforms: { u: { value: texUniform } } }));
  // A material whose texture has no image yet (async decode) is left alone.
  const pendingTex = new THREE.Texture();
  const pending = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: pendingTex }));
  scene.add(a, b, hidden, shader, pending);
  return { scene, camera, textures: [texA, texB, texHidden, texUniform], pendingTex, hidden };
}

function harness(opts: { parallel?: boolean; target?: THREE.WebGLRenderTarget | null } = {}) {
  const w = world();
  const r = new FakeRenderer(opts);
  const env = { covered: false, version: 1 };
  const warm = new RendererWarmup(r, w.scene, w.camera, {
    isCovered: () => env.covered,
    contentVersion: () => env.version,
  });
  return { ...w, r, env, warm };
}

const flush = () => new Promise(res => setTimeout(res, 0));

describe('acgl2 threeOff (M6 step 5): the warmup compiles, uploads and renders nothing for a world three does not draw', () => {
  afterEach(() => { threeOffGate.active = null; });
  const THREE_WORK = ['compile', 'compileAsync', 'initTexture', 'render'];
  const run = (h: ReturnType<typeof harness>) => {
    h.env.covered = true;
    h.warm.requestWarm();
    for (let t = 0; t < 3000; t += 16) h.warm.tick(t);
    h.env.covered = false;
    const block = new THREE.Group();
    block.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ map: tex() })));
    h.scene.add(block);
    h.scene.updateMatrixWorld(true);
    h.warm.noteAdded(block); // the play path: a compileAsync and the 1x1 upload render
    for (let t = 3000; t < 4000; t += 16) h.warm.tick(t);
    return h.r.calls.filter((c) => THREE_WORK.includes(c.op)).map((c) => c.op);
  };

  it('with the gate on a cover sweep and a play-time subtree make zero render / compile / compileAsync / initTexture calls', () => {
    threeOffGate.active = () => true;
    expect(run(harness({ parallel: true, target: new THREE.WebGLRenderTarget(2, 2) }))).toEqual([]);
    threeOffGate.active = () => true;
    expect(run(harness({ parallel: false }))).toEqual([]);
  });

  it('the control: the same flow with the gate off does compile and render (the wrapper changes nothing)', () => {
    const ops = run(harness({ parallel: true, target: new THREE.WebGLRenderTarget(2, 2) }));
    expect(ops).toContain('render');
    expect(ops).toContain('compileAsync');
  });
});

describe('PERF.4 RendererWarmup — while the world is visible', () => {
  it('uncovered: no texture upload, no scene compile, no warm render — even after requestWarm and content changes', () => {
    const h = harness({ parallel: true });
    h.warm.requestWarm();
    for (let t = 0; t < 5000; t += 16) {
      if (t === 800) h.env.version++;
      h.warm.tick(t);
    }
    expect(h.r.calls).toEqual([]);
    expect(h.warm.busy).toBe(false);
  });

  it('during play a newly streamed subtree\'s drawables are compileAsync\'d (targetScene = scene) and its geometry uploaded by one 1x1 unlit draw', () => {
    const h = harness({ parallel: true, target: new THREE.WebGLRenderTarget(2, 2) });
    const prevTarget = h.r.target;
    const block = new THREE.Group();
    block.position.set(5, 0, 7);
    block.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ map: tex() })));
    h.scene.add(block);
    h.scene.updateMatrixWorld(true);
    const worldBefore = block.children[0].matrixWorld.clone();
    h.warm.noteAdded(block);
    h.warm.tick(0);
    expect(h.r.calls.map(c => c.op)).toEqual(['compileAsync', 'render']);
    const [obj, cam, target, listed] = h.r.calls[0].args as [THREE.Object3D, THREE.Camera, THREE.Scene, THREE.Object3D[]];
    // A compile root that LISTS the subtree's drawables (it never adopts them), emptied afterwards.
    expect(obj).not.toBe(h.scene);
    expect(listed).toEqual([block.children[0]]);
    expect(obj.children).toEqual([]);
    expect(cam).toBe(h.camera);
    expect(target).toBe(h.scene);
    expect(h.r.calls[0].target).toBeNull(); // compiled for the canvas variant

    // The upload draw: only the new subtree, an unlit override material (no
    // lit program variant), a whole-ring camera, 1x1 scissor on the canvas.
    const up = h.r.calls[1];
    const [root, upCam] = up.args as [THREE.Scene, THREE.Camera];
    // The subtree's drawables, flattened (its lights are not gathered: PERF.firefox-cover-compile-stall).
    expect(up.args[5]).toEqual([block.children[0]]);
    expect((up.args[6] as THREE.Material).type).toBe('MeshBasicMaterial');
    expect(root).not.toBe(h.scene);
    expect(root.matrixWorldAutoUpdate).toBe(false); // never recomputes the subtree's matrices
    expect((upCam as THREE.OrthographicCamera).isOrthographicCamera).toBe(true);
    expect((upCam as THREE.OrthographicCamera).right).toBe(UPLOAD_HALF_EXTENT);
    expect(up.scissorTest).toBe(true);
    expect(up.scissor).toEqual([0, 0, 1, 1]);
    expect(up.target).toBeNull();

    // Nothing visible moved: the subtree keeps its parent and world matrix,
    // the proxy holds nothing afterwards, renderer state is restored.
    expect(block.parent).toBe(h.scene);
    expect(block.children[0].matrixWorld.equals(worldBefore)).toBe(true);
    expect(root.children).toEqual([]);
    expect(h.r.target).toBe(prevTarget);
    expect(h.r.scissorTest).toBe(false);
    expect(h.r.scissor.toArray()).toEqual([3, 4, 500, 400]);
    // Queue is drained: nothing on the next frame.
    h.warm.tick(16);
    expect(h.r.calls.length).toBe(2);
  });

  it('without KHR_parallel_shader_compile the play-time compile is skipped (a synchronous link) but the upload draw still runs', () => {
    const h = harness({ parallel: false });
    const block = new THREE.Group();
    block.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial()));
    h.scene.add(block);
    h.warm.noteAdded(block);
    h.warm.tick(0);
    expect(h.r.calls.map(c => c.op)).toEqual(['render']);
  });

  it('a subtree removed again before the next frame is neither compiled nor drawn', () => {
    const h = harness({ parallel: true });
    const block = new THREE.Group();
    h.warm.noteAdded(block); // never parented
    h.warm.tick(0);
    expect(h.r.calls).toEqual([]);
  });
});

/**
 * PERF.play-warm-batch (live, 2026-12-03, Patriarch valley 0x72C8 -> 0x73C8): one compileAsync per streamed
 * subtree, and three.js compile() walks the whole target scene for its lights on every call. A crossing added
 * 250-1,232 bare script anchors in one frame and froze it 0.25-3.4 s at 1x, 4.5 s at a 4x CPU throttle.
 */
describe('PERF.play-warm-batch - the play-time warm walks the scene once a frame, skips anchors, and is budgeted', () => {
  const mesh = (name: string) => { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial()); m.name = name; return m; };
  const block = (name: string, meshes: number) => {
    const g = new THREE.Group();
    g.name = name;
    for (let i = 0; i < meshes; i++) g.add(mesh(`${name}/${i}`));
    return g;
  };
  /** A placeAnimatedScenery script anchor: a transform-only Object3D. */
  const anchor = () => { const a = new THREE.Object3D(); a.name = 'scenery_script_2000407'; return a; };

  it('N subtrees added in one frame: ONE compileAsync listing all their drawables, and one upload draw', () => {
    const h = harness({ parallel: true });
    const blocks = [block('a', 2), block('b', 1), block('c', 3)];
    for (const b of blocks) { h.scene.add(b); h.warm.noteAdded(b); }
    h.warm.tick(0);
    expect(h.r.ops('compileAsync').length).toBe(1);
    expect(h.r.ops('render').length).toBe(1);
    const [, cam, target, listed] = h.r.ops('compileAsync')[0].args as [THREE.Object3D, THREE.Camera, THREE.Scene, THREE.Object3D[]];
    expect(cam).toBe(h.camera);
    expect(target).toBe(h.scene); // the scene's own lights key the programs, as before
    const all = blocks.flatMap(b => b.children);
    expect(listed).toEqual(all);
    expect(h.r.ops('render')[0].args[5]).toEqual(all);
    for (const b of blocks) expect(b.parent).toBe(h.scene);
    expect(h.warm.stats.playCompiles).toBe(1);
    h.warm.tick(16);
    expect(h.r.calls.length).toBe(2);
  });

  it('subtrees with no drawable (script anchors) get no compile and no upload draw', () => {
    for (const parallel of [true, false]) {
      const h = harness({ parallel });
      for (let i = 0; i < 250; i++) { const a = anchor(); h.scene.add(a); h.warm.noteAdded(a); }
      h.warm.tick(0);
      h.warm.tick(16);
      expect(h.r.calls).toEqual([]);
      expect(h.warm.stats.playCompiles).toBe(0);
      expect(h.warm.stats.playUploadRenders).toBe(0);
    }
  });

  it('anchors mixed with a real subtree: only the real drawables are listed', () => {
    const h = harness({ parallel: true });
    const real = block('real', 2);
    const a1 = anchor(), a2 = anchor();
    for (const o of [a1, real, a2]) { h.scene.add(o); h.warm.noteAdded(o); }
    h.warm.tick(0);
    expect(h.r.ops('compileAsync').length).toBe(1);
    expect(h.r.ops('compileAsync')[0].args[3]).toEqual(real.children);
  });

  it('a burst over the budget spreads: at most PLAY_WARM_MAX_DRAWABLES drawables a frame, the rest drain in later frames in order', () => {
    const h = harness({ parallel: true });
    const blocks = Array.from({ length: 10 }, (_, i) => block(`b${i}`, 20)); // 200 drawables
    for (const b of blocks) { h.scene.add(b); h.warm.noteAdded(b); }
    const perFrame: THREE.Object3D[][] = [];
    for (let f = 0; f < 10; f++) {
      const n0 = h.r.ops('compileAsync').length;
      h.warm.tick(f * 16);
      const now = h.r.ops('compileAsync');
      if (now.length > n0) perFrame.push(now[now.length - 1].args[3] as THREE.Object3D[]);
    }
    expect(perFrame.length).toBeGreaterThan(1);
    for (const listed of perFrame) expect(listed.length).toBeLessThanOrEqual(PLAY_WARM_MAX_DRAWABLES);
    // Every drawable exactly once, in arrival order.
    expect(perFrame.flat()).toEqual(blocks.flatMap(b => b.children));
    expect(h.r.ops('render').length).toBe(perFrame.length);
  });

  it('a compileAsync that throws synchronously leaves the compile root empty, and the next frame lists only its new drawables', () => {
    const h = harness({ parallel: true });
    const orig = h.r.compileAsync.bind(h.r);
    let fail = true;
    h.r.compileAsync = (scene, camera, target) => {
      const p = orig(scene, camera, target); // recorded first (args[0] = the root, args[3] = what it listed)
      if (fail) { fail = false; throw new Error('context lost mid-compile'); }
      return p;
    };
    const first = block('first', 2);
    h.scene.add(first); h.warm.noteAdded(first);
    expect(() => h.warm.tick(0)).toThrow('context lost mid-compile');
    const root = h.r.ops('compileAsync')[0].args[0] as THREE.Object3D;
    expect(h.r.ops('compileAsync')[0].args[3]).toEqual(first.children);
    expect(root.children).toEqual([]); // the finally cleared it: no drawable is held past the throw
    const next = block('next', 1);
    h.scene.add(next); h.warm.noteAdded(next);
    h.warm.tick(16);
    expect(h.r.ops('compileAsync').length).toBe(2);
    expect(h.r.ops('compileAsync')[1].args[0]).toBe(root);
    expect(h.r.ops('compileAsync')[1].args[3]).toEqual(next.children);
    expect(root.children).toEqual([]);
  });

  it('one subtree larger than the budget is still warmed whole (at least one subtree a frame)', () => {
    const h = harness({ parallel: true });
    const big = block('big', PLAY_WARM_MAX_DRAWABLES + 5);
    h.scene.add(big); h.warm.noteAdded(big);
    h.warm.tick(0);
    expect(h.r.ops('compileAsync')[0].args[3]).toEqual(big.children);
  });

  it('a carried-over subtree removed before its turn is skipped', () => {
    const h = harness({ parallel: true });
    const first = block('first', PLAY_WARM_MAX_DRAWABLES);
    const carried = block('carried', 3);
    const kept = block('kept', 1);
    for (const b of [first, carried, kept]) { h.scene.add(b); h.warm.noteAdded(b); }
    h.warm.tick(0);
    expect(h.r.ops('compileAsync')[0].args[3]).toEqual(first.children);
    h.scene.remove(carried); // unloaded while waiting
    h.warm.tick(16);
    expect(h.r.ops('compileAsync').length).toBe(2);
    expect(h.r.ops('compileAsync')[1].args[3]).toEqual(kept.children);
    h.warm.tick(32);
    expect(h.r.ops('compileAsync').length).toBe(2);
  });

  it('real three.js (stub GL): the batched compile makes exactly the programs the real draw of the scene uses', () => {
    const { renderer, stub } = createStubRenderer(64, 64, { extensions: [PARALLEL_COMPILE_EXT] });
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    scene.add(new THREE.PointLight(0xffffff, 1, 10, 1)); // a light already in the world
    const warm = new RendererWarmup(renderer, scene, camera, { isCovered: () => false, contentVersion: () => 1 });
    // Streamed landblocks, each with its own DAT point light beside its meshes, plus script anchors.
    for (let i = 0; i < 3; i++) {
      const g = new THREE.Group();
      g.add(new THREE.PointLight(0xffffff, 1, 10, 1));
      g.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ color: 0x102030 * (i + 1) })));
      scene.add(g); warm.noteAdded(g);
      const a = new THREE.Object3D(); scene.add(a); warm.noteAdded(a);
    }
    warm.tick(0);
    const keysOf = () => new Set((renderer.info.programs ?? []).map(p => (p as unknown as { cacheKey: string }).cacheKey));
    const afterWarm = keysOf();
    const created = stub.log.programsCreated;
    expect(created).toBeGreaterThan(0);
    renderer.render(scene, camera); // the world's first real draw
    // The real draw created no program the warm had not (the lit programs were keyed on the scene's own lights).
    const lit = [...keysOf()].filter(k => !afterWarm.has(k));
    expect(lit).toEqual([]);
    expect(stub.log.programsCreated).toBe(created);
  });
});

describe('RELEASE.streaming-charselect-weight RendererWarmup.precompile — sky programs compile at character select, not in the login gate', () => {
  // 2026-10-05: the fully built sky's lit programs were first compiled by the
  // login gate's cover warm, holding it ~2 s (one rendered frame in 8 s of
  // gate on SwiftShader). precompile() moves that to the next uncovered frame.
  function sky() {
    const map = tex();
    const group = new THREE.Group();
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshLambertMaterial({ map })));
    const unloaded = new THREE.Texture(); // async decode pending: left to its first draw
    group.add(new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: unloaded })));
    return { group, map };
  }

  it('the next uncovered frame uploads the subtree\'s textures and compileAsyncs it against the scene\'s lights, on the canvas variant', () => {
    const h = harness({ parallel: true, target: new THREE.WebGLRenderTarget(2, 2) });
    const prevTarget = h.r.target;
    const s = sky();
    h.scene.add(s.group);
    h.warm.precompile(s.group);
    expect(h.r.calls).toEqual([]); // nothing until the frame
    h.warm.tick(0);
    expect(h.r.calls.map(c => c.op)).toEqual(['initTexture', 'compileAsync']);
    expect(h.r.calls[0].args[0]).toBe(s.map);
    const [obj, cam, target] = h.r.calls[1].args;
    expect(obj).toBe(s.group);
    expect(cam).toBe(h.camera);
    expect(target).toBe(h.scene); // the scene's (pinned) point lights key the program
    expect(h.r.calls[1].target).toBeNull();
    expect(h.r.target).toBe(prevTarget);
    expect(h.warm.stats.precompiles).toBe(1);
    // Drained: nothing more on later frames, and no warm render ever (it is not a cover).
    h.warm.tick(16);
    h.warm.tick(32);
    expect(h.r.calls.length).toBe(2);
    expect(h.r.ops('render')).toEqual([]);
  });

  it('compiles each subtree once against the scene\'s own lights (the sun stays on in a sealed cell, so numDirLights never changes)', () => {
    const h = harness({ parallel: true });
    const sun = new THREE.DirectionalLight();
    h.scene.add(sun);
    const s = sky();
    h.scene.add(s.group);
    const sunAtCompile: boolean[] = [];
    const compile = h.r.compileAsync.bind(h.r);
    h.r.compileAsync = (o, c, t) => { sunAtCompile.push(sun.visible); return compile(o, c, t); };
    h.warm.precompile(s.group);
    h.warm.tick(0);
    expect(h.r.ops('compileAsync').map(c => c.args[0])).toEqual([s.group]);
    expect(sunAtCompile).toEqual([true]);
    expect(sun.visible).toBe(true); // nothing visible changed
  });

  it('runs without KHR_parallel_shader_compile too, sliced (PERF.firefox-cover-compile-stall): a link at character select beats one inside the gate', () => {
    const h = harness({ parallel: false });
    const s = sky();
    h.scene.add(s.group);
    h.warm.precompile(s.group);
    for (let t = 0; t < 10 * 16; t += 16) h.warm.tick(t);
    expect(h.r.ops('compileAsync')).toEqual([]);
    // Every mesh of the subtree compiled against the scene's lights, none of the scene's other objects.
    const compiled = h.r.ops('compile').flatMap(c => c.args[3] as THREE.Object3D[]);
    expect(new Set(compiled)).toEqual(new Set(s.group.children));
    for (const c of h.r.ops('compile')) expect(c.args[2]).toBe(h.scene);
    expect(h.warm.stats.precompiles).toBe(1);
  });

  it('under a cover the queue waits (the full warm compiles the scene), then drains on the first uncovered frame', () => {
    const h = harness({ parallel: true });
    const s = sky();
    h.scene.add(s.group);
    h.env.covered = true;
    h.warm.precompile(s.group);
    h.warm.tick(0);
    expect(h.r.ops('compileAsync').map(c => c.args[0])).not.toContain(s.group);
    h.env.covered = false;
    h.warm.tick(16);
    expect(h.r.ops('compileAsync').map(c => c.args[0])).toContain(s.group);
  });

  it('a subtree queued twice compiles once; one removed before the frame (a day-group rebuild) is skipped', () => {
    const h = harness({ parallel: true });
    const a = sky(), b = sky();
    h.scene.add(a.group);
    h.warm.precompile(a.group);
    h.warm.precompile(a.group);
    h.warm.precompile(b.group); // never parented (replaced before the frame)
    h.warm.tick(0);
    expect(h.r.ops('compileAsync').map(c => c.args[0])).toEqual([a.group]);
  });
});

describe('PERF.4 RendererWarmup — the cover-time warm (KHR_parallel_shader_compile: compileAsync)', () => {
  it('under the cover, once content is quiet: textures, then compileAsync(scene), then one scissored pass per frame', async () => {
    const h = harness({ parallel: true, target: null });
    h.env.covered = true;
    h.warm.tick(0);
    expect(h.r.calls).toEqual([]); // content just seen; waiting for quiet
    h.warm.tick(QUIET_MS - 1);
    expect(h.r.calls).toEqual([]);
    h.warm.tick(QUIET_MS);

    // 1. every material texture (hidden LOD + ShaderMaterial uniform included), once each
    const inits = h.r.ops('initTexture').map(c => c.args[0]);
    expect(new Set(inits)).toEqual(new Set(h.textures));
    expect(inits.length).toBe(h.textures.length);
    expect(inits).not.toContain(h.pendingTex);

    // 2. compileAsync of the whole scene with the real camera, against the canvas
    const compiles = h.r.ops('compileAsync');
    expect(compiles.length).toBe(1);
    expect(compiles[0].args[0]).toBe(h.scene);
    expect(compiles[0].args[1]).toBe(h.camera);
    expect(compiles[0].target).toBeNull();
    expect(h.warm.busy).toBe(true);

    // No render until the programs are ready.
    h.warm.tick(QUIET_MS + 16);
    expect(h.r.ops('render').length).toBe(0);
    h.r.resolveCompiles();
    await flush();

    // 3. one pass per frame: WARM_HEADINGS yaw headings + one look-down
    for (let i = 0; i < WARM_HEADINGS + 1; i++) {
      h.warm.tick(QUIET_MS + 32 + i * 16);
      expect(h.r.ops('render').length).toBe(i + 1);
    }
    expect(h.warm.busy).toBe(false);
    h.warm.tick(2000);
    expect(h.r.ops('render').length).toBe(WARM_HEADINGS + 1);

    const renders = h.r.ops('render');
    const camPos = new THREE.Vector3();
    h.camera.getWorldPosition(camPos);
    const yaws = new Set<number>();
    for (const c of renders) {
      const [scene, cam, pos, rot] = c.args as [THREE.Scene, THREE.Camera, THREE.Vector3, THREE.Euler, number];
      expect(scene).toBe(h.scene);
      expect(cam).not.toBe(h.camera); // a private warm camera
      expect((pos as THREE.Vector3).distanceTo(camPos)).toBeLessThan(1e-9);
      expect(c.scissorTest).toBe(true);
      expect(c.scissor).toEqual([0, 0, 1, 1]);
      expect(c.target).toBeNull();
      yaws.add(Math.round((rot as THREE.Euler).y * 1e6));
    }
    // Horizontal headings cover the full circle; the extra pass pitches down.
    expect(yaws.size).toBeGreaterThanOrEqual(WARM_HEADINGS);
    expect((renders[WARM_HEADINGS].args[3] as THREE.Euler).x).toBeLessThan(-0.5);
    expect(h.warm.stats.coverWarms).toBe(1);
  });

  it('no visible state changes: camera, scene graph, materials, and the renderer\'s target/scissor are restored', async () => {
    const rt = new THREE.WebGLRenderTarget(4, 4);
    const h = harness({ parallel: true, target: rt });
    const camBefore = {
      pos: h.camera.position.clone(), quat: h.camera.quaternion.clone(),
      fov: h.camera.fov, aspect: h.camera.aspect, proj: h.camera.projectionMatrix.clone(),
    };
    const children = [...h.scene.children];
    const materialsBefore = h.scene.children.map(o => JSON.stringify((o as THREE.Mesh).material));
    h.env.covered = true;
    h.warm.tick(0);
    h.warm.tick(QUIET_MS);
    expect(h.r.target).toBe(rt);
    h.r.resolveCompiles();
    await flush();
    for (let i = 0; i < WARM_HEADINGS + 1; i++) {
      h.warm.tick(QUIET_MS + 16 * (i + 1));
      expect(h.r.target).toBe(rt);
      expect(h.r.scissorTest).toBe(false);
      expect(h.r.scissor.toArray()).toEqual([3, 4, 500, 400]);
    }
    expect(h.r.ops('render').length).toBe(WARM_HEADINGS + 1);
    expect(h.camera.position.equals(camBefore.pos)).toBe(true);
    expect(h.camera.quaternion.equals(camBefore.quat)).toBe(true);
    expect(h.camera.fov).toBe(camBefore.fov);
    expect(h.camera.aspect).toBe(camBefore.aspect);
    expect(h.camera.projectionMatrix.equals(camBefore.proj)).toBe(true);
    expect(h.scene.children).toEqual(children);
    expect(h.hidden.visible).toBe(false);
    expect(h.scene.children.map(o => JSON.stringify((o as THREE.Mesh).material))).toEqual(materialsBefore);
  });

  it('the cover dropping mid-compile cancels the sweep; dropping mid-sweep stops it at once', async () => {
    const h = harness({ parallel: true });
    h.env.covered = true;
    h.warm.tick(0);
    h.warm.tick(QUIET_MS);
    h.env.covered = false; // hidePortalSpace() before the programs were ready
    h.warm.tick(QUIET_MS + 16);
    h.r.resolveCompiles();
    await flush();
    for (let t = 400; t < 1000; t += 16) h.warm.tick(t);
    expect(h.r.ops('render')).toEqual([]);
    expect(h.warm.busy).toBe(false);

    // Next cover: finishes then, and stops rendering the moment the cover lifts.
    h.env.covered = true;
    h.warm.tick(2000);
    h.r.resolveCompiles();
    await flush();
    h.warm.tick(2016);
    h.warm.tick(2032);
    expect(h.r.ops('render').length).toBe(2);
    h.env.covered = false;
    for (let t = 2048; t < 3000; t += 16) h.warm.tick(t);
    expect(h.r.ops('render').length).toBe(2);
  });

  it('streaming that never goes quiet still warms after MAX_WAIT_MS of cover', () => {
    const h = harness({ parallel: true });
    h.env.covered = true;
    let t = 0;
    for (; t < MAX_WAIT_MS; t += 16) {
      h.env.version++;
      h.warm.tick(t);
      expect(h.r.ops('compileAsync').length).toBe(0);
    }
    h.env.version++;
    h.warm.tick(t);
    expect(h.r.ops('compileAsync').length).toBe(1);
  });

  it('re-warms when more content lands under the same cover, and on the next arrival (requestWarm)', async () => {
    const h = harness({ parallel: true });
    h.env.covered = true;
    h.warm.tick(0);
    h.warm.tick(QUIET_MS);
    h.r.resolveCompiles();
    await flush();
    let t = QUIET_MS;
    for (let i = 0; i < WARM_HEADINGS + 2; i++) h.warm.tick((t += 16));
    expect(h.warm.stats.coverWarms).toBe(1);
    // Same content, still covered: nothing more.
    h.warm.tick((t += 1000));
    expect(h.r.ops('compileAsync').length).toBe(1);
    // A landblock finishes loading under the cover.
    h.env.version++;
    h.warm.tick((t += 16));
    h.warm.tick((t += QUIET_MS));
    expect(h.r.ops('compileAsync').length).toBe(2);
    h.r.resolveCompiles();
    await flush();
    for (let i = 0; i < WARM_HEADINGS + 2; i++) h.warm.tick((t += 16));
    // Cover lifts, then a teleport covers again with unchanged content.
    h.env.covered = false;
    h.warm.tick((t += 16));
    h.warm.requestWarm();
    h.env.covered = true;
    h.warm.tick((t += 16));
    h.warm.tick((t += QUIET_MS));
    expect(h.r.ops('compileAsync').length).toBe(3);
  });

  it('under the cover, play-time subtree compiles are subsumed by the full warm', () => {
    const h = harness({ parallel: true });
    h.env.covered = true;
    const block = new THREE.Group();
    h.scene.add(block);
    h.warm.noteAdded(block);
    h.warm.tick(0);
    h.env.covered = false;
    h.warm.tick(16);
    expect(h.r.ops('compileAsync').length).toBe(0);
  });
});

describe('PERF.4 GameUI.portalSpaceCovering tracks the opaque portal-space overlay (happy-dom, real GameUI)', () => {
  const DOM_GLOBALS = ['window', 'document', 'localStorage', 'HTMLElement', 'Node', 'Event', 'MouseEvent'] as const;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let GameUICtor: any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let domWindow: any;
  beforeAll(async () => {
    domWindow = await loadDomWindow({ innerWidth: 1024, innerHeight: 768 });
    installDomGlobals(domWindow, DOM_GLOBALS, {});
    GameUICtor = (await import('../packages/renderer/src/ui/GameUI.js')).GameUI;
  });

  it('true while the tunnel covers the world: from the first teleport tick until teardown', () => {
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    expect(ui.portalSpaceCovering).toBe(false);
    ui.playUISound = () => {};
    ui.showPortalSpace();
    ui.teleportTick(performance.now() / 1000); // UseTime: the tunnel appears
    expect(ui.portalSpaceCovering).toBe(true);
    ui.hidePortalSpace();
    expect(ui.portalSpaceCovering).toBe(false);
  });

  it('worldHiddenByPortalSpace is retail SmartBox::hidden: from the tunnel showing until its fade-out, which draws again under the cover', async () => {
    const { TeleportAnimState } = await import('../packages/renderer/src/effects/PortalSpaceModel.js');
    domWindow.document.body.innerHTML = '';
    const container = domWindow.document.createElement('div');
    domWindow.document.body.appendChild(container);
    const ui = new GameUICtor(container);
    ui.playUISound = () => {};
    let t = 100;
    ui.portalClock = () => t;
    expect(ui.worldHiddenByPortalSpace).toBe(false); // character select / in world: drawn
    ui.showPortalSpace();
    ui.teleportTick(t);
    expect(ui.worldHiddenByPortalSpace).toBe(true); // SmartBox::Hide — the gate holds in here
    t += 5; ui.teleportTick(t);
    expect(ui.portalSpaceState).toBe(TeleportAnimState.Tunnel);
    expect(ui.worldHiddenByPortalSpace).toBe(true);
    ui.endPortalSpace();
    const seen: Array<[number, boolean, boolean]> = [];
    for (let i = 0; i < 400 && ui.portalSpaceState !== TeleportAnimState.Off; i++) {
      t += 0.02;
      ui.teleportTick(t);
      seen.push([ui.portalSpaceState, ui.portalSpaceCovering, ui.worldHiddenByPortalSpace]);
    }
    // The tunnel's fade-out draws the world under the still-opaque cover (a current frame at unmount)...
    expect(seen.some(([st, cov, hid]) => st === TeleportAnimState.TunnelFadeOut && cov && !hid)).toBe(true);
    // ...hidden through the rest of the tunnel, and drawn once the world fades back in.
    for (const [st, cov, hid] of seen) {
      if (st === TeleportAnimState.Tunnel || st === TeleportAnimState.TunnelContinue) expect(hid).toBe(true);
      if (!cov) expect(hid).toBe(false);
    }
    expect(seen.some(([st]) => st === TeleportAnimState.WorldFadeIn)).toBe(true);
    ui.hidePortalSpace();
    expect(ui.worldHiddenByPortalSpace).toBe(false);
  });
});

describe('SceneManager.skipDraw — a hidden-world frame keeps world matrices current without drawing', () => {
  it('updates the scene graph\'s world matrices (what render() would) and needs no renderer', async () => {
    const { SceneManager } = await import('../packages/renderer/src/scene/SceneManager.js');
    const sm = Object.create(SceneManager.prototype) as InstanceType<typeof SceneManager>;
    Object.assign(sm, { scene: new THREE.Scene(), camera: new THREE.PerspectiveCamera(), renderer: null });
    const parent = new THREE.Group();
    parent.position.set(10, 0, 0);
    const child = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    child.position.set(0, 5, 0);
    parent.add(child);
    sm.scene.add(parent);
    sm.camera.position.set(1, 2, 3);
    sm.skipDraw();
    expect(new THREE.Vector3().setFromMatrixPosition(child.matrixWorld).toArray()).toEqual([10, 5, 0]);
    expect(new THREE.Vector3().setFromMatrixPosition(sm.camera.matrixWorld).toArray()).toEqual([1, 2, 3]);
  });
});

/**
 * The root cause the live probe found (measure-perf --gpu --program-keys, M3
 * Max, Holtburg): three.js keys every lit program on numPointLights, and the
 * DatLightBudget total followed cell visibility, so a camera turn cycled the
 * scene through 0/8/9/16/17/24/32/33/40/41 point lights and recompiled every
 * visible material at each count (156 new programs, 4 frames over 100 ms),
 * prewarmed or not. fixedLightCount pins the total three.js sees.
 */
describe('PERF.4 DatLightBudget fixedLightCount — the point-light total three.js keys programs on is constant', () => {
  /** What three.js counts: visible PointLights reached by traverseVisible (WebGLRenderer projectObject). */
  function threePointLights(root: THREE.Object3D): number {
    let n = 0;
    root.traverseVisible(o => { if ((o as THREE.PointLight).isPointLight) n++; });
    return n;
  }
  function datLight(parent: THREE.Object3D, x: number): THREE.PointLight {
    const l = new THREE.PointLight(0xffffff, 1, 10, 1);
    l.position.set(x, 0, 0);
    l.userData.datLight = true;
    l.visible = false;
    parent.add(l);
    return l;
  }
  // VISUAL.town-scenery-gaps — sized to the deg_mul 1 caps (60 + 10), the
  // most Automatic Degrades can reach, whatever the current caps are.
  const TOTAL = fixedPointLightTotal(RETAIL_MAX_LIGHT_CAPS, DEFAULT_RESERVED_EXTERNAL_LIGHTS, Infinity);

  it('the constant is every pool slot (40 static + 7 dynamic) plus the external headroom, capped by the device', () => {
    expect(fixedPointLightTotal(RETAIL_STARTUP_LIGHT_CAPS, DEFAULT_RESERVED_EXTERNAL_LIGHTS, Infinity)).toBe(40 + 7 + DEFAULT_RESERVED_EXTERNAL_LIGHTS);
    expect(fixedPointLightTotal(RETAIL_STARTUP_LIGHT_CAPS, 8, 30)).toBe(30);
    expect(TOTAL).toBe(60 + 10 + DEFAULT_RESERVED_EXTERNAL_LIGHTS);
  });

  it('Automatic Degrades stepping the caps (startup climb, a framerate dip) never changes the total', () => {
    expect(RETAIL_MAX_LIGHT_CAPS).toEqual({
      maxStaticLights: degradeLevelDerived(1).maxStaticLights, maxDynamicLights: degradeLevelDerived(1).maxDynamicLights,
    });
    const scene = new THREE.Scene();
    const cell = new THREE.Group();
    scene.add(cell);
    for (let i = 0; i < 80; i++) datLight(cell, i);
    scene.updateMatrixWorld(true);
    const budget = new DatLightBudget(scene, { fixedLightCount: true });
    const seen = new Set<number>();
    const enabled = new Set<number>();
    for (let k = -20; k <= 20; k++) {
      const caps = degradeLevelDerived(k / 20);
      budget.update(new THREE.Vector3(), k * 16, caps);
      seen.add(threePointLights(scene));
      enabled.add(budget.census().staticActive);
    }
    expect([...seen]).toEqual([TOTAL]);
    expect(enabled.size).toBeGreaterThan(5); // the caps really moved (20 → 60 static lights)
  });

  it('cell groups toggling in and out of view (a camera turn) never change the total; step padding did', () => {
    const scene = new THREE.Scene();
    const cells = Array.from({ length: 6 }, () => { const g = new THREE.Group(); scene.add(g); return g; });
    cells.forEach((g, ci) => { for (let i = 0; i < ci * 3 + 1; i++) datLight(g, ci * 10 + i); });
    scene.updateMatrixWorld(true);
    const fixed = new DatLightBudget(scene, { fillerStep: DEFAULT_FILLER_STEP, fixedLightCount: true });
    const stepScene = scene.clone(true);
    const stepped = new DatLightBudget(stepScene, { fillerStep: DEFAULT_FILLER_STEP });
    const stepCells = stepScene.children.filter(c => (c as THREE.Group).isGroup);
    const seenFixed = new Set<number>();
    const seenStep = new Set<number>();
    for (let mask = 0; mask < 64; mask++) {
      cells.forEach((g, i) => { g.visible = !!(mask & (1 << i)); });
      stepCells.forEach((g, i) => { g.visible = !!(mask & (1 << i)); });
      fixed.update(new THREE.Vector3(), mask);
      stepped.update(new THREE.Vector3(), mask);
      seenFixed.add(threePointLights(scene));
      seenStep.add(threePointLights(stepScene));
    }
    expect([...seenFixed]).toEqual([TOTAL]);
    expect(seenStep.size).toBeGreaterThan(2); // the variant churn fixedLightCount removes
  });

  it('with nothing pooled (open wilderness) the total is still the constant', () => {
    const scene = new THREE.Scene();
    const budget = new DatLightBudget(scene, { fixedLightCount: true });
    budget.update(new THREE.Vector3(), 0);
    expect(threePointLights(scene)).toBe(TOTAL);
    let fillers = 0;
    scene.traverse(o => { if (o.userData.datLightFiller && o.visible) { fillers++; expect((o as THREE.PointLight).intensity).toBe(0); } });
    expect(fillers).toBe(TOTAL);
  });

  it('external point lights (the viewer light, a registered burst added between gathers) are absorbed every update', () => {
    const scene = new THREE.Scene();
    const cell = new THREE.Group();
    scene.add(cell);
    for (let i = 0; i < 12; i++) datLight(cell, i);
    const budget = new DatLightBudget(scene, { fixedLightCount: true });
    budget.update(new THREE.Vector3(), 0); // gather happens here
    expect(threePointLights(scene)).toBe(TOTAL);
    const viewer = new THREE.PointLight(0xffffff, 2.25, 15, 1);
    scene.add(viewer);
    const burst = new THREE.Group();
    const flashes = [new THREE.PointLight(0xff00ff, 4, 20), new THREE.PointLight(0xff00ff, 2.5, 15)];
    burst.add(...flashes);
    scene.add(burst);
    // PERF.external-light-registry — non-DAT point lights are registered, not found by a per-frame walk.
    for (const l of [viewer, ...flashes]) budget.registerExternalLight(l);
    budget.update(new THREE.Vector3(), 16); // well inside REFRESH_MS: no re-gather
    expect(budget.externalCount).toBe(3);
    expect(threePointLights(scene)).toBe(TOTAL);
    viewer.visible = false; // stepping outdoors
    scene.remove(burst); // burst expired
    budget.update(new THREE.Vector3(), 32);
    expect(threePointLights(scene)).toBe(TOTAL);
  });

  it('PERF.external-light-registry: the count is the old visible-chain walk; an unregistered light joins at the next gather', () => {
    const scene = new THREE.Scene();
    const budget = new DatLightBudget(scene, { fixedLightCount: true });
    const walk = () => { let n = 0; scene.traverseVisible((o) => { if ((o as THREE.PointLight).isPointLight && !o.userData.datLight) n++; }); return n; };
    const viewer = new THREE.PointLight(0xffffff, 2.25, 15, 1);
    const holder = new THREE.Group();
    holder.add(viewer);
    scene.add(holder);
    budget.registerExternalLight(viewer);
    const states: Array<() => void> = [
      () => {}, () => { viewer.visible = false; }, () => { viewer.visible = true; holder.visible = false; },
      () => { holder.visible = true; scene.remove(holder); }, () => { scene.add(holder); },
    ];
    let t = 0;
    for (const set of states) { set(); budget.update(new THREE.Vector3(), (t += 16)); expect(budget.externalCount).toBe(walk()); }
    // A light nobody registered: counted from the next 2 s gather on (and a warning names it).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const stray = new THREE.PointLight(0xff0000, 1, 10);
    stray.name = 'stray';
    scene.add(stray);
    budget.update(new THREE.Vector3(), (t += 16));
    expect(budget.externalCount).toBe(1);
    budget.update(new THREE.Vector3(), (t += DatLightBudget.REFRESH_MS));
    expect(budget.externalCount).toBe(2);
    expect(budget.externalCount).toBe(walk());
    expect(warn).toHaveBeenCalledTimes(1);
    expect(threePointLights(scene)).toBe(TOTAL);
    warn.mockRestore();
  });

  it('a DAT-light subtree unloaded between gathers does not shrink the total', () => {
    const scene = new THREE.Scene();
    const block = new THREE.Group();
    scene.add(block);
    for (let i = 0; i < 20; i++) datLight(block, i);
    const budget = new DatLightBudget(scene, { fixedLightCount: true });
    budget.update(new THREE.Vector3(), 0);
    expect(threePointLights(scene)).toBe(TOTAL);
    scene.remove(block); // landblock unload
    budget.update(new THREE.Vector3(), 16); // no re-gather yet
    expect(threePointLights(scene)).toBe(TOTAL);
    expect(attachedAndVisible(block.children[0], scene)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// W1 (?warmslice=, dw-web-warmup-split-design 7.1): the cover warm's start frame only queues; covered frames compile
// it in batches; the sweep waits for a readiness gate. These run the REAL RendererWarmup through a REAL three.js
// WebGLRenderer on the recording stub context, with the extension's non-blocking poll answered by the test.

const W1_FRAME_MS = 16;

function w1Surface(p: THREE.MeshLambertMaterialParameters): THREE.MeshLambertMaterial {
  return markSharedMaterial(applyRetailLighting(new THREE.MeshLambertMaterial(p), 'object'));
}

/** A server object (setup group): part_N groups, one mesh each. */
function w1Creature(name: string, materials: THREE.Material[]): THREE.Group {
  const root = new THREE.Group();
  root.name = name;
  root.userData[PHYSICS_STATE_KEY] = 0;
  materials.forEach((m, i) => {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(), m);
    mesh.name = `${name}/${i}`;
    part.add(mesh);
    root.add(part);
  });
  return root;
}

interface W1Opts {
  parallel?: boolean;
  coverBatches?: boolean;
  /** Extra fake-clock ms a compileAsync call costs for its object count (the per-material setup a batch pays). */
  cost?: (objects: number) => number;
  /** Props in the scene besides the two creatures and the statue. */
  props?: number;
  /** Extra fake-clock ms per program a compileAsync call creates (programs, not objects, dominate a real batch). */
  programCost?: number;
  /** Extra fake-clock ms per initTexture call (a texture upload). */
  texCost?: number;
  /** Props with a program of their own (a define each), added after the shared-surface props. */
  uniqueProps?: number;
}

function w1Setup(o: W1Opts = {}) {
  const clock = { ms: 0 };
  const clockReads = { n: 0 };
  /** False while the driver's links are still running (the COMPLETION_STATUS_KHR poll's answer). */
  const links = { done: true };
  const { renderer, stub } = createStubRenderer(64, 64, {
    extensions: o.parallel === false ? [] : [PARALLEL_COMPILE_EXT],
    completionStatus: (p) => links.done && !slow.has(p),
  });
  const scene = new THREE.Scene();
  scene.fog = new THREE.Fog(0x808080, 10, 500);
  for (let i = 0; i < 4; i++) scene.add(new THREE.PointLight(0xffffff, 0, 10, 1));
  scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0x404040));
  const camera = new THREE.PerspectiveCamera(55, 16 / 9, 0.1, 2000);
  camera.position.set(0, 2, 10);
  camera.updateMatrixWorld(true);
  const skin = w1Surface({ map: tex(), side: THREE.DoubleSide });
  const cloth = w1Surface({ map: tex(), side: THREE.FrontSide });
  const grocer = w1Creature('grocer', [cloth, skin]);
  const player = w1Creature('player', [cloth, skin]);
  const statue = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ map: tex(), side: THREE.BackSide }));
  statue.name = 'statue';
  scene.add(grocer, player, statue);
  for (let i = 0; i < (o.props ?? 0); i++) {
    const prop = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ map: tex(), color: 0x101010 * (i % 15), side: i % 2 ? THREE.FrontSide : THREE.DoubleSide }));
    prop.name = `prop${i}`;
    scene.add(prop);
  }
  for (let i = 0; i < (o.uniqueProps ?? 0); i++) {
    const m = w1Surface({ color: 0x404040, side: THREE.FrontSide });
    m.defines = { ...(m.defines ?? {}), [`UNIQUE_${i}`]: '' };
    const prop = new THREE.Mesh(new THREE.BoxGeometry(), m);
    prop.name = `unique${i}`;
    scene.add(prop);
  }
  scene.updateMatrixWorld(true);

  const calls: string[] = [];
  const names = (x: THREE.Object3D) => {
    const items = (x as unknown as { items?: THREE.Object3D[] }).items;
    if (items) return `[${items.map(y => y.name || y.type).join(',')}]`;
    return x === scene ? 'scene' : x.name || x.type;
  };
  /** Objects each compileAsync handed to three.js (a batch root's items, or the root itself), with the material each drew with then. */
  const compiledObjects: Array<Array<{ o: THREE.Object3D; material: unknown; at: number }>> = [];
  /** Throw from the next compileAsync of the cover warm's batch root (a lost context mid-compile). */
  const failNext = { batch: false, others: false };
  /** The batch root of the first batch-root compileAsync: the cover warm's (stepCoverBatch runs before the catch-up and variants). */
  let coverRoot: THREE.Object3D | null = null;
  /** Each cover-batch compileAsync: its object count and the fake-clock ms it cost. */
  const batches: Array<{ n: number; ms: number }> = [];
  /** While on, every compileAsync that is not the cover batch (catch-up, variants) stays pending until released. */
  const holdOthers = { on: false };
  /** GL programs whose link is still running (COMPLETION_STATUS_KHR false) whatever links.done says. */
  const slow = new Set<object>();
  const held: Array<() => void> = [];
  const compileAsync = renderer.compileAsync.bind(renderer);
  renderer.compileAsync = (s, c, t) => {
    calls.push(`compileAsync ${names(s)}`);
    const items = (s as unknown as { items?: THREE.Object3D[] }).items;
    if (items && coverRoot === null && o.coverBatches) coverRoot = s;
    if (s === coverRoot && failNext.batch) { failNext.batch = false; throw new Error('context lost'); }
    if (items && s !== coverRoot && failNext.others) throw new Error('context lost'); // catch-up and variant compiles
    compiledObjects.push((items ? [...items] : [s]).map(x => ({ o: x, material: (x as THREE.Mesh).material, at: calls.length - 1 })));
    if (o.cost) clock.ms += o.cost(items ? items.length : 1);
    const created = stub.log.programsCreated;
    const p = compileAsync(s, c, t);
    const extra = (o.programCost ?? 0) * (stub.log.programsCreated - created);
    clock.ms += extra;
    if (s === coverRoot) batches.push({ n: items!.length, ms: (o.cost ? o.cost(items!.length) : 0) + extra });
    if (holdOthers.on && s !== coverRoot) return new Promise(res => { held.push(() => { void p.then(res); }); });
    if (s !== scene) return p;
    return new Promise(res => { held.push(() => { void p.then(res); }); });
  };
  const compile = renderer.compile.bind(renderer);
  renderer.compile = (s, c, t) => { calls.push(`compile ${names(s)}`); return compile(s, c, t); };
  const render = renderer.render.bind(renderer);
  renderer.render = (s, c) => { calls.push(`render ${names(s)}`); render(s, c); };
  const initTexture = renderer.initTexture.bind(renderer);
  renderer.initTexture = (t) => { calls.push('initTexture'); clock.ms += o.texCost ?? 0; initTexture(t); };

  const env = { covered: true };
  const variants = new WeakMap<THREE.Material, THREE.Material>();
  const variantForCalls = { n: 0 };
  const warm = new RendererWarmup(renderer, scene, camera, {
    isCovered: () => env.covered,
    contentVersion: () => scene.children.length,
    // A stepping fake clock (each read moves it 0.25 ms): an extra read would change the warm's budgets.
    clock: () => clock.ms + ++clockReads.n * 0.25,
    variantFor: (x: THREE.Object3D, m: THREE.Material) => {
      variantForCalls.n++;
      let server = false;
      for (let q: THREE.Object3D | null = x; q; q = q.parent) if (q.userData[PHYSICS_STATE_KEY] !== undefined) server = true;
      if (!server || !(m instanceof THREE.MeshLambertMaterial)) return null;
      let v = variants.get(m);
      if (!v) { v = fadedMaterialVariant(m, (x as THREE.Mesh).geometry); variants.set(m, v); }
      return v;
    },
    ...(o.coverBatches ? { coverBatches: true } : {}),
  });
  const phases: string[] = [];
  const slicing: boolean[] = [];
  const frame = (ms = W1_FRAME_MS) => {
    clock.ms += ms;
    warm.tick(clock.ms);
    phases.push(warm.phaseName);
    slicing.push(warm.slicing);
  };
  const settle = () => new Promise(res => setImmediate(res));
  return { batches, holdOthers, failNext, slow, clock, clockReads, links, renderer, stub, scene, camera, warm, env, frame, settle, held, grocer, player, statue, cloth, skin, calls, compiledObjects, phases, slicing, variantForCalls };
}

/** Everything the warm decided, as the renderer and the stub saw it. */
function w1Observable(h: ReturnType<typeof w1Setup>) {
  return {
    calls: h.calls, phases: h.phases, stats: { ...h.warm.stats } as Record<string, number>,
    programsCreated: h.stub.log.programsCreated, linkWaits: h.stub.log.linkWaits, draws: h.stub.log.draws,
    variantForCalls: h.variantForCalls.n, clockReads: h.clockReads.n,
  };
}

/**
 * The golden scenario: a login arrival (requestWarm), a creature and a cell-lighting swap while the scene compile is
 * pending, the catch-up scan, the compile resolving and the sweep; then the cover lifting mid-warm on a second arrival,
 * a subtree streaming in during play and a sky precompile, and the next cover finishing the warm.
 */
async function w1GoldenRun(parallel: boolean) {
  return w1GoldenRunWith({ parallel });
}

async function w1GoldenRunWith(o: W1Opts) {
  const h = w1Setup(o);
  h.warm.requestWarm();
  for (let i = 0; i < 40 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
  const rand = w1Creature('rand', [h.cloth, w1Surface({ color: 0xcc9977, side: THREE.FrontSide })]);
  h.scene.add(rand);
  setCellLighting(h.grocer, true);
  h.scene.updateMatrixWorld(true);
  for (let i = 0; i < CATCH_UP_SCAN_TICKS + 2; i++) { h.frame(); await h.settle(); }
  h.held.splice(0).forEach(r => r());
  await h.settle();
  for (let i = 0; i < 12; i++) { h.frame(); await h.settle(); }
  // A second arrival: content lands, the cover lifts two frames into its warm.
  h.warm.requestWarm();
  const late = w1Creature('late', [w1Surface({ color: 0x3366aa, side: THREE.DoubleSide, map: tex() })]);
  h.scene.add(late);
  h.scene.updateMatrixWorld(true);
  const before = h.warm.stats.coverWarms;
  for (let i = 0; i < 80 && h.warm.stats.coverWarms === before; i++) { h.frame(); await h.settle(); }
  h.frame(); await h.settle();
  h.env.covered = false;
  h.frame(); await h.settle();
  const streamed = w1Creature('streamed', [w1Surface({ color: 0x22aa22, side: THREE.FrontSide })]);
  h.scene.add(streamed);
  h.warm.noteAdded(streamed);
  const sky = w1Creature('sky', [w1Surface({ color: 0x8888ff, side: THREE.BackSide, map: tex() })]);
  h.scene.add(sky);
  h.warm.precompile(sky);
  h.scene.updateMatrixWorld(true);
  for (let i = 0; i < 3; i++) { h.frame(); await h.settle(); }
  // The next cover finishes it.
  h.env.covered = true;
  for (let i = 0; i < 90; i++) { h.frame(); await h.settle(); h.held.splice(0).forEach(r => r()); await h.settle(); }
  h.env.covered = false;
  h.frame(); await h.settle();
  return w1Observable(h);
}

/** Phases as runs: 'idle*16 compiling*11 ...'. */
function rle(phases: string[]): string {
  const out: string[] = [];
  for (let i = 0; i < phases.length;) {
    let j = i;
    while (j < phases.length && phases[j] === phases[i]) j++;
    out.push(`${phases[i]}*${j - i}`);
    i = j;
  }
  return out.join(' ');
}

/**
 * w1GoldenRun on dreamweave-web origin/main a388bb5 (RendererWarmup.ts before W1), captured by running that code
 * unmodified in this harness and pasted here. Option absent, the new code must reproduce it exactly.
 * One deliberate edit since (PERF.play-warm-batch): the play-time compile of the streamed subtree goes through the
 * frame's compile root (a Group listing its drawables), so 'compileAsync streamed' / 'compile streamed' read
 * 'compileAsync Group' / 'compile Group' in the KHR run; every other call, phase, stat and count is unchanged.
 */
const W1_GOLDEN = {
  khr: {
    calls: ['initTexture', 'initTexture', 'initTexture', 'compileAsync scene', 'compile scene', 'compileAsync [rand/0,rand/1]', 'compile [rand/0,rand/1]', 'compileAsync [grocer/0,grocer/1,rand/1]', 'compile [grocer/0,grocer/1,rand/1]', 'initTexture', 'render scene', 'render scene', 'render scene', 'render scene', 'render scene', 'compileAsync [grocer/0,grocer/1]', 'compile [grocer/0,grocer/1]', 'compileAsync [grocer/0,grocer/1]', 'compile [grocer/0,grocer/1]', 'initTexture', 'initTexture', 'initTexture', 'initTexture', 'compileAsync scene', 'compile scene', 'initTexture', 'compileAsync sky', 'compile sky', 'compileAsync Group', 'compile Group', 'render Scene', 'initTexture', 'initTexture', 'initTexture', 'initTexture', 'initTexture', 'compileAsync scene', 'compile scene', 'compileAsync [sky/0]', 'compile [sky/0]', 'render scene', 'render scene', 'render scene', 'render scene', 'render scene'],
    phases: 'idle*16 compiling*11 sweeping*4 idle*2 compiling*87 idle*17 compiling*1 sweeping*4 idle*73',
    stats: { coverWarms: 3, sweepRenders: 10, texturesInitialized: 14, playCompiles: 1, playUploadRenders: 1, precompiles: 1, sliceSteps: 0, slicedBatches: 0, slicedLinks: 0, sliceMaxStepMs: 0, sliceRefreshes: 0, uploadKindsLinked: 0, variantsCompiled: 6, catchUpCompiles: 2, catchUpObjects: 4, catchUpScans: 5, variantBatches: 3, compileErrors: 0, variantQueueMax: 3, variantsSkippedBySignature: 2, catchUpMsTotal: 27, catchUpScanMsTotal: 1.25, variantMsTotal: 2.25, texturesDrained: 2 },
    programsCreated: 13, linkWaits: 7, draws: 18, variantForCalls: 9, clockReads: 215,
  },
  sliced: {
    calls: ['initTexture', 'initTexture', 'initTexture', 'compile [grocer/0]', 'compile [grocer/1,player/0,player/1]', 'compile [statue]', 'compile [rand/0,rand/1]', 'compile [grocer/0]', 'compile [grocer/0]', 'compile [grocer/1]', 'compile [rand/1]', 'render scene', 'render scene', 'render scene', 'render scene', 'render scene', 'initTexture', 'compile [late/0]', 'render scene', 'render scene', 'render scene', 'render scene', 'render scene', 'initTexture', 'compile [sky/0]', 'render Scene', 'initTexture', 'initTexture', 'initTexture', 'initTexture', 'initTexture', 'compile [grocer/0]', 'compile [grocer/1]', 'compile [player/0]', 'compile [player/1]', 'compile [statue,rand/0]', 'compile [rand/1]', 'compile [late/0]', 'compile [streamed/0]', 'compile [sky/0]', 'compile [grocer/0]', 'compile [grocer/1]', 'compile [sky/0]', 'render scene', 'render scene', 'render scene', 'render scene', 'render scene'],
    phases: 'slicing*2 idle*15 sweeping*5 idle*17 sweeping*5 idle*64 slicing*1 idle*12 sweeping*5 idle*73',
    stats: { coverWarms: 2, sweepRenders: 15, texturesInitialized: 10, playCompiles: 0, playUploadRenders: 1, precompiles: 1, sliceSteps: 5, slicedBatches: 15, slicedLinks: 13, sliceMaxStepMs: 3.75, sliceRefreshes: 2, uploadKindsLinked: 1, variantsCompiled: 6, catchUpCompiles: 0, catchUpObjects: 0, catchUpScans: 0, variantBatches: 0, compileErrors: 0, variantQueueMax: 4, variantsSkippedBySignature: 2, catchUpMsTotal: 0, catchUpScanMsTotal: 0, variantMsTotal: 0, texturesDrained: 0 },
    programsCreated: 13, linkWaits: 13, draws: 26, variantForCalls: 8, clockReads: 42,
  },
};

/** The drawables of the scene, as a batched warm queues them (traversal order). */
function drawablesOf(scene: THREE.Scene): THREE.Object3D[] {
  const out: THREE.Object3D[] = [];
  scene.traverse(o => { if ((o as THREE.Mesh).isMesh && (o as THREE.Mesh).material) out.push(o); });
  return out;
}

/** The base-material compiles (variant batches swap in a faded copy, so they never match) of each object, counted. */
function baseCompiles(h: ReturnType<typeof w1Setup>): Map<THREE.Object3D, number> {
  const n = new Map<THREE.Object3D, number>();
  for (const call of h.compiledObjects) {
    for (const { o, material } of call) {
      const m = (o as THREE.Mesh).material;
      if (material === m || (Array.isArray(m) && Array.isArray(material))) n.set(o, (n.get(o) ?? 0) + 1);
    }
  }
  return n;
}

/** Frames until a new cover warm has started (at most `max`). */
async function w1UntilWarm(h: ReturnType<typeof w1Setup>, max = 200): Promise<void> {
  const before = h.warm.stats.coverWarms;
  for (let i = 0; i < max && h.warm.stats.coverWarms === before; i++) { h.frame(); await h.settle(); }
  expect(h.warm.stats.coverWarms).toBe(before + 1);
}

/** Frames until the batched warm's gate has been checked closed once, or it left 'batching' (the queue is empty by then). */
async function w1UntilGate(h: ReturnType<typeof w1Setup>, max = 200): Promise<void> {
  const deferred = h.warm.stats.sweepDeferredFrames;
  for (let i = 0; i < max && h.warm.phaseName === 'batching' && h.warm.stats.sweepDeferredFrames === deferred; i++) { h.frame(); await h.settle(); }
}

/** A new batched warm, then frames until its sweep has run. */
async function w1RunWarm(h: ReturnType<typeof w1Setup>): Promise<void> {
  await w1UntilWarm(h);
  for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
}

describe('W1 (?warmslice=) - option absent: the cover warm is unchanged (golden from origin/main a388bb5)', () => {
  for (const kind of ['khr', 'sliced'] as const) {
    it(`${kind === 'khr' ? 'KHR' : 'no-KHR (sliced)'} path: the same calls in the same order, phases, stats, programs and clock reads`, async () => {
      const got = await w1GoldenRun(kind === 'khr');
      const want = W1_GOLDEN[kind];
      expect(got.calls).toEqual(want.calls);
      expect(rle(got.phases)).toBe(want.phases);
      expect(Object.fromEntries(Object.keys(want.stats).map(k => [k, got.stats[k]]))).toEqual(want.stats);
      expect([got.programsCreated, got.linkWaits, got.draws, got.variantForCalls, got.clockReads])
        .toEqual([want.programsCreated, want.linkWaits, want.draws, want.variantForCalls, want.clockReads]);
    });

    it(`${kind === 'khr' ? 'KHR' : 'no-KHR (sliced)'} path: the W1 readings stay at rest`, async () => {
      const got = await w1GoldenRun(kind === 'khr');
      expect([got.stats.coverMode, got.stats.coverBatches, got.stats.coverMaxStepMs, got.stats.backlogAtUncover,
        got.stats.sweepDeferredFrames, got.stats.sweepGateTimedOut]).toEqual([0, 0, 0, 0, 0, 0]);
    });
  }

  it('coverBatches without KHR_parallel_shader_compile changes nothing: the sliced warm runs exactly as before', async () => {
    const got = await w1GoldenRunWith({ parallel: false, coverBatches: true });
    const want = W1_GOLDEN.sliced;
    expect(got.calls).toEqual(want.calls);
    expect(rle(got.phases)).toBe(want.phases);
    expect(Object.fromEntries(Object.keys(want.stats).map(k => [k, got.stats[k]]))).toEqual(want.stats);
    expect([got.programsCreated, got.linkWaits, got.draws, got.variantForCalls, got.clockReads])
      .toEqual([want.programsCreated, want.linkWaits, want.draws, want.variantForCalls, want.clockReads]);
    expect(got.stats.coverMode).toBe(1);
    expect(got.stats.coverBatches).toBe(0);
  });
});

describe('W1 (?warmslice=) - the batched cover warm (KHR)', () => {
  it('the start frame queues and uploads nothing; each covered frame compiles one batch under COVER_SLICE_BUDGET_MS, every drawable exactly once', async () => {
    const PER_OBJECT_MS = 2;
    const h = w1Setup({ coverBatches: true, props: 60, cost: n => n * PER_OBJECT_MS });
    const drawables = drawablesOf(h.scene);
    for (let i = 0; i < 40 && h.warm.stats.coverWarms === 0; i++) { h.frame(); await h.settle(); }
    // The start frame: queued, nothing uploaded or compiled.
    expect(h.warm.phaseName).toBe('batching');
    expect(h.calls).toEqual([]);
    expect(h.warm.busy).toBe(true);
    const batchFrames: number[][] = [];
    while (h.warm.phaseName === 'batching' && batchFrames.length < 100) {
      const before = h.compiledObjects.length;
      h.frame(); await h.settle();
      batchFrames.push(h.compiledObjects.slice(before).map(c => c.length));
    }
    // Every frame with queued objects compiled exactly one batch of at least one object (catch-up and variant calls come after it).
    const sizes = batchFrames.map(f => f[0] ?? 0);
    const total = drawables.length;
    let left = total;
    for (const n of sizes) {
      if (left === 0) break;
      expect(n).toBeGreaterThanOrEqual(1);
      left -= n;
    }
    expect(left).toBe(0);
    // The first batch is COVER_BATCH_FIRST_SIZE (no cost measured yet); every later one fits the budget.
    expect(sizes[0]).toBe(COVER_BATCH_FIRST_SIZE);
    const batched = sizes.slice(0, sizes.findIndex((_, i) => sizes.slice(0, i + 1).reduce((a, b) => a + b, 0) >= total) + 1);
    for (const n of batched.slice(1)) expect(n * PER_OBJECT_MS).toBeLessThanOrEqual(COVER_SLICE_BUDGET_MS);
    expect(Math.max(...batched.slice(1))).toBeGreaterThan(1); // adaptive, not one object a frame
    expect(h.warm.stats.coverBatches).toBe(batched.length);
    // Each drawable handed to three.js with its own material exactly once, and nothing else.
    const counts = baseCompiles(h);
    for (const d of drawables) expect(counts.get(d)).toBe(1);
    expect([...counts.keys()].every(o => drawables.includes(o))).toBe(true);
    // Textures went through the budgeted drain, not the start frame.
    expect(h.warm.stats.texturesDrained).toBeGreaterThan(0);
    // The longest covered tick is the first batch (unmeasured cost), and is read.
    expect(h.warm.stats.coverMaxStepMs).toBeGreaterThanOrEqual(COVER_BATCH_FIRST_SIZE * PER_OBJECT_MS);
    // The sweep follows, once the gate opens.
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
    expect(h.warm.stats.sweepGateTimedOut).toBe(0);
  });

  it('slicing stays false through the whole batched warm (the tunnel hold keeps its meaning), and the phase is \'batching\'', async () => {
    const h = w1Setup({ coverBatches: true, props: 30, cost: n => n * 2 });
    h.warm.requestWarm();
    await w1RunWarm(h);
    expect(h.slicing.every(x => x === false)).toBe(true);
    expect(h.phases).toContain('batching');
    expect(h.phases).toContain('sweeping');
    expect(h.phases).not.toContain('slicing');
  });

  it('the readiness gate holds the sweep while a program is still linking (no compile pending), and opens the frame it is ready', async () => {
    const h = w1Setup({ coverBatches: true, props: 10 });
    // Another user of the renderer (the paperdoll's offscreen draw) created a program that is still linking.
    const doll = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ color: 0x777777, side: THREE.BackSide }));
    doll.material.defines = { ...(doll.material.defines ?? {}), DOLL: '' };
    const known = new Set(h.renderer.info.programs);
    h.renderer.compile(doll, h.camera, h.scene);
    for (const p of h.renderer.info.programs!) if (!known.has(p)) h.slow.add((p as unknown as { program: object }).program);
    expect(h.slow.size).toBe(1);
    await w1UntilWarm(h);
    await w1UntilGate(h);
    // The queue emptied, every compileAsync settled, yet no sweep pass while that link runs.
    for (let i = 0; i < 20; i++) { h.frame(); await h.settle(); }
    expect(h.warm.stats.coverBatches).toBeGreaterThan(0);
    expect(h.warm.phaseName).toBe('batching');
    expect(h.calls.filter(c => c === 'render scene')).toEqual([]);
    const deferred = h.warm.stats.sweepDeferredFrames;
    expect(deferred).toBeGreaterThanOrEqual(20);
    h.slow.clear(); // the link finishes
    h.frame(); await h.settle();
    expect(h.warm.phaseName).toBe('sweeping');
    for (let i = 0; i < 6; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
    expect(h.warm.stats.sweepGateTimedOut).toBe(0);
    expect(h.warm.stats.sweepDeferredFrames).toBe(deferred);
  });

  it('each sweep pass re-checks the gate: a link started mid-sweep holds the next pass until it is ready', async () => {
    const h = w1Setup({ coverBatches: true, props: 10 });
    await w1UntilWarm(h);
    await w1UntilGate(h);
    for (let i = 0; i < 10 && h.calls.filter(c => c === 'render scene').length < 2; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(2);
    const doll = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ color: 0x555555, side: THREE.BackSide }));
    doll.material.defines = { ...(doll.material.defines ?? {}), DOLL2: '' };
    const known = new Set(h.renderer.info.programs);
    h.renderer.compile(doll, h.camera, h.scene);
    for (const p of h.renderer.info.programs!) if (!known.has(p)) h.slow.add((p as unknown as { program: object }).program);
    for (let i = 0; i < 5; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(2);
    expect(h.warm.phaseName).toBe('sweeping');
    h.slow.clear();
    for (let i = 0; i < 5; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
  });

  it('the gate\'s deadline: SWEEP_READY_MAX_WAIT_MS after the queue emptied, the sweep runs anyway (sweepGateTimedOut)', async () => {
    const h = w1Setup({ coverBatches: true, props: 10 });
    h.links.done = false; // every link runs on: compileAsyncs stay pending too
    await w1UntilWarm(h);
    // The queue is empty when the batches stop; the gate starts with the next frame (the forced scan).
    let emptiedAt = -1;
    const renderAt: number[] = [];
    for (let i = 0; i < 200 && renderAt.length < 5; i++) {
      const before = h.compiledObjects.length;
      const renders = h.calls.filter(c => c === 'render scene').length;
      h.frame(); await h.settle();
      if (emptiedAt < 0 && h.compiledObjects.length === before && h.warm.stats.sweepDeferredFrames > 0) emptiedAt = h.clock.ms;
      if (h.calls.filter(c => c === 'render scene').length > renders) renderAt.push(h.clock.ms);
    }
    expect(emptiedAt).toBeGreaterThan(0);
    expect(renderAt.length).toBe(5);
    // Forced on the frame the deadline passed (then one pass a frame), never earlier.
    expect(renderAt[0] - emptiedAt).toBeGreaterThanOrEqual(SWEEP_READY_MAX_WAIT_MS);
    expect(renderAt[0] - emptiedAt).toBeLessThanOrEqual(SWEEP_READY_MAX_WAIT_MS + 3 * W1_FRAME_MS);
    expect(h.warm.stats.sweepGateTimedOut).toBe(1);
    h.links.done = true; // let three.js's pending polls finish
    await new Promise(res => setTimeout(res, 30));
  });

  it('the cover lifting mid-batch drops the queue (backlogAtUncover), compiles nothing while visible, and the next cover re-queues and finishes', async () => {
    const h = w1Setup({ coverBatches: true, props: 40, cost: n => n * 2 });
    const drawables = drawablesOf(h.scene);
    await w1UntilWarm(h);
    h.frame(); await h.settle(); // one batch
    h.frame(); await h.settle(); // and another
    const handed = h.compiledObjects.reduce((a, c) => a + c.length, 0);
    expect(handed).toBeLessThan(drawables.length);
    h.env.covered = false;
    h.frame(); await h.settle();
    expect(h.warm.phaseName).toBe('idle');
    expect(h.warm.slicing).toBe(false);
    expect(h.warm.stats.backlogAtUncover).toBeGreaterThanOrEqual(drawables.length - handed);
    const callsAtLift = h.calls.length;
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    expect(h.calls.length).toBe(callsAtLift); // nothing while the world shows
    // The next cover: a new warm queues the scene again and finishes it, sweep included.
    h.env.covered = true;
    h.warm.requestWarm();
    await w1RunWarm(h);
    expect(h.warm.stats.coverWarms).toBe(2);
    expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
    const counts = baseCompiles(h);
    for (const d of drawables) expect(counts.get(d)).toBeGreaterThanOrEqual(1);
    h.env.covered = false;
    h.frame(); await h.settle();
    expect(h.warm.stats.backlogAtUncover).toBe(0);
  });

  it('an object removed before its batch is never compiled; a batch that throws is dropped and the warm goes on to its sweep', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const rt = new THREE.WebGLRenderTarget(4, 4);
      const h = w1Setup({ coverBatches: true, props: 40, cost: n => n * 2 });
      // A part under a group (its removal leaves the scene's child count, the content version, alone: no re-warm).
      const holder = new THREE.Group();
      const gone = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ color: 0x00ff00, side: THREE.BackSide }));
      gone.name = 'gone';
      holder.add(gone);
      h.scene.add(holder);
      h.scene.updateMatrixWorld(true);
      h.renderer.setRenderTarget(rt);
      const drawables = drawablesOf(h.scene);
      await w1UntilWarm(h);
      h.frame(); await h.settle(); // batch 1
      // Despawned after the traversal queued it (it is queued last).
      expect(drawables[drawables.length - 1]).toBe(gone);
      holder.remove(gone);
      const firstBatch = h.compiledObjects.find(c => c.length > 0)!.map(x => x.o);
      const batchesBefore = h.warm.stats.coverBatches;
      h.failNext.batch = true;
      const callsBefore = h.calls.length;
      h.frame(); await h.settle(); // batch 2 throws
      const thrownCall = h.calls.slice(callsBefore).find(c => c.startsWith('compileAsync ['))!;
      expect(h.warm.stats.compileErrors).toBe(1);
      expect(h.warm.stats.coverBatches).toBe(batchesBefore);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(h.renderer.getRenderTarget()).toBe(rt);
      for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
      const counts = baseCompiles(h);
      expect(counts.has(gone)).toBe(false);
      expect(firstBatch.length).toBe(COVER_BATCH_FIRST_SIZE);
      const thrownNames = thrownCall.slice('compileAsync ['.length, -1).split(',');
      const thrown = drawables.filter(d => thrownNames.includes(d.name));
      expect(thrown.length).toBeGreaterThan(0);
      // Every object exactly once: the thrown batch's objects by the forced scan's retry (once per warm), the rest by their batch.
      for (const d of drawables) {
        if (d === gone) continue;
        expect(counts.get(d) ?? 0).toBe(1);
      }
      const retry = h.compiledObjects.find(c => c.some(x => x.o === thrown[0]))!;
      expect(retry.map(x => x.o)).toEqual(expect.arrayContaining(thrown));
      expect(retry[0].at).toBeLessThan(h.calls.indexOf('render scene'));
      expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
      expect(h.renderer.getRenderTarget()).toBe(rt);
    } finally {
      warn.mockRestore();
    }
  });

  it('the golden scenario batched: the debug timeline on and off make the same calls, phases and stats, and no whole-scene compileAsync runs', async () => {
    let on: Awaited<ReturnType<typeof w1GoldenRunWith>>;
    let off: Awaited<ReturnType<typeof w1GoldenRunWith>>;
    try {
      setDebugGlobalsEnabledForTest(true);
      on = await w1GoldenRunWith({ coverBatches: true });
    } finally {
      setDebugGlobalsEnabledForTest(false);
    }
    off = await w1GoldenRunWith({ coverBatches: true });
    expect(on).toEqual(off);
    // No held scene compile here: the first warm sweeps before the creature lands, so the arrival re-warms once more than the golden.
    expect(off.stats.coverWarms).toBe(4);
    expect(off.stats.coverBatches).toBeGreaterThanOrEqual(3);
    expect(off.stats.sweepRenders).toBeGreaterThanOrEqual(10);
    expect(off.calls).not.toContain('compileAsync scene');
    expect(off.phases).not.toContain('slicing');
  });

  it('F1: a re-warm starts at COVER_BATCH_FIRST_SIZE again, whatever the last warm\'s batches grew to', async () => {
    const h = w1Setup({ coverBatches: true, props: 60, cost: n => n * 0.05 });
    await w1RunWarm(h);
    const first = h.batches.length;
    expect(Math.max(...h.batches.map(b => b.n))).toBeGreaterThan(COVER_BATCH_FIRST_SIZE); // grew on cheap batches
    const late = w1Creature('late2', [w1Surface({ color: 0x123456, side: THREE.FrontSide })]);
    h.scene.add(late); // new content: the same cover warms again
    h.scene.updateMatrixWorld(true);
    await w1RunWarm(h);
    expect(h.warm.stats.coverWarms).toBe(2);
    expect(h.batches[first].n).toBe(COVER_BATCH_FIRST_SIZE);
  });

  it('F2: a batch grows at most 2x: a cheap batch of cached programs never sizes the next one for a run of new programs', async () => {
    const PROGRAM_MS = 2;
    // 16 objects (the first batch's size) whose programs the first warm compiles; the cost is per program created.
    const h = w1Setup({ coverBatches: true, props: 11, programCost: PROGRAM_MS });
    expect(drawablesOf(h.scene).length).toBe(COVER_BATCH_FIRST_SIZE);
    await w1RunWarm(h);
    // A teleport under the same cover: 60 objects with a program each arrive, queued after the cached ones.
    for (let i = 0; i < 60; i++) {
      const m = w1Surface({ color: 0x404040, side: THREE.FrontSide });
      m.defines = { ...(m.defines ?? {}), [`ARRIVED_${i}`]: '' };
      const prop = new THREE.Mesh(new THREE.BoxGeometry(), m);
      prop.name = `arrived${i}`;
      h.scene.add(prop);
    }
    h.scene.updateMatrixWorld(true);
    const first = h.batches.length;
    await w1RunWarm(h);
    const rewarm = h.batches.slice(first);
    expect(rewarm.reduce((a, b) => a + b.n, 0)).toBe(76);
    expect(rewarm[0]).toEqual({ n: COVER_BATCH_FIRST_SIZE, ms: 0 }); // all cached: measured as nearly free
    // The next batch is at most 2x that one, so its new programs cost at most 2 x 16 x 2 ms = 4x the budget
    // (sized on the free batch alone it would take all 60: 120 ms).
    expect(rewarm[1].n).toBe(2 * COVER_BATCH_FIRST_SIZE);
    expect(Math.max(...rewarm.map(b => b.ms))).toBeLessThanOrEqual(4 * COVER_SLICE_BUDGET_MS);
  });

  it('F3a: a catch-up or variant compileAsync still pending holds the sweep, with every program ready', async () => {
    const h = w1Setup({ coverBatches: true, props: 10 });
    h.holdOthers.on = true;
    await w1UntilWarm(h);
    await w1UntilGate(h);
    for (let i = 0; i < 10; i++) { h.frame(); await h.settle(); }
    expect(h.held.length).toBeGreaterThan(0); // the server objects' faded variants
    expect(h.renderer.info.programs!.every(p => (p as unknown as WarmupProgram).isReady!())).toBe(true);
    expect(h.warm.phaseName).toBe('batching');
    expect(h.calls.filter(c => c === 'render scene')).toEqual([]);
    h.holdOthers.on = false;
    h.held.splice(0).forEach(r => r());
    await h.settle();
    for (let i = 0; i < 7; i++) { h.frame(); await h.settle(); }
    expect(h.calls.filter(c => c === 'render scene').length).toBe(5);
    expect(h.warm.stats.sweepGateTimedOut).toBe(0);
  });

  it('F3b: textures still queued hold the sweep, everything else ready: no sweep pass before the last upload', async () => {
    // A 10 ms upload: drainTextures does one a frame, long after the batches are done.
    const h = w1Setup({ coverBatches: true, props: 30, texCost: 10 });
    await w1RunWarm(h);
    const lastUpload = h.calls.lastIndexOf('initTexture');
    const firstPass = h.calls.indexOf('render scene');
    expect(firstPass).toBeGreaterThan(lastUpload);
    expect(h.warm.stats.texturesDrained).toBeGreaterThan(20);
    expect(h.warm.stats.sweepDeferredFrames).toBeGreaterThan(10);
    expect(h.warm.stats.sweepGateTimedOut).toBe(0);
  });

  it('F3c: a material swapped below a group during the batches (only a whole-scene scan sees it) is compiled before the sweep', async () => {
    const h = w1Setup({ coverBatches: true, props: 4 });
    const holder = new THREE.Group();
    const part = new THREE.Mesh(new THREE.BoxGeometry(), w1Surface({ color: 0x111111, side: THREE.FrontSide, map: tex() }));
    part.name = 'part';
    holder.add(part);
    h.scene.add(holder);
    h.scene.updateMatrixWorld(true);
    await w1UntilWarm(h);
    h.frame(); await h.settle(); // one batch: the whole scene
    expect(baseCompiles(h).get(part)).toBe(1);
    const swapped = w1Surface({ color: 0x222222, side: THREE.FrontSide });
    swapped.defines = { ...(swapped.defines ?? {}), SWAPPED: '' };
    part.material = swapped; // setCellLighting-style: a new material on an old object, no scene change
    for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
    const firstPass = h.calls.indexOf('render scene');
    expect(firstPass).toBeGreaterThan(0);
    const swappedAt = h.compiledObjects.flat().filter(x => x.o === part && x.material === swapped).map(x => x.at);
    expect(swappedAt.length).toBe(1);
    expect(swappedAt[0]).toBeLessThan(firstPass);
  });

  it('a failed retry does not loop: the forced scan retries a thrown batch once per warm, and a throw there is final', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const h = w1Setup({ coverBatches: true, props: 40, cost: n => n * 2 });
      await w1UntilWarm(h);
      h.frame(); await h.settle(); // batch 1
      h.failNext.batch = true;
      const callsBefore = h.calls.length;
      h.frame(); await h.settle(); // batch 2 throws
      const thrownCall = h.calls.slice(callsBefore).find(c => c.startsWith('compileAsync ['))!;
      const thrownNames = thrownCall.slice('compileAsync ['.length, -1).split(',');
      h.failNext.others = true; // from here every catch-up (the retry included) and variant compile throws
      for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
      expect(h.calls.filter(c => c === 'render scene').length).toBe(5); // the warm still finished
      // Each thrown object was attempted twice: its batch and the one retry.
      const attempts = (name: string) => h.calls.filter(c => c.startsWith('compileAsync [') && c.slice('compileAsync ['.length, -1).split(',').includes(name)).length;
      for (const n of thrownNames) expect(attempts(n)).toBe(2);
      const errors = h.warm.stats.compileErrors;
      for (let i = 0; i < 40; i++) { h.frame(); await h.settle(); }
      expect(h.warm.stats.compileErrors).toBe(errors); // nothing retried again under this cover
      for (const n of thrownNames) expect(attempts(n)).toBe(2);
    } finally {
      warn.mockRestore();
    }
  });

  it('N1: a queued material whose only object despawned before its batch, then put on an already-batched object, compiles before the sweep', async () => {
    const h = w1Setup({ coverBatches: true, props: 40 });
    // Y sits under a group (its removal leaves the content version alone) and is queued last.
    const holder = new THREE.Group();
    const M = w1Surface({ color: 0x00aa00, side: THREE.BackSide, map: tex() });
    M.defines = { ...(M.defines ?? {}), N1_M: '' };
    const Y = new THREE.Mesh(new THREE.BoxGeometry(), M);
    Y.name = 'Y';
    holder.add(Y);
    h.scene.add(holder);
    h.scene.updateMatrixWorld(true);
    expect(drawablesOf(h.scene).at(-1)).toBe(Y);
    await w1UntilWarm(h);
    h.frame(); await h.settle(); // batch 1: the first 16 objects
    const Z = h.compiledObjects[0][0].o;
    expect(Z).not.toBe(Y);
    holder.remove(Y); // despawned before its batch
    (Z as THREE.Mesh).material = M; // its material now on an object already batched
    for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
    const firstPass = h.calls.indexOf('render scene');
    expect(firstPass).toBeGreaterThan(0);
    const zWithM = h.compiledObjects.flat().filter(x => x.o === Z && x.material === M).map(x => x.at);
    expect(zWithM.length).toBe(1);
    expect(zWithM[0]).toBeLessThan(firstPass);
    expect(h.warm.compiledMaterial(M)).toBe(true);
  });

  it('F4: compiledMaterial is true only once a material\'s batch was handed to compileAsync, not when it was queued', async () => {
    const h = w1Setup({ coverBatches: true, props: 40 });
    const drawables = drawablesOf(h.scene);
    const matOf = (o: THREE.Object3D) => (o as THREE.Mesh).material as THREE.Material;
    await w1UntilWarm(h);
    const last = drawables[drawables.length - 1];
    expect(h.warm.compiledMaterial(matOf(last))).toBe(false); // queued, not compiled
    h.frame(); await h.settle(); // batch 1
    const batched = h.compiledObjects[0].map(x => x.o);
    expect(batched.length).toBe(COVER_BATCH_FIRST_SIZE);
    for (const o of batched) expect(h.warm.compiledMaterial(matOf(o))).toBe(true);
    expect(batched).not.toContain(last);
    expect(h.warm.compiledMaterial(matOf(last))).toBe(false);
    for (let i = 0; i < 200 && h.warm.phaseName !== 'idle'; i++) { h.frame(); await h.settle(); }
    expect(h.warm.compiledMaterial(matOf(last))).toBe(true);
    // Its batch compiled it once; the catch-up never took it as unseen meanwhile.
    expect(baseCompiles(h).get(last)).toBe(1);
  });

  it('F5: a re-warm under a live texture queue queues each texture once (backlogAtUncover counts each once)', async () => {
    const h = w1Setup({ coverBatches: true, props: 20, texCost: 10 });
    const drawables = drawablesOf(h.scene);
    const textures = new Set<THREE.Texture>();
    for (const o of drawables) {
      const m = (o as THREE.Mesh).material as THREE.MeshLambertMaterial;
      if (m.map && m.map.image != null) textures.add(m.map);
    }
    await w1UntilWarm(h);
    h.frame(); await h.settle(); // one batch, one upload: most textures still queued
    h.warm.requestWarm();
    await w1UntilWarm(h); // the re-warm's start frame
    h.env.covered = false;
    h.frame(); await h.settle();
    expect(h.warm.stats.backlogAtUncover).toBe(drawables.length + textures.size);
  });

  it('?warmslice=: on by default in DreamWeave, off upstream unless =1 where URL overrides apply, =0 turns it off everywhere', () => {
    const base = { search: '', dreamWeave: true, urlOverrides: true, dreamWeaveDefault: WARM_SLICE_DREAMWEAVE_DEFAULT };
    expect(WARM_SLICE_DREAMWEAVE_DEFAULT).toBe(true);
    expect(perfSwitchOn('warmslice', base)).toBe(true);
    expect(perfSwitchOn('warmslice', { ...base, urlOverrides: false })).toBe(true);
    expect(perfSwitchOn('warmslice', { ...base, dreamWeave: false })).toBe(false);
    expect(perfSwitchOn('warmslice', { ...base, dreamWeave: false, search: '?warmslice=1' })).toBe(true);
    expect(perfSwitchOn('warmslice', { ...base, dreamWeave: false, search: '?warmslice=1', urlOverrides: false })).toBe(false);
    expect(perfSwitchOn('warmslice', { ...base, dreamWeave: false, search: '?warmslice=0' })).toBe(false);
    expect(perfSwitchOn('warmslice', { ...base, search: '?warmslice=0', urlOverrides: false })).toBe(false);
    expect(perfSwitchOn('warmslice', { ...base, dreamWeave: false, dreamWeaveDefault: true })).toBe(false);
    for (const v of ['0', 'false', 'off', 'no']) expect(perfSwitchOn('warmslice', { ...base, search: `?warmslice=${v}`, dreamWeaveDefault: true })).toBe(false);
  });
});

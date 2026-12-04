/**
 * Enhanced water High (plan 3.4, choice M1): the planar mirror pass.
 *
 * A private carrier scene holds proxies of the terrain pool meshes (minus the water roles 1-2, by the material
 * registry) and the pooled building InstancedMeshes. A proxy shares its source's geometry, material, instanceMatrix,
 * instanceColor, count, matrixWorld (copied), renderOrder, layers and boundingSphere, synced every frame and rebuilt
 * when `env.reflectables().version` (or the registry's) changes. Two proxy lights copy the world sun and ambient: the
 * landscape and object kinds read only `ambientLightColor` and the directional lights (RetailLighting.ts:546-548
 * guard the point loop to the cell kinds), so the mirror needs no point lights. Fog is the main scene's; the
 * background is null, so the clear (0, 0, 0, 0) survives where nothing draws and alpha is coverage.
 *
 * Program gating: the carrier's light set differs from the main scene's, so its programs are a separate set. Each
 * newly seen (material, instanced) pair is compiled with `renderer.compileAsync` against the carrier's lights while
 * the mirror target is bound (the target decides the output colour space in the program key), and its proxies stay
 * hidden until that resolves: a switch to High shows sky-fallback water for a few frames instead of hitching.
 *
 * Frame: `before` (idempotent per frame) zeroes the uniforms, then, when the mirror is active and every gate passes,
 * picks H, checks that enough water at H is in sight (the visibility gate, WATER_MIRROR_VISIBLE_ON / _OFF and
 * water/mirrorVisibility.ts; H and the gate are re-evaluated only when the camera or the field moved), renders inside
 * `retailOnly`, restores the render target, autoClear and clear colour and alpha in the same
 * call, and only then binds the image (`mirrorOn` = 1). `after` zeroes `mirrorOn` and binds the 1x1 dummy, so
 * portal space and any draw outside the frame never sample the target. A throw anywhere leaves the uniforms off.
 *
 * Levers (owner ruling, section 8; for the +0.5 ms render-CPU cap): `WATER_MIRROR_LEVERS` holds the defaults, each
 * instance's `levers` can be changed at run time (gfx debug switches `waterMirrorQuarterRes`, `waterMirrorFullRate`,
 * `waterMirrorTerrainOnly`). Shipped High re-renders every 2nd frame (owner ruling 2026-12-02: about 1.5 ms accepted
 * with half rate on by default); `waterMirrorFullRate` restores every frame for measurement.
 */
import * as THREE from 'three';
import type { GfxFrameContext } from '../GfxPipeline.js';
import type { GfxReflectables } from '../env.js';
import { WATER_ROLE, type WaterBlockSummary } from './contract.js';
import {
  WATER_MIRROR_CLIP_LIFT_M, WATER_MIRROR_FREE_AFTER_MS, WATER_MIRROR_HYSTERESIS, WATER_MIRROR_MAX, WATER_MIRROR_MIN_CLEARANCE_M,
  WATER_MIRROR_SCALE, WATER_MIRROR_SCORE_MIN_D_M,
} from './constants.js';
import { waterMaterials, type WaterMaterialRegistry } from './registry.js';
import { WATER_VIS_MAX_SAMPLES, WaterEntryTable, WaterVisibilityEstimator, type VisibleWaterEstimate, type WaterHeightSampler, type WaterVisRefine } from './mirrorVisibility.js';
import {
  applyObliqueNearPlane, mirrorTargetSize, mirrorTextureMatrix, mirrorViewProjection, pickMirrorHeight,
  heightKey, reflectCamera,
} from './mirrorMath.js';

// ------------------------------------------------------------------------------------------------ levers and tunables

/** The target's per-axis scale with the quarter-res lever on (the default WATER_MIRROR_SCALE is half). */
export const WATER_MIRROR_QUARTER_SCALE = 0.25;

/**
 * The render-CPU levers, in the owner's order: 1. `scale` (WATER_MIRROR_SCALE, or WATER_MIRROR_QUARTER_SCALE for the
 * quarter-res lever); 2. `renderEvery` (2, the default: re-render every 2nd frame, the frame between reuses the last
 * image, reprojected through this frame's camera; 1 renders every frame). Lever 3 (terrain only) is `buildings: false`.
 */
export interface WaterMirrorLevers {
  scale: number;
  renderEvery: number;
  buildings: boolean;
}
export const WATER_MIRROR_LEVERS: Readonly<WaterMirrorLevers> = Object.freeze({ scale: WATER_MIRROR_SCALE, renderEvery: 2, buildings: true });

/**
 * Below this H score nothing renders: one water cell at one landblock (192 m) away. Water that small or far keeps the
 * Medium sky reflection. A starting point for the orchestrator's tuning.
 */
export const WATER_MIRROR_MIN_SCORE = 1 / (192 * 192);

/**
 * The visibility gate (water/mirrorVisibility.ts): the mirror renders only while the water at H covers at least this
 * share of the screen, terrain occlusion included. 1% is the owner-approved starting point (2026-12-02): it is where a
 * reflection starts to be noticeable at all, and it sits between the measured scenes with wide margins (offline dat
 * scan, the shipped 48 samples x 24 steps: holtburg-noon estimates 0.18% and at most 0.21% at any heading from that
 * spot, against 0.27% by a fine terrain ray-march; holtburg-river-noon 15.5% (10.0% when sampling stops early) against
 * 15.0%; coast-noon 33.0% (31.5%) against 29.3%), so the hilltop case that cost +4.7 ms for an unseen mirror is
 * skipped while every scene with water in view keeps it (tests/verify-dreamweave-gfx-water-gate-dats.ts pins these).
 */
export const WATER_MIRROR_VISIBLE_ON = 0.01;
/** Once on, the mirror stays on until the visible share drops below this (hysteresis: no flicker at the edge). */
export const WATER_MIRROR_VISIBLE_OFF = 0.006;
/**
 * The estimate's borderline top-up (mirrorVisibility.ts WaterVisRefine): under twice the on threshold (where an off or
 * an on can still happen; above it the decision is on either way), sampling continues until one sample is worth at most
 * half the off threshold, so a single sample can no longer carry the estimate across both thresholds at once. Without it
 * a grazing river view (water 2.2% of the screen inside block boxes covering 53%) read 1/48 or 0/48 samples, 1.11% or
 * 0, and the gate turned off with the river still on screen.
 *
 * And always to the cap (`minSamples`): a borderline view whose boxes are small passes the per-sample rule at 48
 * samples, yet their noise spans the whole hysteresis band, so the gate followed the noise. Far water from the Holtburg
 * hilltop (offline, the DAT test in verify-dreamweave-gfx-water-gate-dats.ts) toggled 8 times on a 0.25 degree turn sweep
 * where the true share never crossed a threshold; with the cap it toggles 0 times. Cost: every evaluation (the camera
 * moved) whose estimate after the base 48 samples is under 2% pays up to 192 samples instead of 48, unless the early
 * stop ends it (WATER_VIS_MIN_SAMPLES); that includes views with little or no water in sight, not only ones near a
 * threshold.
 */
export const WATER_MIRROR_REFINE: WaterVisRefine = Object.freeze({
  below: 2 * WATER_MIRROR_VISIBLE_ON, perSample: WATER_MIRROR_VISIBLE_OFF / 2, minSamples: WATER_VIS_MAX_SAMPLES,
});
/** The camera moves at least this far (metres) before the gate re-evaluates. */
export const WATER_MIRROR_GATE_MOVE_M = 0.25;
/** Or a rotation element changes by this much (about 0.1 degree), or the projection changes at all. */
export const WATER_MIRROR_GATE_TURN = 0.002;

// ------------------------------------------------------------------------------------------------ interfaces

/**
 * Where the mirror writes its four uniforms (contract names `dwWaMirror`, `dwWaMirrorMat`, `dwWaMirrorH`,
 * `dwWaMirrorOn`). water/index.ts binds the patch's shared singletons (water/uniforms.ts waterUniforms).
 * `mirrorMat.value` is written in place (copy), never replaced.
 */
export interface MirrorUniformSink {
  readonly mirror: THREE.IUniform<THREE.Texture>;
  readonly mirrorMat: THREE.IUniform<THREE.Matrix4>;
  readonly mirrorH: THREE.IUniform<number>;
  readonly mirrorOn: THREE.IUniform<number>;
}

/** The field track's per-block water summaries (one entry per loaded block with water). */
export type WaterSummarySource = () => Iterable<WaterBlockSummary>;

/** The renderer surface the mirror uses (structural, so tests pass a stub). */
export type MirrorRenderer = Pick<THREE.WebGLRenderer,
  'info' | 'getRenderTarget' | 'setRenderTarget' | 'render' | 'getClearColor' | 'getClearAlpha' | 'setClearColor'
  | 'clear' | 'compileAsync' | 'getDrawingBufferSize'
> & { autoClear: boolean };

/** Why the last `before` did or did not render. */
export type MirrorReason =
  | 'rendered' | 'reused' | 'off' | 'sealed' | 'indoor' | 'camera' | 'nowater' | 'below' | 'compiling' | 'error'
  /** The visibility gate: the water at H covers too little of the screen even with nothing in front of it... */
  | 'too-little'
  /** ...or would cover enough, but the terrain hides it. */
  | 'occluded'
  /** Every gate passed and nothing is compiling, but no proxy is visible: no reflectable in the carrier. */
  | 'nothing-to-draw';

/** `__ac.gfxDebug.info().water.mirror`. */
export interface MirrorReport {
  rendered: boolean;
  reason: MirrorReason;
  H: number | null;
  size: [number, number];
  calls: number;
  triangles: number;
  cpuMs: number;
  pendingCompiles: number;
  /**
   * The visibility gate's last estimate for the water at H (water/mirrorVisibility.ts): the screen share it would cover
   * with nothing in front (projected) and the share in sight over the terrain (visible), 0..1; both 0 before any
   * evaluation and when there is no H. `gateMs` is the CPU time of the last evaluation, `gateScoreMs` the part of it
   * spent choosing H (the entry table reload on a field change, and the score), and `gateEvaluations` counts them (a
   * still camera over an unchanged field evaluates once).
   */
  projectedFraction: number;
  visibleFraction: number;
  gateMs: number;
  gateScoreMs: number;
  gateEvaluations: number;
  /**
   * Distinct materials in the image bound now: set by each carrier render, CARRIED on a reused frame (renderEvery 2,
   * the default), 0 whenever no image is bound (any skip, a free, or a render that threw). Each is shared with the main scene, whose light state differs from
   * the carrier's, so in a frame that renders (`rendered` true) every one of them takes a program lookup in each of the
   * two renders (three WebGLRenderer.js:2428, lights.state.version differs per scene); a reused frame renders no carrier
   * and pays none. `cpuMs` times only the carrier render, so gfx-ab attributes the main-scene side of the cost as
   * sharedMaterials on frames with `rendered` true.
   */
  sharedMaterials: number;
}

export interface WaterMirrorOptions {
  uniforms: MirrorUniformSink;
  summaries: WaterSummarySource;
  /** GfxRuntime.shader.retailOnly. */
  retailOnly: <T>(fn: () => T) => T;
  /** The recorded terrain materials (default: the module registry). */
  materials?: WaterMaterialRegistry;
  /** The 1x1 transparent texture bound while no image is (default: the mirror's own). */
  dummy?: THREE.Texture;
  /** Milliseconds now (tests inject a clock): the free debounce and `cpuMs`. */
  now?: () => number;
  levers?: Partial<WaterMirrorLevers>;
  /**
   * The terrain for the visibility gate (water/field.ts WaterField, through water/index.ts) and its version, which
   * changes whenever a block is added or removed. Without it the gate uses the projected share alone (no occlusion) and
   * re-evaluates every frame.
   */
  terrain?: WaterTerrainSource;
}

export interface WaterTerrainSource {
  /** Changes whenever the terrain under the sampler changes. */
  version(): number;
  /** The current terrain (the live WaterField: asked once per evaluation, so its methods are called directly). */
  sampler(): WaterHeightSampler | null;
}

/** A 1x1 transparent RGBA8 texture. */
export function createMirrorDummy(): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat, THREE.UnsignedByteType);
  t.name = 'dwWaMirror.dummy';
  t.needsUpdate = true;
  return t;
}

// ------------------------------------------------------------------------------------------------ proxies

type AnyMesh = THREE.Mesh & Partial<Pick<THREE.InstancedMesh, 'isInstancedMesh' | 'instanceMatrix' | 'instanceColor' | 'count' | 'boundingSphere' | 'computeBoundingSphere'>>;

interface Proxy {
  readonly src: AnyMesh;
  readonly proxy: AnyMesh;
  readonly instanced: boolean;
}

/** Compile state of one (material, instanced) pair, for the material version it was compiled at. */
const enum Gate { Pending = 1, Ready = 2, Failed = 3 }
interface GateSlot { state: Gate; version: number }

/** One reused single-material list: no allocation per call. Callers finish with the list before the next call. */
const oneMaterial: THREE.Material[] = [];
function materialsOf(m: THREE.Mesh): readonly THREE.Material[] {
  if (Array.isArray(m.material)) return m.material;
  oneMaterial[0] = m.material;
  return oneMaterial;
}

/** Visible through every ancestor, and attached to a scene. */
function visibleInScene(o: THREE.Object3D): boolean {
  let n: THREE.Object3D | null = o;
  while (n) {
    if (!n.visible) return false;
    if (!n.parent) return (n as THREE.Scene).isScene === true;
    n = n.parent;
  }
  return false;
}

function makeProxy(src: AnyMesh): Proxy {
  const instanced = src.isInstancedMesh === true;
  const proxy: AnyMesh = instanced ? new THREE.InstancedMesh(src.geometry, src.material, 0) : new THREE.Mesh(src.geometry, src.material);
  proxy.name = `dwWaMirror.proxy:${src.name}`;
  proxy.matrixAutoUpdate = false;
  proxy.matrixWorldAutoUpdate = false;
  return { src, proxy, instanced };
}

// ------------------------------------------------------------------------------------------------ the pass

export class WaterMirror {
  readonly levers: WaterMirrorLevers;
  readonly dummy: THREE.Texture;
  private readonly sink: MirrorUniformSink;
  private readonly summaries: WaterSummarySource;
  private readonly retailOnly: <T>(fn: () => T) => T;
  private readonly materials: WaterMaterialRegistry;
  private readonly now: () => number;

  /** The private carrier: proxies and the two proxy lights. */
  readonly carrier = new THREE.Scene();
  /** Holds one temporary mesh while a material compiles. */
  private readonly compileCarrier = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera();
  private readonly sun = new THREE.DirectionalLight();
  private readonly ambient = new THREE.AmbientLight();
  private target: THREE.WebGLRenderTarget | null = null;

  private proxies: Proxy[] = [];
  private readonly bySource = new Map<THREE.Object3D, Proxy>();
  private builtFor = { reflectables: -1, materials: -1, buildings: true };
  /**
   * Per material, [plain, instanced]. Keyed also by material.version: a re-patch (needsUpdate) drops the programs, so
   * the pair is gated again rather than compiled synchronously mid-render. (No dispose listener is added: terrain
   * materials must have none, plan section 7 "Restore safety".)
   */
  private readonly gates = new WeakMap<THREE.Material, [GateSlot | undefined, GateSlot | undefined]>();
  private readonly ownDummy: boolean;
  private pending = 0;

  private lastFrame = -1;
  private offSince: number | null = null;
  private currentH: number | null = null;
  /** The image in the target: valid, rendered at frame, with this H, size, world-to-mirror-clip matrix and shared-material count. */
  private image = { valid: false, frame: -1, h: 0, w: 0, hgt: 0, shared: 0 };
  private readonly imageVP = new THREE.Matrix4();

  private readonly clearColor = new THREE.Color();
  private readonly black = new THREE.Color(0, 0, 0);
  private readonly bufSize = new THREE.Vector2();
  private readonly pv = new THREE.Matrix4();
  private readonly camPos = new THREE.Vector3();
  private readonly rep: MirrorReport = {
    rendered: false, reason: 'off', H: null, size: [0, 0], calls: 0, triangles: 0, cpuMs: 0, pendingCompiles: 0, sharedMaterials: 0,
    projectedFraction: 0, visibleFraction: 0, gateMs: 0, gateScoreMs: 0, gateEvaluations: 0,
  };
  private readonly drawnMaterials = new Set<THREE.Material>();
  private readonly terrain: WaterTerrainSource | null;
  private readonly vis = new WaterVisibilityEstimator();
  /** The summaries as flat arrays, reloaded when the terrain version changes (every evaluation without a terrain source). */
  private readonly table = new WaterEntryTable();
  private tableVersion = NaN;
  private readonly visOut: VisibleWaterEstimate = { projected: 0, visible: 0, samples: 0, water: 0, clear: 0 };
  /** The gate's state: on (render), or the reason it is off. Kept between evaluations for the hysteresis. */
  private visOn = false;
  private visReason: MirrorReason = 'too-little';
  /** What the last evaluation saw: camera matrices, field version (NaN: never evaluated). */
  private readonly evalWorld = new Float64Array(16).fill(NaN);
  private readonly evalProj = new Float64Array(16).fill(NaN);
  private evalVersion = NaN;
  /** Carrier renders so far (tests). */
  renders = 0;

  constructor(opts: WaterMirrorOptions) {
    this.sink = opts.uniforms;
    this.summaries = opts.summaries;
    this.retailOnly = opts.retailOnly;
    this.materials = opts.materials ?? waterMaterials;
    this.ownDummy = opts.dummy === undefined;
    this.dummy = opts.dummy ?? createMirrorDummy();
    this.now = opts.now ?? (() => performance.now());
    this.levers = { ...WATER_MIRROR_LEVERS, ...opts.levers };
    this.terrain = opts.terrain ?? null;
    this.carrier.name = 'dwWaMirror.carrier';
    this.carrier.matrixWorldAutoUpdate = false;
    this.carrier.background = null;
    this.compileCarrier.matrixWorldAutoUpdate = false;
    for (const l of [this.sun, this.sun.target, this.ambient]) { l.matrixAutoUpdate = false; l.matrixWorldAutoUpdate = false; }
    this.sun.name = 'dwWaMirror.sun';
    this.ambient.name = 'dwWaMirror.ambient';
    this.carrier.add(this.sun, this.ambient);
    this.camera.name = 'dwWaMirror.camera';
    this.camera.matrixAutoUpdate = true;
  }

  /** The target is allocated. */
  get allocated(): boolean { return this.target !== null; }

  /** The proxies of the current build (tests). */
  get proxyList(): readonly { src: THREE.Object3D; proxy: THREE.Mesh }[] { return this.proxies; }

  /** The frame hook's `before`. */
  before(ctx: GfxFrameContext): void {
    if (ctx.frame === this.lastFrame) return;
    this.lastFrame = ctx.frame;
    this.off();
    const rep = this.rep;
    rep.rendered = false; rep.calls = 0; rep.triangles = 0; rep.cpuMs = 0; rep.H = null;
    const on = ctx.effects.watermirror === true;
    this.tickFree(on);
    const reason = this.gate(ctx, on);
    rep.pendingCompiles = this.pending;
    if (reason) { this.skip(reason); return; }
    rep.reason = 'error'; // until it finishes, with nothing bound
    rep.sharedMaterials = 0;
    const camera = ctx.camera as THREE.PerspectiveCamera;

    // H and the visibility gate are re-evaluated only when the view or the field changed (a still camera costs a compare).
    if (this.viewChanged(camera)) this.evaluate(camera);
    const h = this.currentH;
    rep.H = h;
    if (h === null) { this.skip('nowater'); return; }
    // The live camera height, not the one cached at the last evaluation: a camera can sink below the water by less
    // than the move epsilon.
    if (camera.matrixWorld.elements[13] <= h + WATER_MIRROR_MIN_CLEARANCE_M) { this.skip('below'); return; }
    // Before any carrier work: a skipped frame syncs no proxy and renders nothing, so the shared terrain and building
    // materials take no extra program lookup in the main pass either.
    if (!this.visOn) { this.skip(this.visReason); return; }

    const renderer = ctx.renderer as unknown as MirrorRenderer;
    renderer.getDrawingBufferSize(this.bufSize);
    const [w, hgt] = mirrorTargetSize(this.bufSize.x, this.bufSize.y, this.levers.scale, WATER_MIRROR_MAX);
    rep.size = [w, hgt];

    const img = this.image;
    const every = Math.max(1, Math.floor(this.levers.renderEvery));
    const reuse = img.valid && img.h === h && img.w === w && img.hgt === hgt && ctx.frame - img.frame < every;
    if (!reuse) {
      this.sync(ctx);
      const drew = this.render(renderer, ctx, camera, h, w, hgt);
      rep.pendingCompiles = this.pending;
      // Nothing drawn, and why: compiles in flight (they may yet resolve); none in flight but a proxy held back by a
      // FAILED compile (an error: no wait will fix it, and gfx-ab's warm must not read it as settled); or no proxy held
      // back at all (nothing to reflect, which no wait changes either).
      if (!drew) { this.skip(this.pending > 0 ? 'compiling' : this.heldByFailed ? 'error' : 'nothing-to-draw'); return; }
    }
    // Bound only now: anything above that throws leaves the uniforms off.
    mirrorTextureMatrix(this.imageVP, camera.matrixWorld, this.sink.mirrorMat.value);
    this.sink.mirrorH.value = img.h;
    this.sink.mirror.value = this.target!.texture;
    this.sink.mirrorOn.value = 1;
    rep.sharedMaterials = img.shared;
    rep.rendered = !reuse;
    rep.reason = reuse ? 'reused' : 'rendered';
  }

  /** The frame hook's `after`: no image outside the Enhanced frame. */
  after(): void {
    this.off();
  }

  /** `info().water.mirror` (a copy). */
  report(): MirrorReport {
    return { ...this.rep, size: [...this.rep.size] as [number, number] };
  }

  /** Free the target and drop the proxies now (the dummy stays bound). */
  free(): void {
    this.target?.dispose();
    this.target = null;
    this.image.valid = false;
    this.rep.sharedMaterials = 0;
    for (const p of this.proxies) this.carrier.remove(p.proxy);
    this.proxies = [];
    this.bySource.clear();
    this.builtFor = { reflectables: -1, materials: -1, buildings: true };
    this.currentH = null;
    this.evalVersion = NaN; // re-evaluate on the next frame
    this.tableVersion = NaN;
    this.visOn = false; // a fresh start turns on at WATER_MIRROR_VISIBLE_ON, never carries the old state's off threshold
    this.visReason = 'too-little';
    for (const { mat, instanced } of this.queue) {
      const g = this.gates.get(mat);
      if (g && g[instanced ? 1 : 0]?.state === Gate.Pending) g[instanced ? 1 : 0] = undefined;
    }
    this.queue = [];
    this.off();
  }

  dispose(): void {
    this.free();
    if (this.ownDummy) this.dummy.dispose();
  }

  // -------------------------------------------------------------------------------------------- steps

  private off(): void {
    this.sink.mirrorOn.value = 0;
    this.sink.mirror.value = this.dummy;
  }

  private skip(reason: MirrorReason): void {
    this.rep.reason = reason;
    this.rep.sharedMaterials = 0;
    this.image.valid = false;
  }

  /** The first failing gate, or null. */
  private gate(ctx: GfxFrameContext, on: boolean): MirrorReason | null {
    if (!on) return 'off';
    if (ctx.env.sealedInterior()) return 'sealed';
    if (ctx.env.indoorView()) return 'indoor';
    if ((ctx.camera as THREE.PerspectiveCamera).isPerspectiveCamera !== true) return 'camera';
    return null;
  }

  /**
   * Whether the view or the field moved since the last evaluation: the camera by WATER_MIRROR_GATE_MOVE_M or
   * WATER_MIRROR_GATE_TURN, any projection change, or a new field version. Without a terrain source: always.
   */
  private viewChanged(camera: THREE.PerspectiveCamera): boolean {
    camera.updateMatrixWorld();
    if (!this.terrain) return true;
    const version = this.terrain.version();
    if (version !== this.evalVersion) return true;
    const w = camera.matrixWorld.elements, p = camera.projectionMatrix.elements, ew = this.evalWorld, ep = this.evalProj;
    for (let i = 0; i < 16; i++) if (p[i] !== ep[i]) return true;
    for (let i = 0; i < 11; i++) if (Math.abs(w[i] - ew[i]) > WATER_MIRROR_GATE_TURN) return true;
    const dx = w[12] - ew[12], dy = w[13] - ew[13], dz = w[14] - ew[14];
    return dx * dx + dy * dy + dz * dz > WATER_MIRROR_GATE_MOVE_M * WATER_MIRROR_GATE_MOVE_M;
  }

  /** Choose H (the score, mirrorMath.ts), then run the visibility gate for it, with hysteresis. */
  private evaluate(camera: THREE.PerspectiveCamera): void {
    const t0 = this.now();
    this.camPos.setFromMatrixPosition(camera.matrixWorld);
    this.pv.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    const version = this.terrain ? this.terrain.version() : NaN;
    if (!(version === this.tableVersion)) { this.table.load(this.summaries()); this.tableVersion = version; } // NaN: always
    // scoreWaterHeights (mirrorMath.ts) over the flat table: the same frustum test and score.
    const scores = this.table.score(this.pv, this.camPos, WATER_MIRROR_SCORE_MIN_D_M);
    const prevH = this.currentH;
    this.currentH = pickMirrorHeight(scores, this.currentH, WATER_MIRROR_MIN_SCORE, WATER_MIRROR_HYSTERESIS);
    const rep = this.rep;
    rep.gateScoreMs = this.now() - t0;
    // A different plane is different water: it must earn WATER_MIRROR_VISIBLE_ON on its own, not ride the old plane's
    // hysteresis down to WATER_MIRROR_VISIBLE_OFF.
    if (prevH !== null && this.currentH !== null && heightKey(prevH) !== heightKey(this.currentH)) this.visOn = false;
    if (this.currentH === null) {
      rep.projectedFraction = 0; rep.visibleFraction = 0;
      this.visOn = false; this.visReason = 'too-little';
    } else {
      // Sampling may stop once the water is clearly in sight (twice the on threshold): only borderline views pay in full.
      const e = this.vis.estimate(this.table, this.currentH, this.pv, this.camPos, this.terrain ? this.terrain.sampler() : null, this.visOut, 2 * WATER_MIRROR_VISIBLE_ON, WATER_MIRROR_REFINE);
      rep.projectedFraction = e.projected;
      rep.visibleFraction = e.visible;
      const threshold = this.visOn ? WATER_MIRROR_VISIBLE_OFF : WATER_MIRROR_VISIBLE_ON;
      this.visOn = e.visible >= threshold;
      if (!this.visOn) this.visReason = e.projected < threshold ? 'too-little' : 'occluded';
    }
    this.evalWorld.set(camera.matrixWorld.elements);
    this.evalProj.set(camera.projectionMatrix.elements);
    this.evalVersion = this.terrain ? this.terrain.version() : NaN;
    rep.gateEvaluations++;
    rep.gateMs = this.now() - t0;
  }

  /** Rebuild the proxy set on a version change, then copy this frame's per-object state and gate by compile state. */
  private sync(ctx: GfxFrameContext): void {
    this.heldByFailed = false;
    const refl = ctx.env.reflectables();
    const b = this.builtFor;
    if (b.reflectables !== refl.version || b.materials !== this.materials.version || b.buildings !== this.levers.buildings) {
      this.rebuild(refl);
    }
    const scene = ctx.scene;
    this.carrier.fog = scene.fog;
    const sun = ctx.env.sun();
    if (sun && visibleInScene(sun)) {
      this.sun.visible = true;
      this.sun.color.copy(sun.color);
      this.sun.intensity = sun.intensity;
      this.sun.layers.mask = sun.layers.mask;
      this.sun.matrixWorld.copy(sun.matrixWorld);
      this.sun.target.matrixWorld.copy(sun.target.matrixWorld);
    } else {
      this.sun.visible = false;
    }
    const amb = ctx.env.ambient();
    if (amb && visibleInScene(amb)) {
      this.ambient.visible = true;
      this.ambient.color.copy(amb.color);
      this.ambient.intensity = amb.intensity;
      this.ambient.layers.mask = amb.layers.mask;
    } else {
      this.ambient.visible = false;
    }
    for (const p of this.proxies) {
      const s = p.src, x = p.proxy;
      if (!visibleInScene(s) || (p.instanced && (s.count ?? 0) <= 0)) { x.visible = false; continue; }
      x.geometry = s.geometry;
      x.material = s.material;
      x.visible = this.ready(x, p.instanced);
      if (!x.visible) continue;
      x.matrixWorld.copy(s.matrixWorld);
      x.renderOrder = s.renderOrder;
      x.frustumCulled = s.frustumCulled;
      x.layers.mask = s.layers.mask;
      if (p.instanced) {
        x.instanceMatrix = s.instanceMatrix!;
        x.instanceColor = s.instanceColor ?? null;
        x.count = s.count!;
        if (s.boundingSphere === null) s.computeBoundingSphere!();
        x.boundingSphere = s.boundingSphere!;
      }
    }
  }

  private rebuild(refl: GfxReflectables): void {
    const next: Proxy[] = [];
    const seen = new Set<THREE.Object3D>();
    const take = (o: THREE.Object3D): void => {
      const m = o as AnyMesh;
      if (m.isMesh !== true || seen.has(o)) return;
      seen.add(o);
      next.push(this.bySource.get(o) ?? makeProxy(m));
    };
    for (const m of refl.terrain) {
      if (materialsOf(m).some((mat) => {
        const role = this.materials.get(mat)?.role;
        return role === WATER_ROLE.waterBase || role === WATER_ROLE.waterOverlay;
      })) continue;
      take(m);
    }
    if (this.levers.buildings) for (const o of refl.buildings) take(o);
    for (const p of this.proxies) if (!seen.has(p.src)) this.carrier.remove(p.proxy);
    this.bySource.clear();
    for (const p of next) { this.bySource.set(p.src, p); if (p.proxy.parent !== this.carrier) this.carrier.add(p.proxy); }
    this.proxies = next;
    this.builtFor = { reflectables: refl.version, materials: this.materials.version, buildings: this.levers.buildings };
  }

  /** This frame's sync held a proxy back on a Failed compile gate. */
  private heldByFailed = false;

  /** Every material of the proxy has a resolved program for its instancing; queue the first compile of any new one. */
  private ready(x: THREE.Mesh, instanced: boolean): boolean {
    let ok = true;
    for (const mat of materialsOf(x)) {
      let g = this.gates.get(mat);
      if (!g) { g = [undefined, undefined]; this.gates.set(mat, g); }
      const i = instanced ? 1 : 0;
      const slot = g[i];
      if (slot === undefined || (slot.version !== mat.version && slot.state !== Gate.Pending)) {
        g[i] = { state: Gate.Pending, version: mat.version };
        this.queue.push({ mesh: x, mat, instanced });
        ok = false;
      } else if (slot.state !== Gate.Ready) {
        if (slot.state === Gate.Failed) this.heldByFailed = true;
        ok = false;
      }
    }
    return ok;
  }

  /** First sightings this frame, compiled inside the render call (target bound, carrier lights in place). */
  private queue: { mesh: THREE.Mesh; mat: THREE.Material; instanced: boolean }[] = [];

  private compileQueued(renderer: MirrorRenderer): void {
    // Taken one at a time, so a throw keeps the rest queued for the next render.
    while (this.queue.length > 0) {
      const { mesh, mat, instanced } = this.queue.shift()!;
      const entry = this.gates.get(mat)?.[instanced ? 1 : 0];
      if (!entry || entry.state !== Gate.Pending) continue;
      const tmp = instanced
        ? Object.assign(new THREE.InstancedMesh(mesh.geometry, mat, 0), {
          instanceMatrix: (mesh as THREE.InstancedMesh).instanceMatrix,
          instanceColor: (mesh as THREE.InstancedMesh).instanceColor,
        })
        : new THREE.Mesh(mesh.geometry, mat);
      this.compileCarrier.add(tmp);
      let promise: Promise<unknown>;
      try {
        promise = renderer.compileAsync(this.compileCarrier, this.camera, this.carrier);
      } catch (err) {
        entry.state = Gate.Failed;
        throw err;
      } finally {
        this.compileCarrier.remove(tmp);
      }
      this.pending++;
      const settle = (state: Gate): void => {
        this.pending--;
        if (entry.state === Gate.Pending) entry.state = state;
      };
      promise.then(() => settle(Gate.Ready), () => settle(Gate.Failed));
    }
  }

  /**
   * Compile the queued materials and, if any proxy is visible, render the carrier into the target. Returns whether it
   * rendered (false: everything is still compiling, nothing drawn and the image stays unbound).
   */
  private render(renderer: MirrorRenderer, ctx: GfxFrameContext, camera: THREE.PerspectiveCamera, h: number, w: number, hgt: number): boolean {
    const mc = this.camera;
    reflectCamera(camera.matrixWorld, h, mc);
    mc.projectionMatrix.copy(camera.projectionMatrix);
    // Clipped just above H, never on it: see WATER_MIRROR_CLIP_LIFT_M (land at exactly H flickered in and out).
    applyObliqueNearPlane(mc.projectionMatrix, mc.matrixWorldInverse, h + WATER_MIRROR_CLIP_LIFT_M);
    mc.projectionMatrixInverse.copy(mc.projectionMatrix).invert();
    mc.layers.mask = camera.layers.mask;
    mc.near = camera.near; mc.far = camera.far;

    let t = this.target;
    if (!t) {
      t = new THREE.WebGLRenderTarget(w, hgt, {
        type: THREE.UnsignedByteType, format: THREE.RGBAFormat, samples: 0, depthBuffer: true, stencilBuffer: false,
        generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter,
      });
      // Display-encoded, like the scene target (GfxPipeline.ts header): sky-coloured fog stays right in the image.
      t.texture.colorSpace = THREE.SRGBColorSpace;
      t.texture.internalFormat = 'RGBA8';
      t.texture.name = 'dwWaMirror.image';
      (t as unknown as { isXRRenderTarget: boolean }).isXRRenderTarget = true;
      this.target = t;
    } else if (t.width !== w || t.height !== hgt) {
      t.setSize(w, hgt);
    }

    const info = renderer.info;
    const draw = this.proxies.some((p) => p.proxy.visible);
    this.retailOnly(() => {
      const prevTarget = renderer.getRenderTarget();
      const prevAutoClear = renderer.autoClear;
      renderer.getClearColor(this.clearColor);
      const prevAlpha = renderer.getClearAlpha();
      try {
        renderer.setRenderTarget(t);
        this.compileQueued(renderer);
        if (!draw) return;
        renderer.autoClear = false;
        renderer.setClearColor(this.black, 0);
        renderer.clear(true, true, false);
        const calls0 = info.render.calls, tris0 = info.render.triangles;
        const t0 = this.now();
        this.renders++;
        renderer.render(this.carrier, mc);
        this.rep.cpuMs = this.now() - t0;
        this.rep.calls = info.autoReset ? info.render.calls : info.render.calls - calls0;
        this.rep.triangles = info.autoReset ? info.render.triangles : info.render.triangles - tris0;
        const drawn = this.drawnMaterials;
        drawn.clear();
        for (const p of this.proxies) if (p.proxy.visible) for (const mat of materialsOf(p.proxy)) drawn.add(mat);
        this.image.shared = drawn.size;
        drawn.clear(); // hold no material between frames
      } finally {
        renderer.setRenderTarget(prevTarget);
        renderer.autoClear = prevAutoClear;
        renderer.setClearColor(this.clearColor, prevAlpha);
      }
    });
    if (!draw) return false;
    mirrorViewProjection(mc.projectionMatrix, mc.matrixWorldInverse, this.imageVP);
    const img = this.image;
    img.valid = true; img.frame = ctx.frame; img.h = h; img.w = w; img.hgt = hgt;
    return true;
  }

  /** Free the target WATER_MIRROR_FREE_AFTER_MS after the mirror turned off. */
  private tickFree(on: boolean): void {
    if (on) { this.offSince = null; return; }
    const t = this.now();
    if (this.offSince === null) { this.offSince = t; return; }
    if ((this.target || this.proxies.length > 0) && t - this.offSince >= WATER_MIRROR_FREE_AFTER_MS) this.free();
  }
}

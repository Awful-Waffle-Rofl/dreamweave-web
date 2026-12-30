/**
 * Particles (A4.4): the retail particle emitters, drawn by acgl2.
 *
 * Retail model (decomp build 11.4186; every address below was read in the decomp, see README "Particles"):
 *  - An emitter belongs to a physics object (`CPhysicsObj::create_particle_emitter` @ 0050f360 -> `ParticleManager::CreateParticleEmitter` @ 0051b6c0) and
 *    is parented to the object, or to one of its parts, at the hook's offset (`ParticleEmitter::SetParenting` @ 0051c190). Its particles are the
 *    `CPhysicsPart`s of a private particle object, `max_particles` of them, each made from the info's `hw_gfxobj_id` (`ParticleEmitter::SetInfo` @ 0051ce90):
 *    the emitter's cap is the DAT's `max_particles`, there is no other limit.
 *  - Every physics update calls `ParticleManager::UpdateParticles` @ 0051b800 -> `ParticleEmitter::UpdateParticles` @ 0051d180: each live particle is updated and
 *    killed at the end of its lifespan, then at most one is emitted. `CPhysicsObj::update_object` @ 00515d10 feeds it the object's elapsed time: below 0.0002 s
 *    the delta is dropped (nothing runs, nothing carries), above 2 s the object skips the update, a long gap is run in MAX_QUANTUM (0.2 s) chunks and a final remainder of MIN_QUANTUM
 *    (1/30 s) or less carries to the next update. `update(dt)` here applies the same rule once for all emitters.
 *  - A particle is drawn through the ordinary part path (`CPhysicsPart::Draw` @ 0050d7a0 -> `D3DPolyRender::RenderMeshSubset` @ 0059ca10) at the position, rotation,
 *    `gfxobj_scale` and translucency `Particle::Update` @ 0051c290 gave its part. The degrade chain of the GfxObj (`GfxObjDegradeInfo::get_degrade` @ 0051e4b0)
 *    picks the level (an INVALID level draws nothing) and the level's mode re-orients the part (`calc_draw_frame` @ 0050dfa0: billboard, about an axis).
 *    Translucent, additive and clip-map batches are delayed into the alpha lists (`DrawMesh` @ 0059d4a0), the rest draw with the opaque pass.
 *  - `CPhysicsObj::ShouldDrawParticles` @ 0050fe60: nothing is simulated-and-drawn while the emitter object is farther than the emitter's degrade distance
 *    (`GfxObjDegradeInfo::get_max_degrade_distance` @ 0051e2d0 via `CPhysicsPart::GetMaxDegradeDistance` @ 0050d510, 100 m without a chain).
 *
 * The simulation is `@ac/world-geom` ParticleEmitterSim (shared with the three.js renderer, pinned by its golden test); this file is the host seam and the draw.
 *
 * Host call order, per frame: pose the parents (dynamic objects), `particles.update(dt)`, then `beginFrame(frame)` as usual: it lays the live particles out as
 * instances for the camera. `drawOpaque` runs the opaque and clip batches after the world's opaque list, `drawAlpha` the alpha batches after the world's alpha
 * list (the particle alpha list is sorted by emitter distance, far first, and by particle distance within an emitter when its blend is not additive).
 *
 * Seam for the host feed (A3.3): `start(info, parent, partIndex, offset)` with the parent a dynamic-object handle (`partIndex` = the object's part row), a static
 * part, or `{ matrix }` the host keeps current; `stop(h)` is the StopParticle hook, `destroy(h)` the DestroyParticle hook / the owner going away.
 *
 * No per-frame allocation once the emitters exist: the instance staging, the draw records and the per-emitter scratch are typed arrays sized at start / by capacity.
 */
import {
  MAX_CELL_2D_DEGRADE_DISTANCE, degradeLevelDerived, isBillboardMode, billboardRotationInto, LAND_CELL_SIZE, selectDegradeLevelIn, type ParticleVec3,
} from '@ac/world-geom';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';
import { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { ParticleEmitterSim } from '@ac/world-geom';
import { readStruct, structuralMisses } from '../world/MissGate.js';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import type { DatFileSource } from '@ac/dat-parser/RangedDat.js';
import type { GlStateCache } from '../gl/GlStateCache.js';
import type { MeshArena } from '../gl/MeshArena.js';
import type { TextureArrays } from '../gl/TextureArrays.js';
import type { PartMatrices, SurfaceRecords } from '../gl/DataTextures.js';
import type { FrameUbos } from '../gl/Ubo.js';
import type { LinkedProgram, ProgramSet } from '../gl/ProgramSet.js';
import type { Executor, ExecPipeline } from '../draw/Executor.js';
import { TEX_UNIT_ARRAY, TEX_UNIT_SURFACES } from '../gl/Units.js';
import { PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, PIPELINE_COUNT, commutes, emitterFades, isOpaquePass, particlePipeline, particleSoftMode } from '../draw/Pipelines.js';
import type { ModelLib, ObjectRec } from '../world/ModelLib.js';
import type { World } from '../world/World.js';
import { GPU_OK, GpuHeaderInput, eligibility, type GpuPlan } from './GpuRecords.js';
import { GpuEmitter, type GpuStore } from './GpuStore.js';
import { ParticleEmitter, newParentFrame, PARENT_GONE, PARENT_POSED, PARENT_WAIT, type ParentFrame, type ParentReader, type ParentState } from './ParticleEmitter.js';
import { PART_CELL } from '../world/PartFlags.js';
import { Frustum, sphereVisibleIn } from '../world/Frustum.js';
import { uniformOf } from '../gl/Locations.js';
import { linkInFlight } from '../gl/LinkQueue.js';

/** `CPhysicsObj::update_object` @ 00515d10's constants (.rdata `MAX_QUANTUM` = 0.2, `MIN_QUANTUM` = 1/30; the 0.0002 and 2.0 are immediates in the function). */
export const PARTICLE_MAX_QUANTUM = 0.2;
export const PARTICLE_MIN_QUANTUM = 1 / 30;
export const PARTICLE_MIN_DELTA = 0.0002;
export const PARTICLE_MAX_DELTA = 2;

/** Instances the staging buffer holds (36 B each). Past it the emitter's particles are dropped and counted: nothing throws. */
export const DEFAULT_INSTANCE_CAPACITY = 16384;
/**
 * The world layer's staging buffer grows (doubling, in `ensureInstances`) up to this many instances (36 B each: 9.4 MB of staging, the same again on the GPU) before an
 * emitter's run is dropped. A dropped run is reported per emitter (`wasDropped`) so the owner of an adopted emitter can hand it back to the renderer that still draws it.
 */
export const MAX_INSTANCE_CAPACITY = 262144;
/** Floats per instance: position (camera-relative) xyz + scale, rotation xyzw, opacity. */
export const INSTANCE_FLOATS = 9;
const INSTANCE_BYTES = INSTANCE_FLOATS * 4;
const LOC_POS_SCALE = 4;
const LOC_QUAT = 5;
const LOC_ALPHA = 6;
const FLT_MAX = 3.4028234663852886e38;

/** What the host passes to `start` as the parent: a dynamic-object handle, a static part row, a live world matrix, or nothing (the emitter rides no parent). */
export type ParticleParent = number | { staticPart: number } | { matrix: ArrayLike<number> };

export interface ParticleStartOptions {
  /** The random stream (default Math.random). Tests pass a seeded one. */
  rng?: () => number;
  /**
   * The emitter's object is in an outdoor land cell: `RenderDeviceD3D::UpdateObjCell` then hands it the land cell's 2-D viewer distance beyond 50 m; false =
   * an env cell (the plain 3-D distance). Derived for a `{ staticPart }` parent (the part's `PART_CELL` flag); REQUIRED for a dynamic handle or a matrix, which
   * carry no cell (a wrong default would only show as a wrong degrade distance, with no error): `start` throws without it.
   */
  inLandCell?: boolean;
}

/** `start`'s options for a parent that carries no cell of its own: `inLandCell` must be said. */
export interface ParticleStartOptionsCell extends ParticleStartOptions {
  inLandCell: boolean;
}

/** The structural slice of `Acgl2` this module reads (no import of index.ts). */
export interface ParticleHost {
  readonly gl: WebGL2RenderingContext;
  readonly cache: GlStateCache;
  readonly executor: Executor;
  readonly arena: MeshArena | null;
  readonly textures: TextureArrays | null;
  readonly surfaces: SurfaceRecords | null;
  readonly parts: PartMatrices | null;
  readonly ubos: FrameUbos | null;
  readonly programs: ProgramSet | null;
  readonly lib: ModelLib | null;
  readonly world: World | null;
  /** Particle records on the card (particles/GpuStore.ts; README "Particle records on the card"): only when the particle programs were built to read them. */
  readonly particleStore?: GpuStore | null;
  standardPipelines(): readonly ExecPipeline[] | null;
  /** The soft glow variant of the particle program while the effect is bound (soft glow edges, shaders/softDepth.ts); null or absent otherwise. */
  softParticle?(): LinkedProgram | null;
  /**
   * The particle layer of the second viewport that holds the dynamic-object handle `parent`, or null when it is a world object (A4.8b). `Particles.start`
   * hands a viewport object's emitter to that layer: the world's `partWorldInto` never poses a viewport row, and the layer is laid out and drawn by the
   * viewport's own render, with its own camera.
   */
  scopeFor?(parent: number): Particles | null;
}

/**
 * The dynamic-object source a particle layer reads its parents from: `DynamicParts` for the world, a second viewport's band for that viewport (A4.8b).
 * `partWorldInto` is the part's f64 matrix in the layer's own space (Y up), false for an object that is not posed (the emitter then holds).
 */
export interface ParticleScope {
  isLive(h: number): boolean;
  rowsOf(h: number, out: { first: number; count: number }): boolean;
  partWorldInto(h: number, k: number, out: { [i: number]: number }): boolean;
}

/** A `ParticleHost` over `a` (an `Acgl2`, or anything shaped like one) whose model library is `lib`: for a host that builds `Particles` itself (tests, tools); `Acgl2` passes itself. Reads `a` live (getters), so a context restore is seen. */
export function particleHostOf(a: ParticleHost, lib: ModelLib | null): ParticleHost {
  return {
    get gl() { return a.gl; }, get cache() { return a.cache; }, get executor() { return a.executor; }, get arena() { return a.arena; },
    get textures() { return a.textures; }, get surfaces() { return a.surfaces; }, get parts() { return a.parts; }, get ubos() { return a.ubos; },
    get programs() { return a.programs; }, get lib() { return lib; }, get world() { return a.world; }, get particleStore() { return a.particleStore ?? null; },
    standardPipelines: () => a.standardPipelines(),
    scopeFor: a.scopeFor ? (h: number) => a.scopeFor!(h) : undefined,
  };
}

/** The slice of the host's `FrameInput` the layout reads. */
export interface ParticleFrameInput {
  cameraPos: ArrayLike<number>;
  degMul: number;
  /** The frame's view (world to camera, f64) and projection: with both, the world layer skips an emitter whose particles are all outside the frustum (three culls each emitter mesh the same way). */
  view?: ArrayLike<number>;
  proj?: ArrayLike<number>;
  degradeDistance?: number;
  /** `Render::particle_distance_2dsq` from the host's controller (see `FrameInput.particleDistance2dSq`); derived from `degMul` when omitted. */
  particleDistance2dSq?: number;
  /** The character's position [x, feet y, z] (`FrameInput.anchorChar`; absent before login and in Map View): the world layer measures its distance decisions from it, with a band, instead of from the camera. */
  anchorChar?: ArrayLike<number>;
  /** false: every emitter takes the attribute path this frame, whatever the host's particle store could do (the live switch). */
  particleRecords?: boolean;
}

export interface ParticleStats {
  /** Emitters alive, and the live particles across them. */
  emitters: number;
  particles: number;
  /**
   * Instances written for this frame's draw, draw records built, and emitters left out because they were degraded out. A record emitter adds every live particle to
   * `instances`, also the invisible and past-the-cut ones the card collapses (the attribute path counts only what it draws): not comparable between the two.
   */
  instances: number;
  records: number;
  degradedOut: number;
  /** Emitters whose parent is alive but unposed this frame (hold: nothing drawn, clock stopped). */
  waiting: number;
  /** Cumulative instances that did not fit the staging buffer, and emitters `start` refused (no drawable HW GfxObj). */
  dropped: number;
  refused: number;
  /** Emitters this frame's layout skipped because their particles' bounding sphere lies outside the view frustum (world layer only). */
  culled: number;
  /** Times the staging buffer (and its GPU twin) grew, cumulative. */
  grown: number;
  /** This frame, particle records on the card: emitters drawn from records, records scattered, slots their draws cover that hold no live particle, and record draws that directly follow one of the same mesh, pipeline, texture and pass (what merging them could save). */
  gpuEmitters: number;
  gpuBirths: number;
  gpuHoles: number;
  mergeableRuns: number;
}

interface Model {
  gfxId: number;
  rec: ObjectRec;
  chain: number;
  /** [the farthest a drawn mesh reaches from a particle's position at scale 1] (centre offset + radius, over the distinct meshes); -1 until the first layout. An array: `boundInto` takes it as it is. */
  reach: Float64Array;
  /** The distinct arena meshes of the chain's levels (INVALID levels left out), and per level the index into that list (-1 = draws nothing). */
  meshes: Int32Array;
  levelSlot: Int32Array;
  /** GfxObjDegradeInfo::get_max_degrade_distance. */
  maxDegradeDistance: number;
  users: number;
}

interface Slot {
  h: number;
  emitter: ParticleEmitter;
  model: Model;
  fades: boolean;
  inLandCell: boolean;
  /** The full id of the env cell the emitter's owner stands in (an adopted emitter's `setAdoptedDrawn` word), 0 = none: the world answers whether that cell draws with the landscape this frame (`World.cellDrawsWithLandscape`). */
  ownerCell: number;
  /** Distance rule P7 band state (used only while the frame carries a character anchor): inside the emitter's degrade distance (+ gap), the emitter's own distance is the shared one (past the particle distance + gap), the land cell's distance is the shared one (past the cell cut + gap). */
  inBand: boolean;
  sharedOn: boolean;
  cellFar: boolean;
  /** No banded measurement yet (or the last frame had no anchor): the next one takes the plain rule, so an emitter first seen inside a band behaves as today's rule says. */
  fresh: boolean;
  /** This frame's layout dropped a run of this emitter (no room in the staging buffer even after growing): the owner of an adopted emitter reads it and hands the emitter back. */
  dropped: boolean;
  /** Its block in the record store and its eligibility, both from the first frame that asks. */
  gpu: GpuEmitter | null;
  plan: GpuPlan | null;
  /** Per particle scratch (capacity max_particles): the distinct-mesh slot (-1 = not drawn), the sort key and the draw rotation. */
  slot: Int8Array;
  key: Float32Array;
  quat: Float32Array;
  order: Uint32Array;
  count: Int32Array;
  fill: Int32Array;
  base: Int32Array;
}

/** `mCap` when the plain rule reads the particle's own distance. */
const NO_CAP = 1e30;
const v3 = (): { x: number; y: number; z: number } => ({ x: 0, y: 0, z: 0 });
/**
 * Position and unit orientation of an affine column-major matrix, the arithmetic of `Matrix4.decompose` (the same as `world/Billboard.ts decomposeInto`) with the
 * column lengths taken by `Math.sqrt`: `Math.hypot` boxes its result on every call and this runs per emitter per update (packages/acgl2/README.md "Allocation rules": 72 B per call with computed arguments).
 */
function poseOf(m: ArrayLike<number>, pos: Float64Array, q: { x: number; y: number; z: number; w: number }): void {
  let sx = Math.sqrt(m[0] * m[0] + m[1] * m[1] + m[2] * m[2]);
  const sy = Math.sqrt(m[4] * m[4] + m[5] * m[5] + m[6] * m[6]);
  const sz = Math.sqrt(m[8] * m[8] + m[9] * m[9] + m[10] * m[10]);
  const det = m[0] * (m[5] * m[10] - m[9] * m[6]) - m[4] * (m[1] * m[10] - m[9] * m[2]) + m[8] * (m[1] * m[6] - m[5] * m[2]);
  if (det < 0) sx = -sx;
  pos[0] = m[12]; pos[1] = m[13]; pos[2] = m[14];
  const isx = 1 / sx, isy = 1 / sy, isz = 1 / sz;
  const m11 = m[0] * isx, m21 = m[1] * isx, m31 = m[2] * isx;
  const m12 = m[4] * isy, m22 = m[5] * isy, m32 = m[6] * isy;
  const m13 = m[8] * isz, m23 = m[9] * isz, m33 = m[10] * isz;
  const trace = m11 + m22 + m33;
  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    q.w = 0.25 / s; q.x = (m32 - m23) * s; q.y = (m13 - m31) * s; q.z = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    q.w = (m32 - m23) / s; q.x = 0.25 * s; q.y = (m12 + m21) / s; q.z = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    q.w = (m13 - m31) / s; q.x = (m12 + m21) / s; q.y = 0.25 * s; q.z = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    q.w = (m21 - m12) / s; q.x = (m13 + m31) / s; q.y = (m23 + m32) / s; q.z = 0.25 * s;
  }
}

export class Particles {
  readonly stats: ParticleStats = { emitters: 0, particles: 0, instances: 0, records: 0, degradedOut: 0, waiting: 0, dropped: 0, refused: 0, culled: 0, grown: 0, gpuEmitters: 0, gpuBirths: 0, gpuHoles: 0, mergeableRuns: 0 };
  private readonly slots: Slot[] = [];
  private readonly byHandle = new Map<number, Slot>();
  private readonly models = new Map<number, Model>();
  private readonly infos = new Map<number, ParticleEmitterInfo | null>();
  /** The emitter handle sequence, shared with the viewport layers so a handle names one emitter across all of them (`stop` / `destroy` find the layer by it). */
  private readonly seq: { next: number };
  /** The viewport layers (A4.8b): emitters of a second viewport's objects, simulated here by `update` and laid out and drawn by that viewport's render. */
  private readonly layers: Particles[] = [];
  /** Seconds the host has given `update` that no step has consumed yet (the remainder `update_object` carries). */
  private pending = 0;

  // The viewer of the last `beginFrame` (the camera): ShouldDrawParticles reads it one frame late for the update, the layout reads the current one.
  private readonly viewer = v3();
  /**
   * Where the distance decisions measure from (distance rule P7): the character (`FrameInput.anchorChar`) when the frame carries one, else the camera. Whether an emitter is drawn, which of the
   * emitter's, the land cell's or the particle's own distance the level reads, and the level itself are decided from here, so turning the camera on its boom changes none of them. The billboard
   * facing and the draw sort stay on the camera (`viewer`): they are how the picture is drawn, not what is drawn.
   */
  private readonly dview = v3();
  /** The frame names a character anchor and this is the world layer: the bands below apply. Off (no anchor, Map View, a viewport or sky layer) = today's plain rules. */
  private anchored = false;
  /** (`particle_distance` + FX_GAP_M) squared: the 2-D distance past which the emitter's distance replaces the particle's own, once the band has taken it. */
  private particleOut2dSq = 0;
  private viewerKnown = false;
  private degradeDistance = 50;
  /** `selectDegradeLevelIn`'s inputs: [distance, degrade distance, bias]. Written per frame / per particle; never a call argument (a computed double passed to a call V8 does not inline is boxed). */
  private readonly lvl = new Float64Array(3);
  private degMul = 0;
  private degMulKnown = false;
  /** The `degMul` `particleDistance2dSq` was last derived from (NaN: it holds a host value or nothing). */
  private pdFromMul = NaN;
  private particleDistance2dSq = 16;

  // Instances and draw records.
  private capacity: number;
  private inst: Float32Array;
  /** The instance buffer's size on the GPU, in instances (0 = none); `prepareDraw` re-allocates it when `capacity` grew. */
  private gpuCapacity = 0;
  /** The staging buffer may grow up to this (the world layer only; a viewport or sky layer keeps its fixed size). */
  private readonly maxCapacity: number;
  private readonly frustum = new Frustum();
  /** The culling sphere (x, y, z, radius), written per emitter and passed to the frustum as an array, never as computed arguments. */
  private readonly cullSphere = new Float64Array(4);
  private frustumKnown = false;
  private used = 0;
  private recCap = 256;
  private recPipe = new Int32Array(this.recCap);
  private recBucket = new Int32Array(this.recCap);
  private recSlot = new Int32Array(this.recCap);
  private recFirst = new Int32Array(this.recCap);
  private recCount = new Int32Array(this.recCap);
  private recInst = new Int32Array(this.recCap);
  private recN = new Int32Array(this.recCap);
  private recKey = new Float64Array(this.recCap);
  private recN_ = 0;
  private opaqueN = 0;
  private alphaN = 0;
  private opaqueIdx = new Uint32Array(this.recCap);
  private alphaIdx = new Uint32Array(this.recCap);
  /** The alpha records' sort keys in draw order (`alphaKeys[i]` belongs to alpha record `i`): the emitter's viewer distance, far to near. `Acgl2.drawAlpha` merges these into the world's alpha list by `World.alphaKey`. */
  alphaKeys = new Float64Array(this.recCap);
  /** `alphaLand[i]` = 1 when alpha record `i` belongs to a land-cell emitter (parallel to `alphaKeys`). */
  alphaLand = new Uint8Array(this.recCap);
  /** Per record: 1 when its emitter is in a land cell (the landscape's pass), 0 for an env cell (the cells' pass). */
  private recLand = new Uint8Array(this.recCap);
  /** Per record: 0 = instances of the staging buffer, else the record store's header index + 1 (`u_draw.x`). */
  private recHead = new Int32Array(this.recCap);

  // Particle records on the card: the store this frame's emitters are written to (null = the attribute path), the live particles drawn from it, what one header needs, and whether a flush is owed.
  private records: GpuStore | null = null;
  /** Made by `createSkyLayer` (a viewport layer is told by its `scope`): it never writes the store (its frame runs after the world's, and would reuse the header indices). */
  private isLayer = false;
  private recordLive = 0;
  private readonly header = new GpuHeaderInput();
  private recordsPending = false;

  // GL.
  private vao: WebGLVertexArrayObject | null = null;
  private ibuf: WebGLBuffer | null = null;
  private linkedV: WebGLBuffer | null = null;
  private linkedI: WebGLBuffer | null = null;
  private uploaded = false;
  private pipes: ExecPipeline[] | null = null;
  private pipesSrc: readonly ExecPipeline[] | null = null;
  /** The soft particle program the cached pipelines were built with (null = the plain one). */
  private pipesSoft: LinkedProgram | null = null;
  /** `u_partFog.x`: 0 the world's fog (the world layer), 1 a sky layer with fog off, 2 a sky layer under the Environs override (`Acgl2.beginFrame` sets it from `FrameInput.sky`). */
  partFogMode = 0;
  private fogLoc: WebGLUniformLocation | null = null;
  private fogLocFor: WebGLProgram | null = null;

  // Scratch.
  private readonly tmpAc: ParticleVec3 = { x: 0, y: 0, z: 0 };
  private readonly emitterPos = v3();
  private readonly headingSrc = v3();
  private readonly srcPos = v3();
  private readonly partPos = v3();
  private readonly baseQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly drawQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly mat = new Float64Array(16);
  private readonly decPos = new Float64Array(3);
  private readonly decScale = new Float64Array(3);
  private readonly decQ = { x: 0, y: 0, z: 0, w: 1 };
  private readonly zero: ParticleVec3 = { x: 0, y: 0, z: 0 };

  /**
   * `scope` makes a viewport layer (A4.8b; `createLayer` builds one): parents are read from `scope`, never from the world, and the emitters follow
   * `CreatureMode::Render @ 004529d0`: `degrades_disabled = 1` (level 0 of every GfxObj chain, `GfxObjDegradeInfo::get_degrade @ 0051e4b0`) and every emitter draws
   * (`CPhysicsObj::ShouldDrawParticles @ 0050fe60` is true for an examination object, which the paperdoll, the examine view and character creation objects are).
   */
  constructor(private readonly host: ParticleHost, private readonly portal: Pick<DatFileSource, 'getFileData'>, capacity = DEFAULT_INSTANCE_CAPACITY,
    private readonly scope: ParticleScope | null = null, seq?: { next: number },
    /** A sky layer (`createSkyLayer`): the draw is scaled about the viewer by this factor (GameSky's frustum onto ours); 1 = the world's layer. */
    private readonly viewScale = 1,
    /** The most the staging buffer may grow to; a layer with a `scope` or a `viewScale` never grows. */
    maxCapacity = MAX_INSTANCE_CAPACITY) {
    this.partFogMode = viewScale === 1 ? 0 : 1;
    this.capacity = capacity;
    this.maxCapacity = scope === null && viewScale === 1 ? Math.max(capacity, maxCapacity) : capacity;
    this.inst = new Float32Array(capacity * INSTANCE_FLOATS);
    this.seq = seq ?? { next: 1 };
  }

  /**
   * A particle layer for a second viewport's objects (A4.8b): `scope` reads their parent matrices, `ubos` is the viewport's own Frame block (the draw binds it
   * where the world's layer binds the world's) and `pipelines` its pipeline table (a no-cull viewport's included). The layer shares this manager's handle
   * sequence, models and simulation; `update(dt)` here advances it too. The viewport lays it out (`beginFrame` with its own camera) and draws it.
   */
  createLayer(scope: ParticleScope, ubos: () => FrameUbos | null, pipelines: () => readonly ExecPipeline[] | null, capacity: number): Particles {
    const base = this.host;
    const host: ParticleHost = {
      get gl() { return base.gl; }, get cache() { return base.cache; }, get executor() { return base.executor; }, get arena() { return base.arena; },
      get textures() { return base.textures; }, get surfaces() { return base.surfaces; }, get parts() { return base.parts; }, get ubos() { return ubos(); },
      get programs() { return base.programs; }, get lib() { return base.lib; }, get world() { return base.world; }, get particleStore() { return base.particleStore ?? null; },
      standardPipelines: pipelines,
    };
    const layer = new Particles(host, this.portal, capacity, scope, this.seq);
    this.layers.push(layer);
    return layer;
  }

  /**
   * The sky layer (weather carriers, A4.5b): the emitters of the sky's Setup objects (rain and snow script carriers). `GameSky::Draw @ 00506ff0` draws the sky cell with
   * depth test ALWAYS and no depth write, blended per surface (`SetSurface @ 0059c4d0`: additive SRCALPHA/ONE, the rest SRCALPHA/INVSRCALPHA, so an opaque batch
   * blends too), under `Render::zfar x 4`, which the sky objects map onto ours with `viewScale` (SKY_OBJ_SCALE): the draw is scaled about the viewer, the simulation, the
   * distances and the billboards stay in world units. The layer shares this manager's handle sequence, models and simulation and the world's frame block;
   * the host starts its emitters with `{ matrix }` parents (`inLandCell` false: the sky cells are env cells) and draws it from `drawSky`, not from `drawOpaque`.
   */
  createSkyLayer(viewScale: number, capacity: number): Particles {
    const base = this.host;
    let src: readonly ExecPipeline[] | null = null, table: ExecPipeline[] | null = null;
    const skyPipelines = (): readonly ExecPipeline[] | null => {
      const std = base.standardPipelines();
      if (!std) return null;
      if (table && src === std) return table;
      const gl = base.gl;
      const blend = { src: gl.SRC_ALPHA, dst: gl.ONE_MINUS_SRC_ALPHA };
      table = std.map((p) => ({ ...p, depthTest: false, depthWrite: false, blend: p.blend ?? blend }));
      src = std;
      return table;
    };
    const host: ParticleHost = {
      get gl() { return base.gl; }, get cache() { return base.cache; }, get executor() { return base.executor; }, get arena() { return base.arena; },
      get textures() { return base.textures; }, get surfaces() { return base.surfaces; }, get parts() { return base.parts; }, get ubos() { return base.ubos; },
      get programs() { return base.programs; }, get lib() { return base.lib; }, get world() { return base.world; }, get particleStore() { return base.particleStore ?? null; },
      standardPipelines: skyPipelines,
    };
    const layer = new Particles(host, this.portal, capacity, null, this.seq, viewScale);
    layer.isLayer = true;
    this.layers.push(layer);
    return layer;
  }

  /** Dispose a layer made by `createLayer` (its emitters and its GL objects go with it). */
  removeLayer(layer: Particles): void {
    const i = this.layers.indexOf(layer);
    if (i < 0) return; // not (or no longer) this manager's: already disposed with it (a second `attachDats` disposes every layer, and the viewport still names its old one)
    this.layers.splice(i, 1);
    layer.dispose();
  }

  /** Particles the viewport layers dropped for want of staging capacity (`VIEWPORT_PARTICLE_CAPACITY` instances each; `stats.dropped` of each layer is the per-layer figure). */
  get layerDropped(): number {
    let n = 0;
    for (let i = 0; i < this.layers.length; i++) n += this.layers[i].stats.dropped;
    return n;
  }

  /** The degrade multiplier of the last world `beginFrame` (0 before the first): a viewport layer reads the same `particle_distance` rule. */
  get frameDegMul(): number { return this.degMulKnown ? this.degMul : 0; }

  /** Viewport layers this manager holds (tests, diagnostics). */
  get layerCount(): number { return this.layers.length; }

  // ------------------------------------------------------------------------------------------------------------------ emitters

  /** The ParticleEmitterInfo (0x32xxxxxx) of `id`, or null; parsed once. */
  infoOf(id: number): ParticleEmitterInfo | null {
    let info = this.infos.get(id);
    if (info !== undefined) return info;
    const missed = structuralMisses();
    try {
      const d = readStruct(this.portal, id);
      info = d ? new ParticleEmitterInfo(new DatReader(d)) : null;
    } catch { info = null; }
    if (structuralMisses() === missed) this.infos.set(id, info); // an emitter still on its way (streaming) is not cached as absent
    return info;
  }

  private modelFor(info: ParticleEmitterInfo): Model | null {
    const lib = this.host.lib;
    if (!lib) return null;
    // ParticleEmitter::SetInfo @ 0051ce90: no HW GfxObj, no emitter (the software gfxobj_id is never drawn).
    const gfxId = info.hwGfxObjId >>> 0;
    if (gfxId === 0 || gfxId === 0xffffffff) return null;
    let m = this.models.get(gfxId);
    if (m) return m;
    const rec = lib.objectFor(gfxId, false);
    if (!rec || rec.parts.length === 0) return null;
    lib.retainObject(rec);
    const chain = rec.parts[0].chain;
    const c = lib.chains[chain];
    const distinct: number[] = [];
    const levelSlot = new Int32Array(c.levelMesh.length).fill(-1);
    for (let l = 0; l < c.levelMesh.length; l++) {
      const mesh = c.levelMesh[l];
      if (mesh < 0) continue;
      let k = distinct.indexOf(mesh);
      if (k < 0) { k = distinct.length; distinct.push(mesh); }
      levelSlot[l] = k;
    }
    // get_max_degrade_distance @ 0051e2d0: the second-to-last level's max_dist with 3 or more levels, else the first's; FLT_MAX is "never"; 100 m with no chain.
    const dg = c.degrades;
    let maxDist = 100;
    if (dg && dg.length > 0) {
      const d = dg.length > 2 ? dg[dg.length - 2].maxDist : dg[0].maxDist;
      maxDist = d >= FLT_MAX ? Infinity : d;
    }
    m = { gfxId, rec, chain, reach: Float64Array.of(-1), meshes: Int32Array.from(distinct), levelSlot, maxDegradeDistance: maxDist, users: 0 };
    this.models.set(gfxId, m);
    return m;
  }

  /**
   * Start an emitter (`CPhysicsObj::create_particle_emitter`): `emitterInfo` is the 0x32xxxxxx id or a parsed info, `parent` the object or part the emitter rides
   * (a dynamic-object handle with `partIndex` = the object's part row; `{ staticPart }` a World part row; `{ matrix }` a column-major world matrix the host
   * keeps current), `offset` the hook's offset in AC axes in the parent's frame. Returns the emitter handle, or 0 when the info or its HW GfxObj is missing (retail
   * creates no emitter then) or no drawable part exists. The initial burst (`InitEnd` @ 0051d400) happens here.
   */
  start(emitterInfo: number | ParticleEmitterInfo, parent: { staticPart: number } | null, partIndex?: number, offset?: ParticleVec3 | null, opts?: ParticleStartOptions): number;
  start(emitterInfo: number | ParticleEmitterInfo, parent: number | { matrix: ArrayLike<number> }, partIndex: number, offset: ParticleVec3 | null, opts: ParticleStartOptionsCell): number;
  start(emitterInfo: number | ParticleEmitterInfo, parent: ParticleParent | null, partIndex = -1, offset: ParticleVec3 | null = null, opts: ParticleStartOptions = {}): number {
    if (parent !== null && (typeof parent === 'number' || 'matrix' in parent) && opts.inLandCell === undefined) {
      throw new Error('acgl2 particles: start needs opts.inLandCell for a dynamic-object or matrix parent (it carries no cell)');
    }
    if (typeof parent === 'number' && this.scope === null) {
      // A viewport object's handle: its emitter belongs to that viewport's layer (the world never poses its rows).
      const layer = this.host.scopeFor?.(parent) ?? null;
      if (layer !== null) return layer.start(emitterInfo, parent, partIndex, offset, opts as ParticleStartOptionsCell);
    }
    const info = typeof emitterInfo === 'number' ? this.infoOf(emitterInfo) : emitterInfo;
    if (!info) { this.stats.refused++; return 0; }
    const model = this.modelFor(info);
    if (!model) { this.stats.refused++; return 0; }
    const reader = parent === null ? null : this.readerFor(parent, partIndex);
    if (parent !== null && !reader) { this.stats.refused++; return 0; }
    const emitter = new ParticleEmitter(info, opts.rng ?? Math.random, parent === null ? null : (offset ?? this.zero), reader);
    emitter.start();
    model.users++;
    const cap = Math.max(info.maxParticles, 1);
    const nm = model.meshes.length;
    const s: Slot = {
      h: this.seq.next++, emitter, model, fades: emitterFades(info), inLandCell: this.inLandCellOf(parent, opts.inLandCell), ownerCell: 0, inBand: false, sharedOn: false, cellFar: false, fresh: true, dropped: false,
      slot: new Int8Array(cap), key: new Float32Array(cap), quat: new Float32Array(cap * 4), order: new Uint32Array(cap),
      count: new Int32Array(nm), fill: new Int32Array(nm), base: new Int32Array(nm), gpu: null, plan: null,
    };
    this.slots.push(s);
    this.byHandle.set(s.h, s);
    return s.h;
  }

  /**
   * Adopt an emitter another renderer simulates (A4.4c: the three.js `ParticleSystem` of a world emitter): `sim` is its `ParticleEmitterSim`, stepped by its owner
   * (parent frame, clock, emission and `updateOutputs`, ShouldDrawParticles included), and acgl2 lays the live particles out and draws them, so the particles drawn
   * are the ones the owner's own draw would have drawn. Nothing here steps it: `update` skips an adopted emitter. Returns the handle, or 0 when the emitter cannot be
   * drawn here (no HW GfxObj, no model library): the owner then keeps drawing it. `setAdoptedDrawn` says each frame whether it is drawn at all (hidden, or degraded
   * out by the owner's own rules); `destroy(h)` releases it (the owner's simulation is not touched). An owner may leave `updateOutputs` out and mark `sim.outputsStale`: the
   * layout then works the outputs out itself, and only for an emitter whose bound (`sim.boundInto`) is in view.
   */
  adopt(info: ParticleEmitterInfo, sim: ParticleEmitterSim, inLandCell: boolean): number {
    if (this.scope !== null) return 0;
    const model = this.modelFor(info);
    if (!model) { this.stats.refused++; return 0; }
    const emitter = new ParticleEmitter(info, Math.random, null, null, sim);
    emitter.drawn = false; // until the owner says so, at its first `setAdoptedDrawn`
    model.users++;
    const cap = Math.max(info.maxParticles, 1);
    const nm = model.meshes.length;
    const s: Slot = {
      h: this.seq.next++, emitter, model, fades: emitterFades(info), inLandCell, ownerCell: 0, inBand: false, sharedOn: false, cellFar: false, fresh: true, dropped: false,
      slot: new Int8Array(cap), key: new Float32Array(cap), quat: new Float32Array(cap * 4), order: new Uint32Array(cap),
      count: new Int32Array(nm), fill: new Int32Array(nm), base: new Int32Array(nm), gpu: null, plan: null,
    };
    this.slots.push(s);
    this.byHandle.set(s.h, s);
    return s.h;
  }

  /**
   * True when this frame's layout dropped a run of adopted emitter `h` (the staging buffer was full even at its maximum), so part of it is not drawn. Read after `beginFrame`;
   * the owner then draws the emitter itself (`WorldParticleAdopter`). False for an unknown handle.
   */
  wasDropped(h: number): boolean {
    const s = this.byHandle.get(h);
    return s !== undefined && s.dropped;
  }

  /** Whether `n` more instances fit beside last frame's layout without passing the maximum: the owner asks before it adopts or retries an emitter, so a full buffer is not discovered by dropping one. */
  roomFor(n: number): boolean { return this.used + n <= this.maxCapacity; }

  /**
   * An adopted emitter's per-frame word from its owner: laid out and drawn this frame (`drawn`), whether its object is in an outdoor land cell, and `ownerCell` (full id, 0 = unknown) the env cell it
   * stands in: when the world draws that cell with the landscape (the indoor view's other buildings) the emitter draws in the landscape pass too. False for a handle that is not an adopted emitter.
   */
  setAdoptedDrawn(h: number, drawn: boolean, inLandCell: boolean, ownerCell = 0): boolean {
    const s = this.byHandle.get(h);
    if (!s || !s.emitter.external) return false;
    s.emitter.drawn = drawn;
    s.inLandCell = inLandCell;
    s.ownerCell = ownerCell;
    return true;
  }

  /** Whether the world draws env cell `cellId` (full id) with the landscape this frame (the indoor view's other buildings): its emitters belong to the landscape pass too. */
  private cellEarly(cellId: number): boolean { const w = this.host.world; return w !== null && w.cellDrawsWithLandscape(cellId); }

  /** `opts.inLandCell` when given; else derived from a static part (an env-cell part carries `PART_CELL`); true for no parent. */
  private inLandCellOf(parent: ParticleParent | null, given: boolean | undefined): boolean {
    if (this.scope) return false; // a viewport object is in the creature cell, an env cell: the plain 3-D distance
    if (given !== undefined) return given;
    if (parent !== null && typeof parent === 'object' && 'staticPart' in parent) {
      const w = this.host.world;
      return !(w && parent.staticPart >= 0 && parent.staticPart < w.partLimit && (w.flags[parent.staticPart] & PART_CELL) !== 0);
    }
    return true;
  }

  /** The StopParticle hook (`ParticleManager::StopParticleEmitter` @ 0051b7b0): no new particles, the live ones play out. */
  stop(h: number): boolean {
    const s = this.byHandle.get(h);
    if (!s) { for (let i = 0; i < this.layers.length; i++) if (this.layers[i].stop(h)) return true; return false; }
    s.emitter.stop();
    return true;
  }

  /** The DestroyParticle hook / the owner went away (`ParticleManager::DestroyParticleEmitter` @ 0051b770): the emitter and its particles vanish at once. */
  destroy(h: number): boolean {
    const s = this.byHandle.get(h);
    if (!s) { for (let i = 0; i < this.layers.length; i++) if (this.layers[i].destroy(h)) return true; return false; }
    this.remove(s);
    return true;
  }

  /** The emitter (tests, diagnostics). */
  emitterOf(h: number): ParticleEmitter | undefined {
    const s = this.byHandle.get(h);
    if (s) return s.emitter;
    for (let i = 0; i < this.layers.length; i++) { const e = this.layers[i].emitterOf(h); if (e) return e; }
    return undefined;
  }

  private remove(s: Slot): void {
    const slots = this.slots, i = slots.indexOf(s);
    if (i >= 0) {
      // Slot order is kept: records with equal sort keys draw in slot order, so moving the last slot into the gap would swap two such emitters whenever a third one left.
      for (let j = i + 1; j < slots.length; j++) slots[j - 1] = slots[j];
      slots.pop();
    }
    this.byHandle.delete(s.h);
    if (s.gpu !== null) this.host.particleStore?.release(s.gpu);
    if (--s.model.users === 0) {
      this.models.delete(s.model.gfxId);
      this.host.lib?.releaseObject(s.model.rec);
    }
  }

  /**
   * Remove every emitter of THIS manager (the world's teardown). The viewport layers are left alone on purpose: a viewport and its objects outlive a world reset (a
   * teleport, a landblock clear), so its emitters go with the viewport (`Viewport.dispose`) or with `dispose()`, not with this.
   */
  clear(): void {
    while (this.slots.length > 0) this.remove(this.slots[this.slots.length - 1]);
  }

  private readerFor(parent: ParticleParent, partIndex: number): ParentReader | null {
    const w = this.host.world, pm = this.host.parts;
    const M = new Float64Array(16);
    const pos = new Float64Array(3);
    const q = { x: 0, y: 0, z: 0, w: 1 };
    const out = (f: ParentFrame): ParentState => {
      poseOf(M, pos, q);
      f.pos[0] = pos[0]; f.pos[1] = pos[1]; f.pos[2] = pos[2];
      f.quat[0] = q.x; f.quat[1] = q.y; f.quat[2] = q.z; f.quat[3] = q.w;
      f.cell[0] = 0; f.cell[1] = 0; f.cell[2] = 0;
      return PARENT_POSED;
    };
    if (typeof parent === 'number') {
      const dyn = this.scope ?? w?.dyn;
      if (!dyn || !dyn.isLive(parent)) return null;
      const k = partIndex < 0 ? 0 : partIndex;
      const rows = { first: 0, count: 0 };
      if (!dyn.rowsOf(parent, rows) || k >= rows.count) return null; // a part the object does not have would wait forever
      // Gone only when the handle dies (a reused slot has a new handle, so the old one stays dead). An object not posed yet, hidden, or whose last pose was rejected
      // has no frame right now and WAITS: A3.3 fires hooks at creation, before the first pose.
      return (f) => !dyn.isLive(parent) ? PARENT_GONE : dyn.partWorldInto(parent, k, M) ? out(f) : PARENT_WAIT;
    }
    if ('staticPart' in parent) {
      if (this.scope) return null; // a viewport has no world parts
      const i = parent.staticPart;
      // Rows below `dynCap` are the dynamic band (DynamicParts frees them without bumping `partGen`): a band row is reached through its handle, never as a static part.
      if (!w || !pm || !(i >= w.dynCap && i < w.partLimit)) return null;
      const wp = new Float64Array(3);
      const gen = w.partGen[i];
      if (w.alive[i] === 0) return null;
      // A freed row is reused by the next `addPart` (`freeParts.pop()`), so `alive` alone cannot tell this part from its replacement: the generation can.
      return (f) => {
        if (i >= w.partLimit || w.alive[i] === 0 || w.partGen[i] !== gen) return PARENT_GONE;
        const sh = pm.tex.shadow;
        const o = pm.tex.itemOffset(i);
        M[0] = sh[o]; M[1] = sh[o + 4]; M[2] = sh[o + 8]; M[3] = 0;
        M[4] = sh[o + 1]; M[5] = sh[o + 5]; M[6] = sh[o + 9]; M[7] = 0;
        M[8] = sh[o + 2]; M[9] = sh[o + 6]; M[10] = sh[o + 10]; M[11] = 0;
        w.partWorldPos(i, wp);
        M[12] = wp[0]; M[13] = wp[1]; M[14] = wp[2]; M[15] = 1;
        return out(f);
      };
    }
    const src = parent.matrix;
    return (f) => { for (let c = 0; c < 16; c++) M[c] = src[c]; return out(f); };
  }

  // ------------------------------------------------------------------------------------------------------------------ update

  /**
   * One frame's update for every emitter, the way `CPhysicsObj::update_object` @ 00515d10 hands its elapsed time to `ParticleManager::UpdateParticles`:
   * a total under 0.0002 s is dropped (update_time catches up to cur_time), one over 2 s is dropped, a long one is run in 0.2 s chunks and a remainder of 1/30 s or less carries on. Call it
   * after the parents were posed and before `beginFrame`. Finished emitters (stopped, every particle dead) are removed.
   */
  update(dt: number): void {
    this.updateSelf(dt);
    for (let i = 0; i < this.layers.length; i++) this.layers[i].update(dt);
  }

  private updateSelf(dt: number): void {
    if (!(dt > 0)) return;
    // The ordinary frame (nothing carried, 0.0002 s .. 0.2 s): the rule below with d = dt. Taken first so the steady state passes the caller's own number on: a
    // sum computed here and handed to `step` would be boxed on every frame (tests/verify-acgl2-particles-alloc.ts).
    if (this.pending === 0 && dt >= PARTICLE_MIN_DELTA && dt <= PARTICLE_MAX_QUANTUM) { this.step(dt); return; }
    let d = this.pending + dt;
    if (d < PARTICLE_MIN_DELTA) { this.pending = 0; return; } // update_object @ 00515d10 sets update_time = cur_time here: the delta is dropped, not carried
    if (d > PARTICLE_MAX_DELTA) { this.pending = 0; return; }
    if (d > PARTICLE_MAX_QUANTUM) {
      do { this.step(PARTICLE_MAX_QUANTUM); d -= PARTICLE_MAX_QUANTUM; } while (d > PARTICLE_MAX_QUANTUM);
      if (d <= PARTICLE_MIN_QUANTUM) { this.pending = d; return; }
    }
    this.step(d);
    this.pending = 0;
  }

  /** One `UpdateObjectInternal` tick of `dt` seconds for every emitter. */
  step(dt: number): void {
    const list = this.slots;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      const e = s.emitter;
      if (e.external) continue; // adopted (A4.4c): the owning renderer steps its simulation and says whether it draws
      e.prepare(dt);
      if (e.waiting) { e.drawn = false; continue; } // the parent is alive but unposed: hold (no clock, no draw)
      e.finish(dt, this.shouldDraw(s));
      if (e.isDone) this.remove(s);
    }
  }

  /** Result of `landCell`: CLandCell::GetViewerDistance for the cell holding `pos`. A field, not a return value: a double returned across a call that is not inlined is boxed (alloc test). */
  private cellDist = 0;

  /** `landCellViewerDistanceInto` of `@ac/world-geom` with the distance left in `cellDist`; the cell centre (at the viewer's height) goes to `outCenter`. */
  private landCell(pos: { x: number; y: number; z: number }, viewer: { x: number; y: number; z: number }, outCenter: { x: number; y: number; z: number }): void {
    // `landCellCenterInto`'s arithmetic, inline: that call takes two computed doubles, and a call V8 does not inline boxes each one (16 B apiece, per emitter per frame; README "Allocation rules")
    outCenter.x = (Math.floor(pos.x / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE;
    outCenter.z = (Math.floor(pos.z / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE;
    outCenter.y = viewer.y;
    const dx = outCenter.x - viewer.x, dz = outCenter.z - viewer.z;
    this.cellDist = Math.sqrt(dx * dx + dz * dz);
  }

  /** Results of `measure` (fields, not a return value: a double returned across a call that is not inlined is boxed): the emitter's draw distance, which shared distance the particles read (0 = their own, 1 = the emitter's, 2 = the land cell's) and that distance. */
  private mCy = 0;
  /** The plain rule's shared distance when it would use one (the land cell's, or the emitter's past the particle distance), else NO_CAP: with a character anchor no particle's level distance exceeds it. */
  private mCap = NO_CAP;
  private mShared = 0;
  private mSharedDist = 0;

  /**
   * UpdateViewerDistance's distances for the emitter at `emitter`, from the decision origin (`dview`): `mCy` (CPhysicsObj::ShouldDrawParticles' CYpt: the emitter object's 3-D distance, or its land cell's
   * 2-D one beyond MAX_CELL_2D_DEGRADE_DISTANCE), `mShared` / `mSharedDist`, and in `headingSrc` the point the shared levels face. With a character anchor the two switches (land cell, particle
   * distance) are banded: they leave the near state only FX_GAP_M further than the plain rule and come back exactly at it.
   */
  private measure(s: Slot, emitter: { x: number; y: number; z: number }): void {
    const dv = this.dview;
    const heading = this.headingSrc;
    const ex = emitter.x - dv.x, ey = emitter.y - dv.y, dz = emitter.z - dv.z; // len3 written out: a call with three computed doubles boxes them unless V8 inlines it (README "Allocation rules"); not `Math.hypot` either, which V8 does not inline and whose boxed result allocates per call (packages/acgl2/README.md "Allocation rules": 72 B per call with computed arguments)
    const emitterDist = Math.sqrt(ex * ex + ey * ey + dz * dz);
    let cellDist = 0;
    if (s.inLandCell) { this.landCell(emitter, dv, heading); cellDist = this.cellDist; }
    let cellFar = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE;
    if (this.anchored && s.inLandCell) {
      cellFar = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE + FX_GAP_M ? true : cellDist <= MAX_CELL_2D_DEGRADE_DISTANCE ? false : s.fresh ? true : s.cellFar;
      s.cellFar = cellFar;
    }
    // What the plain rule measures: the band may only keep an emitter IN and a particle FINER than that, so the draw distance and every level distance are capped by it (`mCy`, `mCap`).
    const plainCell = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE;
    const d2 = ex * ex + dz * dz;
    const plainFar = d2 >= this.particleDistance2dSq;
    this.mCap = plainCell ? cellDist : plainFar ? emitterDist : NO_CAP;
    const plainCy = plainCell ? cellDist : emitterDist;
    if (cellFar) { this.mShared = 2; this.mSharedDist = cellDist; this.mCy = cellDist; return; } // cellFar implies the plain rule is cell-far too (cellDist > MAX), so its measure is cellDist as well
    this.mCy = this.anchored && plainCy < emitterDist ? plainCy : emitterDist;
    let far = plainFar;
    if (this.anchored) {
      far = d2 >= this.particleOut2dSq ? true : d2 < this.particleDistance2dSq ? false : s.fresh ? true : s.sharedOn;
      s.sharedOn = far;
    }
    if (far) { this.mShared = 1; this.mSharedDist = emitterDist; heading.x = emitter.x; heading.y = emitter.y; heading.z = emitter.z; } else { this.mShared = 0; this.mSharedDist = 0; }
  }

  private readonly sortScratch = v3();
  private mSort = 0;
  /** The emitter's CYpt from the CAMERA (`mSort`): the draw order of the alpha list is how the picture is built, not what is drawn, so with a character anchor it stays on the camera. */
  private cameraCy(s: Slot, emitter: { x: number; y: number; z: number }): void {
    const v = this.viewer;
    const ex = emitter.x - v.x, ey = emitter.y - v.y, ez = emitter.z - v.z;
    let cy = Math.sqrt(ex * ex + ey * ey + ez * ez);
    if (s.inLandCell) { this.landCell(emitter, v, this.sortScratch); if (this.cellDist > MAX_CELL_2D_DEGRADE_DISTANCE) cy = this.cellDist; }
    this.mSort = cy;
  }

  /** The distance half of ShouldDrawParticles for the emitter `measure` just measured: within its degrade distance. With a character anchor it goes out only FX_GAP_M past it. */
  private inRange(s: Slot): boolean {
    const max = s.model.maxDegradeDistance, cy = this.mCy;
    if (!this.anchored) { s.fresh = true; return cy <= max; }
    const keep = cy <= max ? true : cy > max + FX_GAP_M ? false : s.fresh ? false : s.inBand;
    s.inBand = keep;
    s.fresh = false;
    return keep;
  }

  /** CPhysicsObj::ShouldDrawParticles @ 0050fe60, its distance half (the in-view half is not modelled: README "Particles"): the emitter object within the emitter's degrade distance. */
  private shouldDraw(s: Slot): boolean {
    if (this.scope !== null || !this.viewerKnown) return true; // a viewport layer: an examination object, always drawn (see the constructor)
    this.measure(s, this.emitterPositionOf(s, this.emitterPos));
    return this.inRange(s);
  }

  /** The particle object's position in render axes: the emitter origin (parent frame o hook offset), or the origin of a bare emitter. */
  private emitterPositionOf(s: Slot, out: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
    const sim = s.emitter.sim;
    if (!sim.hasParent) { out.x = 0; out.y = 0; out.z = 0; return out; }
    const o = sim.emitterOriginInto(this.tmpAc);
    out.x = o.x; out.y = o.z; out.z = o.y; // AC (z up) -> render (y up)
    return out;
  }

  // ------------------------------------------------------------------------------------------------------------------ layout

  private growRecords(): void {
    const n = this.recCap * 2;
    const g32 = (a: Int32Array<ArrayBuffer>): Int32Array<ArrayBuffer> => { const b = new Int32Array(n); b.set(a); return b; };
    this.recPipe = g32(this.recPipe); this.recBucket = g32(this.recBucket); this.recSlot = g32(this.recSlot); this.recFirst = g32(this.recFirst);
    this.recCount = g32(this.recCount); this.recInst = g32(this.recInst); this.recN = g32(this.recN);
    const k = new Float64Array(n); k.set(this.recKey); this.recKey = k;
    this.alphaKeys = new Float64Array(n);
    this.alphaLand = new Uint8Array(n);
    const lnd = new Uint8Array(n); lnd.set(this.recLand); this.recLand = lnd;
    this.recHead = g32(this.recHead);
    const oi = new Uint32Array(n); oi.set(this.opaqueIdx); this.opaqueIdx = oi; // the indices written so far belong to this frame's records
    const ai = new Uint32Array(n); ai.set(this.alphaIdx); this.alphaIdx = ai;
    this.recCap = n;
  }

  /**
   * Lay the live particles out as this frame's instances and draw records, for the camera of `f`: per particle the degrade level (distance rules of
   * `UpdateViewerDistance` @ 0050e030: per particle within `particle_distance`, the emitter's or its land cell's beyond), the level's re-orientation, the
   * INVALID cut; per (emitter, level mesh) one instance run. Call it from `beginFrame` after the camera is known.
   */
  beginFrame(f: ParticleFrameInput): void {
    const cam = f.cameraPos;
    this.viewer.x = cam[0]; this.viewer.y = cam[1]; this.viewer.z = cam[2];
    const ac = f.anchorChar;
    this.anchored = ac !== undefined && this.scope === null && this.viewScale === 1; // the world layer only: a viewport object or the sky has its own frame
    const dv = this.dview;
    if (ac !== undefined && this.anchored) { dv.x = ac[0]; dv.y = ac[1]; dv.z = ac[2]; } else { dv.x = cam[0]; dv.y = cam[1]; dv.z = cam[2]; }
    this.viewerKnown = true;
    this.degradeDistance = f.degradeDistance ?? 50;
    this.lvl[1] = this.degradeDistance; this.lvl[2] = f.degMul; // the level pick's bias is the frame's degMul (the slider), as World's pickLevel; only the particle DISTANCE comes from the controller
    if (f.degMul !== this.degMul || !this.degMulKnown) { this.degMul = f.degMul; this.degMulKnown = true; }
    const hostPd = f.particleDistance2dSq;
    if (hostPd !== undefined) { this.particleDistance2dSq = hostPd; this.pdFromMul = NaN; } // the host's controller value (A5.4), never the bias slider
    else if (this.pdFromMul !== this.degMul) {
      const pd = degradeLevelDerived(this.degMul).particleSortDistance;
      this.particleDistance2dSq = pd * pd;
      this.pdFromMul = this.degMul;
    }
    const pdo = Math.sqrt(this.particleDistance2dSq) + FX_GAP_M;
    this.particleOut2dSq = pdo * pdo;
    this.used = 0; this.recN_ = 0; this.opaqueN = 0; this.alphaN = 0; this.uploaded = false;
    // The world layer's own camera is the frame's; a viewport or sky layer lays out for another camera and never culls.
    this.frustumKnown = f.view !== undefined && f.proj !== undefined && this.scope === null && this.viewScale === 1;
    if (this.frustumKnown) this.frustum.setFromViewProj(f.view!, f.proj!);
    const st = this.stats;
    st.culled = 0;
    st.emitters = this.slots.length; st.particles = 0; st.instances = 0; st.degradedOut = 0; st.waiting = 0;
    st.gpuEmitters = 0; st.gpuBirths = 0; st.gpuHoles = 0; st.mergeableRuns = 0;
    // records on the card: the world layer only (a viewport or the sky keeps the attribute path)
    const store = this.ownsStore ? this.host.particleStore ?? null : null;
    if (store !== null && store.usable) store.beginFrame();
    this.records = store !== null && store.usable && f.particleRecords !== false ? store : null;
    this.recordLive = 0; this.recordsPending = false;
    const lib = this.host.lib;
    if (!lib) return;
    for (let i = 0; i < this.slots.length; i++) {
      const s = this.slots[i];
      st.particles += s.emitter.sim.particles.length;
      s.dropped = false;
      if (!s.emitter.drawn) { if (s.emitter.waiting) st.waiting++; else st.degradedOut++; s.fresh = true; continue; } // not laid out: its band memory goes stale, so its next sighting takes the plain rule
      this.layoutEmitter(s, lib);
    }
    st.instances = this.used + this.recordLive;
    st.records = this.recN_;
    this.sortRecords();
  }

  private layoutEmitter(s: Slot, lib: ModelLib): void {
    const sim = s.emitter.sim;
    const n = sim.particles.length;
    if (n === 0) { s.fresh = true; return; }
    const model = s.model;
    const chain = lib.chains[model.chain];
    const dg = chain.degrades && chain.degrades.length > 0 ? chain.degrades : null;
    const viewer = this.viewer;
    const dv = this.dview, anc = this.anchored;
    const emitter = this.emitterPositionOf(s, this.emitterPos);
    // UpdateViewerDistance's shared distance: beyond the particle distance (2-D) every particle takes the emitter's (or its land cell's) distance and heading.
    this.measure(s, emitter);
    const shared = this.mShared; // 0 per particle, 1 the emitter's, 2 the land cell's
    const sharedDist = this.mSharedDist;
    const cap = this.mCap;
    const heading = this.headingSrc;
    if (this.scope === null && !this.inRange(s)) return; // ShouldDrawParticles (always true in a viewport layer)
    if (anc) this.cameraCy(s, emitter); else this.mSort = this.mCy;
    if (this.records !== null && this.layoutRecords(s, lib, this.records)) return;
    if (sim.outputsStale) { // the owner left the outputs to this layout: an emitter whose bound misses the view costs neither them nor the walk below
      if (this.frustumKnown) {
        if (model.reach[0] < 0) model.reach[0] = this.reachOf(model, lib);
        sim.boundInto(this.cullSphere, model.reach);
        if (!sphereVisibleIn(this.frustum, this.cullSphere)) { this.stats.culled++; return; }
      }
      sim.updateOutputs();
    }
    const nm = model.meshes.length;
    s.count.fill(0);
    const hasSort = chain.sortX !== 0 || chain.sortY !== 0 || chain.sortZ !== 0;
    const base = this.baseQ, dq = this.drawQ, src = this.srcPos;
    const parts = sim.particles;
    const pos = sim.positions, scl = sim.scales, alp = sim.alphas, quats = sim.quats;
    const cull = this.frustumKnown;
    let loX = Infinity, loY = Infinity, loZ = Infinity, hiX = -Infinity, hiY = -Infinity, hiZ = -Infinity, maxScale = 0;
    for (let i = 0; i < n; i++) {
      s.slot[i] = -1;
      if (alp[i] <= 0) continue; // SetTranslucency(1): the part's no-draw bit
      const sc = scl[i];
      base.x = quats[i * 4]; base.y = quats[i * 4 + 1]; base.z = quats[i * 4 + 2]; base.w = quats[i * 4 + 3];
      const px = pos[i * 3], py = pos[i * 3 + 1], pz = pos[i * 3 + 2];
      let level = 0;
      let drawQ = base;
      if (dg) {
        let sx = heading.x, sy = heading.y, sz = heading.z;
        let dist = sharedDist;
        if (shared === 0) {
          sx = px; sy = py; sz = pz;
          if (hasSort) { // the part's sort centre: the level-0 GfxObj's, scaled, turned by the part frame
            const vx = chain.sortX * sc, vy = chain.sortY * sc, vz = chain.sortZ * sc;
            const qx = base.x, qy = base.y, qz = base.z, qw = base.w;
            const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
            sx += vx + qw * tx + qy * tz - qz * ty; sy += vy + qw * ty + qz * tx - qx * tz; sz += vz + qw * tz + qx * ty - qy * tx;
          }
          const lx = sx - dv.x, ly = sy - dv.y, lz = sz - dv.z;
          dist = Math.sqrt(lx * lx + ly * ly + lz * lz);
        }
        // degrades_disabled (CreatureMode::Render): `get_degrade @ 0051e4b0` returns level 0 and level 0's own mode
        if (this.scope !== null) level = 0;
        else {
          if (anc && dist > cap) dist = cap;
          this.lvl[0] = sc > 0 ? dist / sc : dist; level = selectDegradeLevelIn(dg, this.lvl);
          if (anc) { // distance rule P7: a particle keeps its finer level until it is FX_GAP_M past the plain boundary; coming back to a finer one is exactly the plain rule
            const ps = parts[i], prev = ps.degradeLevel;
            if (prev >= 0 && level > prev) {
              const dd = dist > FX_GAP_M ? dist - FX_GAP_M : 0;
              this.lvl[0] = sc > 0 ? dd / sc : dd;
              const coarse = selectDegradeLevelIn(dg, this.lvl);
              level = coarse > prev ? coarse : prev;
            }
            ps.degradeLevel = level;
          }
        }
        const mode = dg[level].degradeMode;
        if (isBillboardMode(mode)) { src.x = sx; src.y = sy; src.z = sz; billboardRotationInto(mode, base, src, viewer, dq); drawQ = dq; }
      }
      const k = model.levelSlot[level];
      if (k < 0) continue; // INVALID_DID at this distance: nothing drawn
      s.slot[i] = k;
      s.count[k]++;
      if (cull) {
        if (px < loX) loX = px; if (px > hiX) hiX = px;
        if (py < loY) loY = py; if (py > hiY) hiY = py;
        if (pz < loZ) loZ = pz; if (pz > hiZ) hiZ = pz;
        if (sc > maxScale) maxScale = sc;
      }
      const kx = px - viewer.x, ky = py - viewer.y, kz = pz - viewer.z;
      s.key[i] = Math.sqrt(kx * kx + ky * ky + kz * kz);
      const o = i * 4;
      s.quat[o] = drawQ.x; s.quat[o + 1] = drawQ.y; s.quat[o + 2] = drawQ.z; s.quat[o + 3] = drawQ.w;
    }
    // Nothing of this emitter is in view: no instance runs, no records (three culls an emitter's meshes the same way). The sphere is the particles' box, padded by the farthest a mesh reaches at the largest scale.
    if (cull && hiX >= loX) {
      if (model.reach[0] < 0) model.reach[0] = this.reachOf(model, lib);
      const rx = (hiX - loX) * 0.5, ry = (hiY - loY) * 0.5, rz = (hiZ - loZ) * 0.5;
      const cs = this.cullSphere;
      cs[0] = (loX + hiX) * 0.5; cs[1] = (loY + hiY) * 0.5; cs[2] = (loZ + hiZ) * 0.5;
      cs[3] = Math.sqrt(rx * rx + ry * ry + rz * rz) + maxScale * model.reach[0];
      if (!sphereVisibleIn(this.frustum, cs)) {
        this.stats.culled++;
        for (let k = 0; k < nm; k++) { s.count[k] = 0; s.fill[k] = 0; s.base[k] = -1; }
        return;
      }
    }
    // One instance run per distinct mesh.
    const cam = viewer, vs = this.viewScale;
    const usedAtStart = this.used;
    let total = 0, fits = true;
    for (let k = 0; k < nm; k++) {
      const c = s.count[k];
      s.fill[k] = 0;
      if (c === 0) { s.base[k] = -1; continue; }
      total += c;
      if (fits && this.used + c > this.capacity && !this.ensureInstances(this.used + c)) fits = false;
      if (fits) { s.base[k] = this.used; this.used += c; }
    }
    if (!fits) {
      // All or nothing: a half-drawn emitter is worse than the owner's own draw, so none of its runs stay (`wasDropped` tells the owner to draw it).
      this.used = usedAtStart;
      this.stats.dropped += total;
      s.dropped = true;
      for (let k = 0; k < nm; k++) { s.base[k] = -1; s.count[k] = 0; }
      return;
    }
    const inst = this.inst; // after the runs are placed: `ensureInstances` may have replaced the staging array
    for (let k = 0; k < nm; k++) {
      const c = s.count[k];
      if (c === 0) continue;
      const mesh = lib.meshes[model.meshes[k]];
      let sorted = false;
      for (let r = mesh.batchStart; r < mesh.batchEnd && !sorted; r++) {
        const p = particlePipeline(lib.batches.pipeline[r], s.fades);
        if (!isOpaquePass(p) && !commutes(p)) sorted = true;
      }
      // The particles of this mesh, far first when their blend is order dependent (retail inserts a cell's parts into the alpha list by viewer distance, CYpt descending: README difference 6).
      let m = 0;
      for (let i = 0; i < n; i++) if (s.slot[i] === k) s.order[m++] = i;
      if (sorted) this.sortByKey(s.order, m, s.key);
      let o = s.base[k] * INSTANCE_FLOATS;
      for (let j = 0; j < m; j++) {
        const i = s.order[j];
        inst[o] = (pos[i * 3] - cam.x) * vs; inst[o + 1] = (pos[i * 3 + 1] - cam.y) * vs; inst[o + 2] = (pos[i * 3 + 2] - cam.z) * vs; inst[o + 3] = scl[i] * vs;
        inst[o + 4] = s.quat[i * 4]; inst[o + 5] = s.quat[i * 4 + 1]; inst[o + 6] = s.quat[i * 4 + 2]; inst[o + 7] = s.quat[i * 4 + 3];
        inst[o + 8] = alp[i];
        o += INSTANCE_FLOATS;
      }
      for (let r = mesh.batchStart; r < mesh.batchEnd; r++) if (lib.batches.count[r] !== 0) this.addRecord(s, lib, r, s.base[k], c, 0);
    }
  }

  /** A draw record of batch `r` for the emitter being laid out: `n` instances from `first` of the staging buffer (`head` 0), or of the record store under header `head - 1`. Its sort key is `mSort`. */
  private addRecord(s: Slot, lib: ModelLib, r: number, first: number, n: number, head: number): void {
    if (this.recN_ === this.recCap) this.growRecords();
    const q = this.recN_++;
    const p = particlePipeline(lib.batches.pipeline[r], s.fades);
    this.recPipe[q] = p; this.recBucket[q] = lib.batches.bucket[r]; this.recSlot[q] = lib.batches.slot[r];
    this.recFirst[q] = lib.batches.first[r]; this.recCount[q] = lib.batches.count[r];
    // recKey = the emitter's CYpt, the quantity the world's alphaKey holds (a land emitter beyond 50 m: its land cell's 2-D distance)
    this.recInst[q] = first; this.recN[q] = n; this.recHead[q] = head; this.recKey[q] = this.mSort; this.recLand[q] = s.inLandCell || (s.ownerCell !== 0 && this.cellEarly(s.ownerCell)) ? 1 : 0;
    if (isOpaquePass(p)) this.opaqueIdx[this.opaqueN++] = q; else this.alphaIdx[this.alphaN++] = q;
  }

  /**
   * This emitter from the record store (particles/GpuStore.ts), after `layoutEmitter`'s range check and sort key: a header, its new records, and one draw record a
   * surface batch with `liveSlots` instances. No outputs are worked out and no particle is walked, so it culls by the simulation's bound, whether or not the owner
   * marked the outputs stale. False: this emitter takes the attribute path this frame (not eligible, or no room).
   */
  private layoutRecords(s: Slot, lib: ModelLib, store: GpuStore): boolean {
    const sim = s.emitter.sim;
    let plan = s.plan;
    if (plan === null) plan = s.plan = eligibility(sim.info, lib.chains[s.model.chain], lib);
    if (plan.reason !== GPU_OK) return false;
    if (this.frustumKnown) {
      if (s.model.reach[0] < 0) s.model.reach[0] = this.reachOf(s.model, lib);
      sim.boundInto(this.cullSphere, s.model.reach);
      if (!sphereVisibleIn(this.frustum, this.cullSphere)) { this.stats.culled++; return true; }
    }
    const slots = sim.liveSlots;
    if (slots > this.capacity && !this.ensureInstances(slots)) return false; // the instance attribute arrays stay enabled for a record draw: the buffer must cover it
    const v = this.header, cam = this.viewer, dv = this.dview, heading = this.headingSrc;
    v.camX = cam.x; v.camY = cam.y; v.camZ = cam.z;
    v.decideX = dv.x; v.decideY = dv.y; v.decideZ = dv.z;
    v.shared = this.mShared; v.sharedDist = this.mSharedDist; v.cap = this.mCap;
    v.headingX = heading.x; v.headingY = heading.y; v.headingZ = heading.z;
    v.degradeDistance = this.degradeDistance; v.degMul = this.degMul; v.anchored = this.anchored;
    if (s.gpu === null) s.gpu = new GpuEmitter();
    const head = store.write(s.gpu, sim, s.h, plan, v);
    if (head < 0) return false;
    this.recordsPending = true;
    const mesh = lib.meshes[plan.mesh];
    for (let r = mesh.batchStart; r < mesh.batchEnd; r++) if (lib.batches.count[r] !== 0) this.addRecord(s, lib, r, 0, slots, head + 1);
    const live = sim.particles.length;
    this.recordLive += live;
    this.stats.gpuEmitters++;
    this.stats.gpuHoles += slots - live;
    return true;
  }

  /** Records or headers wait for `flushRecords` (the owner times only such a call). */
  get flushDue(): boolean { return this.recordsPending; }

  /**
   * The frame's new records and headers onto the card, once, before the frame's target is bound (`Acgl2` calls this where it binds one). A no-op when nothing was
   * written. The store restores what the state cache knows; a viewport it does not know is left forgotten, so the caller binds its viewport after this.
   */
  flushRecords(): void {
    if (!this.recordsPending) return;
    this.recordsPending = false;
    const store = this.host.particleStore!;
    const before = store.stats.births;
    store.flush();
    this.stats.gpuBirths = store.stats.births - before;
  }

  /** Grow the staging buffer to hold `need` instances (doubling, up to `maxCapacity`), keeping what this frame has laid out. False when `need` is past the maximum. Allocates: a growth step, not a steady-state cost. */
  private ensureInstances(need: number): boolean {
    if (need > this.maxCapacity) return false;
    let cap = this.capacity;
    while (cap < need) cap *= 2;
    if (cap > this.maxCapacity) cap = this.maxCapacity;
    const next = new Float32Array(cap * INSTANCE_FLOATS);
    next.set(this.inst.subarray(0, this.used * INSTANCE_FLOATS));
    this.inst = next;
    this.capacity = cap;
    this.stats.grown++;
    return true;
  }

  /** The farthest any of `model`'s meshes reaches from a particle's position at scale 1: the mesh's bounding-sphere centre offset plus its radius, the largest over the distinct meshes. */
  private reachOf(model: Model, lib: ModelLib): number {
    let r = 0;
    for (let k = 0; k < model.meshes.length; k++) {
      const m = lib.meshes[model.meshes[k]];
      const v = Math.sqrt(m.cx * m.cx + m.cy * m.cy + m.cz * m.cz) + m.radius;
      if (v > r) r = v;
    }
    return r;
  }

  /** `order[0 .. n)` (particle indices) sorted by `key` descending (far first), stable, in place: a shell sort over a typed array, no allocation. */
  private sortByKey(order: Uint32Array, n: number, key: Float32Array): void {
    for (let gap = n >> 1; gap > 0; gap >>= 1) {
      for (let i = gap; i < n; i++) {
        const v = order[i], kv = key[v];
        let j = i;
        while (j >= gap && key[order[j - gap]] < kv) { order[j] = order[j - gap]; j -= gap; }
        order[j] = v;
      }
    }
  }

  /** The alpha records far to near by emitter distance; ties keep their creation order (an insertion sort is stable and the lists are short). */
  private sortRecords(): void {
    const idx = this.alphaIdx, key = this.recKey;
    for (let i = 1; i < this.alphaN; i++) {
      const v = idx[i], kv = key[v];
      let j = i - 1;
      while (j >= 0 && key[idx[j]] < kv) { idx[j + 1] = idx[j]; j--; }
      idx[j + 1] = v;
    }
    for (let i = 0; i < this.alphaN; i++) { this.alphaKeys[i] = key[idx[i]]; this.alphaLand[i] = this.recLand[idx[i]]; }
  }

  // ------------------------------------------------------------------------------------------------------------------ GL

  /** The live frame's instance data, for tests: `count` instances of 9 floats from the start (valid until the next `beginFrame`). */
  get instanceData(): Float32Array { return this.inst; }
  get instanceCount(): number { return this.used; }
  /** A record of this frame: the pass (0 opaque + clip, 1 alpha list) and index within it. For tests. */
  recordInfo(pass: 0 | 1, i: number): { pipeline: number; bucket: number; slot: number; first: number; count: number; instFirst: number; instCount: number } {
    const q = pass === 0 ? this.opaqueIdx[i] : this.alphaIdx[i];
    return { pipeline: this.recPipe[q], bucket: this.recBucket[q], slot: this.recSlot[q], first: this.recFirst[q], count: this.recCount[q], instFirst: this.recInst[q], instCount: this.recN[q] };
  }
  recordCount(pass: 0 | 1): number { return pass === 0 ? this.opaqueN : this.alphaN; }
  /** `u_draw.x` of record `i` of `pass`: 0 = staged instances, else the record store's header + 1. */
  recordHead(pass: 0 | 1, i: number): number { return this.recHead[pass === 0 ? this.opaqueIdx[i] : this.alphaIdx[i]]; }

  /** Context loss: every GL object here is gone (the CPU records stay). Call after the host's own restore. */
  contextLost(): void {
    for (let i = 0; i < this.layers.length; i++) this.layers[i].contextLost();
    this.dropGl();
    if (this.ownsStore) this.host.particleStore?.contextLost();
  }

  /** The world's layer: the only one that writes the record store. */
  private get ownsStore(): boolean { return !this.isLayer && this.scope === null && this.viewScale === 1; }

  private dropGl(): void {
    this.vao = null; this.ibuf = null; this.gpuCapacity = 0; this.linkedV = null; this.linkedI = null; this.pipes = null; this.pipesSrc = null; this.uploaded = false; this.recordsPending = false;
  }

  dispose(): void {
    while (this.layers.length > 0) this.removeLayer(this.layers[this.layers.length - 1]);
    const gl = this.host.gl;
    if (this.vao) gl.deleteVertexArray(this.vao);
    if (this.ibuf) gl.deleteBuffer(this.ibuf);
    this.dropGl(); // the record store is the host's: `clear` gives this layer's blocks back
    this.clear();
  }

  /** The particle program's pipelines: the standard mesh pipelines with the `particle` program (same blend and depth state, same `pass`). */
  private pipelines(): readonly ExecPipeline[] | null {
    const std = this.host.standardPipelines();
    const soft = this.host.softParticle?.() ?? null;
    const prog = soft ?? this.host.programs?.programs.get('particle');
    if (!std || !prog) return null;
    if (this.pipes && this.pipesSrc === std && this.pipesSoft === soft) return this.pipes;
    const out: ExecPipeline[] = [];
    // `soft`: a sprite fades where it sinks into the opaque world (shaders/softDepth.ts), on a DEPTH-TESTED table only: the sky layers' table has depth off and reads no scene depth.
    for (let i = 0; i < PIPELINE_COUNT; i++) out[i] = { ...std[i], program: prog, programMulti: undefined, programFade: undefined, programMultiFade: undefined, soft: soft !== null && std[i].depthTest ? particleSoftMode(i) : 0 };
    this.pipes = out; this.pipesSrc = std; this.pipesSoft = soft;
    return out;
  }

  /** Create the VAO and the instance buffer on first use and re-link the arena's buffers into the VAO whenever the arena replaced them (growth, context restore). */
  private link(): boolean {
    const h = this.host, gl = h.gl, cache = h.cache, arena = h.arena;
    if (!arena || !arena.vertexBuffer || !arena.indexBuffer) return false;
    let fresh = false;
    if (!this.vao) { this.vao = gl.createVertexArray(); cache.note(); fresh = true; }
    if (!this.ibuf) {
      this.ibuf = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ibuf);
      gl.bufferData(gl.ARRAY_BUFFER, this.capacity * INSTANCE_BYTES, gl.DYNAMIC_DRAW);
      this.gpuCapacity = this.capacity;
      cache.note(3);
      fresh = true;
    }
    if (!fresh && this.linkedV === arena.vertexBuffer && this.linkedI === arena.indexBuffer) return true;
    cache.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, arena.indexBuffer);
    gl.bindBuffer(gl.ARRAY_BUFFER, arena.vertexBuffer);
    gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 36, 0);
    gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 36, 12);
    gl.enableVertexAttribArray(2); gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 36, 24);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ibuf);
    for (const loc of [LOC_POS_SCALE, LOC_QUAT, LOC_ALPHA]) { gl.enableVertexAttribArray(loc); gl.vertexAttribDivisor(loc, 1); }
    cache.note(14);
    this.linkedV = arena.vertexBuffer; this.linkedI = arena.indexBuffer;
    return true;
  }

  private bindInstances(first: number): void {
    const gl = this.host.gl;
    const o = first * INSTANCE_BYTES;
    gl.vertexAttribPointer(LOC_POS_SCALE, 4, gl.FLOAT, false, INSTANCE_BYTES, o);
    gl.vertexAttribPointer(LOC_QUAT, 4, gl.FLOAT, false, INSTANCE_BYTES, o + 16);
    gl.vertexAttribPointer(LOC_ALPHA, 1, gl.FLOAT, false, INSTANCE_BYTES, o + 32);
    this.host.cache.note(3);
  }

  /**
   * Make the GL state a particle draw needs (arena and texture uploads, the VAO linked to this frame's buffers, the instance upload) and say whether there is
   * anything to draw in `pass`. `drawRecords` follows; `draw` is both. Idempotent within a frame.
   */
  prepareDraw(pass: 0 | 1): boolean {
    const n = pass === 0 ? this.opaqueN : this.alphaN;
    if (n === 0) return false;
    const h = this.host;
    const gl = h.gl, cache = h.cache;
    const pl = this.pipelines();
    if (!pl || !h.arena || !h.textures || !h.surfaces || !h.parts || !h.ubos) return false;
    if (this.recordsPending) { // a caller that bound its target itself (`Acgl2` has flushed by now): keep its viewport, which the store may not know
      if (linkInFlight(gl)) return false; // that read asks the context: these particles sit the frame out
      const box = gl.getParameter(gl.VIEWPORT) as Int32Array;
      this.flushRecords();
      cache.viewport(box[0], box[1], box[2], box[3]);
    }
    h.arena.upload(cache); // creates / grows the arena buffers: before the VAO links them
    h.textures.flush();
    h.surfaces.flush();
    if (!this.link()) return false;
    cache.bindTexture2D(TEX_UNIT_SURFACES, h.surfaces.tex.texture);
    h.particleStore?.bind(); // the particle program's record samplers (units 16 and 17), when it was built with them
    h.ubos.bind();
    cache.bindVertexArray(this.vao);
    if (!this.uploaded) {
      gl.bindBuffer(gl.ARRAY_BUFFER, this.ibuf);
      if (this.gpuCapacity < this.capacity) { // the staging buffer grew: re-allocate the GPU one (the VAO's attribute pointers name the buffer object, not its store)
        gl.bufferData(gl.ARRAY_BUFFER, this.capacity * INSTANCE_BYTES, gl.DYNAMIC_DRAW);
        this.gpuCapacity = this.capacity;
        cache.note();
      }
      if (this.used > 0) gl.bufferSubData(gl.ARRAY_BUFFER, 0, this.inst, 0, this.used * INSTANCE_FLOATS); // a length of 0 would send the whole array
      cache.note(2);
      this.uploaded = true;
    }
    return true;
  }

  /**
   * Draw records [from, to) of `pass` (after `prepareDraw(pass)`). The VAO and the instance buffer are re-bound here, so a caller may run other draws
   * (the world's alpha records, `Acgl2.drawAlpha`'s interleave) between two calls. `land` 1 / 0 = only the records of emitters in a land cell / an env cell
   * (the indoor view with a landscape backdrop draws the first before its depth clear, the second after the cells); -1 = all. Returns the draw calls issued.
   */
  drawRecords(pass: 0 | 1, from: number, to: number, land = -1): number {
    const h = this.host;
    const gl = h.gl, cache = h.cache;
    const envClip = this.envClip;
    let scOn = false;
    try {
    const pl = this.pipelines();
    if (!pl) return 0;
    cache.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.ibuf);
    const idx = pass === 0 ? this.opaqueIdx : this.alphaIdx;
    // Opaque pass: opaque before clip (retail's clip list is flushed after the scene); the lists are small, so a selection pass per pipeline.
    let curPl = -1, curBucket = -2, curSlot = -1, curHead = 0, curInst = -1, drawn = 0, prev = -1;
    for (let w = 0; w < (pass === 0 ? 2 : 1); w++) {
      const only = w === 0 ? PIPE_MESH_OPAQUE : PIPE_MESH_CLIP;
      for (let i = from; i < to; i++) {
        const q = idx[i];
        const p = this.recPipe[q];
        if (pass === 0 && p !== only) continue;
        if (land >= 0 && this.recLand[q] !== land) continue;
        if (envClip !== null) { // the indoor view's cell clip: an env-cell emitter draws inside the clip box only (the land ones are the backdrop's, unclipped)
          const want = this.recLand[q] === 0;
          if (want !== scOn) {
            if (want) { cache.scissorBox(envClip[0], envClip[1], envClip[2], envClip[3]); cache.setScissorTest(true); } else cache.setScissorTest(false);
            scOn = want;
          }
        }
        const exec = pl[p];
        if (p !== curPl) {
          h.executor.applyPipeline(exec); curPl = p; curSlot = -1;
          if (this.fogLocFor !== exec.program.handle) { this.fogLoc = uniformOf(gl, exec.program.handle, 'u_partFog'); this.fogLocFor = exec.program.handle; }
          gl.uniform4f(this.fogLoc, this.partFogMode, 0, 0, 0); // every layer states its fog rule: the program is shared and its uniform persists between draws
        }
        const bucket = this.recBucket[q];
        if (bucket !== curBucket) { if (bucket >= 0) cache.bindTextureArray(TEX_UNIT_ARRAY, h.textures!.texture(bucket)); curBucket = bucket; }
        const slot = this.recSlot[q];
        const head = this.recHead[q];
        if (slot !== curSlot || head !== curHead) { cache.uniform2i(exec.program.uDraw, head, slot); curSlot = slot; curHead = head; }
        if (head !== 0 && prev >= 0 && this.recHead[prev] !== 0 && this.recPipe[prev] === p && this.recBucket[prev] === bucket && this.recFirst[prev] === this.recFirst[q] && this.recCount[prev] === this.recCount[q] && this.recLand[prev] === this.recLand[q]) this.stats.mergeableRuns++;
        prev = q;
        if (this.recInst[q] !== curInst) { this.bindInstances(this.recInst[q]); curInst = this.recInst[q]; }
        cache.drawElementsInstanced(gl.TRIANGLES, this.recCount[q], gl.UNSIGNED_INT, this.recFirst[q] * 4, this.recN[q]);
        drawn++;
      }
    }
    return drawn;
    } finally { if (scOn) cache.setScissorTest(false); }
  }
  /**
   * The pixel box (x, y, w, h) the env-cell emitters' records draw in this frame, or null (unclipped). Set by `Acgl2.runWorldList` from the world's cell clip (BUG.outside-viewer-wall): the union of the
   * flooded cells' rectangles, so a fire in a room behind the exterior wall draws only where the doorway shows the room.
   */
  envClip: Int32Array | null = null;

  /** Draw this frame's records of one pass: 0 = opaque + clip (after the world's opaque list), 1 = the alpha list (after the world's). Needs the world's uniforms bound (call after `drawOpaque` / `drawAlpha`). */
  draw(pass: 0 | 1): number {
    if (!this.prepareDraw(pass)) return 0;
    return this.drawRecords(pass, 0, pass === 0 ? this.opaqueN : this.alphaN);
  }
}

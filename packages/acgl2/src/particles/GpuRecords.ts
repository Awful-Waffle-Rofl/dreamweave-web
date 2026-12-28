/**
 * Particle motion on the graphics card: the data model (docs/superpowers/specs/2026-12-28-gpu-particles-design.md, sections 4 and 6.1). No GL here.
 *
 * A particle's place is closed-form in its age, so a RECORD written once at its birth is enough; a HEADER per drawn emitter per frame carries what changes
 * (the camera, the clock, a moving parent, the shared distance). This file holds the one definition of the texel layouts, the flag bits, the motion shapes
 * and the generation rule (the shader text imports these constants), the packing, the test of whether an emitter may take this path, and
 * `evaluateRecord`: the reference the vertex shader copies line by line. It reads the packed words only, never the simulation.
 *
 * Axes: a record's vectors are in AC axes (z up), as the DAT's and the simulation's; everything in a header, the birth quaternion and everything
 * `evaluateRecord` returns are in render axes (y up). Positions in a record are relative to a per-emitter f64 anchor, times to a per-emitter f64 epoch,
 * so that 32 bit words hold them finely; the header subtracts the camera in f64.
 */
import { DegradeMode, isSpinningParticleType, type ParticleEmitterParams, type ParticleEmitterSim, type ParticleState } from '@ac/world-geom';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';
import { ParticleType } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import type { GfxObjLOD } from '@ac/dat-parser/file-types/GfxObjDegradeInfo.js';
import { commutes, fadedPipeline, isOpaquePass } from '../draw/Pipelines.js';

// ------------------------------------------------------------------------------------------------------------------ layout

/** Both stores are RGBA32UI: 4 words a texel. Floats are stored as their bits. */
export const WORDS_PER_TEXEL = 4;
/** One particle: 6 texels (96 bytes). */
export const RECORD_TEXELS = 6;
export const RECORD_WORDS = RECORD_TEXELS * WORDS_PER_TEXEL;
/** One drawn emitter: 6 texels. */
export const HEADER_TEXELS = 6;
export const HEADER_WORDS = HEADER_TEXELS * WORDS_PER_TEXEL;
/** Records (and headers) across one texture row. The row is exactly this wide in texels, so word `slot * RECORD_WORDS` of a flat buffer is slot `slot` of the texture. */
export const SLOTS_PER_ROW = 170;
export const RECORD_ROW_TEXELS = SLOTS_PER_ROW * RECORD_TEXELS;
export const HEADERS_PER_ROW = 170;
export const HEADER_ROW_TEXELS = HEADERS_PER_ROW * HEADER_TEXELS;

/** Word offsets inside a record. Texel R0 is P0 + BIRTH, R1 V1 + LIFE, R2 V2 + SCALE0, R3 V3 + SCALE1, R4 the birth quaternion (x y z w), R5 TRANS0 TRANS1 GEN SPARE. */
export const REC_P0 = 0;
export const REC_BIRTH = 3;
export const REC_V1 = 4;
export const REC_LIFE = 7;
export const REC_V2 = 8;
export const REC_SCALE0 = 11;
export const REC_V3 = 12;
export const REC_SCALE1 = 15;
export const REC_QUAT = 16;
export const REC_TRANS0 = 20;
export const REC_TRANS1 = 21;
/** A uint, not a float. */
export const REC_GEN = 22;
export const REC_SPARE = 23;

/**
 * Word offsets inside a header. H0 anchor - camera (plus a parent-local emitter's live frame origin) + clock - epoch; H1 the live parent quaternion;
 * H2 the shared heading point - camera + the shared distance (negative: each particle's own); H3 the sort centre + the cut threshold;
 * H4 base slot, flags, generation (uints) + the distance cap; H5 the decision origin - camera + the degrade distance.
 */
export const HDR_ANCHOR = 0;
export const HDR_CLOCK = 3;
export const HDR_QUAT = 4;
export const HDR_HEADING = 8;
export const HDR_SHARED = 11;
export const HDR_SORT = 12;
export const HDR_CUT = 15;
/** A uint, not a float (the shader adds gl_InstanceID to it; `evaluateRecord` is handed the slot's record itself). */
export const HDR_BASE = 16;
/** A uint of the FLAG_ bits. */
export const HDR_FLAGS = 17;
/** A uint. */
export const HDR_GEN = 18;
export const HDR_CAP = 19;
export const HDR_DECIDE = 20;
export const HDR_DEGRADE_DIST = 23;

/** Motion shapes (`flags & FLAG_SHAPE_MASK`), age t: */
export const SHAPE_POLY = 0; //    p0 + V1 t + V2 t^2 / 2   (V3 = the spin vector C when FLAG_SPIN)
export const SHAPE_SWARM = 1; //   p0 + V1 t + V3 * (cos, sin, cos)(V2 t)
export const SHAPE_IMPLODE = 2; // p0 + V1 t^2 + V3 cos(V2.x t)

export const FLAG_SHAPE_MASK = 3;
/** The part turns about V3 by -|V3| t (particle types 4, 9, 11). */
export const FLAG_SPIN = 4;
/** The spin starts from the header's live parent quaternion (a parent-local emitter); else from the record's birth quaternion. */
export const FLAG_LIVE_QUAT = 8;
/** The distance band applies (the frame carries a character anchor). */
export const FLAG_BAND = 16;
/** The degrade mode of the drawn levels, as `DegradeMode`'s value: 1 none, 2 billboard, 5 about the vertical axis. */
export const FLAG_MODE_SHIFT = 8;
export const FLAG_MODE_MASK = 7;

/** A cut threshold no distance reaches (finite: GLSL ES need not keep infinities). */
export const CUT_NEVER = 1e30;
/** The cap when no distance is capped. */
export const GPU_NO_CAP = 1e30;
/** The band (distance rule P7): the held rule reads the distance less this. */
export const GPU_BAND_GAP_M = FX_GAP_M;
/** `orientationOf`: a rotation vector below this angle is ignored (Frame::grotate's F_EPSILON). */
export const SPIN_MIN_ANGLE = 0.0002;
/** `billboardRotationInto`'s degenerate limits, squared: a viewer on the particle or straight above it (mode 2), and one along the locked axis (mode 5). */
export const BILLBOARD_EPS_SQ = 1e-12;
export const AXIS_EPS_SQ = 1e-10;

/**
 * The generation rule. A record draws only when its generation equals its header's. One counter for the WHOLE store gives a new value
 * on every block allocation, every re-anchor and every re-epoch (never per emitter: a freed block is reused by another emitter, whose holes
 * would then match the old records). 0 is never given out: it is what an unwritten record holds.
 */
export const GEN_NONE = 0;
export function nextGeneration(previous: number): number {
  const g = (previous + 1) >>> 0;
  return g === GEN_NONE ? 1 : g;
}

// ------------------------------------------------------------------------------------------------------------------ anchor and epoch

/** An emitter's anchor (AC axes, record space: the world, or the world less the live frame origin for a parent-local emitter) and clock epoch: [x, y, z, epoch]. */
export const FRAME_EPOCH = 3;
export const FRAME_WORDS = 4;
export const newGpuFrame = (): Float64Array => new Float64Array(FRAME_WORDS);

/** Re-anchor when the newest particle's base is farther than this from the anchor (m). */
export const REANCHOR_M = 1024;
/** Re-epoch when the clock is farther than this past the epoch (s), plus the emitter handle's low bits so that emitters do not all re-epoch together. */
export const EPOCH_LIMIT_S = 256;
export const EPOCH_STAGGER_MASK = 63;

const riding = (sim: ParticleEmitterSim): boolean => sim.hasParent && !!sim.info.isParentLocal;

/** Put the anchor at the newest particle's base (with none, where the next one would be born). */
function anchorAt(frame: Float64Array, sim: ParticleEmitterSim): void {
  const n = sim.particles.length;
  const local = riding(sim);
  if (n > 0) {
    const p = sim.particles[n - 1];
    frame[0] = local ? p.cell.x : p.origin.x + p.cell.x;
    frame[1] = local ? p.cell.y : p.origin.y + p.cell.y;
    frame[2] = local ? p.cell.z : p.origin.z + p.cell.z;
  } else if (local || !sim.hasParent) {
    frame[0] = 0; frame[1] = 0; frame[2] = 0;
  } else {
    frame[0] = sim.frameOrigin.x + sim.frameCell.x; frame[1] = sim.frameOrigin.y + sim.frameCell.y; frame[2] = sim.frameOrigin.z + sim.frameCell.z;
  }
}

/** A first anchor and epoch, at a block's allocation. */
export function initGpuFrame(frame: Float64Array, sim: ParticleEmitterSim): void {
  anchorAt(frame, sim);
  frame[FRAME_EPOCH] = sim.elapsedTime;
}

/**
 * Whether the anchor or the epoch had to move; they have moved when this returns true. The caller then takes a new generation and packs every live
 * particle again. `handle` is the emitter's.
 */
export function rebaseGpuFrame(frame: Float64Array, sim: ParticleEmitterSim, handle: number): boolean {
  let moved = false;
  if (sim.elapsedTime - frame[FRAME_EPOCH] > EPOCH_LIMIT_S + (handle & EPOCH_STAGGER_MASK)) {
    frame[FRAME_EPOCH] = sim.elapsedTime;
    moved = true;
  }
  const n = sim.particles.length;
  if (n > 0) {
    const p = sim.particles[n - 1];
    const local = riding(sim);
    const dx = (local ? p.cell.x : p.origin.x + p.cell.x) - frame[0];
    const dy = (local ? p.cell.y : p.origin.y + p.cell.y) - frame[1];
    const dz = (local ? p.cell.z : p.origin.z + p.cell.z) - frame[2];
    if (dx * dx + dy * dy + dz * dz > REANCHOR_M * REANCHOR_M) {
      anchorAt(frame, sim);
      moved = true;
    }
  }
  return moved;
}

// ------------------------------------------------------------------------------------------------------------------ eligibility

export const GPU_OK = 0;
/** No level of the chain has a mesh: nothing to draw on either path. */
export const GPU_NO_MESH = 1;
/** A batch whose blend depends on the draw order. */
export const GPU_ORDER_DEPENDENT = 2;
export const GPU_SEVERAL_MESHES = 3;
export const GPU_SEVERAL_MODES = 4;
/** A level with no mesh comes before one with a mesh: the drawn levels are not one distance range. */
export const GPU_INVALID_NOT_LAST = 5;
/** Degrade mode 3 or 4 (about AC x or y). */
export const GPU_BILLBOARD_MODE = 6;
export const GPU_LONG_LIFESPAN = 7;
/** An oscillation or spin phase that can pass `MAX_PHASE_RAD`. */
export const GPU_LONG_PHASE = 8;
export const GPU_REASON_NAMES: readonly string[] = ['eligible', 'no mesh', 'order-dependent blend', 'several meshes', 'several degrade modes', 'INVALID level not last', 'billboard mode 3 or 4', 'lifespan of 256 s or more', 'phase over 100 radians'];

export const MAX_PHASE_RAD = 100;
export const MAX_LIFESPAN_S = 256;

/** What `eligibility` reads of the model library (`ModelLib` satisfies it). */
export interface GpuModelLib {
  meshes: ReadonlyArray<{ batchStart: number; batchEnd: number }>;
  batches: { pipeline: ArrayLike<number> };
}
/** What it reads of a degrade chain (`ChainRec` satisfies it). */
export interface GpuChain {
  degrades: readonly GfxObjLOD[] | null;
  levelMesh: Int32Array;
  sortX: number; sortY: number; sortZ: number;
}

/** An emitter's answer, fixed for its life: whether it may take this path and what its headers need from its DAT data. */
export interface GpuPlan {
  reason: number;
  /** The one arena mesh it draws (-1 when not eligible). */
  mesh: number;
  /** The drawn levels' degrade mode (1, 2 or 5). */
  mode: number;
  /** The chain's levels when there is a cut or a billboard to work out, else null. */
  degrades: readonly GfxObjLOD[] | null;
  /** The levels [0, drawnLevels) have the mesh; the rest draw nothing. */
  drawnLevels: number;
  sortX: number; sortY: number; sortZ: number;
}

const effectiveMode = (mode: number): number => (mode === DegradeMode.Billboard || mode === DegradeMode.AroundX || mode === DegradeMode.AroundY || mode === DegradeMode.AroundZ ? mode : DegradeMode.Normal);
const widest = (min: number, max: number): number => Math.max(Math.abs(min), Math.abs(max));

/** The longest life the emitter's DAT ranges allow (the simulation's `max(.., 0.01)`). */
export function longestLifespan(info: ParticleEmitterParams): number { return Math.max(info.lifespan + Math.abs(info.lifespanRand), 0.01); }

/** The fastest a sine or cosine phase of this emitter can turn (radians a second): Swarm's B, Implode's A.x, the spin of types 4 / 9 / 11 (rotating type 9's C does not change its length). */
export function fastestPhaseRate(info: ParticleEmitterParams): number {
  const t = info.particleType;
  if (t === ParticleType.Swarm) return Math.max(Math.abs(info.b.x), Math.abs(info.b.y), Math.abs(info.b.z)) * widest(info.minB, info.maxB);
  if (t === ParticleType.Implode) return Math.abs(info.a.x) * widest(info.minA, info.maxA);
  if (isSpinningParticleType(t)) return Math.sqrt(info.c.x * info.c.x + info.c.y * info.c.y + info.c.z * info.c.z) * widest(info.minC, info.maxC);
  return 0;
}

export function eligibility(info: ParticleEmitterParams, chain: GpuChain, lib: GpuModelLib): GpuPlan {
  const dg = chain.degrades !== null && chain.degrades.length > 0 ? chain.degrades : null;
  const fades = info.startTrans !== 0 || info.finalTrans !== 0 || info.transRand !== 0;
  const levels = chain.levelMesh;
  let mesh = -1, mode = 0, drawnLevels = 0;
  let ordered = false, meshes = false, modes = false, gap = false, ended = false;
  for (let l = 0; l < levels.length; l++) {
    const m = levels[l];
    if (m < 0) { ended = true; continue; }
    if (ended) gap = true;
    drawnLevels = l + 1;
    if (mesh < 0) mesh = m; else if (m !== mesh) meshes = true;
    const lm = dg ? effectiveMode(dg[l].degradeMode) : DegradeMode.Normal;
    if (mode === 0) mode = lm; else if (lm !== mode) modes = true;
    const rec = lib.meshes[m];
    for (let r = rec.batchStart; r < rec.batchEnd; r++) {
      const p = fades ? fadedPipeline(lib.batches.pipeline[r]) : lib.batches.pipeline[r];
      if (!isOpaquePass(p) && !commutes(p)) ordered = true;
    }
  }
  const reason = mesh < 0 ? GPU_NO_MESH
    : ordered ? GPU_ORDER_DEPENDENT
    : meshes ? GPU_SEVERAL_MESHES
    : modes ? GPU_SEVERAL_MODES
    : gap ? GPU_INVALID_NOT_LAST
    : mode === DegradeMode.AroundX || mode === DegradeMode.AroundY ? GPU_BILLBOARD_MODE
    : longestLifespan(info) >= MAX_LIFESPAN_S ? GPU_LONG_LIFESPAN
    : fastestPhaseRate(info) * longestLifespan(info) > MAX_PHASE_RAD ? GPU_LONG_PHASE
    : GPU_OK;
  return {
    reason, mesh: reason === GPU_OK ? mesh : -1, mode: mode === 0 ? DegradeMode.Normal : mode, degrades: dg, drawnLevels,
    sortX: chain.sortX, sortY: chain.sortY, sortZ: chain.sortZ,
  };
}

// ------------------------------------------------------------------------------------------------------------------ packing

/**
 * One particle of `sim` into the `RECORD_WORDS` words at `at` of `f32` / `u32` (two views of one buffer), relative to `frame`. Allocates nothing: every
 * argument is an object or a small integer. `generation` must stay below 2^31 to stay one, which a counter of allocations does.
 */
export function packRecord(f32: Float32Array, u32: Uint32Array, at: number, sim: ParticleEmitterSim, p: ParticleState, frame: Float64Array, generation: number): void {
  const local = riding(sim);
  const a = p.a, b = p.b, c = p.c, o = p.offset;
  f32[at + REC_P0] = (local ? p.cell.x : p.origin.x + p.cell.x) - frame[0] + o.x;
  f32[at + REC_P0 + 1] = (local ? p.cell.y : p.origin.y + p.cell.y) - frame[1] + o.y;
  f32[at + REC_P0 + 2] = (local ? p.cell.z : p.origin.z + p.cell.z) - frame[2] + o.z;
  f32[at + REC_BIRTH] = p.birth - frame[FRAME_EPOCH];
  let v1x = 0, v1y = 0, v1z = 0, v2x = 0, v2y = 0, v2z = 0, v3x = 0, v3y = 0, v3z = 0;
  switch (sim.info.particleType) {
    case ParticleType.LocalVelocity:
    case ParticleType.GlobalVelocity:
      v1x = a.x; v1y = a.y; v1z = a.z;
      break;
    case ParticleType.ParabolicLVGA:
    case ParticleType.ParabolicLVLA:
    case ParticleType.ParabolicGVGA:
      v1x = a.x; v1y = a.y; v1z = a.z; v2x = b.x; v2y = b.y; v2z = b.z;
      break;
    case ParticleType.ParabolicLVGAGR:
    case ParticleType.ParabolicLVLALR:
    case ParticleType.ParabolicGVGAGR:
    case ParticleType.Swarm:
      v1x = a.x; v1y = a.y; v1z = a.z; v2x = b.x; v2y = b.y; v2z = b.z; v3x = c.x; v3y = c.y; v3z = c.z;
      break;
    case ParticleType.Explode:
      v1x = c.x * a.x; v1y = c.y * a.x; v1z = c.z * a.x + a.z; v2x = 2 * b.x; v2y = 2 * b.y; v2z = 2 * b.z;
      break;
    case ParticleType.Implode:
      v1x = b.x; v1y = b.y; v1z = b.z; v2x = a.x; v3x = c.x; v3y = c.y; v3z = c.z;
      break;
    default: // Still, Unknown and anything past the list: the offset alone
      break;
  }
  f32[at + REC_V1] = v1x; f32[at + REC_V1 + 1] = v1y; f32[at + REC_V1 + 2] = v1z;
  f32[at + REC_LIFE] = p.lifespan;
  f32[at + REC_V2] = v2x; f32[at + REC_V2 + 1] = v2y; f32[at + REC_V2 + 2] = v2z;
  f32[at + REC_SCALE0] = p.startScale;
  f32[at + REC_V3] = v3x; f32[at + REC_V3 + 1] = v3y; f32[at + REC_V3 + 2] = v3z;
  f32[at + REC_SCALE1] = p.finalScale;
  f32[at + REC_QUAT] = p.quat.x; f32[at + REC_QUAT + 1] = p.quat.y; f32[at + REC_QUAT + 2] = p.quat.z; f32[at + REC_QUAT + 3] = p.quat.w;
  f32[at + REC_TRANS0] = p.startTrans;
  f32[at + REC_TRANS1] = p.finalTrans;
  u32[at + REC_GEN] = generation;
  u32[at + REC_SPARE] = 0;
}

/**
 * What a header takes from the frame and from the emitter's distance measurement, render axes. One object, filled in place before each `packHeader`
 * (fields, not arguments: a computed double passed to a call that is not inlined is boxed, README "Allocation rules").
 */
export class GpuHeaderInput {
  /** The camera. */
  camX = 0; camY = 0; camZ = 0;
  /** Where distances are measured from (the character, else the camera): `Particles.dview`. */
  decideX = 0; decideY = 0; decideZ = 0;
  /** `Particles.measure`'s results: `mShared` (0 each particle's own distance, 1 the emitter's, 2 the land cell's), `mSharedDist`, `headingSrc` and `mCap`. */
  shared = 0;
  sharedDist = 0;
  headingX = 0; headingY = 0; headingZ = 0;
  cap = GPU_NO_CAP;
  /** `FrameInput.degradeDistance` (50) and `degMul`. */
  degradeDistance = 50;
  degMul = 0;
  /** The frame names a character anchor (world layer): the cap and the band apply. */
  anchored = false;
}

/**
 * One emitter's header into the `HEADER_WORDS` words at `at`. Every subtraction of far-away numbers happens here, in f64. The cut threshold T: a
 * particle draws when `max(distance / scale - degradeDistance, 0) < T`; T is the largest threshold `selectDegradeLevelIn` gives a drawn level at
 * this `degMul` (CUT_NEVER when the chain has no level without a mesh). `plan` must be eligible.
 */
export function packHeader(f32: Float32Array, u32: Uint32Array, at: number, sim: ParticleEmitterSim, plan: GpuPlan, frame: Float64Array, v: GpuHeaderInput, baseSlot: number, generation: number): void {
  const local = riding(sim);
  const o = sim.frameOrigin;
  // anchor (AC) -> render: y and z swap
  f32[at + HDR_ANCHOR] = (local ? frame[0] + o.x : frame[0]) - v.camX;
  f32[at + HDR_ANCHOR + 1] = (local ? frame[2] + o.z : frame[2]) - v.camY;
  f32[at + HDR_ANCHOR + 2] = (local ? frame[1] + o.y : frame[1]) - v.camZ;
  f32[at + HDR_CLOCK] = sim.elapsedTime - frame[FRAME_EPOCH];
  const q = sim.frameQuat;
  f32[at + HDR_QUAT] = q.x; f32[at + HDR_QUAT + 1] = q.y; f32[at + HDR_QUAT + 2] = q.z; f32[at + HDR_QUAT + 3] = q.w;
  f32[at + HDR_HEADING] = v.headingX - v.camX; f32[at + HDR_HEADING + 1] = v.headingY - v.camY; f32[at + HDR_HEADING + 2] = v.headingZ - v.camZ;
  f32[at + HDR_SHARED] = v.shared === 0 ? -1 : v.sharedDist;
  f32[at + HDR_SORT] = plan.sortX; f32[at + HDR_SORT + 1] = plan.sortY; f32[at + HDR_SORT + 2] = plan.sortZ;
  const dg = plan.degrades;
  let cut = CUT_NEVER;
  if (dg !== null && plan.drawnLevels < dg.length) {
    const bias = v.degMul;
    cut = 0;
    for (let i = 0; i < plan.drawnLevels; i++) {
      const l = dg[i];
      const t = bias >= 0 ? l.idealDist - (l.idealDist - l.maxDist) * bias : (l.idealDist - l.minDist) * bias + l.idealDist;
      if (t > cut) cut = t;
    }
    if (cut > CUT_NEVER) cut = CUT_NEVER;
  }
  f32[at + HDR_CUT] = cut;
  u32[at + HDR_BASE] = baseSlot;
  let flags = plan.mode << FLAG_MODE_SHIFT;
  const type = sim.info.particleType;
  if (type === ParticleType.Swarm) flags |= SHAPE_SWARM;
  else if (type === ParticleType.Implode) flags |= SHAPE_IMPLODE;
  if (isSpinningParticleType(type)) flags |= FLAG_SPIN;
  if (local) flags |= FLAG_LIVE_QUAT;
  if (v.anchored) flags |= FLAG_BAND;
  u32[at + HDR_FLAGS] = flags;
  u32[at + HDR_GEN] = generation;
  f32[at + HDR_CAP] = v.anchored ? v.cap : GPU_NO_CAP;
  f32[at + HDR_DECIDE] = v.decideX - v.camX; f32[at + HDR_DECIDE + 1] = v.decideY - v.camY; f32[at + HDR_DECIDE + 2] = v.decideZ - v.camZ;
  f32[at + HDR_DEGRADE_DIST] = v.degradeDistance;
}

// ------------------------------------------------------------------------------------------------------------------ the reference

/** `evaluateRecord`'s output words: position relative to the camera (render axes), scale, rotation x y z w, opacity. */
export const EV_X = 0;
export const EV_SCALE = 3;
export const EV_QUAT = 4;
export const EV_ALPHA = 8;
export const EV_WORDS = 9;

const exact = (x: number): number => x;

/** `v + q.w * t + cross(q.xyz, t)`, `t = 2 cross(q.xyz, v)`: the particle shader's `qrot`. `v` is rotated in place. */
function qrot(f: (x: number) => number, qx: number, qy: number, qz: number, qw: number, v: Float64Array): void {
  const vx = v[0], vy = v[1], vz = v[2];
  const tx = f(2 * f(f(qy * vz) - f(qz * vy)));
  const ty = f(2 * f(f(qz * vx) - f(qx * vz)));
  const tz = f(2 * f(f(qx * vy) - f(qy * vx)));
  v[0] = f(f(vx + f(qw * tx)) + f(f(qy * tz) - f(qz * ty)));
  v[1] = f(f(vy + f(qw * ty)) + f(f(qz * tx) - f(qx * tz)));
  v[2] = f(f(vz + f(qw * tz)) + f(f(qx * ty) - f(qy * tx)));
}

const dot3 = (f: (x: number) => number, x: number, y: number, z: number): number => f(f(f(x * x) + f(y * y)) + f(z * z));
/** `selectDegradeLevelIn`'s cut: true while some drawn level's threshold exceeds the shifted, scaled distance. */
const inCut = (f: (x: number) => number, dist: number, scale: number, degradeDistance: number, cut: number): boolean => Math.max(f(f(dist / scale) - degradeDistance), 0) < cut;

/** `basisToQuat` (billboard.ts): the rotation whose columns are (m11 m21 m31), (m12 m22 m32), (m13 m23 m33), into `out` at EV_QUAT. */
function basisToQuat(f: (x: number) => number, out: Float64Array, m11: number, m21: number, m31: number, m12: number, m22: number, m32: number, m13: number, m23: number, m33: number): void {
  const trace = f(f(m11 + m22) + m33);
  let x: number, y: number, z: number, w: number;
  if (trace > 0) {
    const s = f(0.5 / f(Math.sqrt(f(trace + 1))));
    w = f(0.25 / s); x = f(f(m32 - m23) * s); y = f(f(m13 - m31) * s); z = f(f(m21 - m12) * s);
  } else if (m11 > m22 && m11 > m33) {
    const s = f(2 * f(Math.sqrt(f(f(f(1 + m11) - m22) - m33))));
    w = f(f(m32 - m23) / s); x = f(0.25 * s); y = f(f(m12 + m21) / s); z = f(f(m13 + m31) / s);
  } else if (m22 > m33) {
    const s = f(2 * f(Math.sqrt(f(f(f(1 + m22) - m11) - m33))));
    w = f(f(m13 - m31) / s); x = f(f(m12 + m21) / s); y = f(0.25 * s); z = f(f(m23 + m32) / s);
  } else {
    const s = f(2 * f(Math.sqrt(f(f(f(1 + m33) - m11) - m22))));
    w = f(f(m21 - m12) / s); x = f(f(m13 + m31) / s); y = f(f(m23 + m32) / s); z = f(0.25 * s);
  }
  out[EV_QUAT] = x; out[EV_QUAT + 1] = y; out[EV_QUAT + 2] = z; out[EV_QUAT + 3] = w;
}

const evRel = new Float64Array(3);
const evSrc = new Float64Array(3);
const evAxis = new Float64Array(3);

/**
 * What the vertex shader does with one record and its header: whether the particle draws, and if so where (into `out`, `EV_WORDS` words).
 * Reads the packed words only. `float32` rounds every intermediate with Math.fround (the card's arithmetic, except that a card's sin, cos,
 * sqrt and division may be a little less exact than a correctly rounded result); false computes in f64 from the same 32 bit words.
 * The reference the shader copies and the tests run: not a frame path (it allocates nothing to speak of, but nothing pins that).
 */
export function evaluateRecord(rf: Float32Array, ru: Uint32Array, r: number, hf: Float32Array, hu: Uint32Array, h: number, out: Float64Array, float32 = false): boolean {
  const f = float32 ? Math.fround : exact;
  if (ru[r + REC_GEN] !== hu[h + HDR_GEN]) return false;
  const t = f(hf[h + HDR_CLOCK] - rf[r + REC_BIRTH]);
  const life = rf[r + REC_LIFE];
  if (!(t < life)) return false;
  const flags = hu[h + HDR_FLAGS];

  const k = Math.min(f(t / life), 1);
  const s0 = rf[r + REC_SCALE0];
  const scale = f(s0 + f(f(rf[r + REC_SCALE1] - s0) * k));
  const t0 = rf[r + REC_TRANS0];
  const alpha = Math.max(0, Math.min(1, f(1 - f(t0 + f(f(rf[r + REC_TRANS1] - t0) * k)))));
  if (alpha <= 0) return false;

  // position, AC axes, from the anchor
  const v1x = rf[r + REC_V1], v1y = rf[r + REC_V1 + 1], v1z = rf[r + REC_V1 + 2];
  const v2x = rf[r + REC_V2], v2y = rf[r + REC_V2 + 1], v2z = rf[r + REC_V2 + 2];
  const v3x = rf[r + REC_V3], v3y = rf[r + REC_V3 + 1], v3z = rf[r + REC_V3 + 2];
  const p0x = rf[r + REC_P0], p0y = rf[r + REC_P0 + 1], p0z = rf[r + REC_P0 + 2];
  const shape = flags & FLAG_SHAPE_MASK;
  let px: number, py: number, pz: number;
  if (shape === SHAPE_SWARM) {
    px = f(f(f(v1x * t) + f(f(Math.cos(f(v2x * t))) * v3x)) + p0x);
    py = f(f(f(v1y * t) + f(f(Math.sin(f(v2y * t))) * v3y)) + p0y);
    pz = f(f(f(v1z * t) + f(f(Math.cos(f(v2z * t))) * v3z)) + p0z);
  } else if (shape === SHAPE_IMPLODE) {
    const c = f(Math.cos(f(v2x * t))), tt = f(t * t);
    px = f(f(f(v3x * c) + f(v1x * tt)) + p0x);
    py = f(f(f(v3y * c) + f(v1y * tt)) + p0y);
    pz = f(f(f(v3z * c) + f(v1z * tt)) + p0z);
  } else {
    const s = f(f(t * t) * 0.5);
    px = f(f(f(v2x * s) + f(v1x * t)) + p0x);
    py = f(f(f(v2y * s) + f(v1y * t)) + p0y);
    pz = f(f(f(v2z * s) + f(v1z * t)) + p0z);
  }
  const rel = evRel;
  rel[0] = f(hf[h + HDR_ANCHOR] + px);
  rel[1] = f(hf[h + HDR_ANCHOR + 1] + pz);
  rel[2] = f(hf[h + HDR_ANCHOR + 2] + py);

  // the part's frame
  let qx = 0, qy = 0, qz = 0, qw = 1;
  if ((flags & FLAG_SPIN) !== 0) {
    const live = (flags & FLAG_LIVE_QUAT) !== 0;
    const bx = live ? hf[h + HDR_QUAT] : rf[r + REC_QUAT];
    const by = live ? hf[h + HDR_QUAT + 1] : rf[r + REC_QUAT + 1];
    const bz = live ? hf[h + HDR_QUAT + 2] : rf[r + REC_QUAT + 2];
    const bw = live ? hf[h + HDR_QUAT + 3] : rf[r + REC_QUAT + 3];
    qx = bx; qy = by; qz = bz; qw = bw;
    // the AC -> render swap is a reflection: about (C.x, C.z, C.y) by -|C| t
    const ax = v3x, ay = v3z, az = v3y;
    const rate = f(Math.sqrt(dot3(f, ax, ay, az)));
    if (f(rate * t) >= SPIN_MIN_ANGLE) {
      const half = f(f(f(-rate) * t) / 2), sn = f(Math.sin(half));
      const sx = f(f(ax / rate) * sn), sy = f(f(ay / rate) * sn), sz = f(f(az / rate) * sn), sw = f(Math.cos(half));
      qx = f(f(f(bx * sw) + f(bw * sx)) + f(f(by * sz) - f(bz * sy)));
      qy = f(f(f(by * sw) + f(bw * sy)) + f(f(bz * sx) - f(bx * sz)));
      qz = f(f(f(bz * sw) + f(bw * sz)) + f(f(bx * sy) - f(by * sx)));
      qw = f(f(f(bw * sw) - f(bx * sx)) - f(f(by * sy) + f(bz * sz)));
    }
  }

  // the distance: the emitter's shared one, or from the decision origin to the particle's sort centre
  const src = evSrc;
  let dist = hf[h + HDR_SHARED];
  if (dist >= 0) {
    src[0] = hf[h + HDR_HEADING]; src[1] = hf[h + HDR_HEADING + 1]; src[2] = hf[h + HDR_HEADING + 2];
  } else {
    src[0] = f(hf[h + HDR_SORT] * scale); src[1] = f(hf[h + HDR_SORT + 1] * scale); src[2] = f(hf[h + HDR_SORT + 2] * scale);
    qrot(f, qx, qy, qz, qw, src);
    src[0] = f(rel[0] + src[0]); src[1] = f(rel[1] + src[1]); src[2] = f(rel[2] + src[2]);
    const lx = f(src[0] - hf[h + HDR_DECIDE]), ly = f(src[1] - hf[h + HDR_DECIDE + 1]), lz = f(src[2] - hf[h + HDR_DECIDE + 2]);
    dist = f(Math.sqrt(dot3(f, lx, ly, lz)));
  }
  dist = Math.min(dist, hf[h + HDR_CAP]);

  // The cut, with the stateless band (design 4.4): with a character anchor the held rule always, the distance less FX_GAP_M. So a particle today's path
  // draws (plain, or held after it was drawn) is ALWAYS drawn here, and one drawn only here lies less than FX_GAP_M past the plain cut.
  const cut = hf[h + HDR_CUT], dd = hf[h + HDR_DEGRADE_DIST];
  if (!inCut(f, (flags & FLAG_BAND) !== 0 ? Math.max(f(dist - GPU_BAND_GAP_M), 0) : dist, scale, dd, cut)) return false;

  out[EV_X] = rel[0]; out[EV_X + 1] = rel[1]; out[EV_X + 2] = rel[2];
  out[EV_SCALE] = scale;
  out[EV_ALPHA] = alpha;
  out[EV_QUAT] = qx; out[EV_QUAT + 1] = qy; out[EV_QUAT + 2] = qz; out[EV_QUAT + 3] = qw;

  // billboarding (billboard.ts): the viewer is the camera, the origin of these coordinates
  const mode = (flags >>> FLAG_MODE_SHIFT) & FLAG_MODE_MASK;
  if (mode !== DegradeMode.Billboard && mode !== DegradeMode.AroundZ) return true;
  let dx = src[0], dy = src[1], dz = src[2];
  const d2 = dot3(f, dx, dy, dz);
  if (d2 < BILLBOARD_EPS_SQ) return true;
  const dl = f(Math.sqrt(d2));
  dx = f(dx / dl); dy = f(dy / dl); dz = f(dz / dl);
  if (mode === DegradeMode.Billboard) {
    // x = up cross d, up = (0, 1, 0); y = d cross x
    let xx = dz, xz = f(-dx);
    const n2 = f(f(xx * xx) + f(xz * xz));
    if (n2 < BILLBOARD_EPS_SQ) return true;
    const n = f(Math.sqrt(n2));
    xx = f(xx / n); xz = f(xz / n);
    const yx = f(dy * xz), yy = f(f(dz * xx) - f(dx * xz)), yz = f(-f(dy * xx));
    basisToQuat(f, out, xx, 0, xz, yx, yy, yz, dx, dy, dz);
    return true;
  }
  // AroundZ: a = the part's local AC z (render y); x = d with its part along a removed; y = a cross x; columns (y, a, x)
  const axis = evAxis;
  axis[0] = 0; axis[1] = 1; axis[2] = 0;
  qrot(f, qx, qy, qz, qw, axis);
  const ax = axis[0], ay = axis[1], az = axis[2];
  const d = f(f(f(ax * dx) + f(ay * dy)) + f(az * dz));
  let xx = f(dx - f(ax * d)), xy = f(dy - f(ay * d)), xz = f(dz - f(az * d));
  const n2 = dot3(f, xx, xy, xz);
  if (n2 < AXIS_EPS_SQ) return true;
  const n = f(Math.sqrt(n2));
  xx = f(xx / n); xy = f(xy / n); xz = f(xz / n);
  const yx = f(f(ay * xz) - f(az * xy)), yy = f(f(az * xx) - f(ax * xz)), yz = f(f(ax * xy) - f(ay * xx));
  basisToQuat(f, out, yx, yy, yz, ax, ay, az, xx, xy, xz);
  return true;
}

import { EmitterType, ParticleType, type ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';

/**
 * Particle kinematics: the retail client's particle emitter simulation with no scene graph (C4.2, acgl2 M4 prep), extracted
 * unchanged from the three.js renderer's ParticleSystem so both renderers run ONE copy of it. Anchored on the retail client:
 * ParticleEmitter::SetInfo @ 0051ce90, UpdateParticles @ 0051d180, EmitParticle @ 0051d010, ShouldEmitParticle @ 0051c8b0 /
 * ParticleEmitterInfo::ShouldEmitParticle @ 00517420, StopEmitter @ 0051c230, RecordParticleEmission @ 0051c870,
 * Particle::Init @ 0051c930 and Particle::Update @ 0051c290.
 *
 * Everything is plain numbers: vectors and quaternions are `{x, y, z[, w]}` objects, per-particle outputs are Float32 arrays.
 * Vectors are in AC axes (z up) except where named THREE: the parent frame's quaternion and everything written to the output
 * arrays are in three.js axes (y up), because the renderers draw in those; the swap is the same y/z one the old code did.
 * The arithmetic is operation-for-operation what the three.js Vector3 / Quaternion calls it replaces did (`normalize` is a
 * multiply by 1/length, `applyQuaternion` is the same expansion), so the results are identical to the last bit.
 *
 * Randomness comes from the `rng` the sim is constructed with (the three.js renderer hands it its platform random). The
 * draw ORDER is part of the behaviour and is pinned by the golden test: per emission lifespan, final trans, start trans,
 * final scale, start scale, the C, B and A magnitudes, the offset (three components, then its magnitude unless the direction
 * collapsed), then Explode's two angles.
 *
 * The per-step calls allocate nothing (module scratch objects); a particle's state objects are pooled and reused.
 */

export interface ParticleVec3 { x: number; y: number; z: number }
export interface ParticleQuat { x: number; y: number; z: number; w: number }

/** The ParticleEmitterInfo fields the simulation reads (a ParticleEmitterInfo satisfies it). */
export type ParticleEmitterParams = Pick<ParticleEmitterInfo,
  'emitterType' | 'particleType' | 'birthrate' | 'maxParticles' | 'initialParticles' | 'totalParticles' | 'totalSeconds'
  | 'lifespan' | 'lifespanRand' | 'offsetDir' | 'minOffset' | 'maxOffset' | 'a' | 'minA' | 'maxA' | 'b' | 'minB' | 'maxB'
  | 'c' | 'minC' | 'maxC' | 'startScale' | 'finalScale' | 'scaleRand' | 'startTrans' | 'finalTrans' | 'transRand'
  | 'isParentLocal'>;

/** One particle's state (Particle::Init's result), AC axes unless noted. */
export interface ParticleState {
  /** Emitter-elapsed time at spawn. */
  birth: number;
  lifespan: number;
  /** The parent frame's origin at birth (Particle::Init's StartFrame): a non-parent-local particle keeps using it. */
  origin: ParticleVec3;
  /** The parent frame's orientation at birth (THREE axes): the StartFrame a non-parent-local GR particle spins from. */
  quat: ParticleQuat;
  /** The landblock origin of the cell the particle was emitted in (AddPartToShadowCells). */
  cell: ParticleVec3;
  startScale: number;
  finalScale: number;
  startTrans: number;
  finalTrans: number;
  /** Random spawn offset (GetRandomOffset), in the parent frame's world orientation; scaled by `c` for Implode. */
  offset: ParticleVec3;
  /** A / B / C masked per particle type (Particle::Init). */
  a: ParticleVec3;
  b: ParticleVec3;
  c: ParticleVec3;
  /** The degrade level the renderer picked for this particle last frame (-1 = none yet): the character-anchored band holds a finer level until the particle is a gap further (distance rule P7). Not simulation state. */
  degradeLevel: number;
  /** The farthest the particle's position gets from its birth origin over its whole life (m), and its largest scale: what `boundInto` is built from. */
  reach: number;
  maxScale: number;
  /** A permanent index of this pooled state object (its creation order in its emitter): never changed when the state is reused. Not simulation state: a GPU record store keys on it. */
  slot: number;
  /** The simulation's `spawned` count at this particle's birth (1 for the first): live particles are oldest first, so their serials rise along `particles`. */
  serial: number;
}

/** Particle scale clamp (the MINIMUM_SCALE / MAXIMUM_SCALE globals GetRandom*Scale reads). */
const MINIMUM_SCALE = 0.1;
const MAXIMUM_SCALE = 10;

const v3 = (): ParticleVec3 => ({ x: 0, y: 0, z: 0 });

export function newParticleState(): ParticleState {
  return {
    birth: 0, lifespan: 0, origin: v3(), quat: { x: 0, y: 0, z: 0, w: 1 }, cell: v3(),
    startScale: 1, finalScale: 1, startTrans: 0, finalTrans: 0, offset: v3(), a: v3(), b: v3(), c: v3(), degradeLevel: -1, reach: 0, maxScale: 0, slot: 0, serial: 0,
  };
}

/** The GR particle types (4 / 9 / 11) - Particle::Update copies the frame and spins it by C·t. */
export function isSpinningParticleType(t: number): boolean {
  return t === ParticleType.ParabolicLVGAGR || t === ParticleType.ParabolicLVLALR || t === ParticleType.ParabolicGVGAGR;
}

const tmpA = v3(), tmpB = v3(), tmpC = v3();
const tmpRng = v3(), tmpDir = v3();
const tmpAdd = v3();
const tmpV = v3();
const tmpEmit = v3();
const tmpAxis = v3();
const tmpQ: ParticleQuat = { x: 0, y: 0, z: 0, w: 1 };
const IDENTITY: ParticleQuat = { x: 0, y: 0, z: 0, w: 1 };
const NO_OUTPUT = new Float32Array(0);
/** Added to `boundInto`'s radius (m): the outputs are 32 bit floats (4 mm steps at the far edge of the world), the bound is not. */
const BOUND_SLACK_M = 0.05;
/** The kill scan starts this early (s), so rounding of `birth + lifespan` never skips a scan that would have killed. */
const EXPIRY_EARLY_S = 1e-6;

/**
 * AFrame::LocalToGlobalVec for an AC-axes vector, in place: rotate by the parent orientation. The quaternion acts on THREE
 * axes, so the vector is swapped in (x, z, y), rotated (Vector3.applyQuaternion's expansion) and swapped back.
 */
function toGlobalInPlace(v: ParticleVec3, q: ParticleQuat): ParticleVec3 {
  const vx = v.x, vy = v.z, vz = v.y;
  const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);
  const rx = vx + qw * tx + qy * tz - qz * ty;
  const ry = vy + qw * ty + qz * tx - qx * tz;
  const rz = vz + qw * tz + qx * ty - qy * tx;
  v.x = rx; v.y = rz; v.z = ry;
  return v;
}

/** No time or count bound: the emitter lives until its owner stops it (UpdateParticles' freeze case). */
export function isPersistentEmitter(info: Pick<ParticleEmitterParams, 'totalParticles' | 'totalSeconds'>): boolean {
  return info.totalParticles <= 0 && info.totalSeconds <= 0;
}

/** toGlobal for a particle vector: rotated into the parent frame, or left alone for a bare system. */
function globalVec(v: ParticleVec3, hasParent: boolean, q: ParticleQuat): ParticleVec3 { return hasParent ? toGlobalInPlace(v, q) : v; }

function copy3(out: ParticleVec3, v: ParticleVec3): ParticleVec3 { out.x = v.x; out.y = v.y; out.z = v.z; return out; }

/**
 * One emitter's simulation: the counters, the live particles and the per-particle outputs a renderer reads
 * (positions, scales, opacities and part-frame orientations, three.js axes, Float32).
 *
 * The owner drives it: `advance(dt)`, refresh the parent frame (setFrame*), then either `stepActive()` + `updateOutputs()`
 * (the emitter is drawn; an owner whose reader may not look at it marks `outputsStale` instead, and the reader calls `ensureOutputs`) or `stepDegradedOut(dt)` (ParticleEmitter::UpdateParticles' degraded_out branch; the outputs are
 * left as they were). Whether the emitter is degraded out is the owner's call (ShouldDrawParticles needs the viewer).
 */
export class ParticleEmitterSim {
  elapsedTime = 0;
  lastEmitTime = 0;
  totalEmitted = 0;
  /** Emissions RecordParticleEmission counted while degraded out (part of num_particles). */
  recordedEmissions = 0;
  /** StopEmitter / StopParticleEmitter: no new particles; the live ones play out. */
  stopped = false;
  /** The parent frame is gone (loseParent). */
  parentGone = false;
  /** A parent frame has been read at least once (setFrameOrigin). */
  frameValid = false;
  /** Live particles, oldest first; expired ones are compacted out in order. */
  readonly particles: ParticleState[] = [];
  /** Expired particles, reused by the next emission. */
  private readonly pool: ParticleState[] = [];
  /** The parent frame this tick: origin (AC axes), orientation (THREE), landblock origin (AC axes). */
  readonly frameOrigin: ParticleVec3 = v3();
  readonly frameQuat: ParticleQuat = { x: 0, y: 0, z: 0, w: 1 };
  readonly frameCell: ParticleVec3 = v3();
  /** BirthratePerMeter: the emitter origin at the last emission (RecordParticleEmission). */
  lastEmitOrigin: ParticleVec3 | null = null;
  positions: Float32Array;
  scales: Float32Array;
  alphas: Float32Array;
  quats: Float32Array;
  /** The outputs are older than the clock: the owner left them to `ensureOutputs` this step. */
  outputsStale = false;
  /** Particles really made (`totalEmitted` also counts recorded emissions, which make none). */
  spawned = 0;
  /** 1 + the highest `slot` of a live particle; 0 when none lives. */
  liveSlots = 0;
  /** Bumped when a live particle's birth data changes after its birth: a copy of that data (a GPU record) is then out of date. */
  rewriteGen = 0;
  /** State objects made so far: the next one's `slot`. */
  private states = 0;
  /** No live particle reaches its lifespan before this clock time (Infinity: none lives). */
  private nextExpiry = Infinity;
  /** The live particles' birth origins (a parent-local emitter's: their cells only), AC axes: min x y z, max x y z, then the largest `reach` and `maxScale`. It may lag, only ever too large. */
  private readonly bounds = new Float64Array([Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity, 0, 0]);
  /** Particles killed since `bounds` was last taken afresh. */
  private killedSinceBounds = 0;

  /**
   * @param parentOffset the hook's offset (AC axes, the parent's local frame) when a parent frame rides the emitter, null for
   *   a bare system (no frame: the identity).
   */
  constructor(readonly info: ParticleEmitterParams, private readonly rng: () => number, private readonly parentOffset: ParticleVec3 | null) {
    const maxPts = Math.max(info.maxParticles, 1);
    this.positions = new Float32Array(maxPts * 3);
    this.scales = new Float32Array(maxPts);
    this.alphas = new Float32Array(maxPts);
    this.quats = new Float32Array(maxPts * 4);
  }

  /** True when particles are simulated in world space against a parent frame. */
  get hasParent(): boolean { return this.parentOffset !== null; }

  /** The parent's frame origin, in THREE axes (swapped to AC here); marks a frame as read. */
  setFrameOrigin(x: number, y: number, z: number): void {
    this.frameOrigin.x = x; this.frameOrigin.y = z; this.frameOrigin.z = y;
    this.frameValid = true;
  }

  /** The parent's landblock origin, in THREE axes (swapped to AC here). */
  setFrameCell(x: number, y: number, z: number): void {
    this.frameCell.x = x; this.frameCell.y = z; this.frameCell.z = y;
  }

  /** The parent's orientation (THREE axes). */
  setFrameQuat(x: number, y: number, z: number, w: number): void {
    this.frameQuat.x = x; this.frameQuat.y = y; this.frameQuat.z = z; this.frameQuat.w = w;
  }

  /** The parent vanished: the emitter stops. */
  loseParent(): void {
    this.stopped = true;
    this.parentGone = true;
  }

  advance(deltaTime: number): void { this.elapsedTime += deltaTime; }

  /** ParticleManager::StopParticleEmitter @ 0051b7b0 (the StopParticle hook). */
  stop(): void { this.stopped = true; }

  /** No time or count bound (UpdateParticles' freeze case, as against the bounded ageing case). */
  get isPersistent(): boolean { return isPersistentEmitter(this.info); }

  /**
   * ParticleEmitter::num_particles - the live particles plus the emissions recorded while degraded out (RecordParticleEmission
   * counts a particle it never creates, and nothing ever un-counts it).
   */
  get numParticles(): number { return this.particles.length + this.recordedEmissions; }

  /**
   * Stopped and every particle dead - ParticleEmitter::UpdateParticles returns 0 and the manager deletes the emitter. An
   * emitter whose parent is gone has no object left to hold it, so only its real particles keep it.
   */
  get isDone(): boolean {
    return this.stopped && (this.parentGone ? this.particles.length : this.numParticles) === 0;
  }

  /**
   * Whether a particle can still come while the parent frame stays where it is: a per-second emitter until it stops, a per-metre one only while it has
   * yet to answer a move already made.
   */
  canEmitAtRest(): boolean {
    if (this.stopped) return false;
    if (this.info.emitterType !== EmitterType.BirthratePerMeter || !this.frameValid) return true;
    return this.shouldEmitParticle();
  }

  /** The emitter origin (AC axes) = parent frame o hook offset, in the parent's current cell. */
  emitterOriginInto(out: ParticleVec3): ParticleVec3 {
    const off = this.parentOffset!;
    out.x = off.x; out.y = off.y; out.z = off.z;
    toGlobalInPlace(out, this.frameQuat);
    out.x += this.frameOrigin.x; out.y += this.frameOrigin.y; out.z += this.frameOrigin.z;
    out.x += this.frameCell.x; out.y += this.frameCell.y; out.z += this.frameCell.z;
    return out;
  }

  /** ParticleEmitter::InitEnd @ 0051d400: the initial burst (a world-frame emitter whose parent is already gone emits nothing). */
  burst(): void {
    const n = this.hasParent && !this.frameValid ? 0 : Math.min(this.info.initialParticles, this.info.maxParticles);
    for (let i = 0; i < n; i++) this.spawnParticle();
  }

  /**
   * ParticleEmitter::UpdateParticles @ 0051d180, the drawn branch: every live particle dies at the end of its lifespan
   * (KillParticle), then AT MOST ONE particle is emitted (ShouldEmitParticle -> EmitParticle) and the caps are checked
   * (StopEmitter).
   */
  stepActive(): void {
    this.killExpired();
    if (!this.stopped) {
      if (this.shouldEmitParticle()) this.spawnParticle();
      this.stopEmitter();
    }
  }

  /**
   * UpdateParticles' degraded-out branch: the particles are not drawn and
   *  - a persistent emitter (no time or count bound) freezes: every particle's birthtime moves on by deltaTime, so its
   *    lifetime stops advancing (Particle::Update accumulates lifetime for persistent emitters);
   *  - a bounded one keeps ageing its particles and killing the expired, and counts the emissions it would have made without
   *    making them (RecordParticleEmission @ 0051c870 - num_particles and total_emitted grow, last emit time/offset move),
   *    then StopEmitter.
   * A parent that is gone destroyed the emitter with its object: the live particles are dropped.
   */
  stepDegradedOut(deltaTime: number): void {
    if (this.parentGone) {
      for (const p of this.particles) this.pool.push(p);
      this.particles.length = 0;
      this.liveSlots = 0;
      return;
    }
    if (this.isPersistent) {
      for (const p of this.particles) p.birth += deltaTime;
      this.nextExpiry += deltaTime;
      if (this.particles.length > 0) this.rewriteGen++;
      return;
    }
    this.killExpired();
    if (this.stopped) return;
    if (this.shouldEmitParticle()) this.recordParticleEmission();
    this.stopEmitter();
  }

  /**
   * The persistent freeze without the walk over the particles, for an owner that has NOT advanced the clock this tick: instead of the clock and every birth moving on
   * by `deltaTime`, neither moves and `lastEmitTime` moves back. A persistent emitter reads only differences of times (age = elapsed - birth, the emission interval =
   * elapsed - lastEmitTime; it has no total-seconds to compare the clock with), so it behaves as `advance` + `stepDegradedOut` does, up to float rounding.
   */
  holdFrozen(deltaTime: number): void {
    if (this.parentGone) { this.stepDegradedOut(deltaTime); return; }
    this.lastEmitTime -= deltaTime;
  }

  /** The emitter will never step or be drawn again (stopped, no live particle): the output arrays and the particle pool go; the counters stay. */
  releaseBuffers(): void {
    this.positions = this.scales = this.alphas = this.quats = NO_OUTPUT;
    this.pool.length = 0;
  }

  /** KillParticle for every live particle: lifetime >= lifespan. One stable compaction pass; dead ones go back to the pool. Nothing to do before `nextExpiry`. */
  private killExpired(): void {
    if (this.elapsedTime < this.nextExpiry - EXPIRY_EARLY_S) return;
    const ps = this.particles;
    let w = 0, next = Infinity, top = 0;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      if (this.elapsedTime - p.birth >= p.lifespan) { this.pool.push(p); continue; }
      ps[w++] = p;
      const end = p.birth + p.lifespan;
      if (end < next) next = end;
      if (p.slot >= top) top = p.slot + 1;
    }
    this.liveSlots = top;
    this.nextExpiry = next;
    this.killedSinceBounds += ps.length - w;
    ps.length = w;
    // A trail's old birth origins leave the bound once enough of its particles are gone: the walk is paid for by the kills.
    if (w === 0 || this.killedSinceBounds > w) this.retakeBounds();
  }

  private retakeBounds(): void {
    const b = this.bounds;
    b[0] = b[1] = b[2] = Infinity; b[3] = b[4] = b[5] = -Infinity; b[6] = b[7] = 0;
    this.killedSinceBounds = 0;
    for (let i = 0; i < this.particles.length; i++) this.growBounds(this.particles[i]);
  }

  private growBounds(p: ParticleState): void {
    const b = this.bounds, c = p.cell, o = p.origin;
    let x = c.x, y = c.y, z = c.z;
    if (!this.info.isParentLocal) { x += o.x; y += o.y; z += o.z; }
    if (x < b[0]) b[0] = x; if (y < b[1]) b[1] = y; if (z < b[2]) b[2] = z;
    if (x > b[3]) b[3] = x; if (y > b[4]) b[4] = y; if (z > b[5]) b[5] = z;
    if (p.reach > b[6]) b[6] = p.reach;
    if (p.maxScale > b[7]) b[7] = p.maxScale;
  }

  /**
   * A sphere (x, y, z, radius; three.js axes) that holds every live particle's mesh at the current clock and frame, without a walk over the particles. `reach[0]` is the farthest the
   * mesh gets from a particle's position at scale 1. Too large rather than too small. Only for an emitter with a live particle. Arrays in and out: allocates nothing.
   */
  boundInto(out: Float64Array, reach: ArrayLike<number>): void {
    const b = this.bounds;
    const hx = (b[3] - b[0]) * 0.5, hy = (b[4] - b[1]) * 0.5, hz = (b[5] - b[2]) * 0.5;
    let x = b[0] + hx, y = b[1] + hy, z = b[2] + hz;
    if (this.hasParent && this.info.isParentLocal) { x += this.frameOrigin.x; y += this.frameOrigin.y; z += this.frameOrigin.z; }
    out[0] = x; out[1] = z; out[2] = y;
    out[3] = Math.sqrt(hx * hx + hy * hy + hz * hz) + b[6] + b[7] * reach[0] + BOUND_SLACK_M;
  }

  /** `reach` and `maxScale` of a particle just made: `positionOf`'s terms, each at its largest over [0, lifespan]. */
  private measureReach(p: ParticleState): void {
    const L = p.lifespan, o = p.offset, a = p.a, b = p.b, c = p.c;
    const A = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z), B = Math.sqrt(b.x * b.x + b.y * b.y + b.z * b.z), C = Math.sqrt(c.x * c.x + c.y * c.y + c.z * c.z);
    let r = Math.sqrt(o.x * o.x + o.y * o.y + o.z * o.z);
    switch (this.info.particleType) {
      case ParticleType.LocalVelocity:
      case ParticleType.GlobalVelocity:
        r += A * L;
        break;
      case ParticleType.ParabolicLVGA:
      case ParticleType.ParabolicLVLA:
      case ParticleType.ParabolicGVGA:
      case ParticleType.ParabolicLVGAGR:
      case ParticleType.ParabolicLVLALR:
      case ParticleType.ParabolicGVGAGR:
        r += A * L + B * L * L * 0.5;
        break;
      case ParticleType.Swarm:
        r += A * L + C;
        break;
      case ParticleType.Explode:
        r += (C * Math.abs(a.x) + B * L + Math.abs(a.z)) * L;
        break;
      case ParticleType.Implode:
        r += C + B * L * L;
        break;
      default: // Still, and positionOf's own default: the offset alone
        break;
    }
    p.reach = r;
    p.maxScale = p.startScale > p.finalScale ? p.startScale : p.finalScale;
  }

  /**
   * ParticleEmitter::ShouldEmitParticle @ 0051c8b0 -> ParticleEmitterInfo::ShouldEmitParticle @ 00517420: not past the total,
   * below max_particles, and - per second - more than `birthrate` seconds since the last emission, or - per metre - the
   * emitter moved more than `birthrate` metres since it (squared compare). Only an emitter riding a moving parent ever moves.
   */
  private shouldEmitParticle(): boolean {
    const info = this.info;
    if (info.totalParticles > 0 && this.totalEmitted >= info.totalParticles) return false;
    if (this.numParticles >= info.maxParticles) return false;
    if (info.emitterType === EmitterType.BirthratePerSec) {
      return this.elapsedTime - this.lastEmitTime > info.birthrate;
    }
    if (info.emitterType === EmitterType.BirthratePerMeter) {
      if (!this.hasParent || !this.frameValid) return false;
      const here = this.emitterOriginInto(tmpEmit);
      const last = this.lastEmitOrigin;
      if (!last) return true;
      const dx = here.x - last.x, dy = here.y - last.y, dz = here.z - last.z;
      return dx * dx + dy * dy + dz * dz > info.birthrate * info.birthrate;
    }
    return false;
  }

  /** ParticleEmitter::StopEmitter @ 0051c230: stop past total_seconds or at total_particles. */
  private stopEmitter(): void {
    if (this.stopped) return;
    const info = this.info;
    if (info.totalSeconds > 0 && this.elapsedTime > info.totalSeconds) this.stopped = true;
    if (info.totalParticles > 0 && this.totalEmitted >= info.totalParticles) this.stopped = true;
  }

  /** RecordParticleEmission @ 0051c870: an emission counted but not made. */
  private recordParticleEmission(): void {
    this.recordedEmissions++;
    this.totalEmitted++;
    this.lastEmitTime = this.elapsedTime;
    if (this.hasParent && this.frameValid) this.recordEmitOrigin();
  }

  private recordEmitOrigin(): void {
    this.emitterOriginInto(this.lastEmitOrigin ??= v3());
  }

  /**
   * ParticleEmitterInfo::GetRandomOffset @ 005174a0 - a random direction perpendicular to offsetDir, magnitude
   * min + (max - min)·rand(0,1). (ACE's port collapses the magnitude to maxOffset·rand; the retail client does not.)
   */
  private randomOffset(out: ParticleVec3): ParticleVec3 {
    const info = this.info, rng = this.rng;
    const r = tmpRng;
    r.x = rng() * 2 - 1;
    r.y = rng() * 2 - 1;
    r.z = rng() * 2 - 1;
    const dir = tmpDir;
    dir.x = info.offsetDir.x; dir.y = info.offsetDir.y; dir.z = info.offsetDir.z;
    const dot = r.x * dir.x + r.y * dir.y + r.z * dir.z;
    dir.x *= dot; dir.y *= dot; dir.z *= dot;
    out.x = r.x - dir.x; out.y = r.y - dir.y; out.z = r.z - dir.z;
    const lenSq = out.x * out.x + out.y * out.y + out.z * out.z;
    if (lenSq < 1e-10) { out.x = 0; out.y = 0; out.z = 0; return out; }
    const inv = 1 / (Math.sqrt(lenSq) || 1);
    out.x *= inv; out.y *= inv; out.z *= inv;
    const mag = (info.maxOffset - info.minOffset) * rng() + info.minOffset;
    out.x *= mag; out.y *= mag; out.z *= mag;
    return out;
  }

  /** ParticleEmitter::EmitParticle @ 0051d010 -> Particle::Init @ 0051c930. */
  private spawnParticle(): void {
    const birthTime = this.elapsedTime;
    const info = this.info, rng = this.rng;
    let p = this.pool.pop();
    if (p === undefined) { p = newParticleState(); p.slot = this.states++; }
    p.serial = ++this.spawned;
    if (p.slot >= this.liveSlots) this.liveSlots = p.slot + 1;
    p.degradeLevel = -1; // a recycled particle has no level history

    // EmitParticle's draw order: lifespan, final/start trans, final/start scale, C, B, A, offset.
    const lifespan = Math.max(0, info.lifespan + (rng() * 2 - 1) * info.lifespanRand);
    // GetRandom{Start,Final}Trans @ 00517170/005171c0: +-transRand, clamped to [0, 1]; GetRandom{Start,Final}Scale
    // @ 005170d0/00517120: +-scaleRand, clamped to [0.1, 10]. Inlined (no helper returning a double, which would box it).
    p.finalTrans = Math.min(Math.max((rng() * 2 - 1) * info.transRand + info.finalTrans, 0), 1);
    p.startTrans = Math.min(Math.max((rng() * 2 - 1) * info.transRand + info.startTrans, 0), 1);
    p.finalScale = Math.min(Math.max((rng() * 2 - 1) * info.scaleRand + info.finalScale, MINIMUM_SCALE), MAXIMUM_SCALE);
    p.startScale = Math.min(Math.max((rng() * 2 - 1) * info.scaleRand + info.startScale, MINIMUM_SCALE), MAXIMUM_SCALE);
    // GetRandomA/B/C: vector * (min + rand*(max-min))
    const c = tmpC; c.x = info.c.x; c.y = info.c.y; c.z = info.c.z;
    { const m = (info.maxC - info.minC) * rng() + info.minC; c.x *= m; c.y *= m; c.z *= m; }
    const b = tmpB; b.x = info.b.x; b.y = info.b.y; b.z = info.b.z;
    { const m = (info.maxB - info.minB) * rng() + info.minB; b.x *= m; b.y *= m; b.z *= m; }
    const a = tmpA; a.x = info.a.x; a.y = info.a.y; a.z = info.a.z;
    { const m = (info.maxA - info.minA) * rng() + info.minA; a.x *= m; a.y *= m; a.z *= m; }
    const offset = this.randomOffset(p.offset);

    // Particle::Init: StartFrame = the parent (or its part) frame now;
    // Offset = StartFrame.localtoglobalvec(ParentOffset + random offset).
    // Without a parent frame (a bare system) the frame is the identity.
    const hasParent = this.hasParent;
    if (hasParent) {
      const off = this.parentOffset!;
      offset.x += off.x; offset.y += off.y; offset.z += off.z;
      toGlobalInPlace(offset, this.frameQuat);
      copy3(p.origin, this.frameOrigin);
      p.quat.x = this.frameQuat.x; p.quat.y = this.frameQuat.y; p.quat.z = this.frameQuat.z; p.quat.w = this.frameQuat.w;
      // AddPartToShadowCells @ 00510e00: the part keeps this cell for life.
      copy3(p.cell, this.frameCell);
      // RecordParticleEmission: last_emit_offset = the emitter's position.
      this.recordEmitOrigin();
    } else {
      p.origin.x = 0; p.origin.y = 0; p.origin.z = 0;
      p.quat.x = 0; p.quat.y = 0; p.quat.z = 0; p.quat.w = 1;
      p.cell.x = 0; p.cell.y = 0; p.cell.z = 0;
    }

    // Particle::Init's per-type switch, fall-throughs included: the local (LV / LVLA) vectors rotate into the start frame,
    // the global ones and the swarm's B/C stay as authored. Unlisted vectors stay 0.
    const A = p.a, B = p.b, C = p.c;
    A.x = 0; A.y = 0; A.z = 0; B.x = 0; B.y = 0; B.z = 0; C.x = 0; C.y = 0; C.z = 0;
    const q = this.frameQuat;
    switch (info.particleType) {
      case ParticleType.Still:
        break;
      case ParticleType.ParabolicLVGAGR: // C, then falls into LVGA
        copy3(C, c);
      // falls through
      case ParticleType.ParabolicLVGA: // B, then falls into LocalVelocity
        copy3(B, b);
      // falls through
      case ParticleType.LocalVelocity:
        copy3(A, globalVec(a, hasParent, q));
        break;
      case ParticleType.Swarm:
        copy3(A, globalVec(a, hasParent, q)); copy3(B, b); copy3(C, c);
        break;
      case ParticleType.Explode: {
        copy3(A, a); copy3(B, b);
        // Random direction on a sphere, component-scaled by c, normalized (the z component is sin(po)·c.z - no cos(po) factor).
        const ra = rng() * 2 * Math.PI - Math.PI;
        const po = rng() * 2 * Math.PI - Math.PI;
        const rb = Math.cos(po);
        C.x = Math.cos(ra) * c.x * rb; C.y = Math.sin(ra) * c.y * rb; C.z = Math.sin(po) * c.z;
        const lenSq = C.x * C.x + C.y * C.y + C.z * C.z;
        if (lenSq < 1e-10) { C.x = 0; C.y = 0; C.z = 0; } else {
          const inv = 1 / (Math.sqrt(lenSq) || 1);
          C.x *= inv; C.y *= inv; C.z *= inv;
        }
        break;
      }
      case ParticleType.Implode:
        copy3(A, a); copy3(B, b);
        offset.x *= c.x; offset.y *= c.y; offset.z *= c.z;
        copy3(C, offset);
        break;
      case ParticleType.ParabolicLVLALR: // C (rotated), then falls into LVLA
        copy3(C, globalVec(c, hasParent, q));
      // falls through
      case ParticleType.ParabolicLVLA:
        copy3(B, globalVec(b, hasParent, q));
        copy3(A, globalVec(a, hasParent, q));
        break;
      case ParticleType.ParabolicGVGAGR: // C, then falls into GVGA
        copy3(C, c);
      // falls through
      case ParticleType.ParabolicGVGA: // B, then falls into GlobalVelocity
        copy3(B, b);
      // falls through
      case ParticleType.GlobalVelocity:
        copy3(A, a);
        break;
      default:
        copy3(A, a); copy3(B, b); copy3(C, c);
        break;
    }

    p.birth = birthTime;
    p.lifespan = Math.max(lifespan, 0.01);
    this.particles.push(p);
    this.measureReach(p);
    this.growBounds(p);
    const end = p.birth + p.lifespan;
    if (end < this.nextExpiry) this.nextExpiry = end;
    this.totalEmitted++;
    this.lastEmitTime = birthTime;
  }

  /**
   * A particle's position at its lifetime (Particle::Update @ 0051c290), AC axes, before the parent frame's origin: closed-form
   * by lifetime, exact at any frame rate. The GR types move exactly like their parabolic bases (C spins the part's frame -
   * orientationOf).
   */
  private positionOf(p: ParticleState, out: ParticleVec3): ParticleVec3 {
    const t = this.elapsedTime - p.birth;
    switch (this.info.particleType) {
      case ParticleType.Still:
        return copy3(out, p.offset);
      case ParticleType.LocalVelocity:
      case ParticleType.GlobalVelocity:
        copy3(out, p.a); out.x *= t; out.y *= t; out.z *= t;
        out.x += p.offset.x; out.y += p.offset.y; out.z += p.offset.z;
        return out;
      case ParticleType.ParabolicLVGA:
      case ParticleType.ParabolicLVLA:
      case ParticleType.ParabolicGVGA:
      case ParticleType.ParabolicLVGAGR:
      case ParticleType.ParabolicLVLALR:
      case ParticleType.ParabolicGVGAGR: {
        // offset + A·t + B·t²/2
        const s = t * t * 0.5;
        copy3(out, p.b); out.x *= s; out.y *= s; out.z *= s;
        out.x += p.a.x * t; out.y += p.a.y * t; out.z += p.a.z * t;
        out.x += p.offset.x; out.y += p.offset.y; out.z += p.offset.z;
        return out;
      }
      case ParticleType.Swarm:
        // A·t + (cos(B.x t)·C.x, sin(B.y t)·C.y, cos(B.z t)·C.z) + offset - an orbit of radius C.
        out.x = p.a.x * t + Math.cos(p.b.x * t) * p.c.x + p.offset.x;
        out.y = p.a.y * t + Math.sin(p.b.y * t) * p.c.y + p.offset.y;
        out.z = p.a.z * t + Math.cos(p.b.z * t) * p.c.z + p.offset.z;
        return out;
      case ParticleType.Explode:
        // x/y: (C·A.x + B·t)·t; z also carries A.z: (C.z·A.x + B.z·t + A.z)·t
        out.x = (p.c.x * p.a.x + p.b.x * t) * t + p.offset.x;
        out.y = (p.c.y * p.a.x + p.b.y * t) * t + p.offset.y;
        out.z = (p.c.z * p.a.x + p.b.z * t + p.a.z) * t + p.offset.z;
        return out;
      case ParticleType.Implode: {
        // cos(A.x·t)·C + B·t² + offset
        const k = Math.cos(p.a.x * t);
        copy3(out, p.c); out.x *= k; out.y *= k; out.z *= k;
        const tt = t * t;
        out.x += p.b.x * tt; out.y += p.b.y * tt; out.z += p.b.z * tt;
        out.x += p.offset.x; out.y += p.offset.y; out.z += p.offset.z;
        return out;
      }
      default:
        return copy3(out, p.offset);
    }
  }

  /**
   * The particle part's frame orientation (THREE axes) - Particle::Update @ 0051c290. Only the GR types (4 / 9 / 11) write the
   * part's frame: the parent frame (parent-local) or the StartFrame, then `Frame::rotate(C·t)` @ 004525b0 - C·t taken as a
   * rotation vector in THAT frame's local axes (localtoglobal, then Frame::grotate @ 005357a0 premultiplies the axis-angle
   * quaternion). Every other type only moves the part's origin, so its frame stays the identity: world axes (system axes for a
   * bare system). The AC to three swap is a reflection, so the rotation is about (C.x, C.z, C.y) by -|C|·t.
   * `frameQuat` is the parent's CURRENT frame (THREE), `hasParent` whether a parent frame rides the emitter.
   */
  private orientationOf(p: ParticleState, out: ParticleQuat): ParticleQuat {
    const info = this.info, hasParent = this.hasParent, frameQuat = this.frameQuat;
    const t = this.elapsedTime - p.birth;
    if (!isSpinningParticleType(info.particleType)) { out.x = 0; out.y = 0; out.z = 0; out.w = 1; return out; }
    const base = hasParent ? (info.isParentLocal ? frameQuat : p.quat) : IDENTITY;
    const axis = tmpAxis;
    axis.x = p.c.x; axis.y = p.c.z; axis.z = p.c.y;
    const rate = Math.sqrt(axis.x * axis.x + axis.y * axis.y + axis.z * axis.z);
    // grotate ignores a rotation vector below F_EPSILON (0.0002).
    if (rate * t < 0.0002) { out.x = base.x; out.y = base.y; out.z = base.z; out.w = base.w; return out; }
    const inv = 1 / rate;
    axis.x *= inv; axis.y *= inv; axis.z *= inv;
    const angle = -rate * t;
    const half = angle / 2, s = Math.sin(half);
    const sx = axis.x * s, sy = axis.y * s, sz = axis.z * s, sw = Math.cos(half);
    // out = base * spin (Quaternion.multiplyQuaternions)
    const qax = base.x, qay = base.y, qaz = base.z, qaw = base.w;
    out.x = qax * sw + qaw * sx + qay * sz - qaz * sy;
    out.y = qay * sw + qaw * sy + qaz * sx - qax * sz;
    out.z = qaz * sw + qaw * sz + qax * sy - qay * sx;
    out.w = qaw * sw - qax * sx - qay * sy - qaz * sz;
    return out;
  }

  /** The outputs at the current clock and frame, worked out now if the owner's last step left them (`outputsStale`). */
  ensureOutputs(): void { if (this.outputsStale) this.updateOutputs(); }

  /**
   * Particle::Update for every live particle: position, orientation, scale, translucency, into the output arrays (three.js
   * axes). A parent-local particle rides the parent's CURRENT origin; any other keeps its StartFrame origin (it stays where it
   * was emitted); the frame is local to the particle's stamped cell (zero unless the frame source stamps cells). Kinematics run
   * in AC space (z up) because the emitter's offsetDir/A/B/C come straight from the DAT and the closed forms are per-axis;
   * the swap to three.js (y up) happens only on the way out.
   */
  updateOutputs(): void {
    this.outputsStale = false;
    const info = this.info;
    const v = tmpV;
    const q = tmpQ;
    const ps = this.particles;
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i];
      this.positionOf(p, v);
      if (this.hasParent) {
        const o = info.isParentLocal ? this.frameOrigin : p.origin;
        v.x += o.x; v.y += o.y; v.z += o.z;
        v.x += p.cell.x; v.y += p.cell.y; v.z += p.cell.z;
      }
      this.positions[i * 3] = v.x;
      this.positions[i * 3 + 1] = v.z;
      this.positions[i * 3 + 2] = v.y;
      this.orientationOf(p, q);
      this.quats[i * 4] = q.x; this.quats[i * 4 + 1] = q.y; this.quats[i * 4 + 2] = q.z; this.quats[i * 4 + 3] = q.w;
      const k = Math.min((this.elapsedTime - p.birth) / p.lifespan, 1);
      this.scales[i] = p.startScale + (p.finalScale - p.startScale) * k;
      this.alphas[i] = Math.max(0, Math.min(1, 1 - (p.startTrans + (p.finalTrans - p.startTrans) * k)));
    }
  }
}

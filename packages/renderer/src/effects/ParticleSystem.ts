import type { ParticleEmitterInfo } from '@ac/dat-parser/file-types/ParticleEmitterInfo.js';
import { ParticleEmitterSim } from '@ac/world-geom/particleKinematics.js';
import { LAND_CELL_SIZE, MAX_CELL_2D_DEGRADE_DISTANCE } from '@ac/world-geom/degrade.js';
import { FX_GAP_M } from '@ac/world-geom/fxDistance.js';
import { offCameraParticlesOn } from '../dreamweave/perf/offCameraParticles.js';
import { particleMaxDegradeDistance, type ParticleGfx } from './ParticleGfx.js';
import { BLOCK_M, landCellInView, particleCullStats, particleViewFreezeOn } from '../dreamweave/perf/particleCull.js';
import { effectsFrozenCheapOn } from '../dreamweave/perf/frozenEmitters.js';

/** Sprite rendering options for a particle system (resolveEmitterSprite). */
export interface ParticleSpriteOptions {
  /**
   * The emitter's HW GfxObj as drawable geometry + its degrade chain — what
   * every particle draws (VISUAL.particles-oriented-quads). Absent: a
   * billboarded `sizeScale` square textured with `map`.
   */
  gfx?: ParticleGfx | null;
  /** Level-0 surface texture (also the fallback square's texture). */
  map?: object | null;
  /** Level-0 surface Additive bit (0x10000) — additive blending. */
  additive?: boolean;
  /** The HW GfxObj's largest axis extent (m) — the fallback square's size. */
  sizeScale?: number;
}

/**
 * What the particles are drawn against this frame — Render::viewer_pos and
 * the degrade preferences GfxObjDegradeInfo::get_degrade reads.
 */
export interface ParticleView {
  /** Render::viewer_pos (the camera), world space (the renderer's Y-up frame). */
  viewer: { x: number; y: number; z: number };
  /**
   * The character's position [x, feet y, z] (the distance anchor's `char`), or absent (before login, Map View): the degrade-distance freeze measures from it, with a band
   * (it ends FX_GAP_M past the emitter's degrade distance and starts at it), instead of from `viewer`, so turning the camera on its boom freezes or thaws nothing.
   * The in-view half of the freeze is the camera's and does not read this.
   */
  anchor?: ArrayLike<number>;
  /** Render::s_rDegradeDistance (Config "Degrade Distance", default 50). */
  degradeDistance?: number;
  /** deg_mul / s_rUserSuppliedDegradeBias (default 0). */
  bias?: number;
  /** Render::particle_distance_2dsq (startup 16). */
  particleDistance2dSq?: number;
  /** Render::force_level (−1 = off). */
  forceLevel?: number;
  /** degrades_disabled. */
  disabled?: boolean;
  /**
   * The world camera record's frustum planes for this frame (CameraRecord.frustum, three.js world space), refreshed by the owner before update(). Read by the in-view half
   * of ShouldDrawParticles (dreamweave/perf/particleCull.ts); absent, every emitter counts as in view.
   */
  frustum?: ArrayLike<number>;
  /**
   * One landblock's terrain z range (m), or null while that block is not known (not loaded): the cell box the in-view test clips over
   * (retail clips the cell prism over its block's [min_zval, max_zval]). Absent, every cell gets the loose fallback box. Block (bx, by) is
   * three.js world (floor(x / 192), floor(z / 192)).
   */
  blockZRange?(blockX: number, blockY: number): { min: number; max: number } | null;
}

/**
 * The frame a DAT emitter rides — retail's ParticleEmitter::SetParenting
 * @ 0051c190: the emitter object is parented to its owner (or to the owner's
 * part `part_index`) at the hook's offset, so it follows the hand / the
 * creature as they animate. Particles are then simulated in WORLD space
 * (Particle::Init @ 0051c930 / Particle::Update @ 0051c290).
 */
export interface ParticleFrameSource {
  /**
   * Write the parent frame's CURRENT world position + orientation (the
   * renderer's Y-up axes); return false once the parent is gone (the emitter then stops).
   */
  getFrame(outPos: { x: number; y: number; z: number }, outQuat: { x: number; y: number; z: number; w: number }): boolean;
  /** 'record' for a source that reads an object record (C5b); absent for one that follows a node (the front door preview's figure). Diagnostics: the live census counts them. */
  readonly kind?: 'record';
  /** The emitter is disposed: a source that holds a claim on its parent (a part-frame request on an object record, C5b) gives it up. Called once. */
  release?(): void;
  /** The hook's offset origin (ParentOffset), AC axes, in the parent's local frame. */
  offset: { x: number; y: number; z: number };
  /**
   * Whether the parent sits in an outdoor LAND cell — RenderDeviceD3D::
   * UpdateObjCell hands such a cell's 2-D viewer distance to every object
   * in it beyond MAX_CELL_2D_DEGRADE_DISTANCE (the particle object too).
   */
  inLandCell?(): boolean;
  /**
   * Whether the parent is drawn in an env cell's pass (PView::DrawCells,
   * useSunlightSet(0): no sun, the pool lights) — the particle object is in
   * its parent's cell, so its parts are lit the same way.
   */
  inCell?(): boolean;
  /**
   * The full cell id (landblock << 16 | cell index) the parent object's emitters are judged by this frame, 0 when unknown or never judged (a projectile) (an object the page does not
   * track a cell for, a bare frame). The particle object is in its parent's cell (CPhysicsObj::set_parent @ 00515b50), so PView::DrawCells
   * draws its parts only when it draws that cell (DrawObjCell @ 005a1a40); dreamweave/perf/unreachedEmitters.ts reads this for that rule.
   */
  ownerCell?(): number;
  /**
   * The full id of the env cell this emitter's draw pass follows (acgl2: the indoor view draws another building's cells, and so their emitters, with the landscape), 0 = none. A server
   * object's is its `ownerCell`; a cell stab's script anchor has one too (`ObjectRecord.passCell`), which `ownerCell` leaves 0 so the unreached-emitter judge never sees it.
   */
  passCell?(): number;
  /**
   * The world origin (three.js) of the landblock the frame is expressed in;
   * when present, getFrame returns the frame LOCAL to that landblock.
   * VISUAL.night-sky-vs-retail.a — a particle part keeps the cell its object
   * was in when it was emitted: CPhysicsObj::AddPartToShadowCells @ 00510e00
   * stamps `part->pos.objcell_id = cell->id`, Particle::Update @ 0051c290
   * rewrites only the frame origin, and calc_draw_frame @ 0050dfa0 draws the
   * part at that stamped cell. The particle object itself (its distance and
   * heading) is in the parent's CURRENT cell. Absent: frames are world
   * frames and nothing is stamped.
   */
  cellOrigin?(out: { x: number; y: number; z: number }): void;
  /**
   * The parent object's mesh was rebuilt (an ObjDesc change, or a streamed
   * GfxObj arriving after the first build): follow the matching node under
   * `to` instead of the one under `from`. Retail swaps only the part array's
   * parts (CPhysicsObj::DoObjDescChanges @ 0050fa30); the emitter keeps its
   * parent object and part index.
   */
  rebind?(from: object, to: object): void;
}

/**
 * GameSky::Draw @ 00506ff0 for a sky object's emitter: the particles are
 * drawn in the sky pass with DEPTHTEST_ALWAYS under `Render::zfar × 4`.
 * `viewScale` maps that frustum onto ours the way the sky domes do
 * (SkyboxRenderer SKY_OBJ_SCALE): the draw is scaled about the viewer, which
 * leaves the projection unchanged. `afterWorld` = after_sky_cell (props&1),
 * drawn over the world; otherwise before it, in sky object order.
 */
export interface ParticleSkyPass {
  renderOrder: number;
  afterWorld: boolean;
  viewScale: number;
}

/**
 * ParticleSystem - runtime particle emitter driven by ParticleEmitterInfo data. It is the SIMULATION and the retail draw gates of one emitter; it draws nothing.
 * acgl2 is the only drawer (`adoptionSource`: the emitter's DAT info and this class's `sim`, which acgl2 lays out as instances); a system acgl2 cannot take
 * (no parent frame, a sky-pass one) is absent.
 *
 * ACE-exact (FAITHFUL.604), anchored against
 * reference/ACE/Source/ACE.Server/Physics/Particles/:
 *
 * - `birthrate` is the INTERVAL between emissions in seconds, not a rate:
 *   ParticleEmitterInfo.ShouldEmitParticle emits when
 *   `CurrentTime - lastEmitTime > Birthrate`. (The previous implementation
 *   computed `interval = 1/birthrate`, so a fast 0.05s emitter emitted once
 *   every 20s and vice versa.)
 * - Spawn offsets are random directions PERPENDICULAR to `offsetDir`
 *   (GetRandomOffset: rng - offsetDir·dot), scaled by `maxOffset * rand`.
 * - A/B/C are randomized once per particle (GetRandomA/B/C) and masked by
 *   particleType (Particle.Init): e.g. the GR parabolic types (4/9/11) keep
 *   C as the part-frame rotation rate.
 * - Positions are CLOSED-FORM by lifetime (Particle.Update), not Euler
 *   integration - exact at any frame rate (the old integrator drifted at
 *   the capture tab's ~12fps).
 * - `startTrans/finalTrans` are TRANSLUCENCY (1 = invisible), matching
 *   PhysicsPart.SetTranslucency and Surface.translucency semantics; opacity
 *   is `1 - trans`. (Previously read as opacity, inverting every fade.)
 * - Scale/translucency interpolate linearly by `min(lifetime/lifespan, 1)`.
 *
 * The draw rules that stay here are the ones that decide whether an emitter UPDATES and whether it counts as drawn: CPhysicsObj::ShouldDrawParticles
 * (the degrade distance, and DreamWeave's in-view freeze of persistent outdoor emitters) as `isDegradedOut`, which acgl2's adopter hands over as `drawn`.
 */
/**
 * Systems drawn with an untextured white surface (no sprite, or a texture that
 * was not resident): the streaming A/B gate compares this against whole DATs
 * (tools/streaming-ab.ts noWhiteParticles). On globalThis for the harness.
 */
export const particleStats = { whiteFallback: 0 };
(globalThis as { __acParticleStats?: typeof particleStats }).__acParticleStats = particleStats;

/**
 * A system's handle (C5c: it replaces the empty three `Group` every system used to hang in the scene; nothing is added to a scene graph any more). `visible` is the owner's
 * hide flag (a hidden static, a suspended object, the unreached-cell gate's draw-only hide), which acgl2's adopter reads as `drawn`; `userData.frozenBy` is the census tag
 * (`PARTICLE_CENSUS_JS`); `position` is a bare system's origin (a system with no parent frame, which only a test builds).
 */
export class ParticleNode {
  name = '';
  visible = true;
  readonly userData: { frozenBy?: 'distance' | 'view'; [key: string]: unknown } = {};
  readonly position = { x: 0, y: 0, z: 0 };
}

export class ParticleSystem {
  /**
   * The emitter's simulation (@ac/world-geom particleKinematics - shared with the acgl2 renderer): the counters, the live
   * particles and the per-particle outputs. This class owns the parent frame read and the viewer-dependent gate.
   */
  private readonly sim: ParticleEmitterSim;
  private disposed = false;
  /** Out of SpellEffects' list for good (`reap`). */
  private reaped = false;
  /** The acgl2 adopter's entry for this system (dreamweave/acgl2/worldParticles.ts keeps it here so a frozen emitter costs no lookup); nothing else reads it. */
  drawEntry: unknown = null;
  /** The emitter's DAT info (what acgl2 builds its draw model from, `adoptionSource`). */
  private readonly info: ParticleEmitterInfo;
  /** The system's handle: the owner's hide flag (`visible`) and the census tags live on it. It is no scene node (C5c): nothing in a scene graph holds a system, and it draws nothing. */
  private readonly root = new ParticleNode();
  /** ShouldDrawParticles said no on the last update (beyond the degrade distance, or a persistent emitter whose land cell is out of view). */
  private degradedOut = false;
  private readonly maxDegradeDistance: number;
  private view: ParticleView | null = null;
  private frameSource: ParticleFrameSource | null;
  /** The frame source's getFrame target; copied into the simulation's parent frame (AC-axes origin there, the renderer's Y-up quaternion). */
  private readonly frameQuat = { x: 0, y: 0, z: 0, w: 1 };
  /** GameSky::Draw's sky pass for a sky object's emitter (null = the world pass). A sky-pass system is never adopted. */
  private skyPass: ParticleSkyPass | null = null;

  /** `_color` is the retired material tint (acgl2 draws the DAT surface); the parameter stays so every call site keeps its shape until the parent-from-record unit (C5b) changes the constructor. */
  constructor(info: ParticleEmitterInfo, _color = 0xffffff, sprite?: ParticleSpriteOptions, frameSource?: ParticleFrameSource) {
    this.info = info;
    this.frameSource = frameSource ?? null;
    this.sim = new ParticleEmitterSim(info, () => Math.random(), this.frameSource ? this.frameSource.offset : null);
    if (this.frameSource) this.readFrame();

    // Only the degrade chain matters here (the emitter's degrade distance). No chain = the synthetic fallback square, which is never degraded (fallbackParticleGfx).
    const gfx = sprite?.gfx ?? null;
    if (gfx) {
      if (gfx.gfxObjs.some((subs) => subs.some((sub) => !sub.surface.map && sub.surface.color === 0xffffff))) particleStats.whiteFallback++;
      this.maxDegradeDistance = particleMaxDegradeDistance(gfx.degrades);
    } else {
      if (!sprite?.map) particleStats.whiteFallback++;
      this.maxDegradeDistance = Infinity;
    }

    // Initial burst - ParticleEmitter::InitEnd @ 0051d400 emits
    // initial_particles (ACE's port emits TotalParticles instead). A world-
    // frame emitter whose parent is already gone emits nothing.
    this.sim.burst();
    this.sim.updateOutputs();
  }

  /** The system's handle (the owner's visibility flag and the census tags; it is no scene node). */
  get handle(): ParticleNode {
    return this.root;
  }

  /**
   * Mark this emitter as a sky object's (GameSky::Draw's sky pass), set once right after construction. acgl2 draws the sky objects' emitters in its own sky layers,
   * so a sky-pass system is never adopted (`adoptionSource`).
   */
  setSkyPass(pass: ParticleSkyPass): void {
    this.skyPass = { ...pass };
  }

  /** The sky pass this emitter belongs to (null = the world pass). */
  get skyPassState(): Readonly<ParticleSkyPass> | null {
    return this.skyPass;
  }

  /** The full cell id of the cell the emitter's parent object stands in (ParticleFrameSource.ownerCell); 0 when unknown or this is no attached emitter. */
  get ownerCellId(): number {
    return this.frameSource?.ownerCell?.() ?? 0;
  }

  /** The env cell this emitter's draw pass follows (ParticleFrameSource.passCell); 0 when unknown. */
  get passCellId(): number {
    return this.frameSource?.passCell?.() ?? 0;
  }

  /** Live particle `i`'s position (the renderer's Y-up axes; world for a parented emitter, else system-local). */
  positionAt(i: number, out: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 }): { x: number; y: number; z: number } {
    this.sim.ensureOutputs();
    const a = this.sim.positions, o = i * 3;
    out.x = a[o]; out.y = a[o + 1]; out.z = a[o + 2];
    return out;
  }

  /** Live particle `i`'s gfxobj_scale (Particle::Update's lerped scale). */
  scaleAt(i: number): number {
    this.sim.ensureOutputs();
    return this.sim.scales[i];
  }

  /** Live particle `i`'s opacity (1 - translucency). */
  alphaAt(i: number): number {
    this.sim.ensureOutputs();
    return this.sim.alphas[i];
  }

  /** Live particle `i`'s part-frame orientation before calc_draw_frame (x, y, z, w; the renderer's Y-up axes). */
  orientationAt(i: number, out: { x: number; y: number; z: number; w: number } = { x: 0, y: 0, z: 0, w: 1 }): { x: number; y: number; z: number; w: number } {
    this.sim.ensureOutputs();
    const a = this.sim.quats, o = i * 4;
    out.x = a[o]; out.y = a[o + 1]; out.z = a[o + 2]; out.w = a[o + 3];
    return out;
  }

  get activeCount(): number {
    return this.sim.particles.length;
  }

  get totalEmittedCount(): number {
    return this.sim.totalEmitted;
  }

  /** True once the emitter no longer emits (StopEmitter / StopParticleEmitter). */
  get isStopped(): boolean {
    return this.sim.stopped;
  }

  /**
   * Stopped and every particle dead - ParticleEmitter::UpdateParticles
   * returns 0 and the manager deletes the emitter.
   */
  get isDone(): boolean {
    // DECOMP.degraded-emitters-simulate - num_particles counts the emissions
    // recorded while degraded out; an emitter whose parent is gone has no
    // object left to hold it, so only its real particles keep it.
    // A reaped emitter is not stepped any more, so whether its parent is gone is asked here (a record source only: once gone it stays gone).
    if (this.reaped && !this.disposed && !this.sim.parentGone) this.readFrame();
    return this.sim.isDone;
  }

  /**
   * Nothing will ever be emitted or drawn again, yet `isDone` is false (the recorded emissions of a degraded-out emitter keep num_particles up, retail's rule):
   * stopped with no live particle, riding an object record. A node or sky frame is left alone: it can come back, and `isDone` must notice its loss when it happens.
   */
  get canReap(): boolean {
    const sim = this.sim;
    return sim.stopped && sim.particles.length === 0 && !sim.parentGone && !this.reaped && this.frameSource?.kind === 'record';
  }

  /** No live particle, and none can come while the parent stays where it is (dreamweave/world/spentMissiles.ts). */
  get isQuietAtRest(): boolean {
    return this.sim.particles.length === 0 && !this.sim.canEmitAtRest();
  }

  /** True once `reap` ran. */
  get isReaped(): boolean {
    return this.reaped;
  }

  /** SpellEffects took a `canReap` emitter out of its walk: give up the part-frame claim and the per-particle buffers. The counters stay, so `isDone` and `numParticles` answer as before. */
  reap(): void {
    this.reaped = true;
    this.drawEntry = null;
    this.frameSource?.release?.();
    this.sim.releaseBuffers();
  }

  /** Where the parent frame comes from, for the live census: an object record, a node (the front door preview's figure), or none (a bare frame). */
  get parentKind(): 'record' | 'node' | 'none' {
    return this.frameSource === null ? 'none' : this.frameSource.kind === 'record' ? 'record' : 'node';
  }

  /** Disposed (removed from its manager) - no longer a live emitter. */
  get isDisposed(): boolean {
    return this.disposed;
  }

  /** The parent object's mesh `from` was rebuilt as `to` (ParticleFrameSource.rebind). */
  rebindParent(from: object, to: object): void {
    this.frameSource?.rebind?.(from, to);
  }

  /**
   * What acgl2 needs to draw this system (A4.4c): its DAT info and its simulation (the shared `ParticleEmitterSim`, which this class keeps stepping). Null for a
   * system acgl2 does not take: one with no parent frame (a bare emitter local to its node) and a sky-pass one (the sky objects' own layers draw those).
   */
  get adoptionSource(): { readonly info: ParticleEmitterInfo; readonly sim: ParticleEmitterSim } | null {
    return this.adoptable ? { info: this.info, sim: this.sim } : null;
  }

  private get adoptable(): boolean { return this.frameSource !== null && this.skyPass === null; }

  /** The parent object's cell is an outdoor land cell (ParticleFrameSource.inLandCell): acgl2's draw takes it per frame. */
  get inLandCell(): boolean {
    return this.frameSource?.inLandCell?.() === true;
  }

  /** True when particles are simulated in world space against a parent frame. */
  get isWorldSpace(): boolean {
    return this.frameSource !== null;
  }

  /**
   * ParticleManager::StopParticleEmitter @ 0051b7b0 (the StopParticle hook):
   * set the emitter's stopped flag - no new particles; the live ones play out.
   */
  stop(): void {
    this.sim.stop();
  }

  /**
   * The viewer (and the frustum and block z ranges) ShouldDrawParticles judges the emitter against: read by `update`. The degrade preferences on it
   * (degradeDistance, bias, particleDistance2dSq, forceLevel, disabled) are acgl2's own now and no longer read here.
   */
  setView(view: ParticleView | null): void {
    this.view = view;
  }

  /**
   * BUG.bunker-terrain-over-stairs - a world-space system's parent frame origin in world
   * coordinates (the renderer's Y-up axes), or null before its first frame. The system has no scene node (C5c), so this is where a probe or a
   * tool asks where the emitter stands (tools/lib/ablations.ts).
   */
  anchorWorldPosition<T extends { x: number; y: number; z: number }>(out: T): T | null {
    if (!this.frameSource || !this.sim.frameValid) return null;
    const x = this.sim.frameOrigin.x + this.sim.frameCell.x, y = this.sim.frameOrigin.y + this.sim.frameCell.y, z = this.sim.frameOrigin.z + this.sim.frameCell.z;
    out.x = x; out.y = z; out.z = y; // AC (z-up) -> Y-up
    return out;
  }

  /** Emitter origin (AC axes) = parent frame ∘ hook offset, in the parent's current cell. */
  private emitterOrigin(out: { x: number; y: number; z: number }): { x: number; y: number; z: number } {
    const o = this.sim.emitterOriginInto(ParticleSystem.tmpEmitAc);
    out.x = o.x; out.y = o.y; out.z = o.z;
    return out;
  }

  /** Refresh the parent frame; a vanished parent stops the emitter. */
  private readFrame(): void {
    const src = this.frameSource;
    if (!src) return;
    const pos = ParticleSystem.tmpFramePos;
    const ok = src.getFrame(pos, this.frameQuat);
    this.sim.setFrameQuat(this.frameQuat.x, this.frameQuat.y, this.frameQuat.z, this.frameQuat.w);
    if (ok) {
      // Y-up -> AC (z-up): the simulation swaps y/z.
      this.sim.setFrameOrigin(pos.x, pos.y, pos.z);
      if (src.cellOrigin) {
        src.cellOrigin(pos);
        this.sim.setFrameCell(pos.x, pos.y, pos.z);
      }
    } else {
      this.sim.loseParent();
    }
  }

  /**
   * ParticleEmitter::UpdateParticles @ 0051d180 - advance the emitter by
   * deltaTime seconds. Drawn (ShouldDrawParticles): every live particle
   * updates and dies at the end of its lifespan (Particle::Update /
   * KillParticle), then AT MOST ONE particle is emitted
   * (ShouldEmitParticle → EmitParticle) and the caps are checked
   * (StopEmitter). Degraded out (beyond the emitter's degrade distance) it
   * takes the else-branch: see updateDegradedOut.
   */
  update(deltaTime: number): void {
    // Frozen cost (`?effectsfrozen=`): the clock of a frozen persistent emitter is held in O(1) below instead of advanced and then given back particle by particle.
    const cheap = effectsFrozenCheapOn();
    if (!cheap) this.sim.advance(deltaTime);
    if (this.frameSource) this.readFrame();

    const frozen = this.freezeReason();
    particleCullStats.updates++;
    this.tagFrozen(frozen);
    if (frozen !== null) {
      if (frozen === 'view') particleCullStats.frozenView++; else particleCullStats.frozenDistance++;
      if (cheap && this.sim.isPersistent) { this.degradedOut = true; this.sim.holdFrozen(deltaTime); return; }
      if (cheap) this.sim.advance(deltaTime);
      this.updateDegradedOut(deltaTime);
      return;
    }
    if (cheap) this.sim.advance(deltaTime);

    this.degradedOut = false;
    this.sim.stepActive();
    // Particle::Update for every live particle: position, orientation, scale, translucency (ParticleEmitterSim.updateOutputs). DreamWeave perf (`?offcameraparticles=`): an
    // emitter acgl2 adopts leaves that to acgl2's layout, which asks for it only when the emitter can be in view.
    if (this.adoptable && offCameraParticlesOn()) this.sim.outputsStale = true;
    else this.sim.updateOutputs();
  }

  /**
   * UpdateParticles' degraded-out branch (:276390-400): the particles are not
   * drawn (SetNoDraw) and
   *  - a persistent emitter (no time or count bound) freezes: every
   *    particle's birthtime is reset to now, so its lifetime stops advancing
   *    (Particle::Update accumulates lifetime for persistent emitters);
   *  - a bounded one keeps ageing its particles and killing the expired, and
   *    counts the emissions it would have made without making them
   *    (RecordParticleEmission @ 0051c870 - num_particles and total_emitted
   *    grow, last emit time/offset move), then StopEmitter.
   */
  private updateDegradedOut(deltaTime: number): void {
    this.degradedOut = true;
    // FX.relog-leak - the parent is gone: retail destroyed this emitter with
    // its object (~CPhysicsObj → ParticleManager), and the live particles we
    // let play out are not drawn out here. A persistent emitter's freeze kept
    // them forever (birth reset every tick, so isDone never came): the
    // simulation drops them (ParticleEmitterSim.stepDegradedOut).
    this.sim.stepDegradedOut(deltaTime);
  }

  /**
   * ParticleEmitter::num_particles - the live particles plus the emissions
   * recorded while degraded out (RecordParticleEmission counts a particle it
   * never creates, and nothing ever un-counts it).
   */
  get numParticles(): number {
    return this.sim.numParticles;
  }

  /** True while the emitter is beyond its degrade distance (UpdateParticles' degraded_out). */
  get isDegradedOut(): boolean {
    return this.degradedOut;
  }

  private static readonly tmpEmitAc = { x: 0, y: 0, z: 0 };
  private static readonly tmpFramePos = { x: 0, y: 0, z: 0 };
  private static readonly tmpViewer = { x: 0, y: 0, z: 0 };
  private static readonly tmpEmitter = { x: 0, y: 0, z: 0 };

  /** The viewer in system space (a bare system is local to its handle's `position`); null without a view. */
  private viewerInSystem(): { x: number; y: number; z: number } | null {
    if (!this.view) return null;
    const viewer = ParticleSystem.tmpViewer, v = this.view.viewer;
    const a = this.view.anchor;
    if (a !== undefined) { viewer.x = a[0]; viewer.y = a[1]; viewer.z = a[2]; } else { viewer.x = v.x; viewer.y = v.y; viewer.z = v.z; }
    if (!this.frameSource) { const p = this.root.position; viewer.x -= p.x; viewer.y -= p.y; viewer.z -= p.z; }
    return viewer;
  }

  /** The particle object's position (the renderer's Y-up axes): the emitter origin (parent ∘ offset). */
  private emitterPosition(): { x: number; y: number; z: number } {
    const emitter = ParticleSystem.tmpEmitter;
    if (this.frameSource) {
      this.emitterOrigin(emitter);
      const y = emitter.y; emitter.y = emitter.z; emitter.z = y;
    } else {
      emitter.x = 0; emitter.y = 0; emitter.z = 0;
    }
    return emitter;
  }

  /**
   * CPhysicsObj::ShouldDrawParticles @ 0050fe60, as the reason it says no (null = draw): the particle object's viewer distance (its land
   * cell's 2-D distance beyond MAX_CELL_2D_DEGRADE_DISTANCE outdoors) must be within the emitter's degrade distance ('distance'), AND its
   * cell must be in view ('view': CLandCell::IsInView @ 00532cb0, dreamweave/perf/particleCull.ts; persistent emitters only). Always null without a view.
   */
  private freezeReason(): 'distance' | 'view' | null {
    const viewer = this.viewerInSystem();
    if (!viewer) return null;
    const emitter = this.emitterPosition();
    const landCell = this.frameSource?.inLandCell?.() === true;
    let cellDist = 0;
    if (landCell) {
      // `landCellViewerDistanceInto`'s arithmetic, written out: a double returned by a call V8 does not inline is boxed, once per emitter per frame.
      const dx = (Math.floor(emitter.x / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE - viewer.x, dz = (Math.floor(emitter.z / LAND_CELL_SIZE) + 0.5) * LAND_CELL_SIZE - viewer.z;
      cellDist = Math.sqrt(dx * dx + dz * dz);
    }
    let cellFar = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE;
    if (landCell && this.view?.anchor !== undefined) { // distance rule P7: the land cell's distance replaces the 3-D one only FX_GAP_M past the cut, and goes back exactly at it
      cellFar = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE + FX_GAP_M ? true : cellDist <= MAX_CELL_2D_DEGRADE_DISTANCE ? false : this.bandKnown ? this.cellFarBand : true;
      this.cellFarBand = cellFar;
    }
    const ex = emitter.x - viewer.x, ey = emitter.y - viewer.y, ez = emitter.z - viewer.z; // Vector3.distanceTo's arithmetic, written out for the same reason
    const d3 = Math.sqrt(ex * ex + ey * ey + ez * ez);
    let cyPt = cellFar ? cellDist : d3;
    if (this.view?.anchor !== undefined) { const plain = cellDist > MAX_CELL_2D_DEGRADE_DISTANCE ? cellDist : d3; if (plain < cyPt) cyPt = plain; } // the band may only keep an emitter in: never farther than the plain measure
    const max = this.maxDegradeDistance;
    if (this.view?.anchor !== undefined) { // distance rule P7: out only FX_GAP_M past the degrade distance, back in exactly at it
      const keep = cyPt <= max ? true : cyPt > max + FX_GAP_M ? false : this.bandKnown ? this.inDistanceBand : false; // first measurement (or first since the anchor went away): the plain rule
      this.inDistanceBand = keep;
      this.bandKnown = true;
      if (!keep) return 'distance';
    } else { this.bandKnown = false; if (cyPt > max) return 'distance'; }
    // Only a persistent emitter freezes for the view: a bounded one (spell hit, sparkle) keeps being created, so turning around within its
    // lifespan still shows it (particleCull.ts, the retail deviation). The distance half above is retail's, for both kinds.
    return landCell && this.sim.isPersistent && !this.parentCellInView() ? 'view' : null;
  }

  /**
   * The second half of ShouldDrawParticles for an outdoor emitter: is its parent's 24 m land cell in view (CLandCell::IsInView)? An attached
   * emitter's cell is its parent's (CPhysicsObj::set_parent @ 00515b50: change_cell(this, parent->cell)). Env cells always answer yes (their
   * vtable slot 0x68 is a stub returning 1), and so does an emitter with no frustum to test against, no parent frame or the switch off.
   */
  private parentCellInView(): boolean {
    const frustum = this.view?.frustum;
    if (!frustum || !this.sim.frameValid || !particleViewFreezeOn()) return true;
    const o = this.sim.frameOrigin, c = this.sim.frameCell;
    // AC axes (x, y, z up) -> the renderer's Y-up world (x, up, z).
    const x = o.x + c.x, y = o.z + c.z, z = o.y + c.y;
    return landCellInView(frustum, x, y, z, this.view?.blockZRange?.(Math.floor(x / BLOCK_M), Math.floor(z / BLOCK_M)) ?? null);
  }

  /** The anchored degrade-distance band's memory: inside the emitter's degrade distance (+ gap) on the last measurement. */
  private inDistanceBand = false;
  /** There is a band measurement to hold; false until the first one, and again whenever the anchor is absent. */
  private bandKnown = false;
  /** ...and whether the land cell's distance was the one it measured. */
  private cellFarBand = false;
  /** What froze this emitter on its last update (the scene census reads it: PARTICLE_CENSUS_JS). */
  private frozenBy: 'distance' | 'view' | null = null;
  private tagFrozen(reason: 'distance' | 'view' | null): void {
    if (reason === this.frozenBy) return;
    this.frozenBy = reason;
    if (reason === null) delete this.root.userData.frozenBy; else this.root.userData.frozenBy = reason;
  }

  dispose(): void {
    if (!this.disposed) this.frameSource?.release?.();
    this.disposed = true;
  }
}

/**
 * One particle emitter, GL-free: the shared retail simulation (`@ac/world-geom` ParticleEmitterSim, the same copy the three.js renderer runs)
 * plus the parent-frame read and the per-update order the host drives it with. Nothing here knows about drawing; `Particles` lays the outputs
 * out as instances.
 *
 * The update order is the one the golden test records (tests/verify-world-geom-particle-kinematics.ts `runPure`) and the three.js
 * ParticleSystem.update used before the extraction: advance the clock, refresh the parent frame (a vanished parent stops the emitter), then either
 * the drawn step (kill, at most one emission, caps, outputs) or the degraded-out step (ParticleEmitter::UpdateParticles @ 0051d180).
 */
import { ParticleEmitterSim, type ParticleEmitterParams, type ParticleVec3 } from '@ac/world-geom';

/** The parent frame an emitter rides, in render axes (Y up): origin, orientation (unit quaternion x y z w) and the landblock origin it is local to (0 = world frame). */
export interface ParentFrame {
  pos: Float64Array;
  quat: Float64Array;
  cell: Float64Array;
}

/** What a `ParentReader` found: the parent is gone for good (the emitter stops), has a frame (written to `out`), or is alive but has none yet (never posed, hidden, or its last pose was rejected). */
export const PARENT_GONE = 0;
export const PARENT_POSED = 1;
export const PARENT_WAIT = 2;
export type ParentState = typeof PARENT_GONE | typeof PARENT_POSED | typeof PARENT_WAIT;

/**
 * Fill `out` with the parent's CURRENT frame and say `PARENT_POSED`; `PARENT_GONE` = the parent is gone for good (the emitter stops); `PARENT_WAIT` = the parent
 * is alive but not posed right now: the emitter holds (its clock does not run, nothing is drawn, nothing is emitted) until a frame comes back.
 */
export type ParentReader = (out: ParentFrame) => ParentState;

export function newParentFrame(): ParentFrame {
  return { pos: new Float64Array(3), quat: Float64Array.of(0, 0, 0, 1), cell: new Float64Array(3) };
}

export class ParticleEmitter {
  readonly sim: ParticleEmitterSim;
  /**
   * An ADOPTED emitter (`Particles.adopt`, A4.4c): its simulation belongs to another renderer, which steps it (parent frame, clock, emission, outputs); acgl2 only lays its
   * particles out and draws them. `Particles.step` never touches it, and `drawn` is the owner's word (set each frame by `Particles.setAdoptedDrawn`).
   */
  readonly external: boolean;
  private readonly frame = newParentFrame();
  /** Whether the last update drew (ShouldDrawParticles said yes): a degraded-out emitter's outputs are stale and nothing is laid out for it. */
  drawn = true;
  /** The last `prepare` found the parent alive but unposed (`PARENT_WAIT`): the emitter did not advance, and `finish` must not run. */
  waiting = false;
  /** The initial burst (`InitEnd`) ran. Not at `start()` when the parent was unposed then: it runs on the first posed `prepare`. */
  private started = false;

  /**
   * @param offset the hook's offset (AC axes, the parent's local frame); null for a bare emitter with no parent frame (tests, not a retail case).
   * @param parent reads the parent's frame each update; required when `offset` is given.
   */
  constructor(readonly info: ParticleEmitterParams, rng: () => number, offset: ParticleVec3 | null, private readonly parent: ParentReader | null, adopted?: ParticleEmitterSim) {
    this.external = adopted !== undefined;
    this.sim = adopted ?? new ParticleEmitterSim(info, rng, offset);
  }

  /** Read the parent: apply a frame, stop the emitter when the parent is gone. Returns the parent's state. */
  private readFrame(): ParentState {
    if (!this.parent) return PARENT_POSED;
    const f = this.frame;
    const r = this.parent(f);
    if (r === PARENT_POSED) {
      // The frame goes into the sim's own fields, the way `setFrameQuat` / `setFrameOrigin` / `setFrameCell` write them (THREE axes in, AC axes stored: y and z swap):
      // those take 4, 3 and 3 doubles read from the typed arrays, and a call V8 does not inline boxes a computed double argument (16 B each). Measured with inlining
      // off (tests/verify-acgl2-particles-alloc-noinline.ts): `setFrameOrigin` alone cost 32 B per emitter per frame; the quaternion and cell calls read 0 B there, but the
      // test's parent never turns, so a rotating parent's quaternion allocation is not measured (its values are covered by the readFrame equivalence test in tests/verify-acgl2-particles.ts): all three are written in place.
      const sim = this.sim, q = sim.frameQuat, o = sim.frameOrigin, c = sim.frameCell;
      q.x = f.quat[0]; q.y = f.quat[1]; q.z = f.quat[2]; q.w = f.quat[3];
      o.x = f.pos[0]; o.y = f.pos[2]; o.z = f.pos[1];
      sim.frameValid = true;
      c.x = f.cell[0]; c.y = f.cell[2]; c.z = f.cell[1];
    } else if (r === PARENT_GONE) this.sim.loseParent();
    return r;
  }

  /** ParticleEmitter::InitEnd @ 0051d400: read the frame, the initial burst, and the first outputs. With an unposed (but alive) parent the burst waits for the first posed update. */
  start(): void {
    if (this.readFrame() === PARENT_WAIT) return;
    this.sim.burst();
    this.sim.updateOutputs();
    this.started = true;
  }

  /**
   * First half of an update: read the parent's frame, then advance the clock. A caller that judges ShouldDrawParticles from the fresh frame goes between the halves.
   * An alive but unposed parent (`PARENT_WAIT`) sets `waiting` and leaves the emitter untouched: no clock, no frame, no emission.
   */
  prepare(dt: number): void {
    const r = this.readFrame();
    if (r === PARENT_WAIT) { this.waiting = true; return; }
    this.waiting = false;
    if (!this.started) { this.started = true; if (!this.sim.stopped) { this.sim.burst(); this.sim.updateOutputs(); } } // a deferred InitEnd; not for an emitter stopped before it ever ran
    this.sim.advance(dt);
  }

  /** Second half: `drawn` = CPhysicsObj::ShouldDrawParticles. */
  finish(dt: number, drawn: boolean): void {
    const sim = this.sim;
    this.drawn = drawn;
    if (drawn) { sim.stepActive(); sim.updateOutputs(); } else sim.stepDegradedOut(dt);
  }

  /** One whole update of `dt` seconds. */
  update(dt: number, drawn: boolean): void {
    this.prepare(dt);
    this.finish(dt, drawn);
  }

  /** ParticleManager::StopParticleEmitter @ 0051b7b0. */
  stop(): void { this.sim.stop(); }

  /** Stopped and every particle dead: the manager deletes the emitter. */
  get isDone(): boolean { return this.sim.isDone; }
}

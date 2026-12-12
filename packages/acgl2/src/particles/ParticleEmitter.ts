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

/** Fill `out` with the parent's CURRENT frame; false = the parent is gone (the emitter stops). */
export type ParentReader = (out: ParentFrame) => boolean;

export function newParentFrame(): ParentFrame {
  return { pos: new Float64Array(3), quat: Float64Array.of(0, 0, 0, 1), cell: new Float64Array(3) };
}

export class ParticleEmitter {
  readonly sim: ParticleEmitterSim;
  private readonly frame = newParentFrame();
  /** Whether the last update drew (ShouldDrawParticles said yes): a degraded-out emitter's outputs are stale and nothing is laid out for it. */
  drawn = true;

  /**
   * @param offset the hook's offset (AC axes, the parent's local frame); null for a bare emitter with no parent frame (tests, not a retail case).
   * @param parent reads the parent's frame each update; required when `offset` is given.
   */
  constructor(readonly info: ParticleEmitterParams, rng: () => number, offset: ParticleVec3 | null, private readonly parent: ParentReader | null) {
    this.sim = new ParticleEmitterSim(info, rng, offset);
  }

  private readFrame(): void {
    if (!this.parent) return;
    const f = this.frame;
    if (this.parent(f)) {
      this.sim.setFrameQuat(f.quat[0], f.quat[1], f.quat[2], f.quat[3]);
      this.sim.setFrameOrigin(f.pos[0], f.pos[1], f.pos[2]);
      this.sim.setFrameCell(f.cell[0], f.cell[1], f.cell[2]);
    } else this.sim.loseParent();
  }

  /** ParticleEmitter::InitEnd @ 0051d400: read the frame, the initial burst, and the first outputs. */
  start(): void {
    this.readFrame();
    this.sim.burst();
    this.sim.updateOutputs();
  }

  /** First half of an update: advance the clock and refresh the parent frame. A caller that judges ShouldDrawParticles from the fresh frame goes between the halves. */
  prepare(dt: number): void {
    this.sim.advance(dt);
    this.readFrame();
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

/**
 * DreamWeave perf (off-camera projectiles, `?offcameraprojectiles=0` off): a missile whose sphere lies wholly outside the camera frustum is stepped about
 * ten times a second; the time between is owed to it (`body.owed`) and paid in one `advanceMissile` call, which sweeps the whole from-to segment.
 * ServerObjectManager.updateProjectiles asks {@link ProjectileThrottle.take} each frame; `catchUpProjectiles`, after the frame's camera pose, pays
 * whatever a missile that just came into view is owed, before the draw. A server position drops the owed time; a server velocity or state is applied
 * after it is paid under the old values.
 */
import { pagePerfSwitch } from './perfSwitch.js';
import { capsuleOutsideFrustum } from './offCamera.js';
import { HUGE_QUANTUM, type MissileBody } from '../../world/MissilePhysics.js';

export const OFF_CAMERA_PROJECTILES_DREAMWEAVE_DEFAULT = true;
const page: () => boolean = pagePerfSwitch('offcameraprojectiles', OFF_CAMERA_PROJECTILES_DREAMWEAVE_DEFAULT);
let override: boolean | null = null;

export function setOffCameraProjectilesOverride(on: boolean | null): void { override = on; }
export function offCameraProjectilesOverride(): boolean | null { return override; }
export function offCameraProjectilesOn(): boolean { return override ?? page(); }

/** The off-camera step interval (s). */
export const OFF_CAMERA_STEP_S = 0.1;
/** The smallest visual radius a missile is given (m): its Setup sphere is a collision size, its mesh and glow are larger. */
export const OFF_CAMERA_MISSILE_MIN_RADIUS_M = 1.5;
/** A fast camera turn within one frame (radians): the sphere grows by the distance from the camera times this. */
export const OFF_CAMERA_TURN_SLACK_RAD = 0.2;

export type OwedBody = MissileBody & { owed?: number };

/** The camera a missile is tested against (CameraRecord satisfies it). */
export interface MissileView { readonly pos: ArrayLike<number>; readonly frustum: ArrayLike<number> }

export const offCameraProjectileStats = { held: 0, stepped: 0, offSteps: 0, caughtUp: 0 };

export class ProjectileThrottle {
  private clock = 0;
  private readonly capsule = new Float64Array(7);
  constructor(private readonly view: () => MissileView | null) {}

  /** Once per frame, before the first {@link take}. */
  beginFrame(dt: number): void { this.clock = (this.clock + dt) % 3600; }

  /** Whether `body` may be on screen (no view: yes). */
  onCamera(body: MissileBody): boolean {
    const v = this.view();
    if (v === null) return true;
    const x = body.pos.x, y = body.pos.z, z = body.pos.y; // AC axes -> three.js
    const c = v.pos, dx = x - c[0], dy = y - c[1], dz = z - c[2];
    const speed = Math.sqrt(body.vel.x * body.vel.x + body.vel.y * body.vel.y + body.vel.z * body.vel.z);
    const r = Math.max(body.radius, OFF_CAMERA_MISSILE_MIN_RADIUS_M) + speed * OFF_CAMERA_STEP_S * 1.5
      + Math.sqrt(dx * dx + dy * dy + dz * dz) * OFF_CAMERA_TURN_SLACK_RAD;
    const s = this.capsule;
    s[0] = s[3] = x; s[1] = s[4] = y; s[2] = s[5] = z; s[6] = r;
    return !capsuleOutsideFrustum(v.frustum, s);
  }

  /**
   * The time to advance `body` by this frame: `dt` plus what it is owed, or 0 while it is held off camera (the time is banked). `keep` forces the
   * on-camera path (a lit missile indoors). With the switch off the answer is `dt` (plus anything still owed from before it was turned off).
   * Steps are spread by guid: each missile has its own phase in the shared clock.
   */
  take(guid: number, body: OwedBody, dt: number, keep: boolean): number {
    const owed = body.owed ?? 0;
    if (!offCameraProjectilesOn() || keep || this.onCamera(body)) {
      if (owed === 0) return dt;
      body.owed = 0;
      return owed + dt > HUGE_QUANTUM ? dt : owed + dt; // never hand advanceMissile a sum it would discard
    }
    const total = owed + dt;
    const phase = ((guid * 0.6180339887498949) % 1) * OFF_CAMERA_STEP_S;
    const t = this.clock + phase;
    if (total < OFF_CAMERA_STEP_S * 1.5 && Math.floor(t / OFF_CAMERA_STEP_S) === Math.floor((t - dt) / OFF_CAMERA_STEP_S)) {
      body.owed = total;
      offCameraProjectileStats.held++;
      return 0;
    }
    body.owed = 0;
    offCameraProjectileStats.offSteps++;
    if (total > HUGE_QUANTUM) return dt;
    return total;
  }
}

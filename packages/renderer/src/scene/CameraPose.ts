import { Vec3 } from '@ac/world-geom/math/vec3obj.js';

/**
 * The camera controller's own pose (C13c residual): the tracker the controller moves (its position, and the yaw / pitch it applies as an Euler). It is NOT the world camera: that
 * is the camera record (@ac/world-geom records/camera.ts), which the frame's rig commit publishes. Three-free; a three PerspectiveCamera still satisfies `CameraPoseLike`
 * structurally (position and rotation), which is how the tests that built one for the controller keep working until they are ported.
 */
export class PoseEuler {
  constructor(public x = 0, public y = 0, public z = 0, public order: string = 'XYZ') {}
  set(x: number, y: number, z: number, order: string = this.order): this { this.x = x; this.y = y; this.z = z; this.order = order; return this; }
}

/** What the controller reads and writes of its pose. */
export interface CameraPoseLike {
  readonly position: Vec3;
  readonly rotation: PoseEuler;
}

export class CameraPose implements CameraPoseLike {
  readonly position = new Vec3();
  readonly rotation = new PoseEuler();
}

/**
 * missileReach - how far a creature's missile collision shapes can reach from its origin, without building them.
 *
 * ServerObjectManager has to turn and scale a creature's CylSpheres / Spheres (creatureMissileShapes) to test exactly whether a missile can reach it. missileTargetsNow asks this first.
 * It is an upper bound on the `reach` that gives: the largest |shape origin| + radius of the Setup, times the object's scale. Turning a shape about the object's origin cannot take
 * it further out than its full 3-D origin length, so the bound holds for every heading and tilt, and a creature beyond it is one the exact test drops too.
 */

interface ShapeLike { readonly origin: { readonly x: number; readonly y: number; readonly z: number }; readonly radius: number }
/** The part of a SetupModel the missile shapes come from. */
export interface MissileShapeSetup { readonly cylSpheres?: readonly ShapeLike[]; readonly spheres?: readonly ShapeLike[] }

/** Unscaled reach per Setup object. Keyed by the object, not its id: SetupModelRenderer.clear() drops its Setups, and a Setup read again is a new object. */
const setupReach = new WeakMap<MissileShapeSetup, number>();

/** The largest |origin| + radius over the shapes a missile tests: the CylSpheres if the Setup has any, else its Spheres (creatureMissileShapes' own rule). */
function reachOfSetup(setup: MissileShapeSetup): number {
  let r = setupReach.get(setup);
  if (r === undefined) {
    r = 0;
    const cyls = setup.cylSpheres ?? [];
    for (const s of cyls.length > 0 ? cyls : setup.spheres ?? []) r = Math.max(r, Math.hypot(s.origin.x, s.origin.y, s.origin.z) + Math.abs(s.radius));
    setupReach.set(setup, r);
  }
  return r;
}

/** Room for rounding in the turned shapes (parts in 1e15) and nothing else. */
const ROUNDING = 1 + 1e-9;

/**
 * At least the horizontal reach of `setup`'s missile shapes at this scale and rotation (metres from the object's origin).
 *
 * `quat` is the record's rotation as it stands (any component order with w last). It is the server's four floats copied unnormalised, so it need not be a unit quaternion, and the
 * v + 2w(q x v) + 2q x (q x v) that turns the shapes stretches the part of v across the axis by sqrt(1 + 4|q|^2 (n - 1)), n = |q|^2 + w^2: more than 1 when n is. A NaN comes out as NaN,
 * which no distance is greater than, so such an object is never dropped here.
 */
export function missileReachBound(setup: MissileShapeSetup, scale: number, quat: ArrayLike<number>): number {
  const v2 = quat[0] * quat[0] + quat[1] * quat[1] + quat[2] * quat[2];
  const n = v2 + quat[3] * quat[3];
  const stretch = n <= 1 ? 1 : Math.sqrt(1 + 4 * v2 * (n - 1));
  return reachOfSetup(setup) * Math.abs(scale) * stretch * ROUNDING;
}

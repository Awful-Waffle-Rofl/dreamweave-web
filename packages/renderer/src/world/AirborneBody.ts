/**
 * The airborne body moved as ONE 3-D sweep, as retail moves it: CTransition::find_transitional_position @ 0050bdf0
 * over the ported collision tests, then CPhysicsObj::handle_all_collisions @ 00514780 for the velocity. A hit on
 * the way up, against a wall and on the way down are the same mechanism, so none of them can be lost to another.
 *
 * Free flight only: a body in contact with a face it cannot stand on (a steep roof, an object's side) keeps that
 * plane and projects its move onto it, but the step down and the slide of retail's contact mode are not here.
 *
 * Pure: nothing of the collider's player state (lastStepUp, collisionNormal, the cell hint) is written.
 *
 * Axes: AirBody / AirStep are three.js (y up). Everything inside is AC (z up): AC (x, y, z) = three (x, z, y).
 * Heights: our feet rest 5 mm lower than retail's (DungeonCollision's restFloat). Inside, z is retail's; the
 * difference is added once on entry and taken off once on exit.
 */
import {
  findAnyPolyHit, findWalkable, polygonTouchesSphere, sphereIntersectsSolid, FLOOR_WALKABLE_Z,
} from '@ac/shared';
import type { CollisionBSPNode, CollisionSphere, PhysicsPolygon, WalkablePath } from '@ac/shared';
import {
  createBodySources, type BodyBsp, type BodySources, type CollisionKey, type CylinderObstacle, type DungeonCollision,
  type SphereObstacle, type TerrainLandingSource,
} from './DungeonCollision.js';
import { bounceVelocity, MAX_VELOCITY, SLIDE_GRAVITY, STATIONARY_STUCK_FRAMES, type Vec3 } from '../player/SteepSlide.js';
import type { MovementCreatureObstacles, SlideState } from '../player/OutdoorMovement.js';

export interface AirBody {
  /** Feet, three.js world (y = height). */
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  /** The plane the body is in contact with (three.js normal); null = free flight. */
  contact: Vec3 | null;
  /** The sliding normal, horizontal (three.js x, z). */
  slide: SlideState;
  /** COLLISIONINFO::frames_stationary_fall. */
  stationary: 0 | 1 | 2 | 3;
}

export type AirSupport =
  | { kind: 'world' } | { kind: 'object'; key: CollisionKey } | { kind: 'wedged' };

export interface AirStep {
  body: AirBody;
  /** Set when the step ended on a walkable plane (N.up >= FloorZ). */
  landed: { normal: Vec3; support: AirSupport } | null;
  /** Vertical speed before the collision response; 0 when nothing was hit. */
  impactVy: number;
  /** The collision normal the response used (three.js), or null. */
  hit: Vec3 | null;
}

export interface AirWorld {
  collider: DungeonCollision;
  /** The landscape under a point (the collider's own terrain source); null indoors-only. */
  terrain: TerrainLandingSource | null;
  /** True where the landblock is entirely water (three.js x, z): no body enters it. */
  openSea: ((x: number, z: number) => boolean) | null;
  /** Registers the creatures near a point as obstacles for one step, as OutdoorMovement's service does. */
  creatures?: MovementCreatureObstacles | null;
  /**
   * True for a sphere shape that belongs to a creature: it blocks but is not landed on (CSphere::intersects_sphere
   * @ 00537a80). Every server object's key starts with `creature:`, lifestones too, so the key alone cannot tell.
   * Without it every sphere can be landed on.
   */
  isCreature?: ((key: CollisionKey) => boolean) | null;
}

/** ACE PhysicsGlobals.EPSILON. */
const EPSILON = 0.0002;
/** PhysicsGlobals.LandingZ: the steepest face a falling body can land on. */
const LANDING_Z = 0.0871557;
/**
 * Terrain catches the body only if its lowest point was above, or less than this far under, the surface at the start
 * of the step. Retail has no limit; without it a cellar near a doorway would lift the body up to the grass.
 */
const TERRAIN_BELOW_REACH_M = 0.5;
/** Creatures registered within this of the start, past the length of the move, m. */
const CREATURE_REACH_M = 6;
/** Slack past the body radius for the BSP source query, m. */
const SOURCE_REACH_SLACK_M = 0.1;
/** transitional_insert and insert_into_cell each try three times. */
const INSERT_PASSES = 9;

const enum State { Ok = 1, Collided = 2, Adjusted = 3 }

type V = { x: number; y: number; z: number };
type Quat = { w: number; x: number; y: number; z: number };

/** One sweep's mutable state (AC axes, retail heights). */
interface Sweep {
  col: DungeonCollision;
  world: AirWorld;
  radius: number;
  heights: readonly number[];
  /** The last accepted position (feet). */
  x: number; y: number; z: number;
  /** The position being tried. */
  cx: number; cy: number; cz: number;
  /** COLLISIONINFO contact plane of this step. */
  contact: V | null;
  support: AirSupport;
  /** ObjectInfo state Contact at the start of the step: the previous step left a contact plane. */
  hadContact: boolean;
  /** Collision normal: once set it stays for the whole transition. */
  normal: V | null;
  /** Sliding normal, horizontal (AC x, y). */
  slideX: number; slideY: number; sliding: boolean;
  stationary: 0 | 1 | 2 | 3;
  /** SPHEREPATH collide / walk_interp / step_up_normal / backup position. */
  collide: boolean;
  walkInterp: number;
  collideNormal: V;
  bx: number; by: number; bz: number;
  sources: BodySources;
  /** The env cell the body is in (0: outdoors), tested first; found again from the last one each step. */
  cell: number;
}

const SOURCES = createBodySources();
const LOCAL: V = { x: 0, y: 0, z: 0 };
const LOCAL_CUR: V = { x: 0, y: 0, z: 0 };
const MOVE: V = { x: 0, y: 0, z: 0 };
const SPHERE: CollisionSphere = { center: LOCAL, radius: 0 };
const AC_UP: V = { x: 0, y: 0, z: 1 };

/** `v` rotated by `q` (inverse: by its conjugate) into `out`. */
function rotateInto(q: Quat, inverse: boolean, x: number, y: number, z: number, out: V): V {
  const s = inverse ? -1 : 1;
  const qx = q.x * s, qy = q.y * s, qz = q.z * s;
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  out.x = x + q.w * tx + qy * tz - qz * ty;
  out.y = y + q.w * ty + qz * tx - qx * tz;
  out.z = z + q.w * tz + qx * ty - qy * tx;
  return out;
}

/** A global point in `cell`'s unscaled local space. */
function toLocal(cell: BodyBsp, x: number, y: number, z: number, out: V): V {
  rotateInto(cell.quat, true, x - cell.blockOffsetX - cell.origin.x, y - cell.blockOffsetY - cell.origin.y, z - cell.origin.z, out);
  const k = 1 / cell.scale;
  out.x *= k; out.y *= k; out.z *= k;
  return out;
}

const worldNormal = (cell: BodyBsp, n: V): V => rotateInto(cell.quat, false, n.x, n.y, n.z, { x: 0, y: 0, z: 0 });

/** The last polygon a walk touched without returning it: pos_hits_sphere's out pointer. */
let touched: PhysicsPolygon | null = null;

function touchWalk(node: CollisionBSPNode | undefined, sphere: CollisionSphere): void {
  if (!node) return;
  const c = sphere.center;
  if (node.boundingSphere) {
    const b = node.boundingSphere.center;
    const dx = c.x - b.x, dy = c.y - b.y, dz = c.z - b.z, r = sphere.radius + node.boundingSphere.radius;
    if (dx * dx + dy * dy + dz * dz > r * r) return;
  }
  if (node.type === 'LEAF') {
    for (const poly of node.polygons ?? []) if (polygonTouchesSphere(poly, sphere)) touched = poly;
    return;
  }
  const sp = node.splittingPlane;
  if (!sp) return;
  const dist = sp.normal.x * c.x + sp.normal.y * c.y + sp.normal.z * c.z + sp.distance;
  const reach = sphere.radius - EPSILON;
  if (dist > -reach) touchWalk(node.posNode, sphere);
  if (dist < reach) touchWalk(node.negNode, sphere);
}

/**
 * BSPTREE::find_collisions @ 0053a440, the free-flight test: a polygon the movement runs into, else ANY polygon the
 * sphere touches (CPolygon::pos_hits_sphere @ 005394f0 records it whichever way the body moves, and find_collisions
 * takes a recorded polygon as a hit). So a body still against a ceiling or a wall it is leaving collides again.
 */
function bodyPolyHit(bsp: CollisionBSPNode, sphere: CollisionSphere, movement: V): PhysicsPolygon | null {
  const opposed = findAnyPolyHit(bsp, sphere, movement);
  if (opposed) return opposed;
  touched = null;
  touchWalk(bsp, sphere);
  return touched;
}

/** OBJECTINFO::validate_walkable @ 0050d010 against the land cell under the check position. */
function hitTerrain(s: Sweep, placement: boolean): State {
  const terrain = s.world.terrain;
  if (!terrain || !s.sources.land) return State.Ok;
  if (s.world.openSea?.(s.cx, s.cy)) return State.Collided;
  const t = terrain(s.cx, s.cy);
  if (!t) return State.Ok;
  const nz = t.normal.y;
  const bottom = s.cz + s.heights[0] - s.radius;
  const dist = (bottom - t.height) * nz + (t.waterDepth ?? 0);
  if (dist > EPSILON) return State.Ok;
  const before = terrain(s.x, s.y);
  if (before && s.z + s.heights[0] - s.radius - before.height <= -TERRAIN_BELOW_REACH_M) return State.Ok;
  const n = { x: t.normal.x, y: t.normal.z, z: nz };
  s.contact = n;
  s.support = { kind: 'world' };
  if (!s.hadContact && !placement) s.normal = n;
  if (dist < -EPSILON) { s.cz -= dist / nz; return State.Adjusted; }
  return State.Ok;
}

/** One BSP source: CEnvCell / CBuildingObj / part-BSP collision. */
function hitBsp(s: Sweep, cell: BodyBsp, placement: boolean): State {
  const k = 1 / cell.scale;
  if (placement) {
    // A building shell's solid leaves do not count for a body in an interior cell (bldg_check, hits_interior_cell).
    const solid = !(cell.building && s.sources.interior);
    for (let i = 0; i < s.heights.length; i++) {
      toLocal(cell, s.cx, s.cy, s.cz + s.heights[i], LOCAL);
      SPHERE.center = LOCAL; SPHERE.radius = s.radius * k;
      if (sphereIntersectsSolid(cell.bsp, SPHERE, solid)) return State.Collided;
    }
    return State.Ok;
  }
  toLocal(cell, s.cx, s.cy, s.cz + s.heights[0], LOCAL);
  toLocal(cell, s.x, s.y, s.z + s.heights[0], LOCAL_CUR);
  MOVE.x = LOCAL.x - LOCAL_CUR.x; MOVE.y = LOCAL.y - LOCAL_CUR.y; MOVE.z = LOCAL.z - LOCAL_CUR.z;
  SPHERE.center = LOCAL; SPHERE.radius = s.radius * k;
  if (!s.collide) {
    const foot = bodyPolyHit(cell.bsp, SPHERE, MOVE);
    if (foot) return setCollide(s, worldNormal(cell, foot.plane.normal));
    toLocal(cell, s.cx, s.cy, s.cz + s.heights[1], LOCAL);
    SPHERE.radius = s.radius * k;
    const head = bodyPolyHit(cell.bsp, SPHERE, MOVE);
    if (head) { s.normal = worldNormal(cell, head.plane.normal); return State.Collided; }
    return State.Ok;
  }
  // The retry after a foot hit: set the sphere down on a walkable it overlaps.
  const path: WalkablePath = { walkInterp: s.walkInterp, walkableAllowance: LANDING_Z };
  const valid: CollisionSphere = { center: { x: LOCAL.x, y: LOCAL.y, z: LOCAL.z }, radius: SPHERE.radius };
  const poly = findWalkable(cell.bsp, path, valid, MOVE, rotateInto(cell.quat, true, 0, 0, 1, { x: 0, y: 0, z: 0 }));
  if (!poly) return State.Ok;
  const d = rotateInto(cell.quat, false,
    (valid.center.x - LOCAL.x) * cell.scale, (valid.center.y - LOCAL.y) * cell.scale, (valid.center.z - LOCAL.z) * cell.scale,
    { x: 0, y: 0, z: 0 });
  s.cx += d.x; s.cy += d.y; s.cz += d.z;
  s.walkInterp = path.walkInterp;
  s.contact = worldNormal(cell, poly.plane.normal);
  s.support = { kind: 'world' };
  return State.Adjusted;
}

/** SPHEREPATH::set_collide @ 005378a0: remember the spot and try again looking for a walkable. */
function setCollide(s: Sweep, normal: V): State {
  s.collide = true;
  s.bx = s.cx; s.by = s.cy; s.bz = s.cz;
  s.collideNormal = normal;
  s.walkInterp = 1;
  return State.Adjusted;
}

const length = (v: V): number => Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);

/** CSphere::intersects_sphere @ 00537a80, free flight. A creature's sphere blocks but is never landed on. */
function hitSphere(s: Sweep, o: SphereObstacle, key: CollisionKey, placement: boolean): State {
  const sum = o.radius + s.radius - EPSILON;
  // Obstacles are three.js world: (x, height y, z).
  const fx = s.cx - o.x, fy = s.cy - o.z, fz = s.cz + s.heights[0] - o.y;
  const hz = s.cz + s.heights[1] - o.y;
  const headSum = o.radius + s.radius - EPSILON;
  const foot = fx * fx + fy * fy + fz * fz <= sum * sum;
  const head = fx * fx + fy * fy + hz * hz <= headSum * headSum;
  if (!foot && !head) return State.Ok;
  if (placement) return State.Collided;
  if (!s.collide) {
    const h = foot ? s.heights[0] : s.heights[1];
    const n = { x: s.x - o.x, y: s.y - o.z, z: s.z + h - o.y };
    const l = length(n);
    if (l < EPSILON) return State.Collided;
    n.x /= l; n.y /= l; n.z /= l;
    if (foot) return setCollide(s, n);
    s.normal = n;
    return State.Collided;
  }
  if (s.world.isCreature?.(key)) return State.Ok;
  // Back along the step to where the foot sphere first touches, and rest on the tangent plane there.
  const mx = s.x - s.cx, my = s.y - s.cy, mz = s.z - s.cz;
  const a = mx * mx + my * my + mz * mz;
  if (a < EPSILON) return State.Collided;
  const b = -(mx * fx + my * fy + mz * fz);
  const r = sum + EPSILON;
  let t = Math.sqrt(b * b - (fx * fx + fy * fy + fz * fz - r * r) * a) + b;
  if (t > 1) t = 2 * b - t;
  t /= a;
  const interp = (1 - t) * s.walkInterp;
  if (!(interp < s.walkInterp) || interp < -0.1) return State.Collided;
  const n = { x: (fx + mx * t) / r, y: (fy + my * t) / r, z: (fz + mz * t) / r };
  if (n.z <= LANDING_Z) return State.Ok;
  s.contact = n;
  s.support = { kind: 'object', key };
  s.walkInterp = interp;
  s.cx += mx * t; s.cy += my * t; s.cz += mz * t;
  return State.Adjusted;
}

/** CCylSphere::normal_of_collision @ 0053ab50, from where the sphere started. */
function cylinderNormal(s: Sweep, o: CylinderObstacle, h: number, sum: number, checkZ: number): V {
  const kx = s.x - o.x, ky = s.y - o.z, kz = s.z + h - o.bottomY;
  if (kx * kx + ky * ky > sum * sum) {
    const l = Math.sqrt(kx * kx + ky * ky);
    return { x: kx / l, y: ky / l, z: 0 };
  }
  return { x: 0, y: 0, z: checkZ - kz <= 0 ? 1 : -1 };
}

/** CCylSphere::intersects_sphere @ 0053b440, free flight. */
function hitCylinder(s: Sweep, o: CylinderObstacle, key: CollisionKey, placement: boolean): State {
  const height = o.topY - o.bottomY;
  const sum = o.radius - EPSILON + s.radius;
  const fx = s.cx - o.x, fy = s.cy - o.z, fz = s.cz + s.heights[0] - o.bottomY;
  const hz = s.cz + s.heights[1] - o.bottomY;
  const across = fx * fx + fy * fy <= sum * sum;
  const foot = across && Math.abs(height / 2 - fz) <= s.radius - EPSILON + height / 2;
  const head = across && Math.abs(height / 2 - hz) <= s.radius - EPSILON + height / 2;
  if (!foot && !head) return State.Ok;
  if (placement) return State.Collided;
  if (!s.collide) {
    if (foot) return setCollide(s, cylinderNormal(s, o, s.heights[0], sum, fz));
    s.normal = cylinderNormal(s, o, s.heights[1], sum, hz);
    return State.Collided;
  }
  // Back along the step to the height of the top, and rest there if that is still over the disc.
  const mx = s.x - s.cx, my = s.y - s.cy, mz = s.z - s.cz;
  if (Math.abs(mz) < EPSILON) return State.Collided;
  const t = (height + s.radius - fz) / mz;
  const ox = mx * t + fx, oy = my * t + fy;
  if (sum * sum < ox * ox + oy * oy) return State.Ok;
  const interp = (1 - t) * s.walkInterp;
  if (interp >= s.walkInterp || interp < -0.1) return State.Collided;
  s.contact = { x: 0, y: 0, z: 1 };
  s.support = { kind: 'object', key };
  s.walkInterp = interp;
  s.cx += mx * t; s.cy += my * t; s.cz += mz * t;
  return State.Adjusted;
}

/**
 * Every source once, in order, stopping at the first that does not pass. Retail tests the body's current cell first:
 * the landscape for a body outdoors, the env cell (before the land cells it also reaches) for one indoors.
 */
function collidePass(s: Sweep, placement: boolean): State {
  let state = s.cell ? State.Ok : hitTerrain(s, placement);
  if (state !== State.Ok) return state;
  const src = s.sources;
  for (let i = 0; i < src.bsps.length; i++) {
    state = hitBsp(s, src.bsps[i], placement);
    if (state !== State.Ok) return state;
  }
  for (let i = 0; i < src.spheres.length; i++) {
    state = hitSphere(s, src.spheres[i], src.sphereKeys[i], placement);
    if (state !== State.Ok) return state;
  }
  for (let i = 0; i < src.cylinders.length; i++) {
    state = hitCylinder(s, src.cylinders[i], src.cylinderKeys[i], placement);
    if (state !== State.Ok) return state;
  }
  return s.cell ? hitTerrain(s, placement) : State.Ok;
}

function retryPass(s: Sweep, placement: boolean): State {
  let state = State.Ok;
  for (let i = 0; i < INSERT_PASSES; i++) {
    state = collidePass(s, placement);
    if (state !== State.Adjusted) break;
  }
  return state;
}

function querySources(s: Sweep): void {
  s.cell = s.col.findCellContaining(s.x, s.y, s.z + s.heights[0], s.cell);
  s.col.bodySources(s.cx, s.cy, s.cz, s.radius + SOURCE_REACH_SLACK_M, s.sources, s.cell);
}

/** CTransition::transitional_insert @ 0050b6f0: collide, then after a foot hit accept a landing or back out. */
function insertBody(s: Sweep): State {
  querySources(s);
  s.collide = false;
  let state = retryPass(s, false);
  if (state !== State.Ok || !s.collide) return state;
  s.collide = false;
  if (s.contact) {
    const contact = s.contact, support = s.support, normal = s.normal;
    querySources(s);
    const clear = retryPass(s, true) === State.Ok;
    s.contact = contact; s.support = support; s.normal = normal;
    if (clear) return State.Ok;
  }
  s.cx = s.bx; s.cy = s.by; s.cz = s.bz;
  s.contact = null;
  s.normal = s.collideNormal;
  return State.Collided;
}

/** CTransition::adjust_offset @ 0050a370: the step's move, held to the sliding normal and the contact plane. */
function adjustOffset(s: Sweep, o: V): V {
  let sliding = false;
  if (s.sliding) {
    if (o.x * s.slideX + o.y * s.slideY < 0) sliding = true;
    else s.sliding = false;
  }
  const n = s.contact;
  if (!n) {
    if (sliding) {
      const d = o.x * s.slideX + o.y * s.slideY;
      o.x -= d * s.slideX; o.y -= d * s.slideY;
    }
    return o;
  }
  if (sliding) {
    // Along the crease of the sliding plane and the contact plane.
    let cx = -s.slideY * n.z, cy = s.slideX * n.z, cz = s.slideY * n.x - s.slideX * n.y;
    const l = Math.hypot(cx, cy, cz);
    if (l <= EPSILON) { o.x = o.y = o.z = 0; return o; }
    cx /= l; cy /= l; cz /= l;
    const k = cx * o.x + cy * o.y + cz * o.z;
    o.x = cx * k; o.y = cy * k; o.z = cz * k;
    return o;
  }
  const into = o.x * n.x + o.y * n.y + o.z * n.z;
  if (into <= 0) { o.x -= into * n.x; o.y -= into * n.y; o.z -= into * n.z; }
  else if (n.z !== 0) o.z = -(o.x * n.x + o.y * n.y) / n.z;
  return o;
}

/** CTransition::validate_transition @ 0050aa70: accept or refuse the step, then the sliding normal and the stop count. */
function validateTransition(s: Sweep, state: State): void {
  let moved = false;
  if (state === State.Ok) {
    moved = Math.abs(s.cx - s.x) > EPSILON || Math.abs(s.cy - s.y) > EPSILON || Math.abs(s.cz - s.z) > EPSILON;
    if (moved) { s.x = s.cx; s.y = s.cy; s.z = s.cz; }
  } else {
    s.normal ??= AC_UP;
  }
  if (s.normal) {
    const l = Math.hypot(s.normal.x, s.normal.y);
    s.sliding = l > EPSILON;
    if (s.sliding) { s.slideX = s.normal.x / l; s.slideY = s.normal.y / l; }
  }
  if (moved) { s.stationary = 0; return; }
  s.stationary = Math.min(STATIONARY_STUCK_FRAMES, s.stationary + 1) as Sweep['stationary'];
  if (s.stationary < STATIONARY_STUCK_FRAMES) return;
  // The third step that goes nowhere stands the body on a level plane.
  s.contact = AC_UP;
  s.support = { kind: 'wedged' };
  if (!s.hadContact) s.normal = AC_UP;
}

/**
 * CTransition::find_transitional_position @ 0050bdf0 over one move. False when there was nothing to move, or the
 * first step had no move left: no transition, the body stays, and no collision response runs.
 */
function airTransition(s: Sweep, dx: number, dy: number, dz: number): boolean {
  const total = Math.sqrt(dx * dx + dy * dy + dz * dz);
  if (total === 0) return false;
  // CTransition::calc_num_steps @ 0050a0b0: no step longer than the body sphere's radius.
  const n = total > s.radius ? Math.ceil(total / s.radius) : 1;
  const o: V = { x: 0, y: 0, z: 0 };
  for (let i = 0; i < n; i++) {
    o.x = dx / n; o.y = dy / n; o.z = dz / n;
    adjustOffset(s, o);
    if (o.x * o.x + o.y * o.y + o.z * o.z < EPSILON * EPSILON) return i > 0;
    s.hadContact = s.contact !== null;
    s.sliding = false;
    s.contact = null;
    s.cx = s.x + o.x; s.cy = s.y + o.y; s.cz = s.z + o.z;
    validateTransition(s, insertBody(s));
    if (s.stationary !== 0) break;
  }
  return true;
}

/**
 * Move an airborne body by one frame: UpdatePhysicsInternal's offset and gravity, the transition, then the
 * collision response. Retail's small-velocity zeroing is left out off the ground (SteepSlide.ts).
 */
export function stepAirborneBody(body: AirBody, dt: number, world: AirWorld): AirStep {
  const col = world.collider;
  let { vx, vy, vz } = body;
  const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (speed > MAX_VELOCITY) { const k = MAX_VELOCITY / speed; vx *= k; vy *= k; vz *= k; }
  // A body at rest does not move in the step that gravity starts it (CPhysicsObj::UpdatePhysicsInternal @ 00510700
  // adds no offset for a zero velocity): a drop, or the step after the stationary stop.
  const still = vx === 0 && vy === 0 && vz === 0;
  const dx = vx * dt, dy = vz * dt, dz = still ? 0 : vy * dt + SLIDE_GRAVITY * 0.5 * dt * dt;
  vy += SLIDE_GRAVITY * dt;

  const layout = col.bodySphereLayout;
  const restFloat = Math.max(0, layout.radius - layout.heights[0]);
  const s: Sweep = {
    col, world,
    radius: layout.radius, heights: layout.heights,
    x: body.x, y: body.z, z: body.y + restFloat, cx: 0, cy: 0, cz: 0,
    contact: body.contact ? { x: body.contact.x, y: body.contact.z, z: body.contact.y } : null,
    support: { kind: 'world' }, hadContact: false, normal: null,
    slideX: body.slide.slidingNormal?.x ?? 0, slideY: body.slide.slidingNormal?.z ?? 0,
    sliding: body.slide.slidingNormal !== null,
    stationary: body.stationary,
    collide: false, walkInterp: 1, collideNormal: AC_UP, bx: 0, by: 0, bz: 0,
    sources: SOURCES,
    cell: 0,
  };

  const release = world.creatures?.(col, body.x, body.z, Math.sqrt(dx * dx + dy * dy + dz * dz) + CREATURE_REACH_M);
  let ran: boolean;
  try {
    ran = airTransition(s, dx, dy, dz);
  } finally {
    release?.();
  }

  // CPhysicsObj::handle_all_collisions @ 00514780.
  const hit = ran && s.normal ? { x: s.normal.x, y: s.normal.z, z: s.normal.y } : null;
  const impactVy = hit ? vy : 0;
  if (ran && s.stationary >= 2) { vx = 0; vy = 0; vz = 0; }
  else if (hit) ({ x: vx, y: vy, z: vz } = bounceVelocity({ x: vx, y: vy, z: vz }, hit));

  const contact = s.contact ? { x: s.contact.x, y: s.contact.z, z: s.contact.y } : null;
  return {
    body: {
      x: s.x, y: s.z - restFloat, z: s.y,
      vx, vy, vz,
      contact,
      slide: !ran ? body.slide : { slidingNormal: s.sliding ? { x: s.slideX, z: s.slideY } : null },
      stationary: s.stationary,
    },
    landed: contact && contact.y >= FLOOR_WALKABLE_Z ? { normal: contact, support: s.support } : null,
    impactVy,
    hit,
  };
}

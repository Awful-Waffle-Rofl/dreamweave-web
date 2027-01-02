/**
 * The airborne body moved as ONE 3-D sweep, as retail moves it: CTransition::find_transitional_position @ 0050bdf0
 * over the ported collision tests, then CPhysicsObj::handle_all_collisions @ 00514780 for the velocity. A hit on
 * the way up, against a wall and on the way down are the same mechanism, so none of them can be lost to another.
 *
 * A body in contact with a face it cannot stand on (a steep roof, an object's side) is in retail's contact mode: its
 * move runs along that plane, it steps up or slides on what it hits, and steps down 0.04 m to stay on the face.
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

/** A contact plane: unit normal n and d with n . p + d = 0 on it. */
export type AirPlane = Vec3 & { d: number };

/**
 * A body in flight, as one step hands it to the next.
 *
 * At take-off, build it with `takeOffBody`. The caller passes what retail carries into the first air step (CMotionInterp::jump @ 00528780 clears only
 * OnWalkable; CPhysicsObj::get_object_info @ 00511cc0 passes the rest on), all from the ground movement:
 * - `contact`: the floor plane the body stands on (walkable). It is what marks a take-off: a velocity leaving the plane
 *   drops the contact, and a first step that gets nowhere moves the body out of the faces it was left in.
 * - `slide`: the sliding normal of the last ground move, null if it had none; a jump whose first step gets nowhere
 *   takes that of the wall it is pressed against and running into.
 * - `cell`: the body's env cell; `stationary` 0.
 * After that, pass on the `body` of the step before.
 */
export interface AirBody {
  /** Feet, three.js world (y = height). */
  x: number; y: number; z: number;
  vx: number; vy: number; vz: number;
  /** The plane the body is in contact with (three.js world); null = free flight. */
  contact: AirPlane | null;
  /** The sliding normal, horizontal (three.js x, z). */
  slide: SlideState;
  /** COLLISIONINFO::frames_stationary_fall: `blocked` in whole steps, at most 3. */
  stationary: 0 | 1 | 2 | 3;
  /** How long the body has gone nowhere, in retail steps of 1/30 s; 0 at take-off. */
  blocked: number;
  /** The env cell the body is in, 0 outdoors: tested first, and what scopes what it can touch. */
  cell: number;
  /** The server objects that were walls on the last step (`standingIn`); absent when none. */
  standing?: readonly string[];
  /** The moving objects that refused the take-off's first step: walls until the body is above them; absent when none. */
  flightWalls?: readonly string[];
}

/**
 * The body to hand to the first air step of a jump (three.js axes): the ground path's feet, the launch velocity, the
 * normal of the floor it stands on, the ground move's slide state and env cell, and the collider's body spheres.
 *
 * The contact plane's `d` describes the plane touching the foot sphere where it is drawn, not the floor's own plane:
 * do not read the ground's height from it.
 */
export function takeOffBody(
  feet: Vec3, velocity: Vec3, floorNormal: Vec3, slide: SlideState, cell: number,
  layout: { radius: number; heights: readonly number[] },
): AirBody {
  // The floor plane lies under the foot sphere at the height it is drawn (feet rest on the floor, not on the sphere).
  const rest = feet.y + Math.max(layout.radius, layout.heights[0]);
  const d = layout.radius - (floorNormal.x * feet.x + floorNormal.y * rest + floorNormal.z * feet.z);
  const n = slide.slidingNormal;
  return {
    x: feet.x, y: feet.y, z: feet.z, vx: velocity.x, vy: velocity.y, vz: velocity.z,
    contact: { x: floorNormal.x, y: floorNormal.y, z: floorNormal.z, d },
    slide: { slidingNormal: n ? { x: n.x, z: n.z } : null }, stationary: 0, blocked: 0, cell,
  };
}

export type AirSupport =
  | { kind: 'world' } | { kind: 'object'; key: CollisionKey } | { kind: 'wedged' };

export interface AirStep {
  body: AirBody;
  /** Set when the step ended on a walkable plane (N.up >= FloorZ). */
  landed: { normal: Vec3; support: AirSupport } | null;
  /**
   * Set when the step ended on terrain too steep to stand on (its normal): the flight is over and the terrain slide
   * takes the body. The returned velocity has had the collision response already; do not bounce it again.
   */
  slope: Vec3 | null;
  /** Vertical speed before the response, on every hit and every landing; 0 when there was neither. */
  impactVy: number;
  /** The collision normal the response used (three.js), or null (retail leaves it empty on a building landing). */
  hit: Vec3 | null;
  /**
   * The part of `dt` left when the body touched a walkable and the sweep ended there, for the caller to run as grounded
   * movement; 0 when the whole step was used.
   */
  unusedSeconds: number;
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
   */
  isCreature: (key: CollisionKey) => boolean;
  /**
   * True for a shape of an object that can move (a creature, a player, anything not stuck in place); `isCreature`
   * when absent. A body that starts a step inside one that `creatures` registered has it as an upright wall
   * (`standingIn`).
   */
  canMove?: (key: CollisionKey) => boolean;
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
/** The step up and step down of a body that is in contact but not on a walkable. */
const CONTACT_STEP_M = 0.04;
/** Retail's physics step: the unit the blocked time is counted in. */
const RETAIL_STEP_S = 1 / 30;
/** Faces a take-off is moved out of, one at a time, and how far clear of each it is left, m. */
const CLEAR_PASSES = 8;
const CLEAR_MARGIN_M = 0.001;
/** How close a wall is to count as the one a take-off is pressed against, past the body radius, m. */
const PRESS_M = 0.1;
/** Slack past the body radius for the BSP source query, m. */
const SOURCE_REACH_SLACK_M = 0.1;
/** transitional_insert's tries for a move, a step down and a placement (insert_into_cell's are the same number). */
const MOVE_TRIES = 3;
const STEP_DOWN_TRIES = 5;

const enum State { Ok = 1, Collided = 2, Adjusted = 3, Slid = 4 }

type V = { x: number; y: number; z: number };
type Quat = { w: number; x: number; y: number; z: number };

/** A contact plane inside the sweep, with what made it. */
interface Plane extends AirPlane { support: AirSupport; terrain: boolean }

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
  /** COLLISIONINFO contact plane of this step, and the last step's (last_known_contact_plane). */
  contact: Plane | null;
  lastKnown: Plane | null;
  /** ObjectInfo state Contact at the start of the step: the previous step left a contact plane. */
  hadContact: boolean;
  /** Collision normal: once set it stays for the whole transition. */
  normal: V | null;
  /** Sliding normal, horizontal (AC x, y). */
  slideX: number; slideY: number; sliding: boolean;
  blocked: number;
  /** This frame's share of a retail step. */
  share: number;
  /** OBJECTINFO::kill_velocity ran. */
  killed: boolean;
  /** SPHEREPATH collide / step_up_normal / backup position. */
  collide: boolean;
  collideNormal: V;
  bx: number; by: number; bz: number;
  /** SPHEREPATH step_down, step_down_amt, step_up, walk_interp. */
  stepDown: boolean;
  stepDownAmt: number;
  stepUp: boolean;
  walkInterp: number;
  /** SPHEREPATH neg_poly_hit: the negated normal of a polygon touched but not run into; and neg_step_up. */
  negHit: V | null;
  negStepUp: boolean;
  sources: BodySources;
  /** The env cell the body is in (0: outdoors), tested first; found again from the last one each step. */
  cell: number;
  /** The fraction of the move not run because a walkable ended it. */
  unused: number;
  /** The first step of the move got nowhere. */
  refused: boolean;
  /** The objects that are walls for this step (`standingIn`); null (the usual case) when none. */
  standing: Standing | null;
}

/**
 * One shape's side of an upright wall: its outward normal (horizontal, AC), and how far the body may still come towards
 * it, m (0 for a wall at the body; more for a held object the body is not touching).
 */
type Wall = V & { room: number };
/** The objects that are walls for a step: which, their walls, and the flight's; and where the step started. */
interface Standing { ids: Set<string>; walls: Wall[]; flight: string[]; x: number; y: number }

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

const length = (v: V): number => Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z);
const zero = (): V => ({ x: 0, y: 0, z: 0 });
const WORLD_SUPPORT: AirSupport = { kind: 'world' };

/** The plane with unit normal (nx, ny, nz) through (px, py, pz). */
function plane(nx: number, ny: number, nz: number, px: number, py: number, pz: number, support: AirSupport, terrain = false): Plane {
  return { x: nx, y: ny, z: nz, d: -(nx * px + ny * py + nz * pz), support, terrain };
}

/** `poly`'s plane in the world. */
function polyPlane(cell: BodyBsp, poly: PhysicsPolygon): Plane {
  const n = worldNormal(cell, poly.plane.normal);
  const v = poly.vertices[0];
  const p = rotateInto(cell.quat, false, v.x * cell.scale, v.y * cell.scale, v.z * cell.scale, zero());
  return plane(n.x, n.y, n.z, p.x + cell.origin.x + cell.blockOffsetX, p.y + cell.origin.y + cell.blockOffsetY, p.z + cell.origin.z, WORLD_SUPPORT);
}

/** OBJECTINFO::validate_walkable @ 0050d010 against the land cell under the check position. */
function hitTerrain(s: Sweep, placement: boolean): State {
  const terrain = s.world.terrain;
  if (!terrain || !s.sources.land) return State.Ok;
  if (s.world.openSea?.(s.cx, s.cy)) return State.Collided;
  const t = terrain(s.cx, s.cy);
  if (!t) return State.Ok;
  const nz = t.normal.y;
  const dist = (s.cz + s.heights[0] - s.radius - t.height) * nz + (t.waterDepth ?? 0);
  if (dist > EPSILON) return State.Ok;
  const before = terrain(s.x, s.y);
  if (before && s.z + s.heights[0] - s.radius - before.height <= -TERRAIN_BELOW_REACH_M) return State.Ok;
  s.contact = plane(t.normal.x, t.normal.z, nz, s.cx, s.cy, t.height, WORLD_SUPPORT, true);
  if (!s.hadContact && !placement && !s.stepDown) s.normal = { x: t.normal.x, y: t.normal.z, z: nz };
  if (dist >= -EPSILON) return State.Ok;
  if (s.stepDown) {
    const interp = (1 + dist / nz / (s.stepDownAmt * s.walkInterp)) * s.walkInterp;
    if (interp >= s.walkInterp || interp < -0.1) return State.Collided;
    s.walkInterp = interp;
  }
  s.cz -= dist / nz;
  return State.Adjusted;
}

/** BSPTREE::step_sphere_down @ 0053a210: set the foot sphere down on a face within the step. */
function stepDownBsp(s: Sweep, cell: BodyBsp): State {
  const k = 1 / cell.scale;
  toLocal(cell, s.cx, s.cy, s.cz + s.heights[0], LOCAL);
  const up = rotateInto(cell.quat, true, 0, 0, 1, zero());
  const drop = s.stepDownAmt * s.walkInterp * k;
  return restOnWalkable(s, cell, s.radius * k, { x: -up.x * drop, y: -up.y * drop, z: -up.z * drop }, up,
    s.stepDown ? LANDING_Z : 0);
}

/** find_walkable from the foot sphere at LOCAL along `movement`: move it there and take that face's plane. */
function restOnWalkable(s: Sweep, cell: BodyBsp, radius: number, movement: V, up: V, allowance: number): State {
  const path: WalkablePath = { walkInterp: s.walkInterp, walkableAllowance: allowance };
  const valid: CollisionSphere = { center: { x: LOCAL.x, y: LOCAL.y, z: LOCAL.z }, radius };
  const poly = findWalkable(cell.bsp, path, valid, movement, up);
  if (!poly) return State.Ok;
  const d = rotateInto(cell.quat, false,
    (valid.center.x - LOCAL.x) * cell.scale, (valid.center.y - LOCAL.y) * cell.scale, (valid.center.z - LOCAL.z) * cell.scale, zero());
  s.cx += d.x; s.cy += d.y; s.cz += d.z;
  s.walkInterp = path.walkInterp;
  s.contact = polyPlane(cell, poly);
  return State.Adjusted;
}

/** One BSP source: CEnvCell / CBuildingObj / part-BSP collision (BSPTREE::find_collisions @ 0053a440). */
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
  if (s.stepDown) return stepDownBsp(s, cell);
  toLocal(cell, s.cx, s.cy, s.cz + s.heights[0], LOCAL);
  toLocal(cell, s.x, s.y, s.z + s.heights[0], LOCAL_CUR);
  MOVE.x = LOCAL.x - LOCAL_CUR.x; MOVE.y = LOCAL.y - LOCAL_CUR.y; MOVE.z = LOCAL.z - LOCAL_CUR.z;
  SPHERE.center = LOCAL; SPHERE.radius = s.radius * k;
  // The retry after a foot hit: set the sphere down on a walkable it overlaps.
  if (s.collide) return restOnWalkable(s, cell, SPHERE.radius, MOVE, rotateInto(cell.quat, true, 0, 0, 1, zero()), LANDING_Z);
  if (!s.hadContact) {
    const foot = bodyPolyHit(cell.bsp, SPHERE, MOVE);
    if (foot) return setCollide(s, worldNormal(cell, foot.plane.normal));
    toLocal(cell, s.cx, s.cy, s.cz + s.heights[1], LOCAL);
    const head = bodyPolyHit(cell.bsp, SPHERE, MOVE);
    if (head) { s.normal = worldNormal(cell, head.plane.normal); return State.Collided; }
    return State.Ok;
  }
  // In contact: the foot steps up onto what it runs into, the head slides off it, and a polygon only touched is
  // remembered for after every source has passed.
  const foot = findAnyPolyHit(cell.bsp, SPHERE, MOVE);
  if (foot) return stepUpOrSlide(s, worldNormal(cell, foot.plane.normal));
  touched = null;
  touchWalk(cell.bsp, SPHERE);
  const footTouched = touched as PhysicsPolygon | null;
  toLocal(cell, s.cx, s.cy, s.cz + s.heights[1], LOCAL);
  const head = findAnyPolyHit(cell.bsp, SPHERE, MOVE);
  if (head) return slideSphere(s, 0, worldNormal(cell, head.plane.normal));
  touched = null;
  touchWalk(cell.bsp, SPHERE);
  const headTouched = touched as PhysicsPolygon | null;
  const hit = headTouched ?? footTouched;
  if (hit) {
    const n = worldNormal(cell, hit.plane.normal);
    s.negHit = { x: -n.x, y: -n.y, z: -n.z };
    s.negStepUp = !headTouched;
  }
  return State.Ok;
}

/** SPHEREPATH::set_collide @ 005378a0: remember the spot and try again looking for a walkable. */
function setCollide(s: Sweep, normal: V): State {
  s.collide = true;
  s.bx = s.cx; s.by = s.cy; s.bz = s.cz;
  s.collideNormal = normal;
  s.walkInterp = 1;
  return State.Adjusted;
}

/** The slide along the crease of the obstacle's normal `n` and the contact plane, for body sphere `i`. */
function slideAlong(s: Sweep, i: number, n: V, againstPlane: (p: Plane) => boolean): State | null {
  const p = s.contact ?? s.lastKnown;
  if (!p) return State.Collided;
  const mx = s.cx - s.x, my = s.cy - s.y, mz = s.cz - s.z;
  const dx = n.y * p.z - n.z * p.y, dy = n.z * p.x - n.x * p.z, dz = n.x * p.y - n.y * p.x;
  const d2 = dx * dx + dy * dy + dz * dz;
  if (d2 >= EPSILON) {
    const k = (dx * mx + dy * my + dz * mz) / d2;
    const px = dx * k, py = dy * k, pz = dz * k;
    if (px * px + py * py + pz * pz < EPSILON) return State.Collided;
    s.cx += px - mx; s.cy += py - my; s.cz += pz - mz;
    return State.Slid;
  }
  if (againstPlane(p)) return null;
  const into = mx * n.x + my * n.y + mz * n.z;
  s.cx -= n.x * into; s.cy -= n.y * into; s.cz -= n.z * into;
  return State.Slid;
}

function unit(v: V): V | null {
  const l = length(v);
  return l < EPSILON ? null : { x: v.x / l, y: v.y / l, z: v.z / l };
}

/** CSphere::slide_sphere @ 00537440: slide body sphere `i` off a polygon or a cylinder with normal `normal`. */
function slideSphere(s: Sweep, i: number, normal: V): State {
  if (normal.x === 0 && normal.y === 0 && normal.z === 0) {
    s.cx += (s.x - s.cx) * 0.5; s.cy += (s.y - s.cy) * 0.5; s.cz += (s.z - s.cz) * 0.5;
    return State.Adjusted;
  }
  s.normal = unit(normal) ?? zero();
  const state = slideAlong(s, i, normal, (p) => p.x * normal.x + p.y * normal.y + p.z * normal.z < 0);
  if (state !== null) return state;
  // The obstacle faces away from the contact plane: nowhere to slide.
  const back = unit({ x: s.x - s.cx, y: s.y - s.cy, z: s.z - s.cz });
  if (back) s.normal = back;
  return State.Collided;
}

/** CSphere::slide_sphere @ 00536f40: slide off a sphere object centred at `o`; `disp` is the check sphere from it. */
function slideOffObject(s: Sweep, i: number, o: SphereObstacle, disp: V): State {
  const n = unit({ x: s.x - o.x, y: s.y - o.z, z: s.z + s.heights[i] - o.y });
  if (!n) return State.Collided;
  s.normal = n;
  return slideAlong(s, i, n, (p) => p.x * disp.x + p.y * disp.y + p.z * disp.z < 0) ?? State.Collided;
}

/** SPHEREPATH::step_up_slide @ 0050c3b0, after a step up that found nothing. */
function stepUpOrSlide(s: Sweep, normal: V): State {
  if (stepUp(s)) return State.Ok;
  s.contact = null;
  return slideSphere(s, 0, normal);
}

/** CTransition::step_up @ 0050b610 for a body off a walkable: CONTACT_STEP_M, any face above LandingZ. */
function stepUp(s: Sweep): boolean {
  const x = s.cx, y = s.cy, z = s.cz;
  s.contact = null;
  s.stepUp = true;
  const ok = stepDown(s);
  s.stepUp = false;
  if (!ok) { s.cx = x; s.cy = y; s.cz = z; }
  return ok;
}

/** CTransition::step_down @ 0050b2a0: lower (not during a step up), find a face, and check the body fits there. */
function stepDown(s: Sweep): boolean {
  s.negHit = null;
  s.stepDown = true;
  s.stepDownAmt = CONTACT_STEP_M;
  s.walkInterp = 1;
  if (!s.stepUp) s.cz -= CONTACT_STEP_M;
  const state = transitionalInsert(s, STEP_DOWN_TRIES, false);
  s.stepDown = false;
  const found = s.contact as Plane | null;
  if (state !== State.Ok || !found || found.z < LANDING_Z) return false;
  const clear = transitionalInsert(s, 1, true) === State.Ok;
  s.contact = found;
  return clear;
}

/**
 * CSphere::intersects_sphere @ 00537a80. A creature's sphere blocks, but is neither landed on nor stepped down to.
 */
function hitSphere(s: Sweep, o: SphereObstacle, key: CollisionKey, placement: boolean): State {
  const sum = o.radius + s.radius - EPSILON;
  // Obstacles are three.js world: (x, height y, z).
  const fx = s.cx - o.x, fy = s.cy - o.z, fz = s.cz + s.heights[0] - o.y;
  const hz = s.cz + s.heights[1] - o.y;
  const foot = fx * fx + fy * fy + fz * fz <= sum * sum;
  const head = fx * fx + fy * fy + hz * hz <= sum * sum;
  if (!foot && !head) return State.Ok;
  if (placement) return State.Collided;
  if (s.stepDown) {
    // CSphere::step_sphere_down @ 00536d20.
    if (s.world.isCreature(key)) return State.Ok;
    const drop = s.stepDownAmt * s.walkInterp;
    const r = sum + EPSILON;
    const t = (Math.sqrt(r * r - (fx * fx + fy * fy)) - fz) / drop;
    const interp = (1 - t) * s.walkInterp;
    if (!(interp < s.walkInterp && interp >= -0.1)) return State.Collided;
    const lift = drop * t;
    const n = { x: fx / r, y: fy / r, z: (fz + lift) / r };
    if (n.z <= LANDING_Z) return State.Ok;
    s.contact = plane(n.x, n.y, n.z, o.x + n.x * o.radius, o.z + n.y * o.radius, o.y + n.z * o.radius, { kind: 'object', key });
    s.walkInterp = interp;
    s.cz += lift;
    return State.Adjusted;
  }
  if (!s.collide) {
    if (s.hadContact) {
      if (!foot) return slideOffObject(s, 1, o, { x: fx, y: fy, z: hz });
      if (s.sources.stepUpHeight < sum + EPSILON - fz) return slideOffObject(s, 0, o, { x: fx, y: fy, z: fz });
      return stepUpOrSlide(s, { x: s.x - o.x, y: s.y - o.z, z: s.z + s.heights[0] - o.y });
    }
    const n = unit({ x: s.x - o.x, y: s.y - o.z, z: s.z + (foot ? s.heights[0] : s.heights[1]) - o.y });
    if (!n) return State.Collided;
    if (foot) return setCollide(s, n);
    s.normal = n;
    return State.Collided;
  }
  if (s.world.isCreature(key)) return State.Ok;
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
  // Retail takes the plane from the sphere before it moves it back.
  s.contact = plane(n.x, n.y, n.z, s.cx - n.x * s.radius, s.cy - n.y * s.radius, s.cz + s.heights[0] - n.z * s.radius,
    { kind: 'object', key });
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

/** CCylSphere::intersects_sphere @ 0053b440. */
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
  if (s.stepDown) {
    // CCylSphere::step_sphere_down @ 0053a9b0.
    const drop = s.stepDownAmt * s.walkInterp;
    const lift = height + s.radius - fz;
    const interp = (1 - lift / drop) * s.walkInterp;
    if (!(interp < s.walkInterp && interp >= -0.1)) return State.Collided;
    s.contact = plane(0, 0, 1, s.cx, s.cy, s.cz + s.heights[0] + lift - s.radius, { kind: 'object', key });
    s.walkInterp = interp;
    s.cz += lift;
    return State.Adjusted;
  }
  if (!s.collide) {
    if (s.hadContact) {
      const i = foot ? 0 : 1;
      const z = foot ? fz : hz;
      const n = cylinderNormal(s, o, s.heights[i], sum, z);
      if (!foot || s.sources.stepUpHeight < s.radius + height - fz) return slideSphere(s, i, n);
      return stepUpOrSlide(s, n);
    }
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
  s.cx += mx * t; s.cy += my * t; s.cz += mz * t;
  s.contact = plane(0, 0, 1, s.cx, s.cy, s.cz + s.heights[0] - s.radius, { kind: 'object', key });
  s.walkInterp = interp;
  return State.Adjusted;
}

/** The way out of `verts` for a sphere at `c` that overlaps them from the front, all in one space; null when clear. */
function wayOut(verts: readonly V[], n: V, d: number, c: V, radius: number): V | null {
  const front = n.x * c.x + n.y * c.y + n.z * c.z + d;
  if (front < 0 || front >= radius - EPSILON) return null;
  // The polygon's point nearest the centre: under it when that is inside, else on the nearest edge.
  let px = c.x - n.x * front, py = c.y - n.y * front, pz = c.z - n.z * front;
  let inside = true, turn = 0, best = Infinity, ex = 0, ey = 0, ez = 0;
  for (let i = 0; i < verts.length; i++) {
    const u = verts[i], v = verts[(i + 1) % verts.length];
    const ux = v.x - u.x, uy = v.y - u.y, uz = v.z - u.z, wx = px - u.x, wy = py - u.y, wz = pz - u.z;
    const side = (uy * wz - uz * wy) * n.x + (uz * wx - ux * wz) * n.y + (ux * wy - uy * wx) * n.z;
    if (side !== 0) { if (turn === 0) turn = Math.sign(side); else if (Math.sign(side) !== turn) inside = false; }
    const len = ux * ux + uy * uy + uz * uz;
    const t = len > 0 ? Math.max(0, Math.min(1, (wx * ux + wy * uy + wz * uz) / len)) : 0;
    const qx = u.x + ux * t, qy = u.y + uy * t, qz = u.z + uz * t;
    const dist = (c.x - qx) ** 2 + (c.y - qy) ** 2 + (c.z - qz) ** 2;
    if (dist < best) { best = dist; ex = qx; ey = qy; ez = qz; }
  }
  if (!inside) { px = ex; py = ey; pz = ez; }
  const ax = c.x - px, ay = c.y - py, az = c.z - pz;
  const away = Math.sqrt(ax * ax + ay * ay + az * az);
  if (away >= radius - EPSILON || away < EPSILON) return null;
  const k = (radius - away) / away;
  return { x: ax * k, y: ay * k, z: az * k };
}

/**
 * The deepest overlap of the body at its position with any source in `s.sources`, as the move that ends it: up for a
 * face it could stand on, else the shortest way out.
 */
function deepestOverlap(s: Sweep): V | null {
  let push: V | null = null, deep = 0;
  const take = (x: number, y: number, z: number): void => {
    const l = x * x + y * y + z * z;
    if (l > deep) { deep = l; push = { x, y, z }; }
  };
  for (const cell of s.sources.bsps) {
    const k = 1 / cell.scale;
    for (const h of s.heights) {
      toLocal(cell, s.x, s.y, s.z + h, LOCAL);
      SPHERE.center = LOCAL; SPHERE.radius = (s.radius + CLEAR_MARGIN_M) * k;
      overlapWalk(cell.bsp, SPHERE, (poly) => {
        const n = poly.plane.normal, c = SPHERE.center;
        // A body whose sphere does not overlap the polygon itself is never moved; the margin only sets how far.
        if (!wayOut(poly.vertices, n, poly.plane.distance, c, s.radius * k)) return;
        const out = wayOut(poly.vertices, n, poly.plane.distance, c, SPHERE.radius)!;
        const up = worldNormal(cell, n).z;
        const walkable = up >= FLOOR_WALKABLE_Z;
        if (walkable && h === s.heights[0]) {
          // A floor or a stair's tread under the feet: retail's placement rests the sphere on its plane, straight up.
          const front = n.x * c.x + n.y * c.y + n.z * c.z + poly.plane.distance;
          take(0, 0, (SPHERE.radius - front) * cell.scale / up);
          return;
        }
        const w = rotateInto(cell.quat, false, out.x * cell.scale, out.y * cell.scale, out.z * cell.scale, zero());
        if (!walkable) return take(w.x, w.y, w.z);
        // A ledge at head height: out sideways, not up onto it.
        const clear = s.radius + CLEAR_MARGIN_M, depth = Math.hypot(w.x, w.y, w.z);
        const full = (clear - depth) / depth;
        const flat = Math.hypot(w.x, w.y) * full, dz = w.z * full;
        if (flat <= EPSILON) return;
        const more = (Math.sqrt(clear * clear - dz * dz) - flat) / flat;
        take(w.x * full * more, w.y * full * more, 0);
      });
    }
  }
  const round = (ox: number, oy: number, oz: number, sum: number): void => {
    const away = Math.sqrt(ox * ox + oy * oy + oz * oz);
    if (away < sum - EPSILON && away > EPSILON) { const k = (sum - away) / away; take(ox * k, oy * k, oz * k); }
  };
  const clear = s.radius + CLEAR_MARGIN_M;
  for (const o of s.sources.spheres) for (const h of s.heights) round(s.x - o.x, s.y - o.z, s.z + h - o.y, o.radius + clear);
  for (const o of s.sources.cylinders) {
    if (s.z + s.heights[s.heights.length - 1] + s.radius > o.bottomY && s.z + s.heights[0] - s.radius < o.topY - EPSILON) {
      round(s.x - o.x, s.y - o.z, 0, o.radius + clear);
    }
  }
  return push;
}

function overlapWalk(node: CollisionBSPNode | undefined, sphere: CollisionSphere, visit: (poly: PhysicsPolygon) => void): void {
  if (!node) return;
  const c = sphere.center;
  if (node.boundingSphere) {
    const b = node.boundingSphere.center;
    const dx = c.x - b.x, dy = c.y - b.y, dz = c.z - b.z, r = sphere.radius + node.boundingSphere.radius;
    if (dx * dx + dy * dy + dz * dz > r * r) return;
  }
  if (node.type === 'LEAF') {
    for (const poly of node.polygons ?? []) if (polygonTouchesSphere(poly, sphere)) visit(poly);
    return;
  }
  overlapWalk(node.posNode, sphere, visit);
  overlapWalk(node.negNode, sphere, visit);
}

/**
 * For a take-off. The ground path can leave the body inside a face (a stair's tread or edge, a wall at a corner), where
 * retail's placement would not rest it; every step from there would be refused. Move it out first, deepest overlap
 * first, and no further than a body radius in all.
 */
function clearStart(s: Sweep): void {
  const x = s.x, y = s.y, z = s.z;
  for (let i = 0; i < CLEAR_PASSES; i++) {
    s.cx = s.x; s.cy = s.y; s.cz = s.z;
    querySources(s);
    const push = deepestOverlap(s);
    if (!push) return;
    if (Math.hypot(s.x + push.x - x, s.y + push.y - y, s.z + push.z - z) > s.radius) break;
    s.x += push.x; s.y += push.y; s.z += push.z;
  }
}

/**
 * The wall the body is pressed against and running into at take-off (horizontal normal, AC), null if none. Retail's
 * body pushed into a wall still holds that sliding normal when it jumps (CPhysicsObj::SetPositionInternal @ 00515330
 * sets it only when a transition ran, and a move projected to nothing runs none); ours can arrive without it.
 */
function pressedWall(s: Sweep, vx: number, vy: number): V | null {
  s.cx = s.x; s.cy = s.y; s.cz = s.z;
  querySources(s);
  const reach = s.radius + PRESS_M;
  let found: V | null = null;
  let most = 0;
  const take = (nx: number, ny: number): void => {
    const l = Math.hypot(nx, ny);
    const into = l > EPSILON ? (nx * vx + ny * vy) / l : 0;
    if (into < most) { most = into; found = { x: nx / l, y: ny / l, z: 0 }; }
  };
  for (const cell of s.sources.bsps) {
    for (const h of s.heights) {
      toLocal(cell, s.x, s.y, s.z + h, LOCAL);
      SPHERE.center = LOCAL; SPHERE.radius = reach / cell.scale;
      overlapWalk(cell.bsp, SPHERE, (poly) => {
        const n = worldNormal(cell, poly.plane.normal);
        if (Math.abs(n.z) >= FLOOR_WALKABLE_Z) return;
        if (wayOut(poly.vertices, poly.plane.normal, poly.plane.distance, SPHERE.center, SPHERE.radius)) take(n.x, n.y);
      });
    }
  }
  const against = (ox: number, oy: number, radius: number): void => {
    if (ox * ox + oy * oy < (radius + reach) ** 2) take(ox, oy);
  };
  const top = s.z + s.heights[s.heights.length - 1] + s.radius, bottom = s.z + s.heights[0] - s.radius;
  for (const o of s.sources.spheres) if (o.y + o.radius > bottom && o.y - o.radius < top) against(s.x - o.x, s.y - o.z, o.radius);
  for (const o of s.sources.cylinders) if (top > o.bottomY && bottom < o.topY - EPSILON) against(s.x - o.x, s.y - o.z, o.radius);
  return found;
}

/**
 * Where a take-off is put when the ground path's resting place would lose it: clear of every face it is left in
 * (three.js world feet). The step does this only when its first move is refused; exported for the tests.
 */
export function clearOfFaces(body: AirBody, world: AirWorld): Vec3 {
  const s = sweepOf(body, 0, world);
  clearStart(s);
  const { radius, heights } = world.collider.bodySphereLayout;
  return { x: s.x, y: s.z - Math.max(0, radius - heights[0]), z: s.y };
}

/**
 * Every source once, in order, stopping at the first that does not pass: the landscape first for a body outdoors, the
 * env cell first and the landscape last for one indoors, as retail tests the body's current cell first.
 *
 * Retail goes cell by cell, the body's first (env or terrain, then building, then that cell's objects). Here all part
 * meshes come first, then all spheres, then all cylinders: when two sources in different cells block in one step, the
 * other one's normal can win, and a foot hit on an object can lose the step's landing retry to a wall.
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

/**
 * The env cell at the sweep's position: retail keeps the one it had when no cell holds the point and the body does not
 * reach the land (a dungeon wall's corner, a seam between cells), as DungeonCollision.nextBodyCell does for a walk.
 */
function bodyCell(s: Sweep): number {
  const found = s.col.findCellContaining(s.x, s.y, s.z + s.heights[0], s.cell);
  if (found || !s.cell) return found;
  s.col.bodySources(s.x, s.y, s.z, s.radius, s.sources, s.cell);
  return s.sources.land ? 0 : s.cell;
}

function querySources(s: Sweep): void {
  s.cell = bodyCell(s);
  s.col.bodySources(s.cx, s.cy, s.cz, s.radius + SOURCE_REACH_SLACK_M, s.sources, s.cell);
  if (!s.standing) return;
  const { spheres, sphereKeys, cylinders, cylinderKeys } = s.sources;
  leaveOut(spheres, sphereKeys, s.standing.ids);
  leaveOut(cylinders, cylinderKeys, s.standing.ids);
}

/** The object a shape belongs to: its key without the shape's own part (`creature:<guid>:<shape>`). */
const objectOf = (key: CollisionKey): string => String(key).slice(0, String(key).lastIndexOf(':'));

function leaveOut(shapes: unknown[], keys: CollisionKey[], ids: ReadonlySet<string>): void {
  for (let i = keys.length - 1; i >= 0; i--) {
    if (ids.has(objectOf(keys[i]))) { shapes.splice(i, 1); keys.splice(i, 1); }
  }
}

/**
 * The server objects that are walls for this step; null when none. An object is *over* the body when the body is
 * within a shape's reach across and inside the object's whole height: the room it would take up as an upright wall.
 *
 * - `step`: a moving object one of the body's spheres overlaps where the step starts (hitSphere's and hitCylinder's
 *   own tests). A refused step is undone, so only the object's own movement (positions come over the network) or the
 *   ground movement leaves a body so.
 * - `takeOff`: also a moving object that is over the body. The ground movement stops a body against a sphere a hair
 *   inside its reach across and clear of it, and the jump's first step then rises into its bulge.
 * - `refused`: a take-off whose first step got nowhere: any server object over the body, a lifestone too.
 *
 * `held`, the walls of the step before, stay walls while they are over the body: between a creature's two spheres
 * there is a waist, and a body rising through it would otherwise hit the upper sphere from beneath. A held moving
 * object stays one until the feet are above it even when it is no longer over the body, but only at its reach: the body
 * may come that close and no closer. A slide along it leaves the body a hair outside, where the next step would hit it
 * and lose the jump; one that walks off leaves the body free to follow.
 *
 * `flight`, the moving objects that refused the take-off's first step (stepAirborneBody), are walls whether or not
 * they are over the body yet, until its feet are above them: a jump into a creature from just short of touching rises
 * as one that starts touching, wherever the frame rate let the walk stop.
 *
 * A wall leaves up and down free, and away and along; only the sideways part that would go deeper is taken out
 * (`keepOut`), with no landing, wedge, blocked time or velocity loss. All its shapes are left out of the step. A
 * deliberate difference from retail, whose sweep refuses these steps (a jump that does nothing), and the grounded
 * step's escape rule (DungeonCollision.obstacleTestMovement) for the air.
 */
function standingIn(
  s: Sweep, canMove: (key: CollisionKey) => boolean, held: readonly string[], when: 'step' | 'takeOff' | 'refused',
  flight: readonly string[],
): Standing | null {
  s.cx = s.x; s.cy = s.y; s.cz = s.z;
  querySources(s);
  // A flight's or a held wall may stand further off than one step's sources reach.
  if (flight.length || held.length) s.col.bodySources(s.cx, s.cy, s.cz, CREATURE_REACH_M, s.sources, s.cell);
  interface Near { moves: boolean; overlaps: boolean; across: boolean; bottom: number; top: number; walls: Wall[]; apart: Wall[] }
  const near = new Map<string, Near>();
  /** One shape: its axis offset, its reach across, its height, and whether a body sphere overlaps it. */
  const add = (key: CollisionKey, dx: number, dy: number, sum: number, bottom: number, top: number, overlaps: boolean): void => {
    // Only a server object's key carries its shape after the object (addCreatureObstacles).
    if (!String(key).startsWith('creature:')) return;
    const id = objectOf(key);
    let o = near.get(id);
    if (!o) near.set(id, o = { moves: canMove(key), overlaps: false, across: false, bottom, top, walls: [], apart: [] });
    o.bottom = Math.min(o.bottom, bottom);
    o.top = Math.max(o.top, top);
    o.overlaps ||= overlaps;
    const l = Math.hypot(dx, dy);
    if (l <= sum) o.across = true;
    // On the shape's axis every way out is away from it.
    if (l > EPSILON) (l <= sum ? o.walls : o.apart).push({ x: dx / l, y: dy / l, z: 0, room: Math.max(0, l - sum) });
  };
  const { spheres, sphereKeys, cylinders, cylinderKeys } = s.sources;
  for (let i = 0; i < spheres.length; i++) {
    const o = spheres[i];
    const sum = o.radius + s.radius - EPSILON;
    const fx = s.x - o.x, fy = s.y - o.z;
    const over = s.heights.some((h) => { const fz = s.z + h - o.y; return fx * fx + fy * fy + fz * fz <= sum * sum; });
    add(sphereKeys[i], fx, fy, sum, o.y - o.radius, o.y + o.radius, over);
  }
  for (let i = 0; i < cylinders.length; i++) {
    const o = cylinders[i];
    const height = o.topY - o.bottomY;
    const sum = o.radius - EPSILON + s.radius;
    const fx = s.x - o.x, fy = s.y - o.z;
    const over = fx * fx + fy * fy <= sum * sum
      && s.heights.some((h) => Math.abs(height / 2 - (s.z + h - o.bottomY)) <= s.radius - EPSILON + height / 2);
    add(cylinderKeys[i], fx, fy, sum, o.bottomY, o.topY, over);
  }
  const feet = s.z + s.heights[0] - s.radius, head = s.z + s.heights[s.heights.length - 1] + s.radius;
  let found: Standing | null = null;
  for (const [id, o] of near) {
    const overBody = o.across && feet < o.top - EPSILON && head > o.bottom + EPSILON;
    const forFlight = flight.includes(id) && feet < o.top - EPSILON;
    const kept = o.moves && held.includes(id) && feet < o.top - EPSILON;
    const wall = forFlight || kept || (o.moves && (o.overlaps || (when === 'takeOff' && overBody)))
      || (overBody && (when === 'refused' || held.includes(id)));
    if (!wall) continue;
    found ??= { ids: new Set(), walls: [], flight: [], x: s.x, y: s.y };
    found.ids.add(id);
    found.walls.push(...o.walls);
    // The flight's own walls hold the body where it is, however far off the object; a held one only at its reach.
    if (forFlight) {
      found.flight.push(id);
      for (const w of o.apart) found.walls.push({ ...w, room: 0 });
    } else if (kept) found.walls.push(...o.apart);
  }
  return found;
}

/**
 * The part of a step's move that goes no further into any of `walls` than its room: the closest such move, up and down
 * untouched. `x`, `y`: how far the body has come since the walls were taken.
 */
function keepOut(o: V, walls: readonly Wall[], x0 = 0, y0 = 0): void {
  const left = (n: Wall): number => Math.max(0, n.room + x0 * n.x + y0 * n.y);
  const clear = (x: number, y: number): boolean => walls.every((n) => x * n.x + y * n.y >= -left(n) - 1e-12);
  if (clear(o.x, o.y)) return;
  // Along one of them, or not sideways at all (two objects on opposite sides).
  let bx = 0, by = 0, best = o.x * o.x + o.y * o.y;
  for (const n of walls) {
    const into = o.x * n.x + o.y * n.y + left(n);
    const x = o.x - into * n.x, y = o.y - into * n.y;
    const off = (o.x - x) ** 2 + (o.y - y) ** 2;
    if (into < 0 && off < best && clear(x, y)) { best = off; bx = x; by = y; }
  }
  o.x = bx; o.y = by;
}

/** insert_into_cell and check_other_cells: every source, again while one of them moves the check position. */
function insertPasses(s: Sweep, tries: number, placement: boolean): State {
  let state = State.Ok;
  for (let i = 0; i < tries; i++) {
    state = collidePass(s, placement);
    if (state === State.Slid) s.contact = null;
    else if (state !== State.Adjusted) break;
  }
  return state;
}

/**
 * CTransition::transitional_insert @ 0050b6f0: collide; after a foot hit in free flight accept a landing or back out;
 * in contact, handle a touched polygon, and step down to stay on the face.
 */
function transitionalInsert(s: Sweep, tries: number, placement: boolean): State {
  let state = State.Ok;
  for (let i = 0; i < tries; i++) {
    state = insertPasses(s, tries, placement);
    if (state === State.Collided) { s.negHit = null; return state; }
    if (state !== State.Ok) { s.negHit = null; continue; }
    if (placement) return state;
    if (s.collide) return landOrBackOut(s, tries);
    const neg = s.negHit;
    if (neg && !s.stepDown && !s.stepUp) {
      s.negHit = null;
      state = s.negStepUp ? stepUpOrSlide(s, neg) : slideSphere(s, 0, neg);
      continue;
    }
    if (s.contact || !s.hadContact || s.stepDown) return state;
    // The face is gone from under the body: look for it a step down, else let it go.
    const x = s.cx, y = s.cy, z = s.cz;
    if (stepDown(s)) return State.Ok;
    s.cx = x; s.cy = y; s.cz = z;
    s.contact = null;
    return State.Ok;
  }
  return state;
}

/** The retry after a free-flight foot hit found what it could: a landing the body fits in, else back out. */
function landOrBackOut(s: Sweep, tries: number): State {
  s.collide = false;
  const found = s.contact;
  if (found) {
    const normal = s.normal;
    querySources(s);
    const clear = transitionalInsert(s, tries, true) === State.Ok;
    s.contact = found; s.normal = normal;
    if (clear) return State.Ok;
  }
  s.cx = s.bx; s.cy = s.by; s.cz = s.bz;
  s.contact = null;
  // A body that had a contact plane is stopped instead, with no normal of the face's own.
  if (s.lastKnown) { s.killed = true; s.lastKnown = null; } else s.normal = s.collideNormal;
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

/** adjust_offset's last part: how far up a body whose foot sphere has sunk under the contact plane is put first. */
function planeLift(s: Sweep): number {
  const p = s.contact;
  if (!p || p.z <= EPSILON) return 0;
  const dist = s.x * p.x + s.y * p.y + (s.z + s.heights[0]) * p.z + p.d;
  if (dist >= s.radius - EPSILON) return 0;
  const lift = (s.radius - dist) / p.z;
  return Math.abs(lift) < s.radius ? lift : 0;
}

/** CTransition::validate_transition @ 0050aa70: accept or refuse the step, then the sliding normal and the stop count. */
function validateTransition(s: Sweep, state: State): boolean {
  let moved = false;
  if (state === State.Ok) {
    moved = Math.abs(s.cx - s.x) > EPSILON || Math.abs(s.cy - s.y) > EPSILON || Math.abs(s.cz - s.z) > EPSILON;
    if (moved) { s.x = s.cx; s.y = s.cy; s.z = s.cz; }
  } else {
    const p = s.lastKnown;
    if (p) {
      // A refused step of a body in contact stops it, and it keeps the face it still touches.
      s.killed = true;
      if (Math.abs(s.x * p.x + s.y * p.y + (s.z + s.heights[0]) * p.z + p.d) < s.radius + EPSILON) s.contact = p;
    }
    s.normal ??= AC_UP;
  }
  if (s.normal) {
    const l = Math.hypot(s.normal.x, s.normal.y);
    s.sliding = l > EPSILON;
    if (s.sliding) { s.slideX = s.normal.x / l; s.slideY = s.normal.y / l; }
  }
  if (moved) { s.blocked = 0; return true; }
  s.blocked = Math.min(STATIONARY_STUCK_FRAMES, s.blocked + s.share);
  if (stationary(s.blocked) < STATIONARY_STUCK_FRAMES) return false;
  // Going nowhere for three retail steps stands the body on a level plane.
  s.contact = plane(0, 0, 1, s.x, s.y, s.z + s.heights[0] - s.radius, { kind: 'wedged' });
  if (!s.hadContact) s.normal = AC_UP;
  return false;
}

const stationary = (blocked: number): 0 | 1 | 2 | 3 => Math.min(STATIONARY_STUCK_FRAMES, Math.floor(blocked + 1e-6)) as 0 | 1 | 2 | 3;

const onWalkable = (s: Sweep): boolean => !!s.contact && s.contact.z >= FLOOR_WALKABLE_Z;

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
    if (s.standing) keepOut(o, s.standing.walls, s.x - s.standing.x, s.y - s.standing.y);
    const lift = planeLift(s);
    if (o.x * o.x + o.y * o.y + o.z * o.z < EPSILON * EPSILON) return i > 0;
    s.lastKnown = i === 0 ? s.contact ?? s.lastKnown : s.contact;
    s.hadContact = s.contact !== null;
    s.sliding = false;
    s.contact = null;
    s.cx = s.x + o.x; s.cy = s.y + o.y; s.cz = s.z + o.z + lift;
    querySources(s);
    s.collide = false;
    s.negHit = null;
    const moved = validateTransition(s, transitionalInsert(s, MOVE_TRIES, false));
    if (i === 0) s.refused = !moved;
    // A walkable ends the flight: the rest of the move is grounded. A steeper contact is contact mode and goes on.
    if (onWalkable(s)) { s.unused = (n - 1 - i) / n; break; }
    if (s.blocked > 0) break;
  }
  return true;
}

/** The sweep's state at the start of a move of `body`; `share` is this move's part of a retail step. */
function sweepOf(body: AirBody, share: number, world: AirWorld): Sweep {
  const col = world.collider;
  const layout = col.bodySphereLayout;
  const restFloat = Math.max(0, layout.radius - layout.heights[0]);
  const c = body.contact;
  return {
    col, world,
    radius: layout.radius, heights: layout.heights,
    x: body.x, y: body.z, z: body.y + restFloat, cx: 0, cy: 0, cz: 0,
    // A contact plane is a surface in the world: the rest height does not enter it.
    contact: c ? { x: c.x, y: c.z, z: c.y, d: c.d, support: WORLD_SUPPORT, terrain: false } : null,
    lastKnown: null, hadContact: false, normal: null,
    slideX: body.slide.slidingNormal?.x ?? 0, slideY: body.slide.slidingNormal?.z ?? 0,
    sliding: body.slide.slidingNormal !== null,
    // A frame longer than a retail step still counts as one: a single hitch must not wedge a body.
    blocked: body.blocked, share,
    killed: false,
    collide: false, collideNormal: AC_UP, bx: 0, by: 0, bz: 0,
    stepDown: false, stepDownAmt: 0, stepUp: false, walkInterp: 1, negHit: null, negStepUp: false,
    sources: SOURCES,
    cell: (body.cell & 0xffff) >= 0x100 ? body.cell >>> 0 : 0, unused: 0, refused: false, standing: null,
  };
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
  const c = body.contact;
  // A walkable contact on the way in means a take-off (a flight that touched a walkable has ended).
  const takeOff = !!c && c.y >= FLOOR_WALKABLE_Z;
  let standing: Standing | null = null;
  let objectsNear = false;
  const canMove = world.canMove ?? world.isCreature;
  let flight: readonly string[] = body.flightWalls ?? [];
  const standingNow = (when: 'step' | 'takeOff' | 'refused'): Standing | null =>
    standingIn(sweepOf(body, 0, world), canMove, body.standing ?? [], when, flight);
  /** The moving objects the move's first step, kept out of `walls`, would end inside, less those already walls. */
  const inTheWay = (walls?: readonly Wall[]): string[] => {
    const probe = sweepOf(body, 0, world);
    const total = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const n = total > probe.radius ? Math.ceil(total / probe.radius) : 1;
    const o = { x: dx / n, y: dy / n, z: dz / n };
    if (walls) keepOut(o, walls);
    probe.x += o.x; probe.y += o.y; probe.z += o.z;
    return [...(standingIn(probe, canMove, [], 'step', [])?.ids ?? [])]
      .filter((id) => !flight.includes(id) && !standing?.ids.has(id));
  };
  const start = (pressed = false): Sweep => {
    const s = sweepOf(body, Math.min(1, dt / RETAIL_STEP_S), world);
    s.standing = standing;
    // CPhysicsObj::check_contact @ 0050f5b0: a body moving away from its face is not in contact with it (the plane is
    // still the last known one).
    if (s.contact && vx * s.contact.x + vz * s.contact.y + vy * s.contact.z > EPSILON) {
      s.lastKnown = s.contact;
      s.contact = null;
    }
    // Only for a jump (its contact dropped just above) flown again: a face merely within reach must not stop a move.
    if (pressed && !s.contact && !s.sliding && (vx !== 0 || vz !== 0)) {
      const wall = pressedWall(s, vx, vz);
      if (wall) { s.slideX = wall.x; s.slideY = wall.y; s.sliding = true; }
    }
    return s;
  };

  const shapes = col.sphereCount + col.cylinderCount;
  const release = world.creatures?.(col, body.x, body.z, Math.sqrt(dx * dx + dy * dy + dz * dz) + CREATURE_REACH_M);
  let s: Sweep;
  let ran: boolean;
  try {
    // Looked for only where `creatures` added a shape, so a step with none near costs nothing more.
    objectsNear = col.sphereCount + col.cylinderCount > shapes;
    if (objectsNear) standing = standingNow(takeOff ? 'takeOff' : 'step');
    s = start();
    ran = airTransition(s, dx, dy, dz);
    // CORNERS (the one place): only a take-off whose first step gets nowhere is flown again; it takes the sliding
    // normal of the wall it runs into (pressedWall) and is moved out of the faces it was left in (clearStart). A
    // take-off whose first step goes keeps retail's answer: a running jump into a corner mostly stops. To make
    // corners rise, change this condition.
    if (takeOff && ran && s.refused) {
      // The moving objects that refused it are walls for the flight, all of them: the sweep stops at the first it
      // meets. Sliding along one may run into the next, so look again while the step still gets nowhere.
      let more = objectsNear ? inTheWay() : [];
      do {
        flight = [...flight, ...more];
        if (objectsNear) standing = standingNow('refused');
        s = start(true);
        clearStart(s);
        ran = airTransition(s, dx, dy, dz);
        more = more.length > 0 && ran && s.refused ? inTheWay(standing?.walls) : [];
      } while (more.length > 0);
    }
  } finally {
    release?.();
  }

  // CPhysicsObj::handle_all_collisions @ 00514780.
  const end = s.contact as Plane | null;
  const walkable = !!end && end.z >= FLOOR_WALKABLE_Z;
  const slope = end && end.terrain && !walkable ? { x: end.x, y: end.z, z: end.y } : null;
  const hit = ran && s.normal ? { x: s.normal.x, y: s.normal.z, z: s.normal.y } : null;
  const impactVy = hit || walkable || slope ? vy : 0;
  if (ran && (s.killed || stationary(s.blocked) >= 2)) { vx = 0; vy = 0; vz = 0; }
  else if (hit) ({ x: vx, y: vy, z: vz } = bounceVelocity({ x: vx, y: vy, z: vz }, hit));
  // A body on a walkable falls no further; its run carries into the landing coast.
  if (walkable && vy < 0) vy = 0;

  const contact = end && !slope ? { x: end.x, y: end.z, z: end.y, d: end.d } : null;
  const walled = standing as Standing | null;
  return {
    body: {
      x: s.x, y: s.z - restFloat, z: s.y,
      vx, vy, vz,
      contact,
      slide: !ran ? body.slide : { slidingNormal: s.sliding ? { x: s.slideX, z: s.slideY } : null },
      stationary: stationary(s.blocked),
      blocked: s.blocked,
      cell: ran ? bodyCell(s) : s.cell,
      ...(walled && { standing: [...walled.ids] }),
      ...(walled?.flight.length ? { flightWalls: walled.flight } : null),
    },
    landed: walkable ? { normal: { x: end.x, y: end.z, z: end.y }, support: end.support } : null,
    slope,
    impactVy,
    hit,
    unusedSeconds: s.unused * dt,
  };
}

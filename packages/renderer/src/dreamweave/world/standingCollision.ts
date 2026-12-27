/**
 * Standing collision shapes for remote movers: what `ServerObjectManager.moverObstacles` does when `crowdShapes` is on.
 *
 * Without it every remote move registers each neighbour's shapes in the shared collider under string keys and removes them
 * again. Here each object keeps its own world-space shapes, checked against the object when they are read and recomputed in
 * place when its position, turn, scale or physics model changed, and a mover lends its neighbours' shapes to the collider
 * for that one move (DungeonCollision.guests). Results are the same bit for bit: the same neighbours in the same order, the
 * same arithmetic (ObjectCollision.addObjectCollision), static shapes tested first.
 *
 * Objects collided by their part BSPs (CPhysicsObj::FindObjCollisions @ 0050f050 with HasPhysicsBSP: doors) keep the
 * registered path.
 */
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { pagePerfSwitch } from '../perf/perfSwitch.js';
import { DungeonCollision, type CollisionKey, type CylinderObstacle, type SphereObstacle } from '../../world/DungeonCollision.js';
import { addCreatureObstacles, type CreatureBlocker } from '../../world/CreatureCollision.js';
import { moverBlockedBy, type CollisionParty } from '../../world/RemoteTransition.js';
import type { ObjectPhysicsModel } from '../../world/ObjectCollision.js';
import type { ServerObject, ServerObjectManager } from '../../world/ServerObjectManager.js';

/** On by default in DreamWeave: it changes no result, only the cost. */
export const CROWD_SHAPES_DREAMWEAVE_DEFAULT = true;

/** `?crowdshapes=`: remote movers borrow their neighbours' standing shapes instead of registering them. */
export const crowdShapesOn: () => boolean = pagePerfSwitch('crowdshapes', CROWD_SHAPES_DREAMWEAVE_DEFAULT);

/**
 * Set the switch on a ServerObjectManager: main.ts at start-up, and acDebug.setCrowdShapes in a running page (null = the
 * page's own value). Safe between any two frames: a standing shape is checked against its object every time it is read.
 */
export function installCrowdShapes(som: { crowdShapes: boolean }, on: boolean | null = null): boolean {
  som.crowdShapes = on ?? crowdShapesOn();
  return som.crowdShapes;
}

type Me = NonNullable<ReturnType<NonNullable<ServerObjectManager['localPlayerPosition']>>>;

/** One object's shapes in world space, and what they were computed from. */
export class StandingShapes {
  model: ObjectPhysicsModel | null = null;
  x = NaN; y = NaN; z = NaN;
  q0 = NaN; q1 = NaN; q2 = NaN; q3 = NaN;
  scale = NaN;
  /** Entry pools; the first `cylinderCount` / `sphereCount` are current. */
  readonly cylinders: CylinderObstacle[] = [];
  readonly spheres: SphereObstacle[] = [];
  cylinderCount = 0;
  sphereCount = 0;
  /** The gather that last took this object: a grid with an object placed in mid-frame lists it twice. */
  taken = 0;
}

const newCylinder = (): CylinderObstacle => ({
  x: 0, z: 0, radius: 0, bottomY: 0, topY: 0, inCell: false, landCell: false, envCellId: 0, seq: 0, gridCells: [],
});
const newSphere = (): SphereObstacle => ({ x: 0, y: 0, z: 0, radius: 0, landCell: false, envCellId: 0, seq: 0, gridCells: [] });

/** Scratch for worldPoint. */
const point = { x: 0, y: 0, z: 0 };

/**
 * ObjectCollision's localToGlobal (DungeonCollision's quatRotate, then the origin) into `point`, without its objects. The
 * expressions must stay the same as those: the differential test compares exactly.
 */
function worldPoint(
  ox: number, oy: number, oz: number, qw: number, qx: number, qy: number, qz: number, vx: number, vy: number, vz: number,
): void {
  const tw = -qx * vx - qy * vy - qz * vz;
  const tx = qw * vx + qy * vz - qz * vy;
  const ty = qw * vy + qz * vx - qx * vz;
  const tz = qw * vz + qx * vy - qy * vx;
  point.x = ox + (0 + (tx * qw - tw * qx - ty * qz + tz * qy));
  point.y = oy + (0 + (ty * qw - tw * qy - tz * qx + tx * qz));
  point.z = oz + (0 + (tz * qw - tw * qz - tx * qy + ty * qx));
}

/** Bring `s` up to date with `obj`: nothing to do unless its position, turn, scale or model differ from what `s` was built from. */
function refresh(s: StandingShapes, obj: ServerObject, model: ObjectPhysicsModel): void {
  const record = obj.record;
  const q = record?.quat;
  const q0 = q ? q[0] : 0, q1 = q ? q[1] : 0, q2 = q ? q[2] : 0, q3 = q ? q[3] : 1;
  const scale = record?.objScale || 1;
  const x = obj.worldX, y = obj.worldY, z = obj.worldZ;
  if (s.model === model && s.x === x && s.y === y && s.z === z && s.scale === scale
    && s.q0 === q0 && s.q1 === q1 && s.q2 === q2 && s.q3 === q3) return;
  s.model = model;
  s.x = x; s.y = y; s.z = z; s.scale = scale;
  s.q0 = q0; s.q1 = q1; s.q2 = q2; s.q3 = q3;
  // THREE mesh quaternion (x, y, z, w) = AC (-x, -z, -y, w); the AC origin is (worldX, worldZ, worldY).
  const qw = q3, qx = -q0, qy = -q2, qz = -q1;
  let cylinders = 0, spheres = 0;
  if (model.cylSpheres.length > 0) {
    for (const cs of model.cylSpheres) {
      const radius = cs.radius * scale;
      if (radius <= 0) continue;
      worldPoint(x, z, y, qw, qx, qy, qz, cs.origin.x * scale, cs.origin.y * scale, cs.origin.z * scale);
      const e = (s.cylinders[cylinders++] ??= newCylinder());
      e.x = point.x; e.z = point.y; e.radius = radius; e.bottomY = point.z; e.topY = point.z + cs.height * scale;
    }
  } else {
    for (const sp of model.spheres) {
      const radius = sp.radius * scale;
      if (radius <= 0) continue;
      worldPoint(x, z, y, qw, qx, qy, qz, sp.origin.x * scale, sp.origin.y * scale, sp.origin.z * scale);
      // AC (x, y, z-up) → world (x, height, z).
      const e = (s.spheres[spheres++] ??= newSphere());
      e.x = point.x; e.y = point.z; e.z = point.y; e.radius = radius;
    }
  }
  s.cylinderCount = cylinders;
  s.sphereCount = spheres;
}

/**
 * Whether `obj` is too far from (x, z) for the move to touch it (moverObstacles' distance test). Two subtractions turn most
 * candidates away, so the gather asks this before anything else.
 */
export function beyondMove(obj: ServerObject, x: number, z: number, range: number, reach: number): boolean {
  const dx = obj.worldX - x, dz = obj.worldZ - z;
  const near = Math.min(range, reach + Math.max(obj.blockRadius, obj.collisionRadius));
  return dx * dx + dz * dz > near * near;
}

/** What the gather asks of its manager. */
export interface CrowdHost {
  /** Whether `obj` stops `mover` near (x, z): the registered path's own test (ServerObjectManager.moverMeets). */
  meets(mover: ServerObject, moverParty: CollisionParty, obj: ServerObject, x: number, z: number, range: number, reach: number): boolean;
  /** An object posed for the registered path (ServerObjectManager.blockerOf). */
  blockerOf(obj: ServerObject): CreatureBlocker;
  localPhysicsState(): number;
  localDescFlags(): number;
}

const NO_CYLINDERS: readonly CylinderObstacle[] = [];
const NO_SPHERES: readonly SphereObstacle[] = [];

/** One manager's gather: the lists it lends, reused from move to move (moves do not nest). */
export class CrowdShapeLender {
  /** ServerObjectManager.objectsNear writes a move's candidates here. */
  readonly candidates: ServerObject[] = [];
  /** Moves that lent at least one shape (tests read it). */
  lends = 0;
  private gathers = 0;
  private readonly cylinders: CylinderObstacle[] = [];
  private readonly spheres: SphereObstacle[] = [];
  private readonly selfSpheres: SphereObstacle[] = [];
  private readonly lent = { cylinders: NO_CYLINDERS, spheres: NO_SPHERES };

  constructor(private readonly host: CrowdHost) {}

  /**
   * Drop the candidates of the last move: between moves they are scratch, and a removed object must not stay held by
   * them (with few objects left, objectsNear no longer writes the list, so nothing else would empty it). The other reused
   * lists hold shape entries only, never an object.
   */
  forget(): void {
    if (this.candidates.length > 0) this.candidates.length = 0;
  }

  /**
   * Gather what stops `mover` near (x, z) - the same objects, in the same order, as the registered path - and lend it to
   * `collision`. Returns the release, which takes it back. `guests` is set last, so a throw part-way leaves nothing behind.
   */
  lend(
    collision: DungeonCollision, near: Iterable<ServerObject>, mover: ServerObject, moverParty: CollisionParty,
    physics: (setupId: number) => ObjectPhysicsModel | null, me: Me | null | undefined,
    x: number, z: number, range: number, reach: number,
  ): () => void {
    const gather = ++this.gathers;
    let cylinders = 0, spheres = 0;
    let bsp: CreatureBlocker[] | null = null;
    for (const obj of near) {
      // The distance first; meets() asks it again, in its place among the other tests.
      if (beyondMove(obj, x, z, range, reach)) continue;
      if (!this.host.meets(mover, moverParty, obj, x, z, range, reach)) continue;
      const s = (obj.standing ??= new StandingShapes());
      if (s.taken === gather) continue;
      s.taken = gather;
      const model = physics(obj.setupId);
      if (!model) continue;
      if ((obj.physicsState & PhysicsState.HasPhysicsBSP) !== 0 && model.hasPhysicsBSP) {
        (bsp ??= []).push(this.host.blockerOf(obj));
        continue;
      }
      if (model.cylSpheres.length === 0 && model.spheres.length === 0) continue;
      refresh(s, obj, model);
      for (let i = 0; i < s.cylinderCount; i++) this.cylinders[cylinders++] = s.cylinders[i];
      for (let i = 0; i < s.sphereCount; i++) this.spheres[spheres++] = s.spheres[i];
    }
    const keys: CollisionKey[] | null = bsp ? addCreatureObstacles(collision, bsp, physics) : null;
    // Our character, last: its Setup spheres (the mover sees it as any other player object).
    if (me && me.y !== undefined && Math.hypot(me.x - x, me.z - z) <= Math.min(range, reach + me.radius)
      && moverBlockedBy(moverParty, { physicsState: this.host.localPhysicsState(), objectDescFlags: this.host.localDescFlags() | ObjectDescriptionFlag.Player })) {
      const body = me.bodySpheres;
      const radius = body ? body.radius : DungeonCollision.BODY_SPHERE_RADIUS;
      const heights = body ? body.heights : DEFAULT_HEIGHTS;
      if (!(radius <= 0)) {
        for (let i = 0; i < heights.length; i++) {
          const e = (this.selfSpheres[i] ??= newSphere());
          e.x = me.x; e.y = me.y + heights[i]; e.z = me.z; e.radius = radius;
          this.spheres[spheres++] = e;
        }
      }
    }
    if (cylinders > 0 || spheres > 0) {
      // Truncated only when there is something to hold: emptying an array gives its storage up.
      if (cylinders > 0 && this.cylinders.length !== cylinders) this.cylinders.length = cylinders;
      if (spheres > 0 && this.spheres.length !== spheres) this.spheres.length = spheres;
      this.lent.cylinders = cylinders > 0 ? this.cylinders : NO_CYLINDERS;
      this.lent.spheres = spheres > 0 ? this.spheres : NO_SPHERES;
      this.lends++;
      collision.guests = this.lent;
    }
    return () => {
      collision.guests = null;
      if (keys) for (const k of keys) collision.removeKey(k);
    };
  }
}

const DEFAULT_HEIGHTS = [DungeonCollision.LOWER_SPHERE_HEIGHT, DungeonCollision.UPPER_SPHERE_HEIGHT] as const;

/**
 * The objects-near grid's HasPhysicsBSP objects, cell by cell in the grid's own order: the only ones that can supply a
 * floor (ServerObjectManager.floorBlockers). Derived from the grid, so it holds what the grid holds.
 */
export interface FloorList {
  cells: Map<number, ServerObject[]>;
  large: ServerObject[];
}

export function floorListOf(cells: ReadonlyMap<number, ServerObject[]>, large: readonly ServerObject[]): FloorList {
  const bsp = (o: ServerObject): boolean => (o.physicsState & PhysicsState.HasPhysicsBSP) !== 0;
  const out: FloorList = { cells: new Map(), large: large.filter(bsp) };
  for (const [key, list] of cells) {
    for (const o of list) {
      if (!bsp(o)) continue;
      const at = out.cells.get(key);
      if (at) at.push(o); else out.cells.set(key, [o]);
    }
  }
  return out;
}

/** An object the grid has just listed at `key` in mid-frame: the floor list lists it there too. */
export function floorListAdd(list: FloorList, key: number, obj: ServerObject): void {
  if ((obj.physicsState & PhysicsState.HasPhysicsBSP) === 0) return;
  const at = list.cells.get(key);
  if (at) at.push(obj); else list.cells.set(key, [obj]);
}

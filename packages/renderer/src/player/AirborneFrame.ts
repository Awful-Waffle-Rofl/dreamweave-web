/**
 * The local player's body from take-off to landing: world/AirborneBody.ts's 3-D sweep, what a landing leaves behind
 * (the rest of the frame as grounded coast, the held contact) and the state carried between steps. The frame loop
 * (main.ts), the agent's jump planner (`plannedFlight`) and the frame loop's offline copy (tests/_harness/liveFrames.ts)
 * all run this, so they cannot drift apart.
 *
 * The sweep runs in steps of exactly 1/30 s from the launch, as retail's physics does (CPhysics::UseTime @ 00509950),
 * whatever the frame rate: a step's length decides which edges and faces it touches, so a step per drawn frame made the
 * same jump end differently at 30, 60 and 144 Hz. A step is flown at the START of its interval and the body travels
 * from the last position to the new one over it, so there is no lag and every reader sees a smooth path; a body in the
 * air cannot be steered, so flying it early changes nothing. What the step ended on (a landing, a hit's response) takes
 * effect when the travelled time reaches it. A caller that moves the body sideways has the rest of the interval flown
 * again from there; one that rewrites its height or velocity starts a new flight.
 *
 * Nothing else may move an airborne body, and no sideways slide, floor search or vertical step runs for it. A server MoveTo does nothing off the ground (MoveToManager::UseTime
 * @ 0052a780), and stepMoveToMotion, which carries the sticky step, leaves an airborne body where it is.
 *
 * Axes are three.js (y up) except `plannedFlight`'s, which are the agent's (z up).
 */
import { LandWaterType } from '@ac/shared';
import { stepAirborneBody, takeOffBody, type AirBody, type AirStep, type AirSupport, type AirWorld } from '../world/AirborneBody.js';
import { DungeonCollision, type CollisionKey, type TerrainLandingSource } from '../world/DungeonCollision.js';
import { addCreatureObstacles, type CreatureBlocker } from '../world/CreatureCollision.js';
import type { ObjectPhysicsModel } from '../world/ObjectCollision.js';
import { floorSearchFromY } from '../world/outdoorGround.js';
import type { FlightBody, FlightState } from '../agent/jumpPlan.js';
import { heldGround, holdContact, type HeldContact, type HeldGround } from './HeldContact.js';
import { landingGroundVelocity, type GroundVelocity } from './LandingCoast.js';
import { stepPlayerMovement, type MovementServices } from './OutdoorMovement.js';
import { SLIDE_GRAVITY, type Vec3 } from './SteepSlide.js';

/** The airborne body as the frame loop keeps it. */
export interface AirPose {
  x: number; z: number; feetY: number;
  vx: number; vy: number; vz: number;
  /** The env cell the body is in (0 outdoors): read only when a flight starts. */
  readonly cell: number;
}

/** What the sweep and the held contact ask about server objects. */
export interface AirObjects {
  /** A monster, NPC or player: its sphere blocks but is never landed on (CSphere::intersects_sphere @ 00537a80). */
  isCreature(guid: number): boolean;
  /** It can move (world/CreatureCollision.canObjectMove): a jump that starts beside one has it as a wall. */
  canMove(guid: number): boolean;
  /** The object as it stops the body now, near (x, z); null when it is gone, out of the world or ethereal. */
  blocker(guid: number, x: number, z: number): CreatureBlocker | null;
  physics(setupId: number): ObjectPhysicsModel | null;
}

/** The world one flight is flown in. */
export interface AirEnvironment {
  inDungeon: boolean;
  /** The collision world the body is in. */
  collider: DungeonCollision;
  /** The landscape; null where there is none. */
  terrain: TerrainLandingSource | null;
  openSea: ((x: number, z: number) => boolean) | null;
  /** The grounded step's services: the coast after a landing, the creature obstacles, the player's sliding normal. */
  services: MovementServices;
  objects: AirObjects | null;
}

/** A dungeon whose cells are not registered: the sweep flies in an empty world over the arrival height. */
let noCells: DungeonCollision | null = null;

/** The environment the local player is in: which collider, and whether there is a landscape under it. */
export function playerAirEnvironment(src: {
  inDungeon: boolean;
  dungeonCollision: DungeonCollision | null;
  outdoorCollision: DungeonCollision;
  /** The outdoor landscape: height, normal and wade depth. */
  terrain: TerrainLandingSource;
  /** The arrival height of a dungeon whose cells are not registered yet. */
  dungeonFloorY: number;
  services: MovementServices;
  objects: AirObjects | null;
}): AirEnvironment {
  const { inDungeon, services, objects } = src;
  if (inDungeon) {
    if (src.dungeonCollision?.hasCells) return { inDungeon, collider: src.dungeonCollision, terrain: null, openSea: null, services, objects };
    const flat = { height: src.dungeonFloorY, normal: { x: 0, y: 1, z: 0 } };
    return { inDungeon, collider: noCells ??= new DungeonCollision(), terrain: () => flat, openSea: null, services, objects };
  }
  return {
    inDungeon, collider: src.outdoorCollision, terrain: src.terrain,
    openSea: (x, z) => services.water.blockWaterTypeAt(x, z) === LandWaterType.EntirelyWater,
    services, objects,
  };
}

/** The end of a flight. */
export interface Touchdown {
  x: number; z: number; feetY: number;
  /** Vertical speed into the surface, m/s (negative = down). */
  impactVy: number;
  /**
   * Set when it came down on terrain too steep to stand on: the slide's velocity, the collision response already
   * done (do not bounce it again). Null: the body stands on a walkable.
   */
  slide: Vec3 | null;
}

export interface AirResult {
  /** The body after the step; after a touchdown, after the rest of the step's coast too. */
  x: number; z: number; feetY: number;
  vx: number; vy: number; vz: number;
  /** Null while the body stays in the air (sliding down a steep roof included). */
  touchdown: Touchdown | null;
  /** The hardest vertical speed (lowest) before the response of any hit or landing this call reached, 0 for none. */
  impactVy: number;
  /** After a touchdown: the velocity left on the standing body (player/LandingCoast.ts). */
  groundVelocity: GroundVelocity | null;
  /** The part of the call's move the coast asked for after a touchdown (the draw smoother skips it). */
  coastMoved: { x: number; z: number } | null;
  /** The part of `dt` spent in the air, s. */
  airSeconds: number;
}

const UP: Vec3 = { x: 0, y: 1, z: 0 };
/** A floor normal below this is no walkable (PhysicsGlobals.FloorZ). */
const FLOOR_Z = 0.66417;
/** The ground this near the landscape's height is the landscape, m. */
const ON_TERRAIN_M = 0.05;
/** The pose the frame loop gives back is the one this wrote within this (rounding of base + offset). */
const SAME = 1e-6;
/** The length of every air step, s: retail's physics step (CPhysics::UseTime @ 00509950). */
export const AIR_STEP_S = 1 / 30;
/** An interval with less than this left of it has been travelled, s (rounding of summed frame times). */
const TIME_EPS = 1e-9;

/** One interval of a flight: the body at its start, the step flown from there and how far along it the body is. */
interface Leg {
  from: AirBody;
  /** The interval's length, s: a step's, or what was left of it where something moved the body sideways. */
  length: number;
  /** Null until the time in the air reaches this interval. */
  step: AirStep | null;
  /** The part of it the body travels, s: all of it, or less when a touchdown ends it. */
  span: number;
  /** The part of it travelled, s. */
  t: number;
}

function guidOf(key: CollisionKey): number | null {
  const m = /^creature:(\d+):/.exec(String(key));
  return m ? Number(m[1]) : null;
}

function airWorld(env: AirEnvironment): AirWorld {
  return {
    collider: env.collider,
    terrain: env.terrain,
    openSea: env.openSea,
    creatures: env.services.creatureObstacles,
    isCreature: (key) => {
      const guid = guidOf(key);
      return guid !== null && (env.objects?.isCreature(guid) ?? false);
    },
    canMove: (key) => {
      const guid = guidOf(key);
      return guid !== null && (env.objects?.canMove(guid) ?? false);
    },
  };
}

export class AirFlight {
  /** The interval the body travels; null on the ground and before a walk-off's or an arrival's first step. */
  private leg: Leg | null = null;
  /** The pose last handed out: what the caller gives back when nothing else moved the body. */
  private at: Omit<AirPose, 'cell'> | null = null;
  /** What the last landing left holding the body up (player/HeldContact.ts). */
  held: HeldContact | null = null;

  /** A teleport, a server correction, a walk-off: whatever was carried belongs to a body that is no more. */
  reset(): void {
    this.leg = null;
    this.at = null;
    this.held = null;
  }

  /**
   * A jump from the ground: `floorNormal` is that of the floor the body stands on (`takeOffNormal`). The first interval
   * starts here; the first air step is the next call of `step`.
   */
  takeOff(pose: AirPose, floorNormal: Vec3, env: AirEnvironment): void {
    this.start(takeOffBody(
      { x: pose.x, y: pose.feetY, z: pose.z }, { x: pose.vx, y: pose.vy, z: pose.vz }, floorNormal,
      env.services.slide ?? { slidingNormal: null }, pose.cell, env.collider.bodySphereLayout,
    ));
    this.held = null;
  }

  /** `dt` seconds of an airborne body: along its interval, through as many as the time reaches. */
  step(pose: AirPose, dt: number, env: AirEnvironment): AirResult {
    const out: AirResult = {
      x: pose.x, z: pose.z, feetY: pose.feetY, vx: pose.vx, vy: pose.vy, vz: pose.vz,
      touchdown: null, impactVy: 0, groundVelocity: null, coastMoved: null, airSeconds: 0,
    };
    let leg = this.legFor(pose, env);
    // No landscape under an outdoor body: its block is not loaded, and retail moves nothing without its cell. The step
    // ahead was flown without that block: it is flown again when the block is there.
    if (!env.inDungeon && env.terrain && !env.terrain(pose.x, pose.z)) {
      if (leg.step) this.start(midway(leg));
      return out;
    }
    let left = dt;
    while (left > TIME_EPS) {
      if (!leg.step) {
        leg.step = stepAirborneBody(leg.from, leg.length, airWorld(env));
        leg.span = leg.length - leg.step.unusedSeconds;
      }
      const ahead = leg.span - leg.t;
      if (left < ahead - TIME_EPS) {
        leg.t += left;
        left = 0;
        break;
      }
      left = Math.max(0, left - ahead);
      const r = leg.step, b = r.body;
      const slide = env.services.slide;
      if (slide) slide.slidingNormal = b.slide.slidingNormal;
      if (r.impactVy !== 0) out.impactVy = out.impactVy === 0 ? r.impactVy : Math.min(out.impactVy, r.impactVy);
      if (r.landed || r.slope) return this.touchDown(out, r, left, dt - left, env);
      leg = this.start(b);
    }
    const now = leg.step ? midway(leg) : leg.from;
    out.x = now.x; out.z = now.z; out.feetY = now.y;
    out.vx = now.vx; out.vy = now.vy; out.vz = now.vz;
    out.airSeconds = dt;
    this.at = { x: now.x, z: now.z, feetY: now.y, vx: now.vx, vy: now.vy, vz: now.vz };
    return out;
  }

  private start(from: AirBody, length = AIR_STEP_S): Leg {
    this.at = { x: from.x, z: from.z, feetY: from.y, vx: from.vx, vy: from.vy, vz: from.vz };
    return this.leg = { from, length, step: null, span: length, t: 0 };
  }

  private touchDown(out: AirResult, r: AirStep, left: number, airSeconds: number, env: AirEnvironment): AirResult {
    const b = r.body;
    this.leg = null;
    this.at = null;
    out.x = b.x; out.z = b.z; out.feetY = b.y;
    out.vx = b.vx; out.vy = b.vy; out.vz = b.vz;
    out.airSeconds = airSeconds;
    out.touchdown = {
      x: b.x, z: b.z, feetY: b.y, impactVy: r.impactVy,
      slide: r.landed ? null : { x: b.vx, y: b.vy, z: b.vz },
    };
    // The floor search after a landing starts at the landed height: no step up is pending from before the flight.
    env.collider.lastStepUp = 0;
    if (r.landed) this.land(out, r.landed.support, left, env);
    return out;
  }

  /**
   * The frame's ground under a standing body. With nothing held it is `floor()` untouched; after a landing the held
   * contact answers while the search cannot (HeldContact). `fell`: the object under the body went.
   */
  ground(x: number, z: number, env: AirEnvironment, floor: () => number | null): HeldGround {
    if (!this.held) return { ground: floor(), held: null, fell: false };
    const blocker = (key: CollisionKey): CreatureBlocker | null | undefined => {
      const guid = guidOf(key);
      return guid === null || !env.objects ? undefined : env.objects.blocker(guid, x, z);
    };
    const r = heldGround(this.held, x, z, {
      floor,
      floorWith: (key) => {
        const b = blocker(key);
        if (!b) return floor();
        const keys = addCreatureObstacles(env.collider, [b], (id) => env.objects!.physics(id));
        try {
          return floor();
        } finally {
          for (const k of keys) env.collider.removeKey(k);
        }
      },
      objectAt: (key) => {
        const b = blocker(key);
        return b ? { x: b.worldX, y: b.worldY, z: b.worldZ } : b;
      },
    });
    this.held = r.held;
    return r;
  }

  private legFor(pose: AirPose, env: AirEnvironment): Leg {
    const a = this.at;
    // The frame loop's variables are the truth. The pose this handed out: the flight goes on. Only x / z moved (eased by
    // a server correction): the same flight, its step flown again from there. Anything else it wrote (a correction with
    // velocity, a walk-off, a fall from an arrival) is a new flight in free fall.
    if (this.leg && a && Math.abs(a.feetY - pose.feetY) < SAME && Math.abs(a.vx - pose.vx) < SAME
      && Math.abs(a.vy - pose.vy) < SAME && Math.abs(a.vz - pose.vz) < SAME) {
      if (Math.abs(a.x - pose.x) < SAME && Math.abs(a.z - pose.z) < SAME) return this.leg;
      // It keeps the interval's clock: a body nudged every frame would otherwise begin a new one each time and never
      // reach the end of any, where a landing and a hit's response take effect.
      return this.start({ ...midway(this.leg), x: pose.x, z: pose.z }, this.leg.length - this.leg.t);
    }
    this.held = null;
    const n = env.services.slide?.slidingNormal;
    return this.start({
      x: pose.x, y: pose.feetY, z: pose.z, vx: pose.vx, vy: pose.vy, vz: pose.vz,
      // No contact plane: a walk-off has left its floor, and an arrival or a correction never stood on one.
      contact: null, slide: { slidingNormal: n ? { x: n.x, z: n.z } : null }, stationary: 0, blocked: 0, cell: pose.cell,
    });
  }

  /** Stand the body where it touched down and run what is left of the call as its landing coast. */
  private land(out: AirResult, support: AirSupport, unused: number, env: AirEnvironment): void {
    const at = support.kind === 'object' ? this.objectPosition(support.key, out, env) : null;
    this.held = holdContact({ x: out.x, y: out.feetY, z: out.z }, support, at);
    out.groundVelocity = landingGroundVelocity(out.vx, out.vz);
    out.vx = out.vy = out.vz = 0;
    if (!(unused > 0) || !out.groundVelocity) return;
    const coast = stepPlayerMovement(
      {
        x: out.x, z: out.z, floorY: out.feetY, inDungeon: env.inDungeon, airborne: false,
        jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null, groundVelocity: out.groundVelocity,
      },
      0, 0, unused, env.services,
    );
    out.x = coast.x;
    out.z = coast.z;
    if (coast.groundVelocity !== undefined) out.groundVelocity = coast.groundVelocity;
    out.coastMoved = coast.coastMoved ?? null;
  }

  private objectPosition(key: CollisionKey, near: { x: number; z: number }, env: AirEnvironment): Vec3 | null {
    const guid = guidOf(key);
    const b = guid === null ? null : env.objects?.blocker(guid, near.x, near.z) ?? null;
    return b ? { x: b.worldX, y: b.worldY, z: b.worldZ } : null;
  }
}

/**
 * The body part way along its interval: on the line to where the step ends, with the launch's velocity and the gravity
 * so far (the step's response to a hit comes at its end).
 */
function midway({ from, step, span, t }: Leg): AirBody {
  if (!step || !(t > 0)) return from;
  const k = span > 0 ? Math.min(1, t / span) : 1;
  const to = step.body;
  return {
    ...from,
    x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k, z: from.z + (to.z - from.z) * k,
    vy: from.vy + SLIDE_GRAVITY * t,
  };
}

/**
 * The normal of the floor a jump leaves from (a flat one on a ramp would stop running jumps that should go): the
 * landscape's triangle on the landscape, else the floor polygon under the body, else level (an object's top).
 */
export function takeOffNormal(env: AirEnvironment, flight: AirFlight, x: number, z: number, groundY: number): Vec3 {
  if (flight.held) return UP;
  const t = env.terrain?.(x, z);
  const n = t && Math.abs(t.height - (t.waterDepth ?? 0) - groundY) <= ON_TERRAIN_M
    ? t.normal
    : env.collider.getFloorNormal(x, z, groundY);
  return n && n.y >= FLOOR_Z ? n : UP;
}

/** What the planner's flight needs from its host, beside the environment. */
export interface PlannedFlightHost {
  env: AirEnvironment;
  /** Agent global metres to the collider's x / z, and back. */
  toWorld(x: number, y: number): { x: number; z: number };
  toGlobal(x: number, z: number): { x: number; y: number };
  /** The frame loop's floor search after a move (main.ts bodyGroundY). */
  ground(fromX: number, fromZ: number, toX: number, toZ: number, floorFromY: number, lastGround: number): number | null;
  /** Runs `fn` with the flight's own last-move collision results, so nothing leaks into the player's. */
  own<T>(fn: () => T): T;
}

/** One planned flight in the frame loop's own physics: a body per flight, driven frame by frame (agent/jumpPlan.ts). */
export function plannedFlight(host: PlannedFlightHost): FlightBody {
  const flight = new AirFlight();
  const { env } = host;
  const frameGround = (from: { x: number; z: number }, to: { x: number; z: number }, feet: number, last: number): number | null =>
    flight.ground(to.x, to.z, env, () => host.ground(from.x, from.z, to.x, to.z,
      floorSearchFromY(null, feet, env.collider.lastStepUp), last)).ground;
  return {
    air: (state: FlightState, dt: number) => host.own(() => {
      const w = host.toWorld(state.x, state.y);
      const pose: AirPose = {
        x: w.x, z: w.z, feetY: state.z, vx: state.vx, vy: state.vz, vz: state.vy,
        // A search of the cells: asked for only where a flight starts.
        get cell() { return env.collider.findCellContaining(w.x, w.z, state.z + env.collider.lowerSphereHeight); },
      };
      if (state.takeOff) flight.takeOff(pose, takeOffNormal(env, flight, w.x, w.z, state.z), env);
      const r = flight.step(pose, dt, env);
      const g = host.toGlobal(r.x, r.z);
      const t = r.touchdown;
      const ground = t ? frameGround(t, r, t.feetY, t.feetY) : null;
      return {
        x: g.x, y: g.y, z: r.feetY, vx: r.vx, vy: r.vz, vz: r.vy,
        impact: r.impactVy,
        touch: t ? { ...host.toGlobal(t.x, t.z), z: t.feetY } : null,
        slid: !!t?.slide,
        ground,
        coast: r.groundVelocity ? { x: r.groundVelocity.x, y: r.groundVelocity.z } : null,
      };
    }),
    coast: (from, v, dt) => host.own(() => {
      const a = host.toWorld(from.x, from.y);
      const step = stepPlayerMovement(
        {
          x: a.x, z: a.z, floorY: from.z, inDungeon: env.inDungeon, airborne: false,
          jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null, groundVelocity: { x: v.x, z: v.y },
        },
        0, 0, dt, env.services,
      );
      const g = host.toGlobal(step.x, step.z);
      const nv = step.groundVelocity;
      return { x: g.x, y: g.y, z: frameGround(a, step, from.z, from.z), v: nv ? { x: nv.x, y: nv.z } : null };
    }),
    stepDown: env.services.stepDownHeight,
  };
}

/**
 * main.ts's frame loop for the player's body over a landblock's real collision, offline (BUG.jump-through-ceiling,
 * BUG.ledge-step-off-hangs-in-air): the shipped pieces in the live frame's order - AirFlight.step while the body is in
 * the air (the 3-D sweep), stepPlayerMovement while it stands, interiorGroundY (getBodyFloorHeight +
 * findCellContaining, as main.ts passes them) with the landing's held contact, and losesContact (the walk-off).
 * Landblock-local metres in and out, AC axes (y north). Build `nav` with dungeonNav (tests/_harness/dungeonNav.ts).
 */
import { AirFlight, takeOffNormal, type AirEnvironment, type AirPose } from '../../packages/renderer/src/player/AirborneFrame.js';
import { airborneReferenceY, losesContact } from '../../packages/renderer/src/world/fallPhysics.js';
import { floorSearchFromY, interiorGroundY } from '../../packages/renderer/src/world/outdoorGround.js';
import { stepPlayerMovement, type MovementServices } from '../../packages/renderer/src/player/OutdoorMovement.js';
import type { GroundVelocity } from '../../packages/renderer/src/player/LandingCoast.js';
import { addCreatureObstacles, type CreatureBlocker } from '../../packages/renderer/src/world/CreatureCollision.js';
import type { Vec3 } from '../../packages/renderer/src/player/SteepSlide.js';
import { objectPhysics, type JumpObject } from './airborneReplay.js';
import type { DungeonNav } from './dungeonNav.js';

export interface LiveRun {
  x: number; y: number; z: number; cell: number;
  maxX: number; minX: number; maxY: number; minY: number;
  peak: number; frames: number; landed: boolean;
  /** The frame the body landed on (-1: never). */
  landedFrame: number;
  /** The body left the ground (a jump, or a walk-off). */
  fell: boolean;
  /** The first touchdown (landblock-local), and how hard it came down. */
  touch: { x: number; y: number; z: number; impactVy: number } | null;
  /** The hardest vertical speed into anything on the way, m/s (negative = down). */
  worstImpact: number;
  /** The landing coast's velocity left at the end (three.js x, z), null when there is none. */
  coastVelocity: GroundVelocity | null;
}

export interface LiveFrameOptions {
  /** A jump from `at`: launch velocity, m/s (vx east, vy north, up). */
  jump?: { vx: number; vy: number; up: number };
  /** `at` is in mid-air: no take-off, the body falls with `jump`'s velocity (main.ts's arrival fall). */
  midAir?: boolean;
  /** Walk / run at this ground velocity (m/s) every grounded frame. */
  walk?: { vx: number; vy: number };
  seconds?: number;
  /** The body's EdgeSlide (default true: every player, ACE and the AC1999 server alike). */
  edgeSlide?: boolean;
  /** A landing keeps the jump's velocity and coasts (player/LandingCoast.ts, as main.ts does since 0cff3b710). */
  coast?: boolean;
  /** Standing at `at` with a landing's coast already under way (three.js x = AC east, z = AC north). Implies `coast`. */
  coasting?: GroundVelocity;
  /** The frame's seconds (default 1/60: main.ts at 60 Hz), or each frame's. */
  dt?: number | ((frame: number) => number);
  /** A flat floor at this height wherever the cells have none (dungeonNav's `ground`): open level ground. */
  ground?: number;
  /** Server objects standing there (landblock-local, AC axes), as the live client registers them for a step. */
  objects?: (JumpObject & { creature?: boolean; scale?: number })[];
  /** Called with the flight's `AirFlight` once it is made (a test that takes the held contact away). */
  onFlight?: (flight: AirFlight) => void;
  /** Every frame after its step: time (ms from the start), landblock-local position, feet, the cell, on the ground. */
  onFrame?: (f: { t: number; x: number; y: number; z: number; cell: number; onGround: boolean }) => void;
}

/**
 * Standing at `at`, jumping (`jump`) or walking (`walk`) until the body has landed and stood a moment, or `seconds`
 * pass. The movement services keep one sliding normal across frames, as main.ts's movementServices.slide does.
 */
export function liveFramesOver(nav: DungeonNav, landblock: number, at: { x: number; y: number; z: number }, opts: LiveFrameOptions): LiveRun {
  const col = nav.col;
  const BX = ((landblock >>> 24) & 0xff) * 192, BY = ((landblock >>> 16) & 0xff) * 192;
  const dtOf = typeof opts.dt === 'function' ? opts.dt : () => (opts.dt as number | undefined) ?? 1 / 60;
  const stepDown = nav.stepDown;
  const flat = (fromY: number): number | null => (opts.ground !== undefined && fromY >= opts.ground - 0.05 ? opts.ground : null);
  const blockers: CreatureBlocker[] = (opts.objects ?? []).map((o, i) => ({
    guid: 0x70000000 + i, worldX: BX + o.x, worldY: o.z, worldZ: BY + o.y, collisionRadius: 0,
    setupId: o.setup, quat: { w: 1, x: 0, y: 0, z: 0 }, scale: o.scale ?? 1, physicsState: o.state,
  }));
  const register = blockers.length
    ? (collider: unknown) => {
      const keys = addCreatureObstacles(collider as typeof col, blockers, objectPhysics());
      return () => { for (const k of keys) col.removeKey(k); };
    }
    : null;
  const dungeonSv = {
    dungeonCollision: col, outdoorCollision: col,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, creatureObstacles: null, defaultPlayerRadius: col.playerRadius,
    edgeSlide: opts.edgeSlide ?? true, stepDownHeight: stepDown, slide: { slidingNormal: null },
    dungeonGroundAt: (x: number, z: number, fromY: number) => col.getFloorHeight(x, z, fromY, Infinity) ?? flat(fromY),
  } as unknown as MovementServices;
  const sv: MovementServices = {
    ...(nav.surface ? { ...nav.services(), edgeSlide: opts.edgeSlide ?? true } : dungeonSv), creatureObstacles: register,
  };
  const creature = (guid: number): boolean => !!opts.objects?.[guid - 0x70000000]?.creature;
  const objects = {
    isCreature: creature,
    canMove: creature,
    blocker: (guid: number) => blockers.find((b) => b.guid === guid) ?? null,
    physics: (id: number) => objectPhysics()(id),
  };
  const env: AirEnvironment = nav.surface ? { ...nav.airEnvironment(sv), objects } : {
    inDungeon: true, collider: col,
    terrain: opts.ground === undefined ? null : () => ({ height: opts.ground!, normal: { x: 0, y: 1, z: 0 } }),
    openSea: null, services: sv, objects,
  };
  let cell = col.findCellContaining(BX + at.x, BY + at.y, at.z + col.lowerSphereHeight);
  const ground = {
    floorHeight: (x: number, z: number, fromY: number, maxDrop?: number) => col.getBodyFloorHeight(x, z, fromY, stepDown, maxDrop) ?? flat(fromY),
    cellAt: (x: number, z: number, footY: number) => col.findCellContaining(x, z, footY + col.lowerSphereHeight, cell),
  };
  const flight = new AirFlight();
  opts.onFlight?.(flight);
  let slide: Vec3 | null = null;
  let x = BX + at.x, z = BY + at.y;
  let lastGround = at.z;
  let prevGrounded: number | null = at.z;
  let airborne = false, baseY = at.z, offY = 0, vy = 0, vx = 0, vz = 0, fell = false;
  const coast = opts.coast || !!opts.coasting;
  let gv: GroundVelocity | null = opts.coasting ?? null;
  const pose = (): AirPose => ({ x, z, feetY: baseY + offY, vx, vy, vz, cell });
  if (opts.jump) {
    airborne = true; fell = true; vy = opts.jump.up; vx = opts.jump.vx; vz = opts.jump.vy; prevGrounded = null;
    if (!opts.midAir) flight.takeOff(pose(), takeOffNormal(env, flight, x, z, at.z), env);
  }
  let maxX = -Infinity, minX = Infinity, maxY = -Infinity, minY = Infinity, peak = at.z, landedAt = -1, landedTime = 0, landed = false;
  let touch: LiveRun['touch'] = null, worstImpact = 0;
  const total = opts.seconds ?? 6;
  let f = 0, time = 0;
  for (; time < total - 1e-6; f++) {
    const dt = dtOf(f);
    time += dt;
    const px = x, pz = z;
    let touchedDownAt: { x: number; z: number } | null = null;
    // The physics substep (one per frame here).
    if (airborne) {
      const air = flight.step(pose(), dt, env);
      worstImpact = Math.min(worstImpact, air.impactVy);
      x = air.x; z = air.z;
      const t = air.touchdown;
      if (!t) {
        offY = air.feetY - baseY; vx = air.vx; vy = air.vy; vz = air.vz;
      } else {
        airborne = false; landed = true; landedAt = f; landedTime = time;
        touch ??= { x: t.x - BX, y: t.z - BY, z: t.feetY, impactVy: t.impactVy };
        touchedDownAt = { x: t.x, z: t.z };
        gv = coast ? air.groundVelocity : null;
        slide = t.slide;
        lastGround = prevGrounded = t.feetY;
        offY = 0; vy = 0; vx = 0; vz = 0;
      }
    } else {
      const walking = !!opts.walk;
      const step = stepPlayerMovement(
        {
          x, z, floorY: lastGround, inDungeon: !nav.surface, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: slide,
          ...(coast ? { groundVelocity: gv } : {}),
        },
        walking ? opts.walk!.vx * dt : 0, walking ? opts.walk!.vy * dt : 0, dt, sv,
      );
      x = step.x; z = step.z;
      if (coast && step.groundVelocity !== undefined) gv = step.groundVelocity;
      if (slide) {
        // SteepSlide: the slide goes on while the ground under the body is too steep to stand on.
        const n = sv.terrain.getTriangleNormalAt(x, z);
        slide = n && n.y < 0.66417 ? step.slideVelocity ?? slide : null;
      }
    }
    // The frame's ground, and the walk-off.
    let groundY: number, supportWent = false;
    if (airborne) {
      groundY = baseY + offY;
    } else {
      const fromY = floorSearchFromY(null, airborneReferenceY(false, baseY, offY, lastGround), col.lastStepUp ?? 0);
      const from = touchedDownAt ?? { x: px, z: pz };
      const g = flight.ground(x, z, env, () => (nav.surface
        ? nav.bodyGround(from.x, from.z, x, z, fromY, lastGround)
        : interiorGroundY(ground, from.x, from.z, x, z, fromY, col.transitionSphereRadius, lastGround)));
      groundY = g.ground ?? lastGround;
      supportWent = g.fell;
    }
    lastGround = groundY;
    if (!airborne && !slide && (supportWent || losesContact(prevGrounded, groundY, stepDown))) {
      airborne = true; fell = true; flight.reset();
      baseY = prevGrounded ?? groundY; offY = 0; vy = 0; vx = (x - px) / dt; vz = (z - pz) / dt; gv = null;
    }
    prevGrounded = airborne ? null : groundY;
    const feet = airborne ? baseY + offY : groundY;
    peak = Math.max(peak, feet);
    maxX = Math.max(maxX, x - BX); minX = Math.min(minX, x - BX);
    maxY = Math.max(maxY, z - BY); minY = Math.min(minY, z - BY);
    const c = col.findCellContaining(x, z, feet + col.lowerSphereHeight, cell);
    if (c) cell = c;
    opts.onFrame?.({ t: time * 1000, x: x - BX, y: z - BY, z: feet, cell: c >>> 0, onGround: !airborne });
    if (landed && !airborne && time - landedTime > (coast ? 1.5 : 0.5)) break;
  }
  const feet = airborne ? baseY + offY : lastGround;
  return {
    x: x - BX, y: z - BY, z: feet, cell: col.findCellContaining(x, z, feet + col.lowerSphereHeight) >>> 0,
    maxX, minX, maxY, minY, peak, frames: f, landed, landedFrame: landedAt, fell, touch, worstImpact, coastVelocity: gv,
  };
}

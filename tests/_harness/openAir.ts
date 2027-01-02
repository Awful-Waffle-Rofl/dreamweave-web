/**
 * An AirFlight (player/AirborneFrame.ts) in an open world: no cells and no objects, level ground or none. For tests of
 * what the frame loop does with time and gravity; tests/_harness/liveFrames.ts is the one over real collision.
 */
import type { AirEnvironment, AirFlight, AirPose, AirResult } from '../../packages/renderer/src/player/AirborneFrame.js';
import type { MovementServices } from '../../packages/renderer/src/player/OutdoorMovement.js';
import { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';

/** Level ground at `height` everywhere, or no ground at all (null). */
export function openAir(height: number | null): AirEnvironment {
  const col = new DungeonCollision();
  const services = {
    dungeonCollision: null, outdoorCollision: col,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, creatureObstacles: null, defaultPlayerRadius: col.playerRadius,
    edgeSlide: true, stepDownHeight: 1.5, slide: { slidingNormal: null },
  } as unknown as MovementServices;
  return {
    inDungeon: height === null, collider: col,
    terrain: height === null ? null : () => ({ height, normal: { x: 0, y: 1, z: 0 } }),
    openSea: null, services, objects: null,
  };
}

/** A body at the origin with its feet at `feetY`. */
export function airPose(feetY: number, vx = 0, vy = 0): AirPose {
  return { x: 0, z: 0, feetY, vx, vy, vz: 0, cell: 0 };
}

export interface OpenFlight {
  pose: AirPose;
  /** The last call's result; null when no call was made. */
  last: AirResult | null;
  /** The highest feet height at the end of any call. */
  peak: number;
  /** Seconds spent in the air. */
  airtime: number;
}

/** Step `flight` once per entry of `steps` (the frame loop's physics chunks), stopping at a touchdown. */
export function flySteps(flight: AirFlight, env: AirEnvironment, pose: AirPose, steps: readonly number[]): OpenFlight {
  const out: OpenFlight = { pose, last: null, peak: pose.feetY, airtime: 0 };
  for (const dt of steps) {
    const r = flight.step(out.pose, dt, env);
    out.last = r;
    out.pose = { ...out.pose, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
    out.peak = Math.max(out.peak, r.feetY);
    out.airtime += r.airSeconds;
    if (r.touchdown) break;
  }
  return out;
}

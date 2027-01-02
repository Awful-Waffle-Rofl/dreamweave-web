/**
 * The airborne frame (player/AirborneFrame.ts): what the frame loop adds to the sweep (world/AirborneBody.ts): the
 * rest of a landing's step as coast, the hand-over to the terrain slide, the held contact, the take-off's floor
 * normal. The first half runs on hand-built worlds; the second flies the recorded retail jumps through the frame
 * loop's offline copy (tests/_harness/liveFrames.ts) over the game files.
 */
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { beforeAll, describe, expect, it } from 'vitest';
import { LandWaterType, makePlane, type PhysicsPolygon } from '@ac/shared';
import {
  AIR_STEP_S, AirFlight, plannedFlight, playerAirEnvironment, takeOffNormal, type AirEnvironment, type AirPose, type AirResult,
} from '../packages/renderer/src/player/AirborneFrame.js';
import type { MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { stepAirborneBody, takeOffBody, type AirBody, type AirStep } from '../packages/renderer/src/world/AirborneBody.js';
import { DungeonCollision, type TerrainLandingSource } from '../packages/renderer/src/world/DungeonCollision.js';
import { addCreatureObstacles } from '../packages/renderer/src/world/CreatureCollision.js';
import { flyJump, objectPhysics, replayWorld, type JumpObject } from './_harness/airborneReplay.js';
import { DAT_PATHS } from './_harness/dat.js';
import { liveFramesOver, type LiveFrameOptions } from './_harness/liveFrames.js';

type V = [number, number, number];
const O = 1000;
const DT = 1 / 60;

function quad(corners: V[], facing: V): PhysicsPolygon {
  const build = (c: V[]): PhysicsPolygon => {
    const vertices = c.map(([x, y, z]) => ({ x, y, z }));
    return { vertices, plane: makePlane(vertices), numPts: vertices.length };
  };
  const p = build(corners);
  const n = p.plane.normal;
  return n.x * facing[0] + n.y * facing[1] + n.z * facing[2] > 0 ? p : build([...corners].reverse());
}

/** A collider holding `polys` as one source at (O, O) (AC axes: z up). */
function collider(...polys: PhysicsPolygon[]): DungeonCollision {
  const col = new DungeonCollision();
  if (!polys.length) return col;
  const physicsPolygons = new Map<number, unknown>();
  const vertices = new Map<number, unknown>();
  let vi = 0;
  polys.forEach((p, pi) => {
    const ids = p.vertices.map((v) => { vertices.set(vi, { origin: v }); return vi++; });
    physicsPolygons.set(pi, { vertexIndices: ids });
  });
  col.addGfxObjCollision('st:1:0:p0', {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [...physicsPolygons.keys()] } },
    physicsPolygons, vertexArray: { vertices },
  } as never, { x: O, y: O, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0);
  return col;
}

const level = (height: number): TerrainLandingSource => () => ({ height, normal: { x: 0, y: 1, z: 0 } });

function services(col: DungeonCollision, more: Partial<MovementServices> = {}): MovementServices {
  return {
    dungeonCollision: null, outdoorCollision: col,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, creatureObstacles: null, defaultPlayerRadius: col.playerRadius,
    edgeSlide: true, stepDownHeight: 1.5, slide: { slidingNormal: null }, ...more,
  } as MovementServices;
}

function outdoors(col: DungeonCollision, terrain: TerrainLandingSource | null = level(0)): AirEnvironment {
  return { inDungeon: false, collider: col, terrain, openSea: null, services: services(col), objects: null };
}

const pose = (x: number, z: number, feetY: number, vx: number, vy: number, vz: number): AirPose =>
  ({ x: O + x, z: O + z, feetY, vx, vy, vz, cell: 0 });

const next = (p: AirPose, r: AirResult): AirPose => ({ ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz });

/** Step `flight` until its touchdown (or 6 s). */
function fly(flight: AirFlight, env: AirEnvironment, start: AirPose, dt = DT): { results: AirResult[]; last: AirResult } {
  const results: AirResult[] = [];
  let p = start;
  for (let t = 0; t < 6; t += dt) {
    const r = flight.step(p, dt, env);
    results.push(r);
    if (r.touchdown) break;
    p = next(p, r);
  }
  return { results, last: results[results.length - 1] };
}

describe('AirFlight', () => {
  it('a slow frame through a landing runs what is left of it as coast', () => {
    const env = outdoors(collider());
    const r = new AirFlight().step(pose(0, 0, 0.2, 5, -6, 0), 0.1, env);
    expect(r.touchdown).not.toBeNull();
    expect(r.airSeconds).toBeGreaterThan(0);
    expect(r.airSeconds).toBeLessThan(0.1);
    expect(r.coastMoved!.x).toBeGreaterThan(0.01);
    expect(r.x - r.touchdown!.x).toBeCloseTo(r.coastMoved!.x, 6);
    expect(r.groundVelocity!.x).toBeLessThan(5);
    expect(r.groundVelocity!.x).toBeGreaterThan(3);
    expect([r.vx, r.vy, r.vz]).toEqual([0, 0, 0]);
    expect(r.touchdown!.impactVy).toBeLessThan(-3);
  });

  it('hands steep terrain over with the velocity the sweep left, bounced once', () => {
    // A 60 degree face falling away towards +x.
    const n = { x: Math.sin(Math.PI / 3), y: Math.cos(Math.PI / 3), z: 0 };
    const steep: TerrainLandingSource = (x) => ({ height: -(x - O) * (n.x / n.y), normal: n });
    const env = outdoors(collider(), steep);
    const start = pose(0, 0, 0.5, 0, -4, 0);
    const { results, last } = fly(new AirFlight(), env, start);
    expect(last.touchdown!.slide).not.toBeNull();
    expect(last.groundVelocity).toBeNull();
    // The same flight through the sweep alone: its velocity is the slide's, untouched.
    let body: AirBody = {
      x: start.x, y: start.feetY, z: start.z, vx: 0, vy: -4, vz: 0, contact: null, slide: { slidingNormal: null },
      stationary: 0, blocked: 0, cell: 0,
    };
    let s: AirStep | null = null;
    for (let t = 0; t < results.length * DT; t += AIR_STEP_S) {
      s = stepAirborneBody(body, AIR_STEP_S, { collider: env.collider, terrain: steep, openSea: null, isCreature: () => false });
      body = s.body;
    }
    expect(s!.slope).not.toBeNull();
    expect(last.touchdown!.slide).toEqual({ x: body.vx, y: body.vy, z: body.vz });
    expect(last.touchdown!.slide!.x).toBeGreaterThan(0);
  });

  it('lands on a walkable slope it meets while still rising', () => {
    // A 30 degree ramp up towards +x, its foot 0.5 m ahead; jumped at 10 m/s forward and 3 m/s up.
    const normal = { x: -Math.sin(Math.PI / 6), y: Math.cos(Math.PI / 6), z: 0 };
    const ramp: TerrainLandingSource = (x, z) => (x - O < 0.5
      ? level(0)(x, z) : { height: (x - O - 0.5) * Math.tan(Math.PI / 6), normal });
    const env = outdoors(collider(), ramp);
    const flight = new AirFlight();
    const start = pose(0, 0, 0, 10, 3, 0);
    flight.takeOff(start, { x: 0, y: 1, z: 0 }, env);
    const { results, last } = fly(flight, env, start);
    expect(last.touchdown).not.toBeNull();
    expect(results.reduce((t, r) => t + r.airSeconds, 0)).toBeLessThan(0.15);
    expect(last.touchdown!.impactVy).toBeGreaterThan(0);
    // Stood on, not slid down: on the ramp, above the height it left.
    expect(last.touchdown!.slide).toBeNull();
    expect(last.touchdown!.feetY).toBeGreaterThan(0.1);
  });

  it('a sloped ceiling deflects the rise sideways', () => {
    // A roof over the take-off, higher towards +x.
    const roof = quad([[-5, -5, 2.5], [5, -5, 5.5], [5, 5, 5.5], [-5, 5, 2.5]], [0.3, 0, -1]);
    const { results, last } = fly(new AirFlight(), outdoors(collider(roof)), pose(0, 0, 0, 0, 10, 0));
    const hit = results.find((r) => r.impactVy > 0);
    expect(hit).toBeDefined();
    expect(hit!.vx).toBeGreaterThan(0.5);
    expect(hit!.vy).toBeLessThan(10);
    expect(last.touchdown!.x).toBeGreaterThan(O + 0.3);
  });

  it('a planned flight takes off as the jump does: out of a wall the body was left in, then up', () => {
    const floor = quad([[-5, -5, 0], [5, -5, 0], [5, 5, 0], [-5, 5, 0]], [0, 0, 1]);
    const near = quad([[0.43, -9, -1], [0.43, 9, -1], [0.43, 9, 4], [0.43, -9, 4]], [-1, 0, 0]);
    const fly = (takeOff: boolean) => plannedFlight({
      env: outdoors(collider(floor, near), level(-20)),
      toWorld: (x, y) => ({ x: O + x, z: O + y }), toGlobal: (x, z) => ({ x: x - O, y: z - O }),
      ground: () => 0, own: (fn) => fn(),
    }).air({ x: 0, y: 0, z: 0, vx: 5, vy: 0, vz: 5, takeOff }, 1 / 30);
    const s = fly(true);
    expect(s.z).toBeGreaterThan(0.1);
    expect(s.x).toBeLessThan(0);
    // The control: the same step without the take-off goes nowhere near as high.
    expect(fly(false).z).toBeLessThan(0.1);
  });

  // A jump that meets a roof, a wall and a floor 3 m down: every step's length counts.
  const room = (): AirEnvironment => outdoors(collider(
    quad([[-5, -9, 2.6], [20, -9, 4.1], [20, 9, 4.1], [-5, 9, 2.6]], [0.06, 0, -1]),
    quad([[4, -9, -1], [4, 9, -1], [4, 9, 9], [4, -9, 9]], [-1, 0, 0]),
  ), level(-3));
  const uneven = [0.004, 0.021, 0.0167, 0.033, 0.0069, 0.05, 0.0111, 0.0021];
  const rates: Array<[string, (f: number) => number]> = [
    ['30 Hz', () => 1 / 30], ['60 Hz', () => 1 / 60], ['144 Hz', () => 1 / 144], ['uneven', (f) => uneven[f % uneven.length]],
  ];
  /** One jump in `room` at a frame rate: its touchdown, when it was, and every frame on the way. */
  const jumpAt = (frame: (f: number) => number) => {
    const env = room();
    const flight = new AirFlight();
    let p = pose(0, 0, 0, 5, 7, 0.4);
    flight.takeOff(p, { x: 0, y: 1, z: 0 }, env);
    const frames: Array<{ dt: number; r: AirResult }> = [];
    for (let f = 0, t = 0; t < 6; f++) {
      const dt = frame(f);
      t += dt;
      const r = flight.step(p, dt, env);
      frames.push({ dt, r });
      if (r.touchdown) break;
      p = next(p, r);
    }
    return { frames, touch: frames[frames.length - 1].r.touchdown, airtime: frames.reduce((a, f) => a + f.r.airSeconds, 0) };
  };

  it('the same jump is the same flight at 30, 60 and 144 frames a second and at uneven ones, hits and all', () => {
    const at30 = jumpAt(rates[0][1]);
    expect(at30.touch).not.toBeNull();
    expect(at30.frames.filter((f) => f.r.impactVy !== 0).length, 'it meets the roof, the wall and the floor').toBeGreaterThan(2);
    for (const [name, frame] of rates) {
      const j = jumpAt(frame);
      expect(j.touch, name).toEqual(at30.touch);
      expect(j.airtime, name).toBeCloseTo(at30.airtime, 9);
    }
  });

  it('between two steps the body travels on: no frame stands still and none covers more than its own time', () => {
    // The step that meets the roof stands still (a refused step, as retail's): every frame before it is the arc's.
    const free = jumpAt(rates[0][1]).frames.findIndex((f) => f.r.impactVy !== 0) * AIR_STEP_S;
    expect(free).toBeGreaterThan(0.1);
    for (const [name, frame] of rates) {
      const { frames } = jumpAt(frame);
      let x = O, y = 0, t = 0;
      for (const { dt, r } of frames) {
        if ((t += dt) > free + 1e-9) break;
        expect(r.x - x, name).toBeCloseTo(5 * dt, 9);
        expect(r.feetY - y, name).toBeGreaterThan(4 * dt);
        expect(r.feetY - y, name).toBeLessThan(7 * dt);
        x = r.x; y = r.feetY;
      }
    }
  });

  it('a jump straight at a wall goes over it when the body is above its top on reaching it, and else loses that speed, at every frame rate', () => {
    // A wall 1 m high. At 4 m/s the body is 1.8 m up when it reaches the one 2 m away, 0.5 m up at the one 0.8 m away:
    // that one takes the speed into it (handle_all_collisions @ 00514780), and rising past its top gives none back.
    const at = (x: number) => collider(
      quad([[-9, -9, 0], [20, -9, 0], [20, 9, 0], [-9, 9, 0]], [0, 0, 1]),
      quad([[x, -9, 0], [x, 9, 0], [x, 9, 1], [x, -9, 1]], [-1, 0, 0]),
    );
    for (const [name, frame] of rates) {
      const jump = (x: number): AirResult => {
        const env = outdoors(at(x), level(-20));
        const flight = new AirFlight();
        let p = pose(0, 0, 0, 4, 6.5, 0);
        flight.takeOff(p, { x: 0, y: 1, z: 0 }, env);
        for (let f = 0; ; f++) {
          const r = flight.step(p, frame(f), env);
          if (r.touchdown || f > 2000) return r;
          p = next(p, r);
        }
      };
      const over = jump(2), stopped = jump(0.8);
      expect(over.touchdown!.x - O, name).toBeCloseTo(4 * 2 * 6.5 / 9.8, 0);
      expect(stopped.touchdown!.x - O, name).toBeLessThan(0.32);
      expect(stopped.touchdown!.x - O, name).toBeGreaterThan(-0.3);
      expect(stopped.touchdown!.feetY, name).toBeCloseTo(0, 2);
    }
  });

  it('a touchdown counts when the body gets there, not when the step that finds it is flown', () => {
    // Falling at 3 m/s from 0.09 m: the step lands within its 1/30 s; 144 Hz frames are 7 ms.
    const env = outdoors(collider());
    const flight = new AirFlight();
    let p = pose(0, 0, 0.09, 0, -3, 0);
    const heights: number[] = [];
    for (let f = 0; f < 10; f++) {
      const r = flight.step(p, 1 / 144, env);
      if (r.touchdown) break;
      heights.push(r.feetY);
      p = next(p, r);
    }
    expect(heights.length).toBeGreaterThan(2);
    for (let i = 1; i < heights.length; i++) expect(heights[i]).toBeLessThan(heights[i - 1]);
    expect(heights[heights.length - 1]).toBeGreaterThan(0.005);
  });

  it('a correction that moves the body sideways part way along a step throws that step away', () => {
    // Running at a wall 1 m off; the correction puts the body past the wall's end, where nothing is in the way.
    const wall = quad([[1, -9, -1], [1, 1, -1], [1, 1, 9], [1, -9, 9]], [-1, 0, 0]);
    const env = outdoors(collider(wall), level(-50));
    const flight = new AirFlight();
    let p = pose(0.5, 0, 0, 6, 0, 0);
    p = next(p, flight.step(p, 1 / 144, env));
    const r = flight.step({ ...p, z: O + 3 }, 1 / 30, env);
    expect(r.x - p.x).toBeCloseTo(6 / 30, 6);
    expect(r.z).toBe(O + 3);
    // The control: uncorrected, the wall stops it.
    const held = new AirFlight().step(pose(0.5, 0, 0, 6, 0, 0), 1 / 30, env);
    expect(held.x - O).toBeLessThan(0.53);
  });

  it('a body nudged sideways every frame lands when it would have without', () => {
    const fallTime = (nudge: number): { t: number; hit: number } => {
      const env = outdoors(collider());
      const flight = new AirFlight();
      let p = pose(0, 0, 0, 3, 5, 0);
      flight.takeOff(p, { x: 0, y: 1, z: 0 }, env);
      let t = 0, hit = 0;
      for (let f = 0; f < 144 * 4; f++) {
        const r = flight.step(p, 1 / 144, env);
        t += r.airSeconds;
        if (r.touchdown) { hit = r.touchdown.impactVy; return { t, hit }; }
        p = { ...next(p, r), x: r.x + nudge };
      }
      return { t: Infinity, hit };
    };
    const free = fallTime(0), nudged = fallTime(1e-4);
    expect(free.t).toBeCloseTo(2 * 5 / 9.8, 1);
    expect(Math.abs(nudged.t - free.t)).toBeLessThan(0.05);
    expect(nudged.hit).toBeCloseTo(free.hit, 0);
  });

  it('a creature\'s sphere is no landing, an object\'s is', () => {
    const drop = (creature: boolean) => {
      const col = collider();
      col.addSphereObstacle('creature:7:sph0' as never, O, 1, O, 1);
      const env = { ...outdoors(col), objects: { isCreature: (g: number) => creature && g === 7, canMove: () => creature, blocker: () => null, physics: () => null } };
      const flight = new AirFlight();
      fly(flight, env, pose(0.3, 0, 3, 0, 0, 0));
      return flight.held!.support;
    };
    expect(drop(false)).toEqual({ kind: 'object', key: 'creature:7:sph0' });
    // Dropped on a creature the body never lands on it: it hangs there, stopped, as retail's does after three steps.
    expect(drop(true)).toEqual({ kind: 'wedged' });
  });

  it('a wall met in the air is the player\'s sliding normal from then on, and open air clears it', () => {
    const wall = quad([[1, -9, -60], [1, 9, -60], [1, 9, 9], [1, -9, 9]], [-1, 0, 0]);
    const env = outdoors(collider(wall), level(-50));
    const slide = env.services.slide!;
    slide.slidingNormal = { x: 0, z: 1 };
    const flight = new AirFlight();
    let p = pose(0, 0, 0, 2, 0, 0);
    p = next(p, flight.step(p, AIR_STEP_S, env));
    expect(slide.slidingNormal).toBeNull();
    let met: { x: number; z: number } | null = null;
    for (let i = 0; i < 20 && !met; i++) { p = next(p, flight.step(p, AIR_STEP_S, env)); met = slide.slidingNormal; }
    expect(met!.x).toBeCloseTo(-1, 6);
    expect(met!.z).toBeCloseTo(0, 6);
  });

  it('a landing leaves no step up pending from before the flight', () => {
    const col = collider();
    col.lastStepUp = 0.4;
    const { last } = fly(new AirFlight(), outdoors(col), pose(0, 0, 1, 0, 0, 0));
    expect(last.touchdown).not.toBeNull();
    expect(col.lastStepUp).toBe(0);
  });

  it('holds a body whose landscape is not loaded', () => {
    const env = outdoors(collider(), () => null);
    const start = pose(0, 0, 3, 1, 1, 1);
    const r = new AirFlight().step(start, DT, env);
    expect([r.x, r.z, r.feetY, r.vx, r.vy, r.vz]).toEqual([start.x, start.z, 3, 1, 1, 1]);
    expect(r.touchdown).toBeNull();
  });

  it('a flight the caller rewrote starts again in free fall: no contact is carried into it', () => {
    const env = outdoors(collider());
    const flight = new AirFlight();
    flight.takeOff(pose(0, 0, 0, 0, 5, 0), { x: 0, y: 1, z: 0 }, env);
    const a = flight.step(pose(0, 0, 0, 0, 5, 0), DT, env);
    expect(a.feetY).toBeGreaterThan(0);
    // A server correction put the body 20 m up with a new velocity.
    const b = flight.step(pose(0, 0, 20, 2, 0, 0), DT, env);
    // (Part way along its first step: on the line to where that step ends.)
    expect(b.feetY).toBeCloseTo(20 - 4.9 * AIR_STEP_S * DT, 6);
    expect(b.vx).toBeCloseTo(2, 6);
    // Eased sideways by a small correction, the same flight goes on from where it is put.
    const c = flight.step({ ...next(pose(0, 0, 20, 2, 0, 0), b), x: b.x + 0.5 }, DT, env);
    expect(c.x).toBeCloseTo(b.x + 0.5 + 2 * DT, 6);
  });

  it('the environment: the dungeon cells, the arrival height while they are missing, the open sea outdoors', () => {
    const outdoorCollision = collider();
    const src = {
      inDungeon: false, dungeonCollision: null, outdoorCollision, terrain: level(0), dungeonFloorY: -40, objects: null,
      services: services(outdoorCollision, { water: { blockWaterTypeAt: () => LandWaterType.EntirelyWater } as never }),
    };
    const outside = playerAirEnvironment(src);
    expect(outside.collider).toBe(outdoorCollision);
    expect(outside.openSea!(0, 0)).toBe(true);
    const loading = playerAirEnvironment({ ...src, inDungeon: true });
    expect(loading.collider).not.toBe(outdoorCollision);
    expect(loading.terrain!(0, 0)!.height).toBe(-40);
    const { last } = fly(new AirFlight(), loading, pose(0, 0, -38, 0, 0, 0));
    expect(last.touchdown!.feetY).toBeCloseTo(-40, 2);
  });

  it('takes off with the normal of the floor under the body, level from an object', () => {
    // A ramp rising towards +x through the origin at height 1.
    const ramp = quad([[-3, -3, -0.5], [3, -3, 2.5], [3, 3, 2.5], [-3, 3, -0.5]], [-0.4, 0, 1]);
    const env = outdoors(collider(ramp), level(-20));
    const flight = new AirFlight();
    const n = takeOffNormal(env, flight, O, O, 1);
    expect(n.x).toBeCloseTo(-0.447, 2);
    expect(n.y).toBeCloseTo(0.894, 2);
    // On the landscape: its triangle.
    const tilted = { x: 0, y: 0.8, z: 0.6 };
    const land = outdoors(collider(), () => ({ height: 1, normal: tilted }));
    expect(takeOffNormal(land, flight, O, O, 1)).toEqual(tilted);
    flight.held = { x: O, z: O, feetY: 1, support: { kind: 'wedged' }, at: null };
    expect(takeOffNormal(env, flight, O, O, 1)).toEqual({ x: 0, y: 1, z: 0 });
  });
});

interface Recorded {
  name: string; family: string; cell: string; start: number[]; objects?: JumpObject[];
}

const fixture = JSON.parse(gunzipSync(readFileSync(resolve(__dirname, 'fixtures/airborne/retail-jumps.json.gz'))).toString()) as {
  jumps: Recorded[];
};

describe.skipIf(!existsSync(DAT_PATHS.portal) || !existsSync(DAT_PATHS.cell))('the whole frame over the recorded retail jumps', () => {
  interface Case {
    jump: Recorded;
    /** The sweep alone, from the same take-off: where it came down (null: never) and its first hit. */
    sweep: { x: number; y: number; z: number } | null;
    run: (opts?: Partial<LiveFrameOptions>) => ReturnType<typeof liveFramesOver>;
    start: { x: number; y: number; z: number };
  }
  const cases = new Map<string, Case>();

  beforeAll(async () => {
    for (const j of fixture.jumps) {
      const w = await replayWorld(j.cell);
      const [sx, sy, sz, vx, vy, vz] = j.start;
      const at = { x: sx, y: sy, z: sz - w.restFloat };
      // The ceiling jumps leave a floor; every other recording starts in mid-air.
      const midAir = !j.family.startsWith('ceil');
      const lb = (Number(j.cell) & 0xffff0000) >>> 0;
      const col = w.air.collider;
      const keys = j.objects
        ? addCreatureObstacles(col, j.objects.map((o, i) => ({
          guid: 0x70000000 + i, worldX: w.bx + o.x, worldY: o.z, worldZ: w.by + o.y, collisionRadius: 0,
          setupId: o.setup, quat: { w: 1, x: 0, y: 0, z: 0 }, scale: 1, physicsState: o.state,
        })), objectPhysics())
        : [];
      let sweep: Case['sweep'] = null;
      if (midAir) {
        const f = flyJump(w, { name: j.name, cell: j.cell, x: sx, y: sy, z: sz, vx, vy, vz, seconds: 6, objects: j.objects }, AIR_STEP_S);
        const p = f.path[f.path.length - 1];
        if (f.landed || f.last.slope) sweep = { x: p.x, y: p.y, z: p.z - w.restFloat };
      } else try {
        const feet = { x: w.bx + sx, y: at.z, z: w.by + sy };
        const flight = new AirFlight();
        const env = w.nav.airEnvironment(w.nav.services());
        const normal = takeOffNormal(env, flight, feet.x, feet.z, feet.y);
        const cell = col.findCellContaining(feet.x, feet.z, feet.y + col.lowerSphereHeight);
        let body = takeOffBody(feet, { x: vx, y: vz, z: vy }, normal, { slidingNormal: null }, cell, col.bodySphereLayout);
        for (let i = 0; i < 180; i++) {
          const s = stepAirborneBody(body, AIR_STEP_S, { ...w.air, terrain: env.terrain });
          body = s.body;
          if (s.landed || s.slope) { sweep = { x: body.x - w.bx, y: body.z - w.by, z: body.y }; break; }
        }
      } finally {
        for (const k of keys) col.removeKey(k);
      }
      cases.set(j.name, {
        jump: j, sweep, start: at,
        run: (opts = {}) => liveFramesOver(w.nav, lb, at, { jump: { vx, vy, up: vz }, midAir, coast: true, objects: j.objects, seconds: 6, ...opts }),
      });
    }
  }, 240_000);

  it('each comes down where the sweep alone brings it down', () => {
    expect(cases.size).toBe(67);
    const off: string[] = [];
    let landed = 0;
    for (const [name, c] of cases) {
      const t = c.run().touch;
      if (!c.sweep) { if (t) off.push(`${name}: only the frame loop landed`); continue; }
      landed++;
      if (!t) { off.push(`${name}: the frame loop never landed`); continue; }
      const d = Math.hypot(t.x - c.sweep.x, t.y - c.sweep.y, t.z - c.sweep.z);
      if (d > 0.05) off.push(`${name}: ${d.toFixed(3)} m apart`);
    }
    expect(off).toEqual([]);
    expect(landed).toBeGreaterThan(60);
  });

  it('a jump onto a lifestone stays there', () => {
    // Dropped onto it, and (stone-run-0) run onto it: retail ends on the stone too, 2.7 m above the ground.
    for (const name of ['stone-drop-0', 'stone-drop-0.6', 'stone-run-0']) {
      const c = cases.get(name)!;
      const heights: number[] = [];
      let on = false;
      const r = c.run({ onFrame: (f) => { if (f.onGround) { on = true; heights.push(f.z); } else if (on) heights.push(NaN); } });
      expect(r.touch!.z, name).toBeGreaterThan(c.start.z - 4);
      expect(heights.length, name).toBeGreaterThan(30);
      // Never in the air again, and still up on the stone at the end.
      for (const h of heights) expect(h, name).toBeGreaterThan(r.touch!.z - 0.5);
      expect(r.z, name).toBeGreaterThan(r.touch!.z - 0.5);
    }
  });

  it('a walk across the lifestone goes over its top, off its side and down to the ground', async () => {
    const c = cases.get('stone-drop-0')!;
    const centre = c.jump.objects![0], stoneWorld = await replayWorld(c.jump.cell);
    const top = c.run().z, { terrain } = stoneWorld.nav.services();
    for (const [vx, vy] of [[3, 0], [-3, 0], [0, 3], [0, -3]]) {
      let over = 0, landedOnce = false, last = Infinity;
      const r = c.run({ walk: { vx, vy }, onFrame: (f) => {
        const out = Math.hypot(f.x - centre.x, f.y - centre.y);
        if (f.onGround && !landedOnce) landedOnce = true;
        if (!landedOnce) return;
        // Over the middle it stands on the stone; from there it never comes up again.
        if (out < 0.2 && f.onGround) { over++; expect(f.z).toBeGreaterThan(top - 0.3); }
        expect(f.z).toBeLessThan(last + 0.3);
        last = f.z;
      } });
      expect(over, `${vx},${vy}`).toBeGreaterThan(2);
      expect(Math.hypot(r.x - centre.x, r.y - centre.y), `${vx},${vy}`).toBeGreaterThan(2);
      const ground = terrain.getHeightAt(stoneWorld.bx + r.x, stoneWorld.by + r.y)!;
      expect(Math.abs(r.z - ground), `${vx},${vy}`).toBeLessThan(0.1);
      expect(top - ground, `${vx},${vy}`).toBeGreaterThan(1);
    }
  });

  it('without the held contact it does not stand on the lifestone (the control for the case above)', () => {
    // The floor search does not see a lifestone: with the contact dropped it finds the ground 3 m down and the body
    // falls again, out of a standing frame.
    const c = cases.get('stone-drop-0')!;
    let flight: AirFlight;
    let on = false, fellAgain = 0;
    c.run({ onFlight: (f) => { flight = f; }, onFrame: (f) => {
      if (f.onGround) on = true; else if (on) fellAgain++;
      flight.held = null;
    } });
    expect(on).toBe(true);
    expect(fellAgain).toBeGreaterThan(0);
  });

  it('a jump straight at a low wall in Holtburg: over it with a step\'s run-up, back down in front of it from 0.3 m, as retail', async () => {
    // Replayed through retail's physics (ACE's port, 2027-01-01) from the same starts, 4 m/s south and 6.5 m/s up at the
    // same wall: 2.26 m on past it, and 0.27 m, pressed against it.
    const w = await replayWorld('0xA9B40000');
    for (const dt of [1 / 30, 1 / 60, 1 / 144]) {
      const jump = (x: number, y: number) => liveFramesOver(w.nav, 0xa9b40000, { x, y, z: 66 }, { jump: { vx: 0, vy: -4, up: 6.5 }, seconds: 4, dt });
      expect(131.4687 - jump(57.379, 131.4687).touch!.y).toBeCloseTo(2.26, 1);
      expect(131.42 - jump(57.4, 131.42).touch!.y).toBeCloseTo(0.27, 1);
    }
  });

  it('a steep Holtburg roof is slid down to the ground, in the air all the way', () => {
    const name = 'roof-steep-a9b4-0';
    const c = cases.get(name)!;
    const frames: Array<{ z: number; onGround: boolean }> = [];
    const r = c.run({ onFrame: (f) => frames.push({ z: f.z, onGround: f.onGround }) });
    const landedAt = frames.findIndex((f) => f.onGround);
    expect(landedAt, name).toBeGreaterThan(0);
    // Never standing on the roof: the first ground under the feet is the lowest it gets.
    expect(frames[landedAt].z).toBeCloseTo(r.z, 0);
    expect(r.touch!.z).toBeLessThan(c.start.z + 0.1);
  });
});

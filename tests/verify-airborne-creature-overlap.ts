/**
 * A jump that starts beside a creature (world/AirborneBody.standingIn). Retail's sweep refuses every step that ends
 * overlapping a sphere, so a body that jumps against a creature does nothing. Here every moving object within a body
 * radius of touching the body is an upright wall for the jump: up and down free, away and along free, only the part of
 * a step that would come closer than touching it taken out.
 *
 * The shapes are the Setups' own, copied from the portal dat. The last block walks the body in over the dat shapes
 * through the frame loop's offline copy (tests/_harness/liveFrames.ts).
 */
import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ItemType, makePlane, ObjectDescriptionFlag, PhysicsState, type PhysicsPolygon } from '@ac/shared';
import type { CreateObjectData } from '@ac/network';
import { AIR_STEP_S, AirFlight, plannedFlight, type AirEnvironment, type AirPose } from '../packages/renderer/src/player/AirborneFrame.js';
import { stepPlayerMovement, type MovementServices } from '../packages/renderer/src/player/OutdoorMovement.js';
import { stepAirborneBody, takeOffBody, type AirWorld } from '../packages/renderer/src/world/AirborneBody.js';
import { addCreatureObstacles, canObjectMove, type CreatureBlocker } from '../packages/renderer/src/world/CreatureCollision.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import type { ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { DAT_PATHS } from './_harness/dat.js';
import { liveFramesOver } from './_harness/liveFrames.js';
import { makeSom } from './_harness/somFixture.js';

const O = 1000;
const UP = { x: 0, y: 1, z: 0 };
const R = 0.47999998927116394;

const model = (more: Partial<ObjectPhysicsModel>): ObjectPhysicsModel =>
  ({ parts: [], hasPhysicsBSP: false, cylSpheres: [], spheres: [], sortingSphere: { origin: { x: 0, y: 0, z: 0 }, radius: 1 }, ...more });
const ball = (z: number, radius: number) => ({ origin: { x: 0, y: 0, z }, radius });

/** `reach`: how far apart, across, a body and the shape overlap at all. */
const SHAPES = {
  // 0x02000001, the Dread Mu-miyah's (two spheres), at its weenie's scale.
  mumiyah: { setup: 0x02000001, scale: 1.25, reach: 0.6 + R, model: model({ spheres: [ball(0.4749999940395355, R), ball(1.350000023841858, R)] }) },
  // 0x020007DD, the Drudge Slinker's (two small spheres).
  drudge: { setup: 0x020007dd, scale: 1, reach: 0.436 + R, model: model({ spheres: [ball(0.4325000047683716, 0.4359999895095825), ball(1.090000033378601, 0.4359999895095825)] }) },
  // 0x02000E6C (one large sphere).
  large: { setup: 0x02000e6c, scale: 1, reach: 2 + R, model: model({ spheres: [ball(2.009999990463257, 2)] }) },
  // 0x020011AA (a cylinder, off the object's own origin).
  cylinder: { setup: 0x020011aa, scale: 1, reach: 0.5 + R, model: model({ cylSpheres: [{ origin: { x: -0.06521009653806686, y: -0.25538399815559387, z: 0 }, radius: 0.5, height: 2.368000030517578 }] }) },
  // 0x0200047B, the boss rabbits' (one small sphere, five times its size).
  rabbit: { setup: 0x0200047b, scale: 5, reach: 1.125 + R, model: model({ spheres: [ball(0.22499999403953552, 0.22499999403953552)] }) },
  // 0x02001786, a crystal (one 0.1 m sphere on the floor).
  small: { setup: 0x02001786, scale: 1, reach: 0.1 + R, model: model({ spheres: [{ origin: { x: 0, y: 0.1599999964237213, z: 0.004999999888241291 }, radius: 0.10000000149011612 }] }) },
  // 0x020002EE, the lifestone.
  lifestone: { setup: 0x020002ee, scale: 1, reach: 1.503999948501587 + R, model: model({ spheres: [ball(1.503999948501587, 1.503999948501587)] }) },
};
type Shape = keyof typeof SHAPES;

/** The shape's upright axis, across, from the object's own position (world x, z). */
const axis = (shape: Shape): { x: number; z: number } => {
  const m = SHAPES[shape].model, o = (m.cylSpheres[0] ?? m.spheres[0]).origin;
  return { x: o.x * SHAPES[shape].scale, z: o.y * SHAPES[shape].scale };
};

/** A server object at (x, z) from the middle of the world, feet on the ground or at height `y`. */
interface Thing { shape: Shape; x: number; z: number; y?: number; moves?: boolean }

const physics = (setup: number): ObjectPhysicsModel | null => Object.values(SHAPES).find((s) => s.setup === setup)?.model ?? null;

/** An upright wall across z = `at`, facing the middle of the world (AC axes, z up). */
function wallAcross(at: number): PhysicsPolygon {
  const corners = [[-20, -1], [20, -1], [20, 20], [-20, 20]].map(([x, z]) => ({ x, y: at, z }));
  const vertices = at > 0 ? corners : corners.reverse();
  return { vertices, plane: makePlane(vertices), numPts: 4 };
}

/** Flat ground at height 0 with `things()` standing on it, as main.ts builds the air environment. */
function world(things: () => Thing[], walls: PhysicsPolygon[] = []): AirEnvironment {
  const collider = new DungeonCollision();
  walls.forEach((w, i) => collider.addGfxObjCollision(`st:${i}:0:p0`, {
    physicsBSP: { rootNode: { type: 'LEAF', solid: 0, sphere: { origin: { x: 0, y: 0, z: 0 }, radius: 100 }, inPolys: [0] } },
    physicsPolygons: new Map([[0, { vertexIndices: [0, 1, 2, 3] }]]),
    vertexArray: { vertices: new Map(w.vertices.map((origin, k) => [k, { origin }])) },
  } as never, { x: O, y: O, z: 0 }, { w: 1, x: 0, y: 0, z: 0 }, 0, 0));
  const blockers = (): CreatureBlocker[] => things().map((t, i) => ({
    guid: i + 1, worldX: O + t.x, worldY: t.y ?? 0, worldZ: O + t.z, collisionRadius: 0.5, setupId: SHAPES[t.shape].setup,
    quat: { w: 1, x: 0, y: 0, z: 0 }, scale: SHAPES[t.shape].scale, physicsState: 0x408,
  }));
  const moves = (guid: number): boolean => things()[guid - 1]?.moves !== false;
  const services = {
    dungeonCollision: null, outdoorCollision: collider,
    terrain: { getHeightAt: () => null, getTriangleNormalAt: () => null, isWalkable: () => true },
    water: { blockWaterTypeAt: () => null }, defaultPlayerRadius: collider.playerRadius,
    edgeSlide: true, stepDownHeight: 1.5, slide: { slidingNormal: null },
    creatureObstacles: () => {
      const keys = addCreatureObstacles(collider, blockers(), physics);
      return () => { for (const k of keys) collider.removeKey(k); };
    },
  } as unknown as MovementServices;
  return {
    inDungeon: false, collider, terrain: () => ({ height: 0, normal: UP }), openSea: null, services,
    objects: { isCreature: (g) => things()[g - 1]?.shape !== 'lifestone', canMove: moves, blocker: (g) => blockers()[g - 1] ?? null, physics },
  };
}

interface Flown { rise: number; x: number; z: number; landed: boolean; /** Nearest the feet came to `around`. */ nearest: number }

type Launch = { vx: number; vz: number; up?: number };

/** A jump from (x0, z0) at `fps` through AirFlight, as the frame loop flies it. */
function jump(
  env: AirEnvironment, from: { x: number; z: number }, v: Launch, fps = 60, each?: (frame: number) => void, around = { x: 0, z: 0 },
): Flown {
  const flight = new AirFlight();
  let p: AirPose = { x: O + from.x, z: O + from.z, feetY: 0, vx: v.vx, vy: v.up ?? 4.75, vz: v.vz, cell: 0 };
  flight.takeOff(p, UP, env);
  let rise = 0, nearest = Infinity;
  for (let f = 0; f < 3 * fps; f++) {
    each?.(f);
    const r = flight.step(p, 1 / fps, env);
    rise = Math.max(rise, r.touchdown?.feetY ?? r.feetY);
    const at = r.touchdown ?? r;
    nearest = Math.min(nearest, Math.hypot(at.x - O - around.x, at.z - O - around.z));
    p = { ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
    if (r.touchdown) return { rise, x: r.touchdown.x - O - from.x, z: r.touchdown.z - O - from.z, landed: true, nearest };
  }
  return { rise, x: p.x - O - from.x, z: p.z - O - from.z, landed: false, nearest };
}

/** `env` as stepAirborneBody takes it. */
function sweepWorld(env: AirEnvironment): AirWorld {
  const guid = (key: unknown): number => Number(String(key).split(':')[1]);
  return {
    collider: env.collider, terrain: env.terrain, openSea: null, creatures: env.services.creatureObstacles,
    isCreature: (key) => env.objects!.isCreature(guid(key)), canMove: (key) => env.objects!.canMove(guid(key)),
  };
}

/** The same jump through stepAirborneBody alone, a step a frame. */
function swept(
  env: AirEnvironment, from: { x: number; z: number }, v: Launch, fps = 60, _each?: (frame: number) => void, around = { x: 0, z: 0 },
): Flown {
  const air = sweepWorld(env);
  let body = takeOffBody({ x: O + from.x, y: 0, z: O + from.z }, { x: v.vx, y: v.up ?? 4.75, z: v.vz }, UP,
    { slidingNormal: null }, 0, env.collider.bodySphereLayout);
  let rise = 0, nearest = Infinity;
  for (let f = 0; f < 3 * fps; f++) {
    const r = stepAirborneBody(body, 1 / fps, air);
    body = r.body;
    rise = Math.max(rise, body.y);
    nearest = Math.min(nearest, Math.hypot(body.x - O - around.x, body.z - O - around.z));
    if (r.landed) return { rise, x: body.x - O - from.x, z: body.z - O - from.z, landed: true, nearest };
  }
  return { rise, x: body.x - O - from.x, z: body.z - O - from.z, landed: false, nearest };
}

/** The four jumps from (-d, 0), the object at the middle: `into` runs at it. */
const JUMPS: Record<'up' | 'away' | 'along' | 'into' | 'walkInto', Launch> = {
  up: { vx: 0, vz: 0 }, away: { vx: -8, vz: 0 }, along: { vx: 0, vz: 8 }, into: { vx: 8, vz: 0 }, walkInto: { vx: 3, vz: 0 },
};
const FULL = 1.1;
const FLY = [['AirFlight', jump], ['stepAirborneBody', swept]] as const;

function expectFree(shape: Shape, d: number, fps: number, fly: typeof jump): void {
  const env = world(() => [{ shape, x: 0, z: 0 }]);
  const from = { x: -d, z: 0 };
  const at = `${shape} from ${d} at ${fps}`;
  for (const [name, v] of Object.entries(JUMPS)) {
    const round = axis(shape);
    const got = fly(env, from, v, fps, undefined, round);
    expect(got.rise, `${at} ${name} rise`).toBeGreaterThan(FULL);
    expect(got.landed, `${at} ${name} lands`).toBe(true);
    // Never deeper than it started (it may slide round the object, and from there carry on past).
    const start = Math.hypot(from.x - round.x, from.z - round.z);
    // The crystal is a few centimetres high: the jump clears it and goes on over.
    if (shape !== 'small') expect(got.nearest, `${at} ${name} no deeper`).toBeGreaterThanOrEqual(Math.min(start, SHAPES[shape].reach) - 0.01);
    else if (name === 'into') expect(got.x, `${at} into goes over`).toBeGreaterThan(6.5);
    if (name === 'up') expect(Math.hypot(got.x, got.z), `${at} up stays put`).toBeLessThan(0.05);
    if (name === 'away') expect(got.x, `${at} away goes`).toBeLessThan(-6.5);
    if (name === 'along') expect(got.z, `${at} along goes`).toBeGreaterThan(6.5);
  }
}

describe('a jump that starts inside a creature', () => {
  for (const [how, fly] of FLY) {
    for (const fps of [30, 60, 144]) {
      it(`goes up, away and along, and never deeper (${how}, ${fps} fps)`, () => {
        for (const d of [0.2, 0.6, 1.0]) expectFree('mumiyah', d, fps, fly);
        for (const shape of ['drudge', 'large', 'cylinder'] as const) expectFree(shape, 0.2, fps, fly);
        expectFree('drudge', 0.5, fps, fly);
        expectFree('large', 1.4, fps, fly);
        expectFree('cylinder', 0.5, fps, fly);
        expectFree('small', 0.3, fps, fly);
      });
    }
  }

  it('is the jump retail makes from 1.6 m, clear of it: nothing of the rule applies', () => {
    // Retail's physics (the jump replay harness) on the same jumps: rise 0.58 and 0.29 back, 0.79 and 0.31 on.
    const env = world(() => [{ shape: 'mumiyah', x: 0, z: 0 }]);
    const into = jump(env, { x: -1.6, z: 0 }, JUMPS.into, 30);
    expect(into.rise).toBeCloseTo(0.58, 1);
    expect(into.x).toBeCloseTo(-0.29, 1);
    const walked = jump(env, { x: -1.6, z: 0 }, JUMPS.walkInto, 30);
    expect(walked.rise).toBeCloseTo(0.79, 1);
    expect(walked.x).toBeCloseTo(0.31, 1);
  });
});

describe('a jump from where the ground movement stops the body against an object', () => {
  // A hair inside the reach across, no sphere overlapping yet: the first step rises into the bulge.
  const STOPPED: Array<[Shape, number, boolean]> = [['mumiyah', 1.075, true], ['large', 2.4, true], ['lifestone', 1.982, false]];
  for (const [shape, d, moves] of STOPPED) {
    for (const [how, fly] of FLY) {
      it(`goes its full height against the ${shape} (${how})`, () => {
        const env = world(() => [{ shape, x: 0, z: 0, moves }]);
        for (const fps of [30, 60, 144]) {
          for (const name of ['up', 'away', 'along'] as const) {
            const got = fly(env, { x: -d, z: 0 }, JUMPS[name], fps);
            expect(got.rise, `${name} at ${fps}`).toBeGreaterThan(FULL);
          }
          expect(fly(env, { x: -d, z: 0 }, JUMPS.into, fps).rise, `into at ${fps}`).toBeGreaterThan(FULL);
        }
      });
    }
  }

  it('leaves a lifestone a lifestone: a body inside one mid-air is not let through it', () => {
    const env = world(() => [{ shape: 'lifestone', x: 0, z: 0, moves: false }]);
    // Mid-air, no take-off: retail's refusal stands for a fixed object's overlap (only a refused take-off makes it a
    // wall), so the body hangs where it is; a moving one lets it fall out.
    const flight = new AirFlight();
    const p: AirPose = { x: O - 1, z: O, feetY: 0.5, vx: 0, vy: 0, vz: 0, cell: 0 };
    const r = flight.step(p, AIR_STEP_S, env);
    const again = flight.step({ ...p, feetY: r.feetY, vy: r.vy }, AIR_STEP_S, env);
    expect(again.feetY).toBeCloseTo(0.5, 2);
    const moving = world(() => [{ shape: 'lifestone', x: 0, z: 0 }]);
    const f2 = new AirFlight();
    const r2 = f2.step(p, AIR_STEP_S, moving);
    expect(f2.step({ ...p, feetY: r2.feetY, vy: r2.vy }, AIR_STEP_S, moving).feetY).toBeLessThan(0.49);
  });
});

/** Would the first step (1/30 s) of a run at `speed` from `d` short of the shape's axis end inside it? */
function firstStepEndsInside(shape: Shape, d: number, speed: number): boolean {
  const { model: m, scale } = SHAPES[shape];
  const across = d - speed / 30, feet = 4.75 / 30 - (0.5 * 9.8) / 900;
  // The body's sphere centres above its feet (it rests 5 mm above them), and clearly inside: not a hair.
  const centres = [feet + 0.48, feet + 1.355], margin = 0.005;
  return m.spheres.some((q) => centres.some((c) => Math.hypot(across, c - q.origin.z * scale) < q.radius * scale + 0.48 - margin))
    || m.cylSpheres.some((q) => across < q.radius * scale + 0.48 - margin
      && centres.some((c) => c + 0.48 > q.origin.z * scale && c - 0.48 < (q.origin.z + q.height) * scale));
}

describe('an angled jump from where the ground movement stops the body', () => {
  // The first step slides along the creature and can leave the body a hair outside it; the next step must not hit it.
  for (const shape of ['large', 'cylinder'] as const) {
    it(`goes its full height 20, 40 and 55 degrees off the ${shape}`, () => {
      const env = world(() => [{ shape, x: 0, z: 0 }]);
      const round = axis(shape);
      const low: string[] = [];
      // A hair inside the reach across, and for the large one where STOPPED puts it.
      const reach = SHAPES[shape].reach;
      const stops = [reach - 0.003, reach - 0.001, ...(shape === 'large' ? [2.4] : [])];
      for (const degrees of [20, 40, 55]) {
        const a = (degrees * Math.PI) / 180;
        for (const d of stops) {
          for (const speed of [2, 4, 6, 8, 10, 13]) {
            for (const fps of [30, 60, 144]) {
              const from = { x: round.x - d, z: round.z };
              const got = jump(env, from, { vx: speed * Math.cos(a), vz: speed * Math.sin(a) }, fps, undefined, round);
              if (!(got.rise > FULL)) low.push(`${degrees} deg, from ${d.toFixed(3)}, ${speed} m/s, ${fps} fps rose ${got.rise.toFixed(2)}`);
            }
          }
        }
      }
      expect(low).toEqual([]);
    });
  }

  // The wall a held creature leaves behind stands at its reach, not at the body.
  it('goes on after a creature that walks off ahead of it, as far as its reach or the free jump', () => {
    for (const shape of ['mumiyah', 'drudge', 'large', 'cylinder'] as const) {
      const round = axis(shape), reach = SHAPES[shape].reach;
      for (const [speed, walk, fps] of [[4, 12, 30], [8, 100, 60], [8, 12, 144]]) {
        const from = { x: round.x - reach + 0.003, z: round.z };
        const things: Thing[] = [{ shape, x: 0, z: 0 }];
        const free = jump(world(() => []), from, { vx: speed, vz: 0 }, fps);
        const got = jump(world(() => things), from, { vx: speed, vz: 0 }, fps,
          (f) => { if (f / fps >= 0.05) things[0].x = Math.min(5, things[0].x + walk / fps); });
        // The ground it could not make: until the creature left, and until it was 2.5 m on.
        const behind = speed * (0.05 + 2.5 / walk + 2 / 30);
        // The creature stops 5 m on, and the body may come to its reach of it: 5 m less the hair it started inside.
        const open = Math.min(free.x, 5 - 0.003);
        expect(got.x, `${shape} ${speed} m/s, walks ${walk}, ${fps} fps`).toBeGreaterThan(open - behind);
        expect(got.rise).toBeGreaterThan(FULL);
      }
    }
  });
});

describe('a run into a creature from just short of touching', () => {
  for (const shape of ['mumiyah', 'drudge', 'large', 'cylinder'] as const) {
    it(`goes up wherever the first step would have been refused (${shape})`, () => {
      const env = world(() => [{ shape, x: 0, z: 0 }]);
      const round = axis(shape);
      for (const speed of [3, 8]) {
        let refused = 0;
        // From touching to 0.4 m short of it, head on to the shape's axis.
        for (let k = 0; k <= 20; k++) {
          const d = SHAPES[shape].reach + k * 0.02;
          if (!firstStepEndsInside(shape, d, speed)) continue;
          refused++;
          const from = { x: round.x - d, z: round.z }, v = { vx: speed, vz: 0 };
          const flown = [30, 60, 144].map((fps) => jump(env, from, v, fps, undefined, round));
          flown.push(swept(env, from, v, 30, undefined, round));
          for (const got of flown) {
            expect(got.rise, `${speed} m/s from ${d.toFixed(2)}`).toBeGreaterThan(FULL);
            expect(got.nearest, `${speed} m/s from ${d.toFixed(2)} up to touching it`).toBeGreaterThan(SHAPES[shape].reach - 0.01);
          }
        }
        expect(refused, `${speed} m/s`).toBeGreaterThan(2);
      }
    });
  }

  it('goes up between two creatures side by side, each of which refuses it', () => {
    const env = world(() => [{ shape: 'mumiyah', x: 0, z: 0.7 }, { shape: 'mumiyah', x: 0, z: -0.7 }]);
    // Clear of both, and the first step ends inside both.
    for (const [speed, from] of [[8, 0.86], [8, 0.94], [8, 1.04], [3, 0.86], [3, 0.88]]) {
      for (const [how, fly] of FLY) {
        for (const around of [{ x: 0, z: 0.7 }, { x: 0, z: -0.7 }]) {
          const got = fly(env, { x: -from, z: 0 }, { vx: speed, vz: 0 }, 30, undefined, around);
          expect(got.rise, `${how} ${speed} m/s from ${from}`).toBeGreaterThan(FULL);
          expect(got.nearest, `${how} ${speed} m/s from ${from} up to touching it`).toBeGreaterThan(SHAPES.mumiyah.reach - 0.01);
        }
      }
    }
  });

  it('goes up where sliding off the creature in the way runs into one beside it', () => {
    const env = world(() => [{ shape: 'mumiyah', x: 0, z: 0.9 }, { shape: 'mumiyah', x: 0, z: -0.9 }]);
    for (const d of [0.8, 0.82]) {
      for (const [how, fly] of FLY) expect(fly(env, { x: -d, z: 0 }, { vx: 8, vz: -2 }, 30).rise, `${how} from ${d}`).toBeGreaterThan(FULL);
    }
  });

  it('keeps retail\'s refusal for a lifestone', () => {
    const env = world(() => [{ shape: 'lifestone', x: 0, z: 0, moves: false }]);
    // The low bounce off it, as before: nowhere near the 1.15 m of a jump against a wall.
    expect(jump(env, { x: -(SHAPES.lifestone.reach + 0.1), z: 0 }, JUMPS.into, 30).rise).toBeCloseTo(0.16, 1);
  });
});

describe('several creatures around the body', () => {
  const ring = (n: number, d: number): Thing[] =>
    Array.from({ length: n }, (_, i) => ({ shape: 'mumiyah' as const, x: d * Math.cos((2 * Math.PI * i) / n), z: d * Math.sin((2 * Math.PI * i) / n) }));
  for (const n of [2, 4]) {
    for (const d of [0.6, 1.075]) {
      it(`${n} of them ${d} m away: the jump goes its full height and stays between them`, () => {
        const env = world(() => ring(n, d));
        for (const [, fly] of FLY) {
          for (const fps of [30, 60, 144]) {
            for (const name of ['up', 'into', 'along'] as const) {
              const got = fly(env, { x: 0, z: 0 }, JUMPS[name], fps);
              expect(got.rise, `${name} at ${fps}`).toBeGreaterThan(FULL);
              if (name === 'up') expect(Math.hypot(got.x, got.z)).toBeLessThan(0.05);
            }
          }
        }
      });
    }
  }
});

describe('creatures on every side, touching the body or close to it', () => {
  /** `n` of `shape` round the body, the first `first` m short of touching it and the others `rest`. */
  const ring = (shape: Shape, n: number, first: number, rest: number): Thing[] => Array.from({ length: n }, (_, i) => {
    // Two of them stand a little off opposite, as the live pair did.
    const a = (2 * Math.PI * i) / n + (n === 2 && i === 1 ? 0.25 : 0), d = SHAPES[shape].reach + (i ? rest : first);
    return { shape, x: d * Math.cos(a) - axis(shape).x, z: d * Math.sin(a) - axis(shape).z };
  });
  for (const shape of ['mumiyah', 'drudge', 'cylinder', 'large', 'rabbit'] as const) {
    it(`a jump rises as it does in the open, standing and running, at every heading (${shape})`, () => {
      const low: string[] = [], deeper: string[] = [];
      for (const n of [2, 3, 4]) {
        for (const [first, rest] of [[-0.002, -0.002], [-0.002, 0.04], [0.05, 0.3], [0.3, 0.3]]) {
          const things = ring(shape, n, first, rest), env = world(() => things);
          for (const up of [4.75, 10.957581]) {
            for (let deg = 0; deg < 360; deg += 15) {
              for (const speed of deg ? [3, 8, 15] : [0, 3, 8, 15]) {
                const a = (deg * Math.PI) / 180, v = { vx: speed * Math.cos(a), vz: speed * Math.sin(a), up };
                const at = `${n}, ${first} / ${rest} m off, ${deg} deg, ${speed} m/s, up ${up.toFixed(1)}`;
                const near = things.map(() => Infinity);
                let rise = 0;
                const flight = new AirFlight();
                let p: AirPose = { x: O, z: O, feetY: 0, vx: v.vx, vy: up, vz: v.vz, cell: 0 };
                flight.takeOff(p, UP, env);
                for (let f = 0; f < 90; f++) {
                  const r = flight.step(p, AIR_STEP_S, env);
                  p = { ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
                  rise = Math.max(rise, r.feetY);
                  // Where it lands, not where its run carries it after that.
                  const q = r.touchdown ?? r;
                  things.forEach((t, i) => { near[i] = Math.min(near[i], Math.hypot(q.x - O - t.x - axis(shape).x, q.z - O - t.z - axis(shape).z)); });
                  if (r.touchdown) break;
                }
                if (!(rise > (0.9 * up * up) / 19.6)) low.push(`${at}: ${rise.toFixed(2)}`);
                // The low jump stays below every one of their tops: it never comes closer than touching, or than it began.
                if (up < 5 && near.some((d, i) => d < SHAPES[shape].reach + Math.min(0, i ? rest : first) - 0.01)) deeper.push(at);
              }
            }
          }
        }
      }
      expect({ low: low.length, first: low.slice(0, 5) }).toEqual({ low: 0, first: [] });
      expect({ deeper: deeper.length, first: deeper.slice(0, 5) }).toEqual({ deeper: 0, first: [] });
    }, 30_000);
  }

  it('a run between two of them goes on to where it touches both', () => {
    const env = world(() => [{ shape: 'mumiyah', x: 0.9, z: 0.75 }, { shape: 'mumiyah', x: 0.9, z: -0.75 }]);
    const both = 0.9 - Math.sqrt(SHAPES.mumiyah.reach ** 2 - 0.75 ** 2);
    for (const vz of [0.5, -3]) {
      const got = jump(env, { x: 0, z: 0 }, { vx: 8, vz }, 30);
      expect(got.rise).toBeGreaterThan(FULL);
      expect(Math.hypot(got.x - both, got.z), `${vz}`).toBeLessThan(0.02);
    }
  });

  it('one is a wall only until the feet are above it: a high jump goes over', () => {
    for (const shape of ['drudge', 'mumiyah', 'rabbit'] as const) {
      const d = SHAPES[shape].reach - 0.002, v = { vx: 8, vz: 0, up: 10.957581 };
      expect(jump(world(() => [{ shape, x: d, z: 0 }]), { x: 0, z: 0 }, v, 30).x, shape).toBeGreaterThan(2 * d + 5);
      expect(jump(world(() => [{ shape, x: d, z: 0 }]), { x: 0, z: 0 }, { ...v, up: 4.75 }, 30).x, `${shape}, low`).toBeLessThan(0.05);
    }
  });

  it('one left behind has no part in what the flight meets later', () => {
    const met: Thing = { shape: 'drudge', x: 3, z: 0.8 }, behind: Thing = { shape: 'mumiyah', x: -(SHAPES.mumiyah.reach - 0.002), z: 0 };
    const alone = jump(world(() => [met]), { x: 0, z: 0 }, { vx: 9, vz: 0 }, 30);
    expect(jump(world(() => [met, behind]), { x: 0, z: 0 }, { vx: 9, vz: 0 }, 30)).toEqual(alone);
    // It did meet it, and flew on.
    expect(alone.z).toBeLessThan(-1);
    expect(alone.x).toBeGreaterThan(6);
  });

  it('one overhead is no wall: it stops the rise, whether or not another stands beside the body', () => {
    const beside: Thing = { shape: 'mumiyah', x: -(SHAPES.mumiyah.reach - 0.002), z: 0 };
    for (const shape of ['drudge', 'cylinder', 'large'] as const) {
      // Right over the body, and on a ledge ahead, its feet just above the head.
      for (const [over, vx] of [[{ shape, x: 0.2, z: 0, y: 2.4 }, 0], [{ shape, x: SHAPES[shape].reach * 0.8, z: 0, y: 2 }, 3]] as const) {
        const fixed = jump(world(() => [{ ...over, moves: false }]), { x: 0, z: 0 }, { vx, vz: 0 }, 30);
        expect(fixed.rise, shape).toBeLessThan(0.9);
        expect(jump(world(() => [over]), { x: 0, z: 0 }, { vx, vz: 0 }, 30), shape).toEqual(fixed);
        expect(jump(world(() => [over, beside]), { x: 0, z: 0 }, { vx, vz: 0 }, 30).rise, `${shape}, one beside`).toBeCloseTo(fixed.rise, 2);
      }
    }
  });

  it('a chain of jumps along a corridor does not get past the one in it', () => {
    const env = world(() => [{ shape: 'mumiyah', x: 0, z: 0 }], [wallAcross(1.2), wallAcross(-1.2)]);
    const flight = new AirFlight();
    let x = O - 1.254, z = O - 0.396;
    // Each jump with its landing's coast, as the frame loop runs it. A rule that flew a refused step again and kept the
    // velocity got past with these.
    for (const [vx, up, vz] of [[7.874, 4.704, 0.663], [9.485, 4.428, 1.008], [8.203, 3.301, -3.853], [5.945, 4.302, 3.63], [3.047, 2.046, -8.183], [8.233, 3.897, -5.503]]) {
      let p: AirPose = { x, z, feetY: 0, vx, vy: up, vz, cell: 0 };
      flight.takeOff(p, UP, env);
      let coast: { x: number; z: number } | null = null;
      for (let f = 0; f < 150; f++) {
        const r = flight.step(p, AIR_STEP_S, env);
        p = { ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
        if (r.touchdown) { coast = r.groundVelocity; break; }
      }
      ({ x, z } = p);
      for (let f = 0; f < 45; f++) {
        const s = stepPlayerMovement(
          { x, z, floorY: 0, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null, groundVelocity: coast },
          0, 0, AIR_STEP_S, env.services,
        );
        ({ x, z } = s);
        if (s.groundVelocity !== undefined) coast = s.groundVelocity;
      }
      expect(x - O, `after the jump at ${vx}, ${vz}`).toBeLessThan(0);
    }
  });
});

describe('a creature that moves into the body in mid-air', () => {
  for (const fps of [30, 60, 144]) {
    it(`does not end the flight (${fps} fps)`, () => {
      let at = 5;
      const env = world(() => [{ shape: 'mumiyah', x: at, z: 0 }]);
      // A tenth of a second in, on the way up, it stands 0.6 m beside the body.
      const got = jump(env, { x: 0, z: 0 }, { vx: 0, vz: 3 }, fps, (f) => { if (f === Math.round(fps / 10)) at = 0.6; });
      expect(got.rise).toBeGreaterThan(FULL);
      expect(got.landed).toBe(true);
      expect(got.z).toBeGreaterThan(2.6);
    });
  }
});

describe('a fast flight beside a held creature it is not yet touching', () => {
  // About 20 m/s: one step is longer than the body sphere's radius, so it is split, and what the first part came
  // towards the creature must count against the second.
  for (const [name, vx, vz] of [['straight at it', 20, 0], ['aslant', 15, 12]] as const) {
    it(`comes to its reach and no closer (${name})`, () => {
      const env = world(() => [{ shape: 'large', x: 0, z: 0 }]);
      const reach = SHAPES.large.reach;
      const r = stepAirborneBody({
        x: O - reach - 0.1, y: 0.5, z: O, vx, vy: 0, vz, contact: null, slide: { slidingNormal: null },
        stationary: 0, blocked: 0, cell: 0, standing: ['creature:1'],
      }, AIR_STEP_S, sweepWorld(env));
      const apart = Math.hypot(r.body.x - O, r.body.z - O);
      expect(apart).toBeGreaterThan(reach - 0.001);
      // It did come towards it, and was held by the wall, not stopped by a hit.
      expect(apart).toBeLessThan(reach + 0.05);
      expect([r.impactVy, r.body.vx, r.body.vz]).toEqual([0, vx, vz]);
    });
  }
});

describe('a creature that walks into a rising or falling body', () => {
  /** One grounded second at 30 Hz from (x, z), walking at 3 m/s along `a`; the distance from the middle at the end. */
  function walked(env: AirEnvironment, from: { x: number; z: number }, a: number, round: { x: number; z: number }): number {
    let x = O + from.x, z = O + from.z;
    for (let i = 0; i < 30; i++) {
      const r = stepPlayerMovement(
        { x, z, floorY: 0, inDungeon: false, airborne: false, jumpVelocityX: 0, jumpVelocityZ: 0, slideVelocity: null },
        (3 * Math.cos(a)) / 30, (3 * Math.sin(a)) / 30, 1 / 30, env.services,
      );
      x = r.x; z = r.z;
    }
    return Math.hypot(x - O - round.x, z - O - round.z);
  }

  for (const shape of ['mumiyah', 'drudge', 'large', 'cylinder'] as const) {
    it(`neither stops it nor is landed on, and it can walk and jump out (${shape})`, () => {
      const round = axis(shape), reach = SHAPES[shape].reach;
      // The creature sets off from clear of the body on the way up (0.1 s) or on the way down (0.6 s).
      for (const [when, fps] of [[0.1, 30], [0.1, 144], [0.6, 30], [0.6, 60], [0.6, 144]]) {
        const at = `sets off at ${when} s, ${fps} fps`;
        const things: Thing[] = [{ shape, x: reach + 1, z: 0 }];
        const env = world(() => things);
        // A little off the axis it will come to, so that there is a way out that is the shortest.
        const from = { x: round.x + 0.1, z: round.z };
        const got = jump(env, from, { vx: 0, vz: 0 }, fps,
          (f) => { if (f / fps >= when) things[0].x = Math.max(0, things[0].x - 10 / fps); });
        // It goes on up and comes down. On the way up the creature can still arrive under its upper part, between two
        // steps, and clip the rise and push a little: 0.96 m of 1.15 and 0.1 m for the Mu-miyah from 0.1 s at 144 fps.
        const rising = when < 0.5;
        expect(got.rise, at).toBeGreaterThan(rising ? 0.9 : FULL);
        expect(got.landed, at).toBe(true);
        // Down on the ground where it left it, inside the creature.
        expect(Math.hypot(got.x, got.z), at).toBeLessThan(rising ? 0.15 : 0.05);
        expect(things[0].x, at).toBeLessThan(reach - 0.3);
        const here = { x: from.x + got.x, z: from.z + got.z }, middle = { x: things[0].x + round.x, z: round.z };
        const out = Math.atan2(here.z - middle.z, here.x - middle.x);
        expect(walked(env, here, out, middle), `${at}: walks out`).toBeGreaterThan(reach - 0.05);
        const flown = jump(env, here, { vx: 8 * Math.cos(out), vz: 8 * Math.sin(out) }, fps);
        expect(flown.rise, `${at}: jumps`).toBeGreaterThan(FULL);
        expect(Math.hypot(here.x + flown.x - middle.x, here.z + flown.z - middle.z), `${at}: jumps out`).toBeGreaterThan(reach);
      }
    });
  }
});

describe('coming down on a creature from above', () => {
  it('is as it was: the rule starts only where the body already is inside', () => {
    for (const shape of ['mumiyah', 'drudge', 'large', 'cylinder'] as const) {
      for (const vx of [0, 3]) {
        const drop = (moves: boolean): string => {
          const env = world(() => [{ shape, x: 0, z: 0, moves }]);
          const flight = new AirFlight();
          let p: AirPose = { x: O - (vx ? 2.6 : 0.3), z: O, feetY: 6, vx, vy: 0, vz: 0, cell: 0 };
          const path: number[] = [];
          for (let i = 0; i < 90; i++) {
            const r = flight.step(p, AIR_STEP_S, env);
            path.push(r.x - O, r.feetY);
            if (r.touchdown) break;
            p = { ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
          }
          return path.map((v) => v.toFixed(6)).join();
        };
        // `moves` false is the sweep without the rule (no take-off here).
        expect(drop(true), `${shape} ${vx}`).toBe(drop(false));
      }
    }
  });
});

describe('another player', () => {
  const ME = 0x50000001, OTHER = 0x50000002;
  /** One jump from 0.6 m inside another player, the world's obstacles being the object manager's own. */
  function past(myFlags: number, theirFlags: number): Flown {
    const { som } = makeSom({ smr: { loadSetupModel: () => ({ radius: 0.68, height: 1.835, spheres: SHAPES.mumiyah.model.spheres, cylSpheres: [] }) }, numParts: 1 });
    som.setPlayerGuid(ME);
    som.setPlayerDescFlags(myFlags);
    som.createObject({
      guid: OTHER, name: 'Other', weenieClassId: 1, itemType: ItemType.Creature, setupId: 0x02000001, motionTableId: 0,
      position: { landblock: 0xa9b40017, x: 60, y: 60, z: 0, rw: 1, rx: 0, ry: 0, rz: 0 },
      physicsState: PhysicsState.Gravity, objectDescFlags: ObjectDescriptionFlag.Player | theirFlags,
      timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1], subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1,
    } as unknown as CreateObjectData);
    const other = som.getObject(OTHER)!;
    const collider = new DungeonCollision();
    const services = {
      creatureObstacles: () => {
        const keys = addCreatureObstacles(collider, som.getBlockersNear(other.worldX, other.worldZ, 30),
          () => SHAPES.mumiyah.model);
        return () => { for (const k of keys) collider.removeKey(k); };
      },
      slide: { slidingNormal: null },
    } as unknown as MovementServices;
    const env: AirEnvironment = {
      inDungeon: false, collider, terrain: () => ({ height: other.worldY, normal: UP }), openSea: null, services,
      objects: { isCreature: () => true, canMove: (g) => canObjectMove(som.getObject(g)), blocker: () => null, physics },
    };
    const flight = new AirFlight();
    let p: AirPose = { x: other.worldX - 0.6, z: other.worldZ, feetY: other.worldY, vx: 8, vy: 4.75, vz: 0, cell: 0 };
    const x0 = p.x;
    flight.takeOff(p, UP, env);
    for (let f = 0; f < 120; f++) {
      const r = flight.step(p, AIR_STEP_S, env);
      if (r.touchdown) return { rise: 0, x: r.touchdown.x - x0, z: 0, landed: true, nearest: 0 };
      p = { ...p, x: r.x, z: r.z, feetY: r.feetY, vx: r.vx, vy: r.vy, vz: r.vz };
    }
    return { rise: 0, x: p.x - x0, z: 0, landed: false, nearest: 0 };
  }

  it('who is not PK does not stop a player who is not PK; two PKs stop each other', () => {
    expect(past(0, 0).x).toBeGreaterThan(6.5);
    const pk = ObjectDescriptionFlag.PlayerKiller;
    const stopped = past(pk, pk);
    expect(stopped.landed).toBe(true);
    expect(Math.abs(stopped.x)).toBeLessThan(0.05);
  });
});

describe('what can move', () => {
  it('a creature and a player can, and so can anything not stuck; a lifestone, a chest and a door cannot', () => {
    const stuck = ObjectDescriptionFlag.Stuck;
    expect(canObjectMove({ itemType: ItemType.Creature, objectDescFlags: stuck })).toBe(true);
    expect(canObjectMove({ itemType: ItemType.Misc, objectDescFlags: 0 })).toBe(true);
    expect(canObjectMove({ itemType: ItemType.Misc, objectDescFlags: stuck })).toBe(false);
    expect(canObjectMove(undefined)).toBe(false);
  });
});

describe('a planned flight next to a creature', () => {
  it('is the live one, frame for frame', () => {
    for (const fps of [30, 60, 144]) {
      for (const d of [0.6, 1.075, 1.6]) {
        for (const [name, v] of Object.entries(JUMPS)) {
          const env = world(() => [{ shape: 'mumiyah', x: 0, z: 0 }]);
          const planned = plannedFlight({
            env, toWorld: (x, y) => ({ x: O + x, z: O + y }), toGlobal: (x, z) => ({ x: x - O, y: z - O }),
            ground: () => 0, own: (fn) => fn(),
          });
          const live = new AirFlight();
          let s = { x: -d, y: 0, z: 0, vx: v.vx, vy: v.vz, vz: 4.75, takeOff: true };
          let p: AirPose = { x: O - d, z: O, feetY: 0, vx: v.vx, vy: 4.75, vz: v.vz, cell: 0 };
          live.takeOff(p, UP, env);
          for (let f = 0; f < 3 * fps; f++) {
            const a = planned.air(s, 1 / fps);
            const b = live.step(p, 1 / fps, env);
            expect([a.x, a.y, a.z], `${name} from ${d} at ${fps}, frame ${f}`).toEqual([b.x - O, b.z - O, b.feetY]);
            if (a.touch || b.touchdown) break;
            s = { x: a.x, y: a.y, z: a.z, vx: a.vx, vy: a.vy, vz: a.vz, takeOff: false };
            p = { ...p, x: b.x, z: b.z, feetY: b.feetY, vx: b.vx, vy: b.vy, vz: b.vz };
          }
        }
      }
    }
  });
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('walked into with the grounded step, then jumped from', () => {
  const THINGS = {
    mumiyah: { setup: 0x02000001, scale: 1.25, state: 0x408, creature: true },
    large: { setup: 0x02000e6c, state: 0x408, creature: true },
    cylinder: { setup: 0x020011aa, state: 0x408, creature: true },
    lifestone: { setup: 0x020002ee, state: 0x408 },
    chest: { setup: 0x0200007c, state: 0x418 },
    door: { setup: 0x0200024f, state: 0x10008 },
  };
  const ground = () => ({ col: new DungeonCollision(), stepDown: 1.5 }) as never;

  const uneven = [0.004, 0.021, 0.0167, 0.033, 0.0069, 0.05, 0.0111, 0.0021];
  const RATES: Array<[string, number | ((frame: number) => number)]> = [
    ['30', 1 / 30], ['60', 1 / 60], ['144', 1 / 144], ['uneven', (f) => uneven[f % uneven.length]],
  ];

  for (const name of ['mumiyah', 'large', 'cylinder'] as const) {
    it(`${name}: a run into it rises the same wherever the frame rate let the walk stop`, () => {
      const objects = [{ ...THINGS[name], x: 30, y: 30, z: 10 }];
      for (const speed of [4, 1.3]) {
        const stops: string[] = [];
        for (const [fps, dt] of RATES) {
          let at = { x: 26, y: 30, z: 10 }, best = Infinity;
          liveFramesOver(ground(), 0, at, {
            objects, ground: 10, walk: { vx: speed, vy: 0 }, seconds: 5 / speed + 0.3, dt,
            onFrame: (f) => {
              const d = Math.hypot(f.x - 30, f.y - 30);
              if (d < best - 1e-3) { best = d; at = { x: f.x, y: f.y, z: f.z }; }
            },
          });
          stops.push(best.toFixed(3));
          const l = Math.hypot(30 - at.x, 30 - at.y);
          for (const run of [0, 8, 3]) {
            const r = liveFramesOver(ground(), 0, at, {
              objects, ground: 10, jump: { vx: (run * (30 - at.x)) / l, vy: (run * (30 - at.y)) / l, up: 4.75 }, dt,
            });
            // At a walk's pace the first step from the farthest stop still goes: retail's answer, 1.05 m.
            expect(r.peak - 10, `${run} m/s at ${fps} fps, stopped ${stops.at(-1)}`).toBeGreaterThan(run === 3 ? 1.0 : FULL);
          }
        }
      }
    }, 30_000);
  }

  for (const [name, thing] of Object.entries(THINGS)) {
    it(`${name}: up, away and along go their full height`, () => {
      const objects = [{ ...thing, x: 30, y: 30, z: 10 }];
      // Fast and slow frames, head on and a little off: where the walk stops differs by a few centimetres.
      for (const [fps, speed, off] of [[60, 4, 0], [60, 1.3, 0], [60, 4, 0.4], [30, 4, 0], [144, 4, 0.2]]) {
        let at = { x: 26, y: 30 + off, z: 10 }, best = Infinity;
        liveFramesOver(ground(), 0, at, {
          objects, ground: 10, walk: { vx: speed, vy: 0 }, seconds: 5 / speed + 0.3, dt: 1 / fps,
          onFrame: (f) => {
            const d = Math.hypot(f.x - 30, f.y - 30);
            if (d < best - 1e-3) { best = d; at = { x: f.x, y: f.y, z: f.z }; }
          },
        });
        for (const [jumped, vx, vy] of [['up', 0, 0], ['away', -8, 0], ['along', 0, 8]] as const) {
          const r = liveFramesOver(ground(), 0, at, { objects, ground: 10, jump: { vx, vy, up: 4.75 }, dt: 1 / fps });
          expect(r.peak - 10, `${jumped}, ${fps} fps, ${speed} m/s, ${off} off, stopped ${best.toFixed(3)}`).toBeGreaterThan(FULL);
        }
      }
    }, 30_000);
  }
});

describe.skipIf(!existsSync(DAT_PATHS.portal))('between two boss rabbits, as the live jumps that rose 0.18 m', () => {
  it('a jump rises at every heading', () => {
    // Forward held against the west one, the east one 1.7 m away (and a little further); the trace's launch speed up.
    const at = { x: 30, y: 30, z: 10 }, up = 5.56;
    const rabbit = (east: number) => ({ setup: 0x0200047b, scale: 5, state: 0x408, creature: true, x: at.x + east, y: at.y, z: 10.005 });
    const open = { col: new DungeonCollision(), stepDown: 1.5 } as never;
    const low: string[] = [];
    for (const east of [1.66, 1.7, 1.95]) {
      for (let deg = 0; deg < 360; deg += 15) {
        for (const speed of [0, 4, 14.85]) {
          const a = (deg * Math.PI) / 180;
          const r = liveFramesOver(open, 0, at, {
            objects: [rabbit(-1.6), rabbit(east)], ground: 10, jump: { vx: speed * Math.cos(a), vy: speed * Math.sin(a), up }, dt: 1 / 60,
          });
          if (!(r.peak - at.z > (0.9 * up ** 2) / 19.6)) low.push(`${east} m, ${deg} deg, ${speed} m/s: ${(r.peak - at.z).toFixed(2)}`);
        }
      }
    }
    expect(low).toEqual([]);
  }, 30_000);
});

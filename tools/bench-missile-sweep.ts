/**
 * bench-missile-sweep - what the projectiles in flight cost per frame in ServerObjectManager.updateProjectiles in a crowded fight (Node only, no dats).
 *
 * Drives the REAL ServerObjectManager: every projectile, creature and other object is made by createObject from a CreateObject message, and each frame runs updateProjectiles
 * (advanceMissile + missileSweepFor for every projectile). The world is stubbed out: missileEnvironmentSweep (walls, terrain) and missileObjectSweep (doors, chests) return null at once,
 * so the numbers are the object loop and the creature shapes alone.
 *
 * The crowd: creatures at random places and headings on a disc of --spread metres, scale 0.8 - 1.4, with collision shapes copied from client_portal.dat Setups in the dat's own
 * proportions (of 603 Setups with 10 or more parts: 82% two spheres, 11% one sphere, 6% CylSpheres). Projectiles (0.2 m sphere, 15 - 30 m/s) cross the disc; one that stopped on a
 * creature or flew 1.5 s is launched again between frames, outside the timer, so all of them sweep every frame.
 *
 * The arms fly identical scenes, one frame of each in turn (which goes first rotates), and must end with every projectile in exactly the same place, or the bench fails:
 *   every    every projectile looks at every object and builds every creature's shapes (missileTargetsNow hands it all of them): the first loop's work, plus filling that list
 *            for every sweep, which measured up to 10% on top. For a speed-up against real code use --baseline
 *   baseline only with --baseline: the ServerObjectManager of another revision, whatever it does
 *   now      this tree
 * To race another revision, put its file next to ours and name it (do not commit it):
 *   git show <rev>:packages/renderer/src/world/ServerObjectManager.ts > packages/renderer/src/world/ServerObjectManager.baseline.ts
 *
 *   npx tsx tools/bench-missile-sweep.ts [--frames 3000] [--warmup 600] [--spread 40] [--seed 1] [--baseline packages/renderer/src/world/ServerObjectManager.baseline.ts]
 *
 * Prints, per case and arm, median and p95 ms per frame, and creature shape builds per frame (counted in a separate untimed pass).
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BinaryReader, parseCreateObjectFromReader, type CreateObjectData } from '@ac/network';
import { ItemType, PhysicsState } from '@ac/shared';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.ts';
import type { MissileBody } from '../packages/renderer/src/world/MissilePhysics.ts';
import { MissileTargets } from '../packages/renderer/src/dreamweave/perf/missileTargets.ts';

const argv = process.argv.slice(2);
const arg = (k: string, d: number): number => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? Number(argv[i + 1]) : d; };
const FRAMES = arg('frames', 3000);
const WARMUP = arg('warmup', 600);
const SPREAD = arg('spread', 40);
const SEED = arg('seed', 1);
const DT = 1 / 60;
const MAX_AGE_FRAMES = 90;

const CASES = [
  { name: '20 projectiles x 60 creatures', projectiles: 20, creatures: 60, others: 0 },
  { name: '40 projectiles x 60 creatures', projectiles: 40, creatures: 60, others: 0 },
  { name: '40 projectiles x 60 creatures + 200 other objects', projectiles: 40, creatures: 60, others: 200 },
];
type Case = (typeof CASES)[number];

/** mulberry32: a seeded generator, so every arm and every run sees the same scene. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* The fixture Setups: collision shapes as the named Setup in client_portal.dat has them. */
const BOLT = 0x02000123, CHEST = 0x02000200;
const at = (x: number, y: number, z: number) => ({ x, y, z });
const setupOf = (over: Record<string, unknown>) => ({
  parts: [0x01000001], placementFrames: new Map(), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(), lights: new Map(),
  spheres: [], cylSpheres: [], radius: 0.5, height: 1.8, stepDownHeight: 0, ...over,
});
const SETUPS = new Map<number, unknown>([
  [BOLT, setupOf({ spheres: [{ origin: at(0, 0, 0), radius: 0.2 }] })],
  [CHEST, setupOf({})],
  [0x02000001, setupOf({ spheres: [{ origin: at(0, 0, 0.475), radius: 0.48 }, { origin: at(0, 0, 1.35), radius: 0.48 }] })],
  [0x02000003, setupOf({ spheres: [{ origin: at(0, 0, 0.655), radius: 0.655 }, { origin: at(0, 0, 1.825), radius: 0.655 }] })],
  [0x02000006, setupOf({ spheres: [{ origin: at(0, -0.0075, 1.13), radius: 1.136 }] })],
  [0x020007c3, setupOf({ cylSpheres: [{ origin: at(0, 0, 0), radius: 1.1, height: 3.46 }] })],
]);
const creatureSetup = (r: number): number => (r < 0.42 ? 0x02000001 : r < 0.83 ? 0x02000003 : r < 0.94 ? 0x02000006 : 0x020007c3);

/** A CreateObject message with no fields set, parsed by the real parser so the data object has the real shape. */
function blankCreate(): CreateObjectData {
  const u32 = (n: number): number[] => [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
  return parseCreateObjectFromReader(new BinaryReader(new Uint8Array([
    ...u32(0x80000001), 0x11, 0, 0, 0, ...u32(0), ...u32(0), ...Array(18).fill(0), 0, 0,
    ...u32(0), 0, 0, 0, 0, 0x64, 0x06, 0x10, 0, ...u32(0), ...u32(0),
  ])));
}

/** ACE's Flame Bolt: Missile | ReportCollisions | AlignPath | PathClipped | LightingOn | ScriptedCollision | Inelastic. */
const BOLT_STATE = 0x28b48;

interface Shot { body: MissileBody; age: number }
interface Scene { som: ServerObjectManager; shots: Shot[]; launch: (s: Shot) => void; step: () => void }

const baselineAt = argv.indexOf('--baseline');
const Baseline = baselineAt >= 0 ? (await import(pathToFileURL(resolve(argv[baselineAt + 1])).href) as { ServerObjectManager: typeof ServerObjectManager }).ServerObjectManager : null;
type Arm = 'every' | 'baseline' | 'now';
const ARMS: Arm[] = Baseline ? ['every', 'baseline', 'now'] : ['every', 'now'];

function buildScene(c: Case, arm: Arm): Scene {
  const rand = rng(SEED);
  const Manager = arm === 'baseline' ? Baseline! : ServerObjectManager;
  const som = new Manager({ loadSetupModel: (id: number) => SETUPS.get(id) ?? null } as never, {} as never);
  if (arm === 'every') {
    const all = new MissileTargets<unknown>();
    (som as unknown as { missileTargetsNow(): MissileTargets<unknown> }).missileTargetsNow = () => {
      all.clear();
      for (const o of (som as unknown as { objects: Map<number, unknown> }).objects.values()) all.add(o, 0, 0, Infinity);
      return all;
    };
  }
  som.missileEnvironmentSweep = () => null;
  som.missileObjectSweep = () => null;
  const place = () => {
    const a = rand() * 2 * Math.PI, r = Math.sqrt(rand()) * SPREAD;
    return { x: 96 + Math.cos(a) * r, y: 96 + Math.sin(a) * r };
  };
  const create = (guid: number, over: Partial<CreateObjectData>): void => {
    const p = place(), h = rand() * Math.PI;
    som.createObject({
      ...blankCreate(), guid, name: 'fixture',
      position: { landblock: 0xa9b40021, x: p.x, y: p.y, z: 30, rw: Math.cos(h), rx: 0, ry: 0, rz: Math.sin(h) },
      ...over,
    } as CreateObjectData);
  };
  for (let i = 0; i < c.creatures; i++) create(0x80002000 + i, { itemType: ItemType.Creature, setupId: creatureSetup(rand()), objScale: 0.8 + rand() * 0.6 } as Partial<CreateObjectData>);
  for (let i = 0; i < c.others; i++) create(0x70001000 + i, { itemType: ItemType.Container, setupId: CHEST } as Partial<CreateObjectData>);
  for (let i = 0; i < c.projectiles; i++) create(0x80004000 + i, { setupId: BOLT, physicsState: BOLT_STATE } as Partial<CreateObjectData>);

  const blockX = 0xa9 * 192, blockY = 0xb4 * 192;
  const launch = (s: Shot): void => {
    const from = place(), to = place();
    const l = Math.hypot(to.x - from.x, to.y - from.y) || 1, speed = 15 + rand() * 15;
    s.body.pos = { x: blockX + from.x, y: blockY + from.y, z: 31.2 };
    s.body.vel = { x: ((to.x - from.x) / l) * speed, y: ((to.y - from.y) / l) * speed, z: 0 };
    s.body.state = BOLT_STATE;
    s.age = 0;
  };
  const shots: Shot[] = [];
  for (let i = 0; i < c.projectiles; i++) {
    const body = som.getMissileBody(0x80004000 + i) as MissileBody | undefined;
    if (!body || !(body.radius > 0)) throw new Error('a fixture projectile is not tracked by the manager');
    const s = { body, age: 0 };
    launch(s);
    s.age = Math.floor(rand() * MAX_AGE_FRAMES); // staggered, so they do not all relaunch on one frame
    shots.push(s);
  }
  const step = (som as unknown as { updateProjectiles(dt: number): void }).updateProjectiles.bind(som, DT);
  return { som, shots, launch, step };
}

/** Between frames: a projectile that stopped on something, or flew its time, is launched again. */
function relaunch(s: Scene): number {
  let stopped = 0;
  for (const shot of s.shots) {
    const v = shot.body.vel;
    const hit = v.x === 0 && v.y === 0 && v.z === 0;
    if (hit) stopped++;
    if (hit || ++shot.age > MAX_AGE_FRAMES) s.launch(shot);
  }
  return stopped;
}

const quantile = (a: number[], q: number): number => { const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * q))]; };

/** Creature shape builds and hits per frame, in a pass of its own (the counter is not in the timed runs). */
function countBuilds(c: Case, arm: Arm, frames: number): { builds: number; hits: number } {
  const scene = buildScene(c, arm);
  const som = scene.som as unknown as { creatureMissileShapes(...a: unknown[]): unknown };
  const real = som.creatureMissileShapes.bind(scene.som);
  let builds = 0, hits = 0;
  som.creatureMissileShapes = (...a) => { builds++; return real(...a); };
  for (let f = 0; f < frames; f++) { hits += relaunch(scene); scene.step(); }
  return { builds: builds / frames, hits: hits / frames };
}

console.log(`node ${process.version}; ${FRAMES} frames per case after ${WARMUP} warm-up, dt=1/60, disc radius ${SPREAD} m, seed ${SEED}; walls and object sweeps stubbed`);
for (const c of CASES) {
  const scenes = Object.fromEntries(ARMS.map((arm) => [arm, buildScene(c, arm)])) as Record<Arm, Scene>;
  const ms: Record<Arm, number[]> = { every: [], baseline: [], now: [] };
  for (let f = 0; f < WARMUP + FRAMES; f++) {
    for (let k = 0; k < ARMS.length; k++) {
      const arm = ARMS[(f + k) % ARMS.length];
      const scene = scenes[arm];
      relaunch(scene);
      const t0 = process.hrtime.bigint();
      scene.step();
      const t = Number(process.hrtime.bigint() - t0) / 1e6;
      if (f >= WARMUP) ms[arm].push(t);
    }
  }
  const where = (arm: Arm): string => JSON.stringify(scenes[arm].shots.map((s) => [s.body.pos, s.body.vel, s.body.state]));
  for (const arm of ARMS) if (where(arm) !== where('every')) throw new Error(`${c.name}: the ${arm} arm ended with projectiles in different places`);
  console.log(c.name);
  for (const arm of ARMS) {
    const n = countBuilds(c, arm, 600);
    console.log(`  ${arm.padEnd(8)} median ${quantile(ms[arm], 0.5).toFixed(3)} ms, p95 ${quantile(ms[arm], 0.95).toFixed(3)} ms per frame; ${n.builds.toFixed(1)} shape builds, ${n.hits.toFixed(2)} hits per frame`);
  }
}

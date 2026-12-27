/**
 * bench-creature-collision - what remote creatures colliding with each other costs per frame, and how it grows with crowd size and density (Node only).
 *
 * Drives the REAL ServerObjectManager: every mover is made by createObject, and each timed frame is one updateAnimations(1/60):
 * RemotePhysicsObject.update -> transitionFor -> remoteTransition, with each move's neighbours registered in a real DungeonCollision
 * (CreatureCollision.addCreatureObstacles) and taken out again. The world is flat dry ground with no statics. Each mover's root motion comes
 * from a stand-in AnimatedEntity (no motion table, no part poses).
 *
 * Scenes, N = 25, 50, 100, 200, 400:
 *   spread-N   a square grid 3 m apart; each creature chases a point circling its own home (R 1.2 m), so the density stays put and all walk
 *   packed-N   a grid 2 m apart, everyone walking at one point in the middle, so they press against each other
 *   players-N  as packed-N, with every second mover a player (human Setup): players pass each other but not creatures
 *
 * Shapes are those of client_portal.dat Setups when the file is found ($ACJS_DAT_DIR, /mnt/c/Turbine/Asheron's Call, ~/ace-dats), else the
 * synthetic copies of their numbers in SYNTHETIC. No Setup with 10 or more parts has both CylSpheres and Spheres, so the CylSphere creatures are
 * obstacles that are never transitioned themselves (they walk through everything), as in the client.
 *
 * performance.now is a virtual clock during a world's life (timing uses process.hrtime), and all randomness is a seeded mulberry32, so the
 * position hash of a scene is the same on every run with the same seed, shapes and code.
 * Columns: shaped = movers with physics spheres; tr/frm = transitions per frame; blocked = share of them stopped or turned; nn = mean distance to the
 * nearest neighbour at the end; B/tr = bytes allocated by the whole frame per transition; cand = objects the registration's neighbour query
 * returned; nbrs = neighbours it registered (our own character not counted).
 *
 * Two passes per scene, from the same seed. "frame" times are from the first pass, which has no instrumentation. The split is from the second,
 * which wraps instance members of the manager (and must end with the same hash, or the bench fails).
 *   query     objectsNear inside the obstacle registration
 *   filter    the rest of the loop that picks the blockers, up to the first addCreatureObstacles model read
 *   register  addCreatureObstacles (+ our own character's spheres)
 *   step      transitionFor minus the other parts: the movement step and the ground query
 *   floor     floorBlockersFor: the ground query's own second neighbour query and filter
 *   remove    the removal of the registered shapes
 *   other     ms per frame outside transitionFor
 *
 *   npx tsx tools/bench-creature-collision.ts [--only <scene|layout>[,..]] [--arm old|new] [--json <file>] [--seed 1] [--baseline <file>] [--no-split]
 *
 * Two arms by default, the switch off (old: register and remove each neighbour's shapes) and on (new: lend standing shapes). Each steps its own
 * copy of each scene, one frame of each in turn (which goes first rotates), and the hashes are compared; the bench exits 1 when they differ. In the
 * new arm "filter" and "register" are one gather loop, cut at its first model read: compare their sum. --arm old|new runs one.
 *
 * A third arm: --baseline names another ServerObjectManager module (put it next to ours so its imports resolve, and do not commit it):
 *   git show <rev>:packages/renderer/src/world/ServerObjectManager.ts > packages/renderer/src/world/ServerObjectManager.baseline.ts
 * It shares every other module with this tree, the collider included.
 */
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import type { CreateObjectData } from '@ac/network';
import { ItemType, ObjectDescriptionFlag, PhysicsState, TerrainCollision } from '@ac/shared';
import { DatReader } from '@ac/dat-parser/DatReader.js';
import { GfxObj } from '@ac/dat-parser/file-types/GfxObj.js';
import { SetupModel } from '@ac/dat-parser/file-types/SetupModel.js';
import { DatDatabase } from '../packages/dat-parser/src/DatDatabase.js';
import { FileDatBytes } from '../packages/dat-parser/src/node/FileDatBytes.js';
import { WaterMap } from '../packages/shared/src/physics/WaterMap.js';
import { DungeonCollision } from '../packages/renderer/src/world/DungeonCollision.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../packages/renderer/src/world/ObjectCollision.js';
import { installCrowdShapes } from '../packages/renderer/src/dreamweave/world/standingCollision.js';
import { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';

const argv = process.argv.slice(2);
const str = (k: string): string | null => { const i = argv.indexOf(`--${k}`); return i >= 0 && argv[i + 1] ? argv[i + 1] : null; };
const SEED = Number(str('seed') ?? 1);
const ONLY = str('only')?.split(',') ?? null;
const JSON_OUT = str('json');
const BASELINE = str('baseline');
const SPLIT = !argv.includes('--no-split');

const DT = 1 / 60;
const BX = 0xa9, BY = 0xb4;
const OX = BX * 192, OY = BY * 192;
const GROUND = 10;
/** The middle of the scene, landblock-local. */
const MID = 90;

// ── Shapes ───────────────────────────────────────────────────────────────

const HUMAN = 0x02000001;
/** Creature Setups and their share of the creatures. */
const MIX: { setupId: number; share: number }[] = [
  { setupId: 0x020007dd, share: 0.50 }, // Drudge: two spheres r 0.436
  { setupId: 0x02000003, share: 0.20 }, // two spheres r 0.655
  { setupId: HUMAN, share: 0.15 }, // two spheres r 0.48
  { setupId: 0x02000006, share: 0.05 }, // one sphere r 1.136
  { setupId: 0x020007c3, share: 0.10 }, // one CylSphere r 1.1, no spheres
];

const at = (z: number, y = 0) => ({ x: 0, y, z });
const synth = (radius: number, height: number, stepUp: number, spheres: [number, number, number?][], cyl: [number, number][] = []) => ({
  parts: [0x01000001], placementFrames: new Map(), defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(), lights: new Map(),
  radius, height, stepUpHeight: stepUp, stepDownHeight: 1.4,
  spheres: spheres.map(([z, r, y]) => ({ origin: at(z, y), radius: r })),
  cylSpheres: cyl.map(([r, h]) => ({ origin: at(0), radius: r, height: h })),
  sortingSphere: { origin: at(height / 2), radius: Math.max(radius, height / 2) },
});
const SYNTHETIC = new Map<number, unknown>([
  [0x020007dd, synth(0.617, 1.53, 0.62, [[0.4325, 0.436], [1.09, 0.436]])],
  [0x02000003, synth(0.926, 2.48, 1.0, [[0.655, 0.655], [1.825, 0.655]])],
  [HUMAN, synth(0.679, 1.84, 0.6, [[0.475, 0.48], [1.35, 0.48]])],
  [0x02000006, synth(1.2, 2.3, 0.6, [[1.13, 1.136, -0.0075]])],
  [0x020007c3, synth(1.556, 3.46, 1.39, [], [[1.1, 3.46]])],
]);

interface Shapes { source: string; setup(id: number): unknown; physics(id: number): ObjectPhysicsModel | null }

function loadShapes(): Shapes {
  const dirs = [process.env.ACJS_DAT_DIR, "/mnt/c/Turbine/Asheron's Call", join(homedir(), 'ace-dats')];
  const dir = dirs.find((d): d is string => !!d && existsSync(join(d, 'client_portal.dat')));
  const setups = new Map<number, unknown>(SYNTHETIC);
  const gfx = new Map<number, GfxObj | null>();
  let db: DatDatabase | null = null;
  if (dir) {
    db = new DatDatabase(new FileDatBytes(join(dir, 'client_portal.dat')));
    for (const id of SYNTHETIC.keys()) {
      const data = db.getFileData(id);
      if (!data) throw new Error(`Setup 0x${id.toString(16)} is not in client_portal.dat`);
      setups.set(id, new SetupModel(new DatReader(data)));
    }
  }
  const src = {
    loadSetupModel: (id: number) => (setups.get(id) ?? null) as SetupModel | null,
    loadGfxObj: (id: number): GfxObj | null => {
      let g = gfx.get(id);
      if (g === undefined) { const d = db?.getFileData(id); g = d ? new GfxObj(new DatReader(d)) : null; gfx.set(id, g); }
      return g;
    },
  };
  const models = new Map<number, ObjectPhysicsModel | null>();
  return {
    source: dir ? 'real Setups from client_portal.dat' : 'synthetic Setups (no client_portal.dat found)',
    setup: (id) => setups.get(id) ?? null,
    physics: (id) => {
      let m = models.get(id);
      if (m === undefined) { m = resolveObjectPhysics(id, src); models.set(id, m); }
      return m;
    },
  };
}

// ── Scenes ───────────────────────────────────────────────────────────────

type Layout = 'spread' | 'packed' | 'players';
interface SceneDef { name: string; layout: Layout; n: number; warmup: number; frames: number }

const SCENES: SceneDef[] = (['spread', 'packed', 'players'] as Layout[]).flatMap((layout) => [25, 50, 100, 200, 400].map((n) => ({
  name: `${layout}-${n}`, layout, n,
  // Packed crowds need the walk in before they press: the far corner of 400 has about 17 m to go at 1.5 - 4 m/s.
  warmup: layout === 'spread' ? 90 : n >= 400 ? 240 : 300,
  frames: n >= 400 ? 200 : 240,
})));

interface Arm { name: string; Manager: typeof ServerObjectManager; configure?: (som: ServerObjectManager) => void }
/** `?crowdshapes=0` and `=1`, through the switch's own installer. `--arm old|new` runs one of them. */
const ALL_ARMS: Arm[] = [
  { name: 'old', Manager: ServerObjectManager, configure: (som) => installCrowdShapes(som, false) },
  { name: 'new', Manager: ServerObjectManager, configure: (som) => installCrowdShapes(som, true) },
];
const ARM = str('arm');
const ARMS: Arm[] = ALL_ARMS.filter((a) => !ARM || a.name === ARM);
if (ARMS.length === 0) { console.error(`--arm is one of ${ALL_ARMS.map((a) => a.name).join(', ')}`); process.exit(2); }

/** mulberry32: a seeded generator, so every arm, pass and run sees the same scene. */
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

let clockMs = 1000;
const realNow = performance.now.bind(performance);

interface World { som: ServerObjectManager; guids: number[]; frame: number; step(): void }

function buildWorld(def: SceneDef, arm: Arm, shapes: Shapes): World {
  clockMs = 1000;
  const rand = rng(SEED * 1000003 + def.n * 31 + (def.layout === 'spread' ? 1 : def.layout === 'packed' ? 2 : 3));
  const terrain = new TerrainCollision();
  terrain.setLandblock(BX, BY, { heights: new Array(81).fill(GROUND), blockX: BX, blockY: BY });
  const water = new WaterMap();
  water.setLandblock(BX, BY, new Array(256).fill(1));
  const som = new arm.Manager({ loadSetupModel: (id: number) => shapes.setup(id) } as never, {} as never);
  som.setPlayerGuid(0x50000001);
  som.setTerrainCollision(terrain as never);
  // Our own character stands 40 m east of the middle: outside the crowd, every creature inside the 96 m transition range.
  som.localPlayerPosition = () => ({ x: OX + MID + 40, z: OY + MID, y: GROUND, radius: 0.68, height: 1.8, bodySpheres: { radius: 0.48, heights: [0.475, 1.35] } });
  som.objectPhysics = (id) => shapes.physics(id);
  som.remoteTransitionWorld = { outdoor: new DungeonCollision(), dungeon: null, terrain, water, waterDepthAt: () => 0 };
  arm.configure?.(som);

  const spacing = def.layout === 'spread' ? 3 : 2;
  const side = Math.ceil(Math.sqrt(def.n));
  const guids: number[] = [];
  let frame = 0;
  for (let i = 0; i < def.n; i++) {
    const guid = 0x80001000 + i;
    const isPlayer = def.layout === 'players' && i % 2 === 1;
    let roll = rand();
    const pick = MIX.find((m) => (roll -= m.share) < 0) ?? MIX[0];
    const home = {
      x: MID + ((i % side) - (side - 1) / 2) * spacing + (rand() - 0.5) * 0.3,
      y: MID + (Math.floor(i / side) - (side - 1) / 2) * spacing + (rand() - 0.5) * 0.3,
    };
    const speed = 1.5 + rand() * 2.5;
    const phase = rand() * 2 * Math.PI;
    const turn = rand() < 0.5 ? -2 : 2; // rad/s round its home
    const cell = Math.floor(home.x / 24) * 8 + Math.floor(home.y / 24) + 1;
    som.createObject({
      guid, name: 'bench', weenieClassId: 193, itemType: ItemType.Creature, setupId: isPlayer ? HUMAN : pick.setupId, motionTableId: 0,
      objectDescriptionFlags: isPlayer ? ObjectDescriptionFlag.Player : 0,
      position: { landblock: ((BX << 24) | (BY << 16) | cell) >>> 0, x: home.x, y: home.y, z: GROUND, rw: 1, rx: 0, ry: 0, rz: 0 },
      physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 1, useRadius: 0.6,
    } as unknown as CreateObjectData);
    const obj = som.getObject(guid)!;
    // The body keeps the identity orientation, so the object-local root motion is the world step.
    som.registerAnimatedEntity(guid, {
      motionManager: { activeMotionTable: null, currentStyleId: 0, getPartTransforms: () => null },
      update: (dt: number, motion?: { frame: { origin: { x: number; y: number; z: number } } }) => {
        const pos = obj.physics?.pos;
        if (!motion || !pos) return;
        let tx = OX + MID, ty = OY + MID;
        if (def.layout === 'spread') {
          const a = phase + turn * frame * DT;
          tx = OX + home.x + Math.cos(a) * 1.2;
          ty = OY + home.y + Math.sin(a) * 1.2;
        }
        const dx = tx - pos.x, dy = ty - pos.y;
        const d = Math.hypot(dx, dy);
        // Spread stops on the moving target; a packed mover always takes a full step, so the middle keeps pushing.
        const len = def.layout === 'spread' ? Math.min(d, speed * dt) : speed * dt;
        if (d > 1e-6) motion.frame.origin = { x: (dx / d) * len, y: (dy / d) * len, z: 0 };
      },
    } as never);
    guids.push(guid);
  }
  const world: World = {
    som, guids, frame: 0,
    step() {
      frame = this.frame++;
      clockMs = 1000 + this.frame * DT * 1000;
      som.updateAnimations(DT);
    },
  };
  return world;
}

function positionHash(w: World): string {
  const buf = new Float64Array(w.guids.length * 4);
  w.guids.forEach((g, i) => {
    const b = w.som.getObject(g)!.physics!;
    buf.set([b.pos.x, b.pos.y, b.pos.z, b.cell], i * 4);
  });
  return createHash('sha256').update(new Uint8Array(buf.buffer)).digest('hex').slice(0, 16);
}

/** Mean distance (m) from each mover to its nearest neighbour's centre: the density the crowd ended at. */
function meanNearest(w: World): number {
  const p = w.guids.map((g) => w.som.getObject(g)!.physics!.pos);
  let sum = 0;
  for (let i = 0; i < p.length; i++) {
    let best = Infinity;
    for (let j = 0; j < p.length; j++) if (j !== i) best = Math.min(best, Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y));
    sum += best;
  }
  return sum / p.length;
}

// ── Passes ───────────────────────────────────────────────────────────────

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;

const quantile = (xs: number[], q: number): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor(q * s.length))];
};

/** Bytes allocated by `fn`: the heap's growth plus what every GC inside it freed. */
function allocatedBy(fn: () => void): number {
  const profiler = new v8.GCProfiler();
  gc();
  profiler.start();
  const before = v8.getHeapStatistics().used_heap_size;
  fn();
  const after = v8.getHeapStatistics().used_heap_size;
  const report = profiler.stop() as unknown as { statistics: { beforeGC: { heapStatistics: { usedHeapSize: number } }; afterGC: { heapStatistics: { usedHeapSize: number } } }[] };
  let freed = 0;
  for (const s of report.statistics) freed += s.beforeGC.heapStatistics.usedHeapSize - s.afterGC.heapStatistics.usedHeapSize;
  return after - before + freed;
}

interface Headline { shaped: number; median: number; p95: number; transitions: number; blocked: number; bytesPerTransition: number; hash: string; nearest: number }

function headline(def: SceneDef, shapes: Shapes): Headline[] {
  const worlds = ARMS.map((a) => buildWorld(def, a, shapes));
  const times = ARMS.map(() => [] as number[]);
  const order = (f: number) => worlds.map((_, i) => (i + f) % worlds.length);
  for (let f = 0; f < def.warmup; f++) for (const i of order(f)) worlds[i].step();
  const start = worlds.map((w) => ({ ...w.som.transitionStats }));
  gc();
  for (let f = 0; f < def.frames; f++) {
    for (const i of order(f)) {
      const t0 = process.hrtime.bigint();
      worlds[i].step();
      times[i].push(Number(process.hrtime.bigint() - t0) / 1e6);
    }
  }
  return worlds.map((w, i) => {
    const runs = w.som.transitionStats.runs - start[i].runs;
    const blocked = w.som.transitionStats.blocked - start[i].blocked;
    const hash = positionHash(w);
    const nearest = meanNearest(w);
    const r0 = w.som.transitionStats.runs;
    const bytes = allocatedBy(() => { for (let f = 0; f < 20; f++) w.step(); });
    // Movers with physics spheres: only these are ever transitioned.
    const shaped = w.guids.filter((g) => w.som.getObject(g)!.transitionShape).length;
    return {
      shaped, median: quantile(times[i], 0.5), p95: quantile(times[i], 0.95), transitions: runs / def.frames,
      blocked: runs ? blocked / runs : 0, bytesPerTransition: bytes / Math.max(1, w.som.transitionStats.runs - r0), hash, nearest,
    };
  });
}

interface Split {
  candidates: number; registered: number;
  query: number; filter: number; register: number; step: number; floor: number; remove: number; other: number;
  hash: string;
}

type Fn = (...a: never[]) => unknown;
/** The private members the instrumented pass wraps. A redesign that drops one reads 0 in that column. */
interface Wrapped {
  objects: Map<number, unknown>;
  transitionFor?: Fn;
  moverObstacles?: (...a: unknown[]) => ((...a: unknown[]) => () => void) | null;
  objectsNear?: (...a: unknown[]) => Iterable<unknown>;
  floorBlockersFor?: (...a: unknown[]) => unknown;
}

function split(def: SceneDef, arm: Arm, shapes: Shapes): Split {
  const w = buildWorld(def, arm, shapes);
  for (let f = 0; f < def.warmup; f++) w.step();
  const hr = process.hrtime.bigint;
  const ns = { transition: 0n, obstacles: 0n, query: 0n, register: 0n, floor: 0n, remove: 0n, frame: 0n };
  let candidates = 0, registered = 0;
  let inObstacles = false;
  let firstModel = 0n;
  const som = w.som as unknown as Wrapped;

  const transitionFor = som.transitionFor?.bind(w.som) as Fn | undefined;
  if (transitionFor) {
    som.transitionFor = ((...a: never[]) => { const t = hr(); const r = transitionFor(...a); ns.transition += hr() - t; return r; }) as Fn;
  }
  const physics = w.som.objectPhysics!;
  w.som.objectPhysics = (id) => {
    if (inObstacles) { registered++; if (firstModel === 0n) firstModel = hr(); }
    return physics(id);
  };
  const near = som.objectsNear?.bind(w.som);
  if (near) {
    som.objectsNear = (...a) => {
      if (!inObstacles) return near(...a);
      const t = hr();
      const r = near(...a);
      ns.query += hr() - t;
      candidates += Array.isArray(r) ? r.length : som.objects.size;
      return r;
    };
  }
  const moverObstacles = som.moverObstacles?.bind(w.som);
  if (moverObstacles) {
    som.moverObstacles = (...a) => {
      const register = moverObstacles(...a);
      if (!register) return register;
      return (...b) => {
        inObstacles = true;
        firstModel = 0n;
        const t = hr();
        const release = register(...b);
        const end = hr();
        inObstacles = false;
        ns.obstacles += end - t;
        if (firstModel !== 0n) ns.register += end - firstModel;
        return () => { const s = hr(); release(); ns.remove += hr() - s; };
      };
    };
  }
  const floor = som.floorBlockersFor?.bind(w.som);
  if (floor) som.floorBlockersFor = (...a) => { const t = hr(); const r = floor(...a); ns.floor += hr() - t; return r; };

  const r0 = w.som.transitionStats.runs;
  for (let f = 0; f < def.frames; f++) { const t = hr(); w.step(); ns.frame += hr() - t; }
  const runs = Math.max(1, w.som.transitionStats.runs - r0);
  const us = (v: bigint) => Number(v) / 1e3 / runs;
  return {
    candidates: candidates / runs, registered: registered / runs,
    query: us(ns.query), filter: us(ns.obstacles - ns.query - ns.register), register: us(ns.register),
    step: us(ns.transition - ns.obstacles - ns.floor - ns.remove), floor: us(ns.floor), remove: us(ns.remove),
    other: Number(ns.frame - ns.transition) / 1e6 / def.frames,
    hash: positionHash(w),
  };
}

// ── Run ──────────────────────────────────────────────────────────────────

if (BASELINE) {
  const mod = await import(pathToFileURL(resolve(BASELINE)).href) as { ServerObjectManager: typeof ServerObjectManager };
  ARMS.push({ name: 'baseline', Manager: mod.ServerObjectManager });
}
const scenes = SCENES.filter((s) => !ONLY || ONLY.some((o) => s.name === o || s.layout === o));
if (scenes.length === 0) {
  console.error(`no scene matches --only ${ONLY}; scenes: ${SCENES.map((s) => s.name).join(' ')}`);
  process.exit(2);
}

const started = realNow();
performance.now = () => clockMs;
const shapes = loadShapes();
console.log(`bench-creature-collision: ${shapes.source}; seed ${SEED}; node ${process.version}; arms ${ARMS.map((a) => a.name).join(', ')}`);
// JIT warm-up, discarded: without it the first scenes run half-compiled code.
for (const arm of ARMS) { const w = buildWorld({ name: 'jit', layout: 'players', n: 60, warmup: 0, frames: 0 }, arm, shapes); for (let f = 0; f < 400; f++) w.step(); }

interface Row extends Headline { scene: string; arm: string; n: number; warmup: number; frames: number; split: Split | null }
const rows: Row[] = [];
let failed = false;
const f1 = (v: number, d = 1) => v.toFixed(d);
const cols = (xs: (string | number)[], w: number[]) => xs.map((x, i) => (i === 0 ? String(x).padEnd(w[i]) : String(x).padStart(w[i]))).join(' ');
const HEAD_W = [12, 8, 7, 8, 8, 6, 7, 7, 6, 7, 16];
const SPLIT_W = [12, 8, 6, 6, 7, 7, 8, 7, 7, 7, 8];

console.log('\nframe times (uninstrumented pass)');
console.log(cols(['scene', 'arm', 'frames', 'med ms', 'p95 ms', 'shaped', 'tr/frm', 'blocked', 'nn m', 'B/tr', 'position hash'], HEAD_W));
for (const def of scenes) {
  const heads = headline(def, shapes);
  heads.forEach((h, i) => {
    rows.push({ scene: def.name, arm: ARMS[i].name, n: def.n, warmup: def.warmup, frames: def.frames, ...h, split: null });
    console.log(cols([def.name, ARMS[i].name, def.frames, f1(h.median, 2), f1(h.p95, 2), h.shaped, f1(h.transitions), `${f1(h.blocked * 100, 0)}%`, f1(h.nearest, 2), f1(h.bytesPerTransition, 0), h.hash], HEAD_W));
  });
  if (heads.some((h) => h.hash !== heads[0].hash)) { console.log(`  ARMS DIFFER on ${def.name}`); failed = true; }
}

if (SPLIT) {
  console.log('\nsplit (instrumented pass, us per transition; "other" is ms per frame)');
  console.log(cols(['scene', 'arm', 'cand', 'nbrs', 'query', 'filter', 'register', 'step', 'floor', 'remove', 'other ms'], SPLIT_W));
  for (const def of scenes) {
    for (const arm of ARMS) {
      const s = split(def, arm, shapes);
      const row = rows.find((r) => r.scene === def.name && r.arm === arm.name)!;
      row.split = s;
      console.log(cols([def.name, arm.name, f1(s.candidates), f1(s.registered), f1(s.query), f1(s.filter), f1(s.register), f1(s.step), f1(s.floor), f1(s.remove), f1(s.other, 2)], SPLIT_W));
      if (s.hash !== row.hash) { console.log(`  HASH MISMATCH on ${def.name}: the second pass of the same seed ended at ${s.hash}, the first at ${row.hash}`); failed = true; }
    }
  }
  if (!failed) console.log('\nsame seed, second pass: every scene ended on the same hash');
}

performance.now = realNow;
const all = createHash('sha256').update(rows.map((r) => `${r.scene}:${r.arm}:${r.hash}`).join('\n')).digest('hex').slice(0, 16);
console.log(`hash of all scene hashes: ${all}`);
console.log(`took ${((realNow() - started) / 1000).toFixed(0)} s`);
if (JSON_OUT) writeFileSync(JSON_OUT, `${JSON.stringify({ shapes: shapes.source, seed: SEED, node: process.version, rows }, null, 2)}\n`);
if (failed) process.exit(1);

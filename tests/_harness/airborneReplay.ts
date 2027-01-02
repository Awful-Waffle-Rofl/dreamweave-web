/**
 * Replays a recorded retail jump through stepAirborneBody over a landblock's real collision. Positions in and out are
 * the recording's: AC landblock-local (z up), retail rest height. Needs the game files; call inside beforeAll or a test.
 */
import { CellLandblock, RegionDesc } from '@ac/dat-parser';
import { TerrainCollision } from '@ac/shared';
import { DatReader } from '../../packages/dat-parser/src/DatReader.js';
import { GfxObj } from '../../packages/dat-parser/src/file-types/GfxObj.js';
import { SetupModel } from '../../packages/dat-parser/src/file-types/SetupModel.js';
import { stepAirborneBody, type AirBody, type AirStep, type AirWorld } from '../../packages/renderer/src/world/AirborneBody.js';
import { createBodySources, type BodyBsp } from '../../packages/renderer/src/world/DungeonCollision.js';
import type { CollisionBSPNode, PhysicsPolygon } from '../../packages/shared/src/physics/CollisionBSP.js';
import { addCreatureObstacles } from '../../packages/renderer/src/world/CreatureCollision.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../../packages/renderer/src/world/ObjectCollision.js';
import { DAT_PATHS, openDat } from './dat.js';
import { dungeonNav, type DungeonNav } from './dungeonNav.js';

/** Landblocks whose jumps run as the live client's outdoor movement does: terrain and buildings. */
const SURFACE = new Set([0xa9b40000, 0xc6a90000]);

export interface JumpObject { setup: number; state: number; x: number; y: number; z: number }
export interface JumpStart {
  name: string; cell: string;
  x: number; y: number; z: number; vx: number; vy: number; vz: number;
  seconds: number; objects?: JumpObject[];
}
export interface JumpSample { t: number; x: number; y: number; z: number }

export interface ReplayWorld {
  air: AirWorld; bx: number; by: number; restFloat: number;
  /** The walking side of the same collider. */
  nav: DungeonNav;
}

export interface JumpFlight {
  landed: boolean;
  /** One entry per step, the start first. */
  path: JumpSample[];
  /** Steps that ended on a hit, as indexes into `path`. */
  hits: number[];
  last: AirStep;
}

let physics: ((setup: number) => ObjectPhysicsModel | null) | null = null;
export function objectPhysics(): (setup: number) => ObjectPhysicsModel | null {
  if (physics) return physics;
  const portal = openDat(DAT_PATHS.portal);
  const load = <T>(id: number, Type: new (r: DatReader) => T): T | null => {
    const d = portal.getFileData(id);
    return d ? new Type(new DatReader(d)) : null;
  };
  const models = new Map<number, ObjectPhysicsModel | null>();
  const source = { loadSetupModel: (id: number) => load(id, SetupModel), loadGfxObj: (id: number) => load(id, GfxObj) };
  physics = (id) => {
    if (!models.has(id)) models.set(id, resolveObjectPhysics(id, source as never));
    return models.get(id)!;
  };
  return physics;
}

const worlds = new Map<number, Promise<ReplayWorld>>();

async function build(lb: number): Promise<ReplayWorld> {
  const surface = SURFACE.has(lb);
  const nav = await dungeonNav(lb, { statics: true, surface });
  const { col } = nav;
  const bx = (lb >>> 24) & 0xff, by = (lb >>> 16) & 0xff;
  let terrain: AirWorld['terrain'] = null;
  if (surface) {
    const region = new RegionDesc(new DatReader(openDat(DAT_PATHS.portal).getFileData(0x13000000)!));
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const table = (region as any).landDefs?.landHeightTable ?? (region as any).landHeightTable;
    const block = CellLandblock.read(new DatReader(openDat(DAT_PATHS.cell).getFileData((lb | 0xffff) >>> 0)!));
    const t = new TerrainCollision();
    t.setLandblock(bx, by, { heights: block.heights.map((h: number) => table[h]), blockX: bx, blockY: by });
    terrain = (x, z) => {
      const height = t.getHeightAt(x, z);
      const normal = height === null ? null : t.getTriangleNormalAt(x, z);
      return height === null || !normal ? null : { height, normal };
    };
  }
  const { radius, heights } = col.bodySphereLayout;
  // The recorded jumps meet no creature: every sphere shape here is an object that can be landed on.
  return { air: { collider: col, terrain, openSea: null, isCreature: () => false }, nav, bx: bx * 192, by: by * 192, restFloat: Math.max(0, radius - heights[0]) };
}

export function replayWorld(cell: string): Promise<ReplayWorld> {
  const lb = (Number(cell) & 0xffff0000) >>> 0;
  let w = worlds.get(lb);
  if (!w) worlds.set(lb, w = build(lb));
  return w;
}

/** Fly `jump` at `1 / dt` Hz until it lands or its time is up. */
export function flyJump(w: ReplayWorld, jump: JumpStart, dt: number): JumpFlight {
  const col = w.air.collider;
  const keys = jump.objects
    ? addCreatureObstacles(col, jump.objects.map((o, i) => ({
      guid: 0x70000000 + i, worldX: w.bx + o.x, worldY: o.z, worldZ: w.by + o.y, collisionRadius: 0,
      setupId: o.setup, quat: { w: 1, x: 0, y: 0, z: 0 }, scale: 1, physicsState: o.state,
    })), objectPhysics())
    : [];
  try {
    let body: AirBody = {
      x: w.bx + jump.x, y: jump.z - w.restFloat, z: w.by + jump.y,
      vx: jump.vx, vy: jump.vz, vz: jump.vy,
      contact: null, slide: { slidingNormal: null }, stationary: 0, blocked: 0,
      cell: Number(jump.cell),
    };
    const sample = (t: number): JumpSample => ({ t, x: body.x - w.bx, y: body.z - w.by, z: body.y + w.restFloat });
    const path = [sample(0)];
    const hits: number[] = [];
    let last: AirStep = { body, landed: null, slope: null, impactVy: 0, hit: null, unusedSeconds: 0 };
    const n = Math.round(jump.seconds / dt);
    for (let i = 1; i <= n && !last.landed && !last.slope; i++) {
      last = stepAirborneBody(body, dt, w.air);
      body = last.body;
      if (last.hit) hits.push(i);
      path.push(sample(i * dt));
    }
    return { landed: !!last.landed, path, hits, last };
  } finally {
    for (const k of keys) col.removeKey(k);
  }
}

type P = { x: number; y: number; z: number };

/** Does the segment a-b pass through `verts` from its front (along `n`) to behind it? All in one space. */
function crosses(a: P, b: P, verts: readonly P[], n: P, d: number): boolean {
  const da = n.x * a.x + n.y * a.y + n.z * a.z + d, db = n.x * b.x + n.y * b.y + n.z * b.z + d;
  if (!(da > 0 && db < 0)) return false;
  const t = da / (da - db);
  const p = { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t };
  let side = 0;
  for (let i = 0; i < verts.length; i++) {
    const u = verts[i], v = verts[(i + 1) % verts.length];
    const ex = v.x - u.x, ey = v.y - u.y, ez = v.z - u.z, px = p.x - u.x, py = p.y - u.y, pz = p.z - u.z;
    const s = (ey * pz - ez * py) * n.x + (ez * px - ex * pz) * n.y + (ex * py - ey * px) * n.z;
    if (Math.abs(s) < 1e-9) continue;
    if (side === 0) side = Math.sign(s);
    else if (Math.sign(s) !== side) return false;
  }
  return true;
}

/** Into `cell`'s unscaled space (AC). */
function local(cell: BodyBsp, x: number, y: number, z: number): P {
  const q = cell.quat;
  const vx = x - cell.blockOffsetX - cell.origin.x, vy = y - cell.blockOffsetY - cell.origin.y, vz = z - cell.origin.z;
  const qx = -q.x, qy = -q.y, qz = -q.z;
  const tx = 2 * (qy * vz - qz * vy), ty = 2 * (qz * vx - qx * vz), tz = 2 * (qx * vy - qy * vx);
  const k = 1 / cell.scale;
  return {
    x: (vx + q.w * tx + qy * tz - qz * ty) * k,
    y: (vy + q.w * ty + qz * tx - qx * tz) * k,
    z: (vz + q.w * tz + qx * ty - qy * tx) * k,
  };
}

function polygonsOf(node: CollisionBSPNode | null | undefined, out: Set<PhysicsPolygon>): Set<PhysicsPolygon> {
  if (!node) return out;
  const n = node as unknown as { polygons?: PhysicsPolygon[]; posNode?: CollisionBSPNode; negNode?: CollisionBSPNode };
  for (const p of n.polygons ?? []) out.add(p);
  polygonsOf(n.posNode, out);
  polygonsOf(n.negNode, out);
  return out;
}

/**
 * The first step of `path` (block-local AC, retail heights) on which the centre of a body sphere went through the face
 * of a collision polygon in scope, from its front; null when none did. A centre stays a radius off every face that
 * holds the body, so a crossing means the body passed through.
 */
export function crossedAt(w: ReplayWorld, path: readonly JumpSample[]): number | null {
  const col = w.air.collider;
  const { heights } = col.bodySphereLayout;
  const out = createBodySources();
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    const len = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
    if (len === 0) continue;
    const ax = w.bx + a.x, ay = w.by + a.y, cx = w.bx + b.x, cy = w.by + b.y;
    col.bodySources(cx, cy, b.z, len + 1, out, col.findCellContaining(ax, ay, a.z + heights[0]));
    for (const cell of out.bsps) {
      const polys = polygonsOf(cell.bsp, new Set());
      for (const h of heights) {
        const from = local(cell, ax, ay, a.z + h), to = local(cell, cx, cy, b.z + h);
        for (const p of polys) {
          if (crosses(from, to, p.vertices, p.plane.normal, p.plane.distance)) return i;
        }
      }
    }
  }
  return null;
}

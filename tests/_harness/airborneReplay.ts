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
import { addCreatureObstacles } from '../../packages/renderer/src/world/CreatureCollision.js';
import { resolveObjectPhysics, type ObjectPhysicsModel } from '../../packages/renderer/src/world/ObjectCollision.js';
import { DAT_PATHS, openDat } from './dat.js';
import { dungeonNav } from './dungeonNav.js';

/** Landblocks whose jumps run as the live client's outdoor movement does: terrain and buildings. */
const SURFACE = new Set([0xa9b40000, 0xc6a90000]);

export interface JumpObject { setup: number; state: number; x: number; y: number; z: number }
export interface JumpStart {
  name: string; cell: string;
  x: number; y: number; z: number; vx: number; vy: number; vz: number;
  seconds: number; objects?: JumpObject[];
}
export interface JumpSample { t: number; x: number; y: number; z: number }

export interface ReplayWorld { air: AirWorld; bx: number; by: number; restFloat: number }

export interface JumpFlight {
  landed: boolean;
  /** One entry per step, the start first. */
  path: JumpSample[];
  /** Steps that ended on a hit, as indexes into `path`. */
  hits: number[];
  last: AirStep;
}

let physics: ((setup: number) => ObjectPhysicsModel | null) | null = null;
function objectPhysics(): (setup: number) => ObjectPhysicsModel | null {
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
  const { col } = await dungeonNav(lb, { statics: true, surface });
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
  return { air: { collider: col, terrain, openSea: null }, bx: bx * 192, by: by * 192, restFloat: Math.max(0, radius - heights[0]) };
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
      contact: null, slide: { slidingNormal: null }, stationary: 0,
    };
    const sample = (t: number): JumpSample => ({ t, x: body.x - w.bx, y: body.z - w.by, z: body.y + w.restFloat });
    const path = [sample(0)];
    const hits: number[] = [];
    let last: AirStep = { body, landed: null, impactVy: 0, hit: null };
    const n = Math.round(jump.seconds / dt);
    for (let i = 1; i <= n && !last.landed; i++) {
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

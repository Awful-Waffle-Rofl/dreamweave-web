/**
 * The DungeonCollision answers pinned by tests/verify-dungeon-collision-goldens.ts and recorded by tools/dc-golden-gen.ts.
 *
 * C9-dc moved DungeonCollision's position arguments from THREE.Vector3 to a plain {x, y, z}. The change is meant to be
 * bit-for-bit neutral, so every public query that takes a position is run over a grid of poses in several worlds and
 * its answers are folded into one digest per pose. The expected digests were produced by tools/dc-golden-gen.ts running
 * the code BEFORE the move (see GENERATED_FROM in dungeonCollisionGoldenValues.ts); never recompute them from the new code.
 *
 * Per pose (pivot P, boom b, max length) the queries are:
 *   cam    getCameraDistance(P, b, max) for landFrom 0 / 2.5 and boom floor 0.5 / 0.05
 *   vsc    viewerSphereContact(P, unit b, max) with no surface, landFrom 0 and landFrom 2.5
 *   sweep  sweepSphere(P, P + b, 0.3) plain and directional: the free fraction t, the contact point and normal
 *   adj    getAdjustedMovement from P and from P one metre lower, eight headings, steps 0.1 and 0.5 m, with lastStepUp and
 *          collisionNormal the call leaves (the calls run in a fixed order, so the collision's own hints are pinned too)
 *   floor  getFloorHeight under P, from P and from one metre lower
 * The numbers are folded in as exact text (canon keeps the sign of zero), so one differing bit changes the digest.
 *
 * The worlds are worldGeomBoomScene's (two synthetic, Holtburg A9B4 and the Facility Hub with the dats) plus two more
 * dungeons built here with the same recipe: dungeon-1's landblock (0x8602) and the Drift hub's (0x0007).
 */
import { canon, Digest } from './worldGeomGolden.js';
import { mulberry32, loadCollisionParts, type BoomCase, type BoomWorld } from './worldGeomBoomScene.js';
import type { BoomMeshPart } from '@ac/world-geom/cameraBoom.js';
import { DungeonCollision } from '../../packages/renderer/src/world/DungeonCollision.js';

type Pos = Parameters<DungeonCollision['getAdjustedMovement']>[0];
/** A position argument. The shipped signature takes a THREE.Vector3 and reads only x, y and z, which a plain object supplies. */
const v3 = (x: number, y: number, z: number): Pos => ({ x, y, z }) as Pos;

export interface DcWorldGolden {
  cases: number;
  /** Poses where each query met something (a positive control: a pin over answers that never move proves nothing). */
  hits: { cam: number; vsc: number; sweep: number; adj: number; lift: number; floor: number };
  /** pose name -> digest of every answer for the pose. */
  digests: Record<string, string>;
  /** The first poses' answers as text, for a reader of a failure. */
  sample: Record<string, string>;
}

const LAND_FROM = [0, 2.5];
const MIN_BOOMS = [0.5, 0.05];
const SURFACES: Array<{ landFrom: number } | undefined> = [undefined, { landFrom: 0 }, { landFrom: 2.5 }];
const STEPS = [0.1, 0.5];
const YOFFS = [0, -1];

/** One pose's answers as text lines (the digest's input); `hit` flags which queries met something. */
function poseText(dc: DungeonCollision, c: BoomCase, hit: DcWorldGolden['hits']): string {
  const lines: string[] = [];
  const P = v3(c.px, c.py, c.pz);
  const L = Math.hypot(c.bx, c.by, c.bz);
  const ux = L > 0 ? c.bx / L : 0, uy = L > 0 ? c.by / L : 0, uz = L > 0 ? c.bz / L : 0;
  let camHit = false;
  for (const lf of LAND_FROM) for (const mb of MIN_BOOMS) {
    const d = dc.getCameraDistance(P, c.bx, c.bz, c.max, c.by, lf, mb);
    if (d < c.max) camHit = true;
    lines.push(`cam ${lf} ${mb} ${canon(d)}`);
  }
  if (camHit) hit.cam++;
  let vscHit = false;
  for (const s of SURFACES) {
    const d = dc.viewerSphereContact(P, ux, uy, uz, c.max, s);
    if (d < c.max) vscHit = true;
    lines.push(`vsc ${s ? s.landFrom : 'none'} ${canon(d)}`);
  }
  if (vscHit) hit.vsc++;
  let sweepHit = false;
  const from = { x: c.px, y: c.py, z: c.pz }, to = { x: c.px + c.bx, y: c.py + c.by, z: c.pz + c.bz };
  for (const directional of [false, true]) {
    const s = dc.sweepSphere(from, to, DungeonCollision.VIEWER_SPHERE_RADIUS, directional);
    if (s) {
      sweepHit = true;
      lines.push(`sweep ${directional} t ${canon(s.t)} point ${canon([c.px + c.bx * s.t, c.py + c.by * s.t, c.pz + c.bz * s.t])} normal ${canon(s.normal)}`);
    } else lines.push(`sweep ${directional} clear`);
  }
  if (sweepHit) hit.sweep++;
  let adjHit = false, liftHit = false;
  for (const yo of YOFFS) for (let k = 0; k < 8; k++) for (const step of STEPS) {
    const a = (k * Math.PI) / 4;
    const dx = Math.cos(a) * step, dz = Math.sin(a) * step;
    const r = dc.getAdjustedMovement(v3(c.px, c.py + yo, c.pz), dx, dz);
    if (r[0] !== dx || r[1] !== dz) adjHit = true;
    if (dc.lastStepUp !== 0) liftHit = true;
    lines.push(`adj ${yo} ${k} ${step} ${canon(r)} up ${canon(dc.lastStepUp)} n ${canon(dc.collisionNormal ? { x: dc.collisionNormal.x, z: dc.collisionNormal.z } : null)}`);
  }
  if (adjHit) hit.adj++;
  if (liftHit) hit.lift++;
  let floorHit = false;
  for (const yo of [0, -1]) {
    const f = dc.getFloorHeight(c.px, c.pz, c.py + yo);
    if (f !== null) floorHit = true;
    lines.push(`floor ${yo} ${canon(f)}`);
  }
  if (floorHit) hit.floor++;
  return lines.join('\n');
}

/** Every pose of a world, in the recorded order, as one digest each (and the first few as text). */
export function dcAnswers(w: BoomWorld): DcWorldGolden {
  const digests: Record<string, string> = {};
  const sample: Record<string, string> = {};
  const hits = { cam: 0, vsc: 0, sweep: 0, adj: 0, lift: 0, floor: 0 };
  let n = 0;
  for (const c of w.cases) {
    const text = poseText(w.dc, c, hits);
    digests[c.name] = new Digest().add(text).hex();
    if (n++ < 3) sample[c.name] = text;
  }
  return { cases: w.cases.length, hits, digests, sample };
}

/**
 * A real dungeon landblock's collision as the camera's dungeon path sees it: the recipe of worldGeomBoomScene.buildRealDungeon
 * for any landblock (`lb` = the landblock's high 16 bits, 0x8602 for dungeon-1's, 0x0007 for the Drift hub's), with its own seed.
 */
export async function buildRealLandblockDungeon(portal: string, cell: string, lb: number, name: string, seed: number): Promise<BoomWorld> {
  const LB = ((lb << 16) >>> 0);
  const { openDat } = await import('./dat.js');
  const { EnvCellRenderer } = await import('../../packages/renderer/src/world/EnvCellRenderer.js');
  const { SetupModelRenderer } = await import('../../packages/renderer/src/models/SetupModelRenderer.js');
  const { ModelRenderer } = await import('../../packages/renderer/src/models/ModelRenderer.js');
  const { MaterialFactory } = await import('../../packages/renderer/src/models/MaterialFactory.js');
  const { TextureManager } = await import('../../packages/renderer/src/models/TextureManager.js');
  const { populateDungeonCollision } = await import('../../packages/renderer/src/world/DungeonCollisionBuild.js');
  const { DatReader } = await import('../../packages/dat-parser/src/DatReader.js');
  const { LandblockInfo } = await import('../../packages/dat-parser/src/file-types/LandblockInfo.js');
  const portalDb = openDat(portal), cellDb = openDat(cell);
  const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
  const mr = new ModelRenderer(portalDb, mf);
  const sr = new SetupModelRenderer(portalDb, mr);
  const env = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
  const info = (b: number) => {
    const d = cellDb.getFileData(((b & 0xffff0000) | 0xfffe) >>> 0);
    return d ? new LandblockInfo(new DatReader(d)) : null;
  };
  const cellIds: number[] = [];
  const n = info(LB)?.numCells ?? 0;
  for (let i = 0; i < n; i++) { const id = (LB | (0x100 + i)) >>> 0; if (cellDb.hasFile(id)) cellIds.push(id); }
  const dc = new DungeonCollision();
  populateDungeonCollision(dc, (LB | 0xffff) >>> 0, {
    findInteriorCells: () => cellIds,
    getCellCollisionData: (id) => env.getCellCollisionData(id),
    loadEnvCell: (id) => env.loadEnvCell(id),
    loadSetupModel: (id) => sr.loadSetupModel(id),
    loadGfxObj: (id) => mr.loadGfxObj(id),
    loadLandblockInfo: info,
  });
  const parts: BoomMeshPart[] = [];
  for (const id of cellIds) { const g = env.createCellCollisionParts(id, false)?.geometry; if (g) parts.push(g); }
  loadCollisionParts(dc, parts);
  const rng = mulberry32(seed);
  const BOOMS: Array<[number, number]> = [[2.75, 0.825], [5, 2.5], [1.2, 0.4], [8, -1]];
  const cases: BoomCase[] = [];
  for (const id of cellIds.slice(0, 90)) {
    const ec = env.loadEnvCell(id);
    if (!ec) continue;
    const ax = (LB >>> 24) * 192 + ec.position.origin.x, ay = ((LB >>> 16) & 0xff) * 192 + ec.position.origin.y, az = ec.position.origin.z + 1.5;
    if (dc.findCellContaining(ax, ay, az, id) === 0) continue;
    for (let k = 0; k < 4; k++) {
      const [back, up] = BOOMS[Math.floor(rng() * BOOMS.length)];
      const yaw = rng() * Math.PI * 2;
      const bm = { x: Math.sin(yaw) * back, y: up, z: Math.cos(yaw) * back };
      cases.push({ name: `${name}:${(id & 0xffff).toString(16)}.${k}`, px: ax, py: az, pz: ay, bx: bm.x, by: bm.y, bz: bm.z, max: Math.hypot(bm.x, bm.y, bm.z), cell: id });
    }
  }
  return { name, kind: 'dungeon', dc, parts, terrain: null, seenOutside: () => false, cases };
}

/**
 * The camera / wall-slide collision parts as plain data (acgl2 cutover C8a): the render geometry DungeonCollision casts the camera boom and its
 * render-mesh fallbacks against, held as `BoomMeshPart`s (positions, indices, a world matrix, the land / env-cell tags) instead of three.js meshes.
 *
 * Parts come in three kinds, per landblock (a block key is `(blockX << 8) | blockY`):
 *   - COLLISION_BUILDING: a LandBlockInfo building's shell parts (`landMesh`: the boom ignores them until the viewer's land contact, cameraBoom.ts);
 *   - COLLISION_CELL: an env cell's own geometry (`envCellId` set);
 *   - COLLISION_STATIC: the static objects standing in an env cell (furniture, pilasters; `envCellId` set). A dungeon holds none: only its cells' geometry
 *     is cast.
 * A group is the unit of replacement and removal (a building set of a block, one cell's geometry, one cell's statics), so streaming a block or a cell in or
 * out changes one group.
 *
 * `candidates` answers which parts can lie under a ray's segment. It is the static ray grid of the old three.js path (RaycastBroadPhase.StaticRayGrid)
 * over plain parts: a uniform grid over x / z holds each part under the cells its world bounding sphere's box covers, a cast looks only at the cells under its
 * segment's box. A part the grid cannot place (non-finite, or spanning more than MAX_CELLS cells) is returned for every cast, and so is every part when the
 * segment itself spans too many cells (or is unbounded). The candidates come back in the order the parts were added, so a cast's answer is the minimum over
 * them as it was over the old list: the part's own sphere test (pickGeom.rayPartDistance) rejects what the ray misses, exactly as three's did.
 *
 * Three-free: this file imports only world-geom math (pickGeom, cameraBoom types). Parts are not copied: a record holds the arrays its writer made.
 */
import type { BoomMeshPart } from '../cameraBoom.js';
import { computePickSphere } from '../pickGeom.js';

/** One collision part: a render mesh (or one instance of an instanced one) as the boom's ray stage tests it. */
export type CollisionPart = BoomMeshPart;

export const COLLISION_BUILDING = 0;
export const COLLISION_CELL = 1;
export const COLLISION_STATIC = 2;
export type CollisionKind = typeof COLLISION_BUILDING | typeof COLLISION_CELL | typeof COLLISION_STATIC;

/** The group key of one kind of one block's parts; `cellLow` (the cell id's low 16 bits) names the cell for the cell and static kinds, 0 for a building set. */
export function collisionGroupKey(kind: CollisionKind, blockKey: number, cellLow = 0): number {
  return kind * 2 ** 40 + (blockKey & 0xffff) * 2 ** 20 + (cellLow & 0xffff);
}

const CELL = 16;
/** A segment (or part) covering more grid cells than this is not looked up through the grid. */
export const COLLISION_GRID_MAX_CELLS = 256;
const key = (x: number, z: number): number => (x + 0x8000) * 0x10000 + (z + 0x8000);

/** Gaps of a shell sort (Ciura): in place, no allocation, close to insertion sort on the short lists a cast picks and not quadratic on a long one. */
const SORT_GAPS = [57, 23, 10, 4, 1];
/** Sort `a[0..n)` ascending in place, without a typed-array view (a `subarray` allocates per cast). */
function sortHead(a: Int32Array, n: number): void {
  for (let g = 0; g < SORT_GAPS.length; g++) {
    const gap = SORT_GAPS[g];
    if (gap >= n) continue;
    for (let i = gap; i < n; i++) {
      const v = a[i];
      let j = i;
      while (j >= gap && a[j - gap] > v) { a[j] = a[j - gap]; j -= gap; }
      a[j] = v;
    }
  }
}

export class CollisionPartRecord {
  private readonly groups = new Map<number, readonly CollisionPart[]>();
  /** The blocks' group keys, so a block's groups go together. */
  private readonly blockGroups = new Map<number, Set<number>>();
  private parts: CollisionPart[] = [];
  private dirty = false;
  private readonly cells = new Map<number, number[]>();
  private always: number[] = [];
  private stamp = new Uint32Array(0);
  private picked = new Int32Array(0);
  private epoch = 0;
  /** Casts answered from the grid / by the linear fallback (tests, probes). */
  gridCasts = 0;
  linearCasts = 0;

  /** How many parts the record holds. */
  get count(): number { this.settle(); return this.parts.length; }

  /** The parts, in the order they were added. A view: read it at once. */
  all(): readonly CollisionPart[] { this.settle(); return this.parts; }

  /** Replace the group `groupKey` of block `blockKey` (an empty list removes it). */
  setGroup(blockKey: number, groupKey: number, parts: readonly CollisionPart[]): void {
    if (parts.length === 0) { this.deleteGroup(blockKey, groupKey); return; }
    this.groups.set(groupKey, parts);
    let set = this.blockGroups.get(blockKey);
    if (!set) { set = new Set(); this.blockGroups.set(blockKey, set); }
    set.add(groupKey);
    this.dirty = true;
  }

  deleteGroup(blockKey: number, groupKey: number): void {
    if (!this.groups.delete(groupKey)) return;
    this.blockGroups.get(blockKey)?.delete(groupKey);
    this.dirty = true;
  }

  /** Drop every group of a block. */
  deleteBlock(blockKey: number): void {
    const set = this.blockGroups.get(blockKey);
    if (!set) return;
    for (const g of set) this.groups.delete(g);
    this.blockGroups.delete(blockKey);
    this.dirty = true;
  }

  clear(): void {
    if (this.groups.size === 0) return;
    this.groups.clear();
    this.blockGroups.clear();
    this.dirty = true;
  }

  /** Whether a group is held (tests). */
  hasGroup(groupKey: number): boolean { return this.groups.has(groupKey); }

  /**
   * The parts that can lie under the segment from (ox, oy, oz) along the unit direction (dx, dy, dz) out to `far`, into `out` (cleared first), in the order the
   * parts were added. An infinite or very long `far` answers every part.
   */
  candidates(ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number, out: CollisionPart[]): CollisionPart[] {
    this.settle();
    out.length = 0;
    const parts = this.parts;
    const ax = ox, az = oz, bx = ox + dx * far, bz = oz + dz * far;
    const x0 = Math.floor(Math.min(ax, bx) / CELL), x1 = Math.floor(Math.max(ax, bx) / CELL);
    const z0 = Math.floor(Math.min(az, bz) / CELL), z1 = Math.floor(Math.max(az, bz) / CELL);
    if (!Number.isFinite(x0 + x1 + z0 + z1) || (x1 - x0 + 1) * (z1 - z0 + 1) > COLLISION_GRID_MAX_CELLS) {
      this.linearCasts++;
      for (let i = 0; i < parts.length; i++) out.push(parts[i]);
      return out;
    }
    this.gridCasts++;
    if (++this.epoch === 0xffffffff) { this.stamp.fill(0); this.epoch = 1; }
    const e = this.epoch, picked = this.picked, stamp = this.stamp;
    let n = 0;
    const always = this.always;
    for (let k = 0; k < always.length; k++) { const i = always[k]; stamp[i] = e; picked[n++] = i; }
    for (let x = x0; x <= x1; x++) for (let z = z0; z <= z1; z++) {
      const list = this.cells.get(key(x, z));
      if (!list) continue;
      for (let k = 0; k < list.length; k++) { const i = list[k]; if (stamp[i] !== e) { stamp[i] = e; picked[n++] = i; } }
    }
    sortHead(picked, n);
    for (let k = 0; k < n; k++) out.push(parts[picked[k]]);
    return out;
  }

  /** Rebuild the flat list and the grid when a group changed since the last read. */
  private settle(): void {
    if (!this.dirty) return;
    this.dirty = false;
    const parts: CollisionPart[] = [];
    for (const g of this.groups.values()) for (let i = 0; i < g.length; i++) parts.push(g[i]);
    this.parts = parts;
    this.cells.clear();
    this.always = [];
    if (this.stamp.length < parts.length) { this.stamp = new Uint32Array(parts.length); this.picked = new Int32Array(parts.length); }
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i];
      if (p.sphere == null) p.sphere = computePickSphere(p.positions);
      const sp = p.sphere, e = p.world;
      // Sphere.applyMatrix4 (pickGeom): the centre through the matrix with its w divide, the radius times the largest column scale.
      const w0 = 1 / (e[3] * sp.x + e[7] * sp.y + e[11] * sp.z + e[15]);
      const cx = (e[0] * sp.x + e[4] * sp.y + e[8] * sp.z + e[12]) * w0;
      const cz = (e[2] * sp.x + e[6] * sp.y + e[10] * sp.z + e[14]) * w0;
      const sxq = e[0] * e[0] + e[1] * e[1] + e[2] * e[2];
      const syq = e[4] * e[4] + e[5] * e[5] + e[6] * e[6];
      const szq = e[8] * e[8] + e[9] * e[9] + e[10] * e[10];
      const r = sp.r * Math.sqrt(Math.max(sxq, syq, szq));
      if (!(r >= 0) || !Number.isFinite(cx + cz + r)) { this.always.push(i); continue; }
      const gx0 = Math.floor((cx - r) / CELL), gx1 = Math.floor((cx + r) / CELL);
      const gz0 = Math.floor((cz - r) / CELL), gz1 = Math.floor((cz + r) / CELL);
      if ((gx1 - gx0 + 1) * (gz1 - gz0 + 1) > COLLISION_GRID_MAX_CELLS) { this.always.push(i); continue; }
      for (let x = gx0; x <= gx1; x++) for (let z = gz0; z <= gz1; z++) {
        const k = key(x, z);
        let list = this.cells.get(k);
        if (!list) { list = []; this.cells.set(k, list); }
        list.push(i);
      }
    }
  }
}

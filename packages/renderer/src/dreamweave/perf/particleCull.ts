/**
 * DreamWeave perf (particle cull): the two halves of "an emitter nobody can see should cost nothing", each behind its own switch.
 *
 * 1. DRAW-TIME FRUSTUM CULL (`?particlecull=`, default on in DreamWeave). ParticleSystem's instanced meshes used to carry
 *    `frustumCulled = false`, so every live emitter submitted its draws every frame, in view or not (ParticleSystem.writeInstances).
 *    With the switch on, writeInstances computes the sphere of the instances it just wrote (BoundsAccumulator: the box of the
 *    particle centres, grown by the largest particle reach), keeps it on the draw (`sphere`), turns the mesh's `frustumCulled` on
 *    and answers the renderer's `intersectsFrustum` from that sphere, so the renderer skips the draw of a mesh whose sphere is
 *    outside the camera it is drawing for (the world camera, the mirror's, a probe's). Nothing visible changes: a sphere that
 *    bounds every instance, outside the frustum, bounds every pixel of them. The sphere is deliberately NOT written to
 *    `mesh.boundingSphere`: three.js reads that field's centre as the transparent sort key (WebGLRenderer.projectObject), so
 *    writing it would reorder draws. Sky-pass emitters keep `frustumCulled = false` (their draw root is rescaled about the viewer).
 *
 * 2. RETAIL'S IN-VIEW FREEZE (`?particlefreeze=`, default on in DreamWeave). CPhysicsObj::ShouldDrawParticles @ 0050fe60 draws an
 *    emitter only while BOTH hold: the emitter's viewer distance is within its degrade distance, AND its object's cell answers
 *    non-zero from vtable slot 0x68 (`cell->vftable[26]()`). An outdoor LAND cell answers CLandCell::IsInView @ 00532cb0, which
 *    returns the `in_view` BoundingType that LScape::landcell_check @ 005050a0 stores per 24 m land cell every frame (OUTSIDE 0,
 *    PARTIALLY_INSIDE 1, ENTIRELY_INSIDE 2); an env (indoor / dungeon) cell answers a folded stub that returns 1, so indoor
 *    emitters always count as in view. A false answer takes ParticleEmitter::UpdateParticles @ 0051d180's else-branch: the
 *    emitter stops drawing (SetNoDraw) and freezes, which ParticleSystem.updateDegradedOut already ports for the distance half.
 *    An attached emitter gets its cell from its parent: CPhysicsObj::set_parent @ 00515b50 calls change_cell(this, parent->cell),
 *    and the parent's later moves carry the child along (UpdateChild + recalc_cross_cells), so the emitter's cell IS its parent's.
 *    This port tests the parent's 24 m land cell against the camera frustum, grown by IN_VIEW_SLACK_M, each frame in ParticleSystem.freezeReason.
 *    The cell's box spans the parent's own BLOCK z range (BlockZRanges, from the terrain heights: median block 14 m, tallest 416 m, as retail
 *    clips it); a block that has not loaded yet gets the loose fallback box (CELL_BELOW_M / CELL_ABOVE_M, sized from the DAT's tallest block).
 *
 *    ONLY PERSISTENT emitters freeze for the view (no total-seconds or total-particles bound). Retail freezes every emitter whose cell is
 *    out of view and, for a bounded one (a spell hit, a quest sparkle), counts the emission without making the particle; this port keeps
 *    creating a bounded emitter's particles, so turning around within the effect's lifespan still shows it (the owner's rule: no visible
 *    change). Bounded effects are short-lived and the draw-time cull already skips their draws. The distance half is unchanged.
 *
 *    Differences from retail, each on the side of drawing MORE: retail clips the cell prism (the
 *    landblock's own height range) against the portal views the frame is built from; this tests the camera frustum alone, which
 *    includes everything a portal view could show, and a bounded emitter is never frozen for the view. The slack covers the one frame between the check and the draw (retail also
 *    reads the previous frame's in_view).
 *
 *    A persistent emitter is frozen on its parent's cell alone, as in retail: when that cell is out of view it freezes even if its trail or a
 *    tall plume is still on screen. This matches retail; it is not a guarantee of no visible change.
 */
import * as THREE from 'three';
import { pagePerfSwitch } from './perfSwitch.js';

/** DreamWeave defaults. `?particlecull=0` and `?particlefreeze=0` turn each off on every build. */
export const PARTICLE_DRAW_CULL_DREAMWEAVE_DEFAULT = true;
export const PARTICLE_VIEW_FREEZE_DREAMWEAVE_DEFAULT = true;
const drawCullPage: () => boolean = pagePerfSwitch('particlecull', PARTICLE_DRAW_CULL_DREAMWEAVE_DEFAULT);
const viewFreezePage: () => boolean = pagePerfSwitch('particlefreeze', PARTICLE_VIEW_FREEZE_DREAMWEAVE_DEFAULT);
let drawCullOverride: boolean | null = null;
let viewFreezeOverride: boolean | null = null;

/** acDebug live toggles: true / false force a switch, null hands it back to the page switch. */
export function setParticleDrawCullOverride(on: boolean | null): void { drawCullOverride = on; }
export function particleDrawCullOverride(): boolean | null { return drawCullOverride; }
export function particleDrawCullOn(): boolean { return drawCullOverride ?? drawCullPage(); }
export function setParticleViewFreezeOverride(on: boolean | null): void { viewFreezeOverride = on; }
export function particleViewFreezeOverride(): boolean | null { return viewFreezeOverride; }
export function particleViewFreezeOn(): boolean { return viewFreezeOverride ?? viewFreezePage(); }

/**
 * Counters since the last acDebug report (each report resets its own). `bounded`: instanced meshes given a draw-time bounding sphere,
 * counted once per writeInstances; `frozenView` / `frozenDistance`: emitter updates that took the frozen path because their cell was out
 * of view / they were beyond their degrade distance; `updates`: every emitter update.
 */
export const particleCullStats = { bounded: 0, frozenView: 0, frozenDistance: 0, updates: 0 };

/** LandDefs square_length: the outdoor cell edge (m), the same constant as models/DegradeLod.ts LAND_CELL_SIZE (kept here so this module is a leaf). */
export const LAND_CELL_M = 24;
/**
 * The largest (max z - min z) over every outdoor landblock of the cell DAT (m), measured by tools/probe-block-z-range.ts over all 65025 blocks:
 * 416.0 m (block 0x106ffff, z 0..416; the whole DAT spans z 0..670; 7461 blocks are taller than 100 m, 20692 taller than 40 m).
 * Retail clips each cell prism over its own block's [min_zval, max_zval] (LScape::landcell_check @ 005050a0 hands both to Render::block_check);
 * this port does not read block heights, so its box must cover the tallest block.
 */
export const MAX_BLOCK_Z_RANGE_M = 416;
/** LandDefs lblock_length: one landblock's edge (m). A three.js world (x, z) sits in block (floor(x / 192), floor(z / 192)) (LandblockMesh builds block (bx, by) at (bx * 192, 0, by * 192)). */
export const BLOCK_M = 192;
/**
 * The FALLBACK cell box: it reaches this far under and over the parent's origin (m) while the parent's block z range is not known (the block has
 * not loaded). A parent stands inside its block's z range, so a box MAX_BLOCK_Z_RANGE_M (plus 4 m of margin) either way holds the retail prism for
 * any block (the old 40 / 60 m did not: half the DAT's blocks are taller than 40 m). It is deliberately loose: a camera pitched down 15 degrees
 * reaches 420 x sin(15 deg), about 109 m, past the near plane through a 420 m tall box, so used everywhere it froze nothing. A loaded block
 * uses its own range instead (ParticleView.blockZRange, BlockZRanges).
 */
export const CELL_BELOW_M = MAX_BLOCK_Z_RANGE_M + 4;
export const CELL_ABOVE_M = CELL_BELOW_M;
/** Every frustum plane is moved out by this much (m) for the in-view test: one frame of a fast camera turn at a long range. */
export const IN_VIEW_SLACK_M = 4;

/**
 * The view an emitter reads each frame (ParticleView.frustum): the world camera's frustum, prepared by the owner once per frame.
 * `planes` are THREE.Frustum's six planes, normals pointing inward.
 */
export interface ParticleViewFrustum { frustum: THREE.Frustum }

const _projScreen = new THREE.Matrix4();
const _inverse = new THREE.Matrix4();

/** Refresh `into` from `camera` (its matrixWorld must be current): the frustum the in-view test reads. Returns `into`. */
export function updateViewFrustum(into: THREE.Frustum, camera: THREE.Camera & { projectionMatrix: THREE.Matrix4 }): THREE.Frustum {
  _inverse.copy(camera.matrixWorld).invert();
  _projScreen.multiplyMatrices(camera.projectionMatrix, _inverse);
  return into.setFromProjectionMatrix(_projScreen, (camera as { coordinateSystem?: THREE.CoordinateSystem }).coordinateSystem, (camera as { reversedDepth?: boolean }).reversedDepth === true);
}

/**
 * True when the axis-aligned box (in the frustum's own axes) lies wholly
 * outside `frustum` grown by `slack`: for some plane, even the box corner nearest to inside is further outside it than the slack.
 * Pure; allocation free.
 */
export function boxOutsideFrustum(frustum: THREE.Frustum, minX: number, minY: number, minZ: number, maxX: number, maxY: number, maxZ: number, slack: number): boolean {
  const planes = frustum.planes;
  for (let i = 0; i < 6; i++) {
    const p = planes[i];
    const n = p.normal;
    // The corner furthest along the inward normal: if even that is behind the plane, the box is outside it.
    const x = n.x > 0 ? maxX : minX, y = n.y > 0 ? maxY : minY, z = n.z > 0 ? maxZ : minZ;
    if (n.x * x + n.y * y + n.z * z + p.constant < -slack) return true;
  }
  return false;
}

/**
 * Whether the 24 m land cell holding a parent at three.js world (x, y, z) is in view: its box (the cell's 24 x 24 footprint, CELL_BELOW_M under
 * to CELL_ABOVE_M over the parent's height) is not wholly outside the camera frustum grown by IN_VIEW_SLACK_M. CLandCell::IsInView is non-zero
 * for PARTIALLY_INSIDE and ENTIRELY_INSIDE, so any overlap counts.
 */
export function landCellInView(frustum: THREE.Frustum, x: number, y: number, z: number, blockZ: BlockZRange | null = null): boolean {
  const cx = Math.floor(x / LAND_CELL_M) * LAND_CELL_M, cz = Math.floor(z / LAND_CELL_M) * LAND_CELL_M;
  // Retail clips the cell prism over its block's own [min_zval, max_zval] (LScape::landcell_check @ 005050a0). The parent's own height is kept
  // inside the box (an emitter on a roof or a bridge above the block's terrain): the box only ever grows, so it still only draws MORE.
  const lo = blockZ ? Math.min(blockZ.min, y) : y - CELL_BELOW_M;
  const hi = blockZ ? Math.max(blockZ.max, y) : y + CELL_ABOVE_M;
  return !boxOutsideFrustum(frustum, cx, lo, cz, cx + LAND_CELL_M, hi, cz + LAND_CELL_M, IN_VIEW_SLACK_M);
}

/** One landblock's terrain z range (m), the min and max over its 9 x 9 height grid. */
export interface BlockZRange { min: number; max: number }

/** What BlockZRanges reads: one block's raw heights (TerrainManager.readBlock) and the land height table (undefined: raw * 2). */
export interface BlockZDeps {
  readBlock(blockX: number, blockY: number): { kind: 'data'; heights: ArrayLike<number> } | { kind: 'pending' } | { kind: 'absent' };
  heightTable(): ArrayLike<number> | undefined;
}

/**
 * The block z ranges the in-view freeze clips its cell prisms over. A block's range is read once from its heights and cached; a block that has
 * not loaded (`pending`, a streamed DAT that has not delivered it) answers null and is asked again after PENDING_RETRY_FRAMES frames, a block
 * that does not exist (`absent`) answers null for good. Null means "unknown": the caller uses the loose fallback box. The cache is bounded.
 */
export const PENDING_RETRY_FRAMES = 60;
export const BLOCK_Z_CACHE_MAX = 4096;
export class BlockZRanges {
  private known = new Map<number, BlockZRange | null>();
  private retryAt = new Map<number, number>();
  private frame = 0;
  constructor(private readonly deps: BlockZDeps) {}
  /** Once per frame (the retry clock for pending blocks). */
  beginFrame(): void { this.frame++; }
  lookup(blockX: number, blockY: number): BlockZRange | null {
    if (blockX < 0 || blockX > 255 || blockY < 0 || blockY > 255) return null; // outside the 256 x 256 landscape: no block to read
    const key = (blockX + 1024) * 4096 + (blockY + 1024);
    const hit = this.known.get(key);
    if (hit !== undefined) return hit;
    const retry = this.retryAt.get(key);
    if (retry !== undefined && this.frame < retry) return null;
    const r = this.deps.readBlock(blockX, blockY);
    if (r.kind === 'pending') { this.retryAt.set(key, this.frame + PENDING_RETRY_FRAMES); return null; }
    this.retryAt.delete(key);
    if (this.known.size >= BLOCK_Z_CACHE_MAX) this.known.clear();
    if (r.kind === 'absent' || r.heights.length === 0) { this.known.set(key, null); return null; }
    const table = this.deps.heightTable();
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < r.heights.length; i++) {
      const raw = r.heights[i];
      const z = table ? table[raw] : raw * 2;
      if (z < min) min = z;
      if (z > max) max = z;
    }
    const range: BlockZRange = { min, max };
    this.known.set(key, range);
    return range;
  }
}

/**
 * Accumulates the bounds of the instances one mesh gets in one writeInstances pass: the box of the particle centres and the largest reach
 * (a particle's scale times the mesh geometry's own reach, centre offset plus radius). `fill` gives a sphere that contains every instance
 * whatever its rotation (billboards turn about their own centre).
 */
export class BoundsAccumulator {
  minX = Infinity; minY = Infinity; minZ = Infinity;
  maxX = -Infinity; maxY = -Infinity; maxZ = -Infinity;
  reach = 0;
  count = 0;
  reset(): void {
    this.minX = this.minY = this.minZ = Infinity;
    this.maxX = this.maxY = this.maxZ = -Infinity;
    this.reach = 0; this.count = 0;
  }
  /** One instance: its centre (mesh-local axes) and its reach (scale x the geometry's reach). */
  add(x: number, y: number, z: number, reach: number): void {
    if (x < this.minX) this.minX = x; if (x > this.maxX) this.maxX = x;
    if (y < this.minY) this.minY = y; if (y > this.maxY) this.maxY = y;
    if (z < this.minZ) this.minZ = z; if (z > this.maxZ) this.maxZ = z;
    if (reach > this.reach) this.reach = reach;
    this.count++;
  }
  /** Write the containing sphere into `out`; false (out untouched) when nothing was added. */
  fill(out: THREE.Sphere): boolean {
    if (this.count === 0) return false;
    const cx = (this.minX + this.maxX) * 0.5, cy = (this.minY + this.maxY) * 0.5, cz = (this.minZ + this.maxZ) * 0.5;
    const hx = (this.maxX - this.minX) * 0.5, hy = (this.maxY - this.minY) * 0.5, hz = (this.maxZ - this.minZ) * 0.5;
    out.center.set(cx, cy, cz);
    out.radius = Math.sqrt(hx * hx + hy * hy + hz * hz) + this.reach;
    return true;
  }
}

/** A geometry's reach from its own origin: the bounding sphere's centre offset plus its radius (0 for a geometry with no vertices). */
export function geometryReach(geometry: THREE.BufferGeometry): number {
  if (geometry.boundingSphere === null) geometry.computeBoundingSphere();
  const s = geometry.boundingSphere;
  return s ? s.center.length() + Math.max(0, s.radius) : 0;
}

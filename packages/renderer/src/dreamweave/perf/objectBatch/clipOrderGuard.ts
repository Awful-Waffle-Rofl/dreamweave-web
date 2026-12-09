/**
 * Cut-out batch (perf/cutoutBatch.ts): the guard for order-dependent clip-band draws OUTSIDE the server objects.
 *
 * A clip batch draws at the head of the clip band. That is exact only while every other draw in the band is order-independent too;
 * an order-dependent one (a Translucent clip-map surface: SRCALPHA / INVSRCALPHA, no alpha test, no depth write; 27 of the 667
 * clip-list surfaces in the EoR portal.dat, on 85 GfxObjs) composites with whatever was drawn before it, so moving a creature part
 * ahead of it changes a pixel wherever its sort position used to come first. The registry walk sees such draws on server objects
 * itself; this guard sees the rest (statics, scenery, cells): MaterialFactory.prepareSurfaceMesh hands it every mesh it puts in the
 * clip band (clipBandMeshHooks), it keeps the order-dependent ones, and each frame answers whether one of them would be in this
 * frame's draw: attached to the world scene with every ancestor visible, on a layer the camera renders, and inside the camera frustum
 * by three's own test (Frustum.intersectsObject, as projectObject culls). The clip classes are then suspended for the frame.
 *
 * LOCAL conflict (Enhanced tiers; `conflict(scene, camera, members)`). One distant static in view used to suspend every clip class on
 * every creature (the 100-creature density scene: clipForeignConflictFrames 1520 of 1520 frames). With the batch's shown members
 * given, a foreign order-dependent mesh conflicts only if it could share a pixel with one of them. Framebuffer blending is per sample,
 * so moving a member's draw ahead of a foreign draw can change a sample only where BOTH cover it. Each is bounded by a world sphere
 * (members: the part's geometry sphere under its world matrix, plus MEMBER_SLACK for the matrices being the previous frame's when the
 * pre-draw hook runs; foreign: its sphere, or per instance for an InstancedMesh, plus this.foreignSlack), projected to a screen rectangle
 * (the exact extremes of x/d, y/d over the sphere's box in view space; a sphere reaching the near plane widens to the near plane) and
 * rasterised outward onto a GRID x GRID occupancy grid of the viewport. A foreign sphere whose rectangle touches no occupied cell cannot
 * share a pixel with any member. Where it does touch one, it is still cleared when it lies BEHIND every member there (its nearest
 * possible depth beyond the cell's farthest member depth) and all its materials depth-test LESS / LEQUAL: where a member covers the
 * sample the foreign fragment is depth-rejected if drawn after it, and overwritten by the member's ONE / ZERO write if drawn before,
 * so the sample ends up the member's colour in both orders. That is the only distance rule; a cutoff by distance alone is NOT safe
 * (a far static behind a creature on the view ray overlaps it on screen, and one in FRONT of it must stay ordered after it).
 * Anything the test cannot bound (no perspective camera, no geometry sphere, a skinned or morphing mesh, an instanced pool over
 * INSTANCE_BUDGET instances that its aggregate bounds cannot clear) counts as overlapping, i.e. today's frame-wide suspension.
 * Cost per frame, when some foreign candidate is in the frustum: O(shown members) sphere projections + O(GRID^2) to clear the grid +
 * O(candidates x cells under each rectangle) + at most INSTANCE_BUDGET instance projections; `diagnostics()` reports the measured time.
 *
 * Meshes prepared before the guard was installed (the terrain, scenery and static pools are built before the object batch) are taken
 * in by one `backfill` walk of the world scene at install.
 *
 * Not seen: a mesh built outside prepareSurfaceMesh, including a clone made after the install of a template prepared before it
 * (Object3D.clone copies renderOrder and materials but never passes the hook; no such clone path for non-server meshes was found,
 * the model, cell and instancer factories prepare each mesh); a mesh prepared before the install and out of the scene at that moment
 * (a cached template added later); and a mesh whose material became order-dependent after it was prepared (a fade on a non-server
 * object). All are noted in the PR as residual risks.
 */
import * as THREE from 'three';
import { CLIP_LIST_RENDER_ORDER, clipBandMeshHooks } from '../../../models/MaterialFactory.js';
import { CLIP_LIST_KEY } from '../../../models/RetailLighting.js';
import { clipBandOrderFreeSlot } from './eligibility.js';

/** The clip batch's shown members, as the registry offers them to the local test. */
export interface ClipMemberSource {
  forEachShown(fn: (mesh: THREE.Mesh) => void): void;
}

/** What the last `conflict` call measured, and running totals (the debug report; a live run reads the culprit from here). */
export interface ForeignDiagnostics {
  /** 'local': the screen-overlap test ran; 'fallback': it could not (any candidate in the frustum conflicts); 'none': no candidate in the frustum. */
  mode: 'none' | 'local' | 'fallback';
  /** Tracked order-dependent meshes that would be drawn this frame (in the frustum). */
  inFrustum: number;
  /** Of those, how many could share a pixel with a shown batch member (all of them in fallback mode). */
  overlapping: number;
  /** Shown batch members the grid was built from. */
  members: number;
  /** Instance projections spent this call. */
  instanceTests: number;
  /** Grid cells visited this call (marking and testing; the budget is CELL_BUDGET). */
  cells: number;
  /** Wall time of this call, in ms (0 when there was nothing to test). */
  workMs: number;
  /** The first overlapping mesh and why, as of the last call that found one (sticky): the live run's answer to "who suspends the clip batch". */
  culprit: string | null;
  calls: number;
  /** Calls with candidates in the frustum and no overlap (the clip batch kept drawing). */
  clears: number;
  /** Calls that suspended the clip batch. */
  suspends: number;
  workMsTotal: number;
  workMsMax: number;
  instanceTestsTotal: number;
  cellsTotal: number;
}

/** Occupancy grid resolution over the viewport (GRID x GRID cells). */
const GRID = 32;

/** Tunables (tests pin the projection with no slack and a fine grid; the page uses the defaults). */
export interface ClipGuardOptions { grid?: number; memberSlack?: number; foreignSlack?: number; cellBudget?: number; trackBudget?: number }
/** World units added to a member's sphere. Its world matrix is brought current before it is read (addMember), so this only covers a loosely fitted geometry sphere and rounding. */
const MEMBER_SLACK = 1;
/** World units added to a foreign sphere (statics do not move; this covers rounding and a slightly loose geometry sphere). */
const FOREIGN_SLACK = 0.25;
/** Instance projections per call; an instanced pool its aggregate bounds cannot clear and that is bigger than what is left counts as overlapping. */
const INSTANCE_BUDGET = 4096;
/** Grid cells visited per call (marking members plus testing candidates); past it the call falls back to the frame-wide suspension. */
const CELL_BUDGET = 65536;
/** Pool instance data folded into bounds per call (a rebuild after a republish); one pool is always built per call if it is within POOL_BUILD_MAX, a second that would pass the budget waits for the next call. */
const POOL_REBUILD_BUDGET = 16384;
/** A pool bigger than this is never folded into bounds: it conflicts whenever it is in the frustum. */
const POOL_BUILD_MAX = 16384;
/**
 * The "behind" rule needs the foreign fragment's depth to be beyond the member's in the DEPTH BUFFER, not only in view distance. For a
 * 24-bit buffer one step is about d^2 / (near * 2^24) world units at distance d (the usual perspective depth quantisation), so the rule
 * demands a gap of BEHIND_STEPS steps at the foreign mesh's own (larger) distance. At the retail near plane (0.1) that is about 0.2 units at
 * 500, 5 at 1500 and nothing at the ranges objects are drawn at close up. The margin follows the resolution instead of a fixed cutoff
 * distance so the rule keeps working wherever it is sound; it assumes at least a 24-bit depth buffer and the conventional (not reversed or
 * logarithmic) depth mapping, which this renderer uses.
 */
/** Tracked meshes whose world matrix the local test refreshes before the frustum pass (live: 27 tracked); more than this and the call falls back to the frame-wide suspension. */
const TRACK_BUDGET = 2048;
const BEHIND_STEPS = 4;
const DEPTH_STEPS = 16777216;

// What the last overlap found, kept as numbers (the culprit string is built when read, never per frame).
const C_OVERLAP = 1, C_UNBOUNDED = 2, C_INSTANCE = 3, C_INSTANCE_BUDGET = 4, C_CELL_BUDGET = 5, C_POOL_BUDGET = 6, C_FB_ORTHO = 7, C_FB_MEMBER = 8, C_TRACK_BUDGET = 9;

interface PoolBounds { version: number; count: number; local: Float32Array; cx: number; cy: number; cz: number; r: number }

const _sphere = new THREE.Sphere();
const _m4 = new THREE.Matrix4();

export class ClipOrderGuard {
  private refs: Array<WeakRef<THREE.Mesh>> = [];
  private readonly seen = new WeakSet<THREE.Mesh>();
  private readonly frustum = new THREE.Frustum();
  private readonly projScreen = new THREE.Matrix4();
  /** How many meshes are tracked (tests, the debug report). */
  get tracked(): number { return this.refs.length; }

  /** A mesh just put in the clip band (prepareSurfaceMesh): kept when one of its materials draws order-dependently. */
  note(mesh: THREE.Mesh): void {
    // The render order is read per frame (conflict): a pool may set it after preparing the mesh (SceneryInstancePool).
    if (this.seen.has(mesh) || clipBandOrderFreeSlot(mesh.material)) return;
    this.seen.add(mesh);
    this.refs.push(new WeakRef(mesh));
  }

  /** Note every clip-band mesh already under `root` (prepareSurfaceMesh's test: a clip-list material), for those prepared before the install. */
  backfill(root: THREE.Object3D): void {
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const list = Array.isArray(m.material) ? m.material : [m.material];
      if (list.some((x) => x?.userData?.[CLIP_LIST_KEY] === true)) this.note(m);
    });
  }

  /**
   * Whether a tracked order-dependent clip-band mesh would be drawn by `camera` in `scene` now (prunes collected meshes), and, given the
   * batch's shown `members`, could share a pixel with one of them (see the header). Without `members`, or when the local test cannot run,
   * any such mesh in the frustum conflicts.
   */
  conflict(scene: THREE.Object3D, camera: THREE.Camera | null | undefined, members?: ClipMemberSource | null, exclude?: ((mesh: THREE.Mesh) => boolean) | null): boolean {
    this.excluded = exclude ?? null;
    try {
      if (!members) return this.conflicting(scene, camera, null) > 0;
      return this.conflictLocal(scene, camera, members);
    } finally { this.excluded = null; }
  }

  /** Meshes the registry manages itself (a character's parts draw after the clip batch): never candidates. Set around `conflict` only. */
  private excluded: ((mesh: THREE.Mesh) => boolean) | null = null;

  /** What the last `conflict` call measured (see ForeignDiagnostics). */
  diagnostics(): ForeignDiagnostics { return { ...this.diag, culprit: this.culpritText() }; }

  /** The sticky culprit: raw fields set by the frame, formatted only when read. */
  private culpritRef: WeakRef<THREE.Mesh> | null = null;
  private culpritCode = 0;
  private culpritIndex = 0;
  private culpritCount = 0;
  private setCulprit(m: THREE.Mesh, code: number, index = 0, count = 0): void {
    if (this.culpritRef?.deref() !== m) this.culpritRef = new WeakRef(m);
    this.culpritCode = code; this.culpritIndex = index; this.culpritCount = count;
  }
  private culpritText(): string | null {
    const m = this.culpritRef?.deref();
    if (!m) return null;
    const who = describeMesh(m);
    switch (this.culpritCode) {
      case C_OVERLAP: return `${who} [overlap]`;
      case C_UNBOUNDED: return `${who} [unbounded]`;
      case C_INSTANCE: return `${who} [overlap instance ${this.culpritIndex}/${this.culpritCount}]`;
      case C_INSTANCE_BUDGET: return `${who} [instance-budget ${this.culpritCount} instances]`;
      case C_CELL_BUDGET: return `${who} [budget: cells]`;
      case C_POOL_BUDGET: return `${who} [budget: pool ${this.culpritCount} instances]`;
      case C_FB_ORTHO: return `${who} [fallback: no perspective camera]`;
      case C_FB_MEMBER: return `${who} [fallback: a batch member has no usable bounds]`;
      case C_TRACK_BUDGET: return `${who} [budget: ${this.culpritCount} tracked meshes to refresh]`;
      default: return null;
    }
  }

  private readonly diag: ForeignDiagnostics = {
    mode: 'none', inFrustum: 0, overlapping: 0, members: 0, instanceTests: 0, cells: 0, workMs: 0, culprit: null,
    calls: 0, clears: 0, suspends: 0, workMsTotal: 0, workMsMax: 0, instanceTestsTotal: 0, cellsTotal: 0,
  };
  private readonly cand: THREE.Mesh[] = [];
  /** Per cell: the farthest depth of any member whose rectangle touches it, or -1 for none. */
  private readonly grid: number;
  private readonly memberSlack: number;
  private readonly foreignSlack: number;
  private readonly cellFar: Float32Array;
  private readonly cellBudget: number;
  private readonly trackBudget: number;
  /** Set by the local test around its frustum pass: bring each shown candidate's world matrix current first (budgeted). */
  private refreshing = false;
  private refreshLeft = 0;
  private refreshCount = 0;
  private refreshOver: THREE.Mesh | null = null;
  private cellsLeft = 0;
  private cellBlown = false;
  private budgetHit = false;
  private rebuildLeft = 0;
  private rebuilt = false;

  constructor(opts: ClipGuardOptions = {}) {
    this.grid = Math.max(1, Math.floor(opts.grid ?? GRID));
    this.memberSlack = opts.memberSlack ?? MEMBER_SLACK;
    this.foreignSlack = opts.foreignSlack ?? FOREIGN_SLACK;
    this.cellBudget = opts.cellBudget ?? CELL_BUDGET;
    this.trackBudget = opts.trackBudget ?? TRACK_BUDGET;
    this.cellFar = new Float32Array(this.grid * this.grid);
  }
  private readonly rect = new Float64Array(6);
  private readonly pools = new WeakMap<THREE.InstancedMesh, PoolBounds>();
  private memberCount = 0;
  private memberUnbounded = false;
  private instanceLeft = 0;
  private view: Float32Array | Float64Array | number[] = _m4.elements;
  private p00 = 1; private p11 = 1; private p02 = 0; private p12 = 0; private near = 0.1;
  private readonly addMember = (mesh: THREE.Mesh): void => {
    if (this.memberUnbounded || this.cellBlown) return;
    // This frame's matrix: the hook runs before three updates the scene, the batch draws from the updated one, and a part that was never
    // rendered (identity matrix) or jumped (a position correction, a teleport) would otherwise be bounded where it was, not where it draws.
    mesh.updateWorldMatrix(true, false);
    if (!meshSphere(mesh, _sphere)) { this.memberUnbounded = true; return; }
    this.memberCount++;
    this.mark(_sphere.center.x, _sphere.center.y, _sphere.center.z, _sphere.radius + this.memberSlack);
  };

  private conflictLocal(scene: THREE.Object3D, camera: THREE.Camera | null | undefined, members: ClipMemberSource): boolean {
    const d = this.diag;
    d.calls++;
    d.mode = 'none'; d.inFrustum = 0; d.overlapping = 0; d.members = 0; d.instanceTests = 0; d.cells = 0; d.workMs = 0;
    // The view matrix and projection the projection reads, current whatever the candidates' frustumCulled flags are.
    camera?.updateWorldMatrix(true, false);
    this.cellsLeft = this.cellBudget;
    const cand = this.cand;
    cand.length = 0;
    // The frustum pass reads each tracked mesh's world matrix: bring it current first (a static never rendered sits at the origin; a moved one
    // at its old place, and either could be wrongly in or out of the frustum), within a budget that falls back to the frame-wide suspension.
    this.refreshing = true; this.refreshLeft = this.trackBudget; this.refreshCount = 0; this.refreshOver = null;
    this.conflicting(scene, camera, cand);
    this.refreshing = false;
    const over = this.refreshOver as THREE.Mesh | null;
    this.refreshOver = null; // not held past the call
    if (over) {
      d.mode = 'fallback'; d.inFrustum = cand.length; d.overlapping = cand.length;
      this.setCulprit(over, C_TRACK_BUDGET, 0, this.refreshCount);
      d.suspends++;
      cand.length = 0;
      return true;
    }
    d.inFrustum = cand.length;
    if (cand.length === 0) return false;
    const t0 = typeof performance !== 'undefined' ? performance.now() : 0;
    let conflict: boolean;
    const persp = camera && (camera as THREE.PerspectiveCamera).isPerspectiveCamera === true;
    if (!persp) {
      d.mode = 'fallback'; d.overlapping = cand.length;
      this.setCulprit(cand[0], C_FB_ORTHO);
      conflict = true;
    } else {
      conflict = this.evaluate(camera as THREE.PerspectiveCamera, members, cand);
    }
    d.workMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
    d.workMsTotal += d.workMs;
    if (d.workMs > d.workMsMax) d.workMsMax = d.workMs;
    d.instanceTestsTotal += d.instanceTests;
    d.cells = this.cellBudget - this.cellsLeft;
    d.cellsTotal += d.cells;
    if (conflict) d.suspends++; else d.clears++;
    cand.length = 0;
    return conflict;
  }

  private evaluate(camera: THREE.PerspectiveCamera, members: ClipMemberSource, cand: THREE.Mesh[]): boolean {
    const d = this.diag;
    const pe = camera.projectionMatrix.elements;
    this.view = camera.matrixWorldInverse.elements;
    this.p00 = pe[0]; this.p11 = pe[5]; this.p02 = pe[8]; this.p12 = pe[9]; this.near = camera.near;
    this.cellFar.fill(-1);
    this.memberCount = 0;
    this.memberUnbounded = false;
    this.instanceLeft = INSTANCE_BUDGET;
    this.cellsLeft = this.cellBudget;
    this.cellBlown = false;
    this.rebuildLeft = POOL_REBUILD_BUDGET;
    this.rebuilt = false;
    members.forEachShown(this.addMember);
    d.members = this.memberCount;
    d.mode = 'local';
    if (this.memberUnbounded || this.cellBlown) {
      d.mode = 'fallback'; d.overlapping = cand.length;
      this.setCulprit(cand[0], this.memberUnbounded ? C_FB_MEMBER : C_CELL_BUDGET);
      return true;
    }
    if (this.memberCount === 0) return false;
    let hits = 0;
    for (let i = 0; i < cand.length; i++) {
      const code = this.overlaps(cand[i]);
      if (code === 0) continue;
      if (hits++ === 0) this.setCulprit(cand[i], code, this.foundIndex, this.foundCount);
    }
    d.overlapping = hits;
    return hits > 0;
  }

  private foundIndex = 0;
  private foundCount = 0;

  /** 0: the mesh cannot share a pixel with a member; else the reason code it may (C_*; the detail in foundIndex / foundCount). */
  private overlaps(m: THREE.Mesh): number {
    const behindOk = depthTestsNearest(m.material);
    // This frame's world matrix, as for the members (the frustum pass that picked the candidate read the last rendered one): a static that
    // was never rendered (identity) or moved is bounded where it draws. An InstancedMesh's pool matrix too; its per-instance data is
    // current by instanceMatrix.version (poolBounds), so only the pool's own matrix could lag.
    m.updateWorldMatrix(true, false);
    const inst = m as THREE.InstancedMesh;
    if (inst.isInstancedMesh) return this.instancedOverlaps(inst, behindOk);
    if (!meshSphere(m, _sphere)) return C_UNBOUNDED;
    return this.hits(_sphere.center.x, _sphere.center.y, _sphere.center.z, _sphere.radius + this.foreignSlack, behindOk) ? (this.budgetHit ? C_CELL_BUDGET : C_OVERLAP) : 0;
  }

  private instancedOverlaps(m: THREE.InstancedMesh, behindOk: boolean): number {
    const count = Math.min(m.count, m.instanceMatrix?.count ?? 0);
    if (count <= 0) return 0;
    if (!m.geometry) return C_UNBOUNDED;
    const g = m.geometry;
    if (g.boundingSphere === null) g.computeBoundingSphere();
    const gs = g.boundingSphere;
    if (!gs || !(gs.radius >= 0) || !Number.isFinite(gs.radius)) return C_UNBOUNDED;
    const b = this.poolBounds(m, gs, count);
    if (b === null) { this.foundCount = count; return C_POOL_BUDGET; }
    const W = m.matrixWorld;
    const scale = W.getMaxScaleOnAxis();
    // The pool's aggregate sphere (from its own instance data, current for this instanceMatrix version) clears the whole pool first.
    _sphere.center.set(b.cx, b.cy, b.cz).applyMatrix4(W);
    if (!this.hits(_sphere.center.x, _sphere.center.y, _sphere.center.z, b.r * scale + this.foreignSlack, behindOk)) return 0;
    if (this.budgetHit) return C_CELL_BUDGET;
    if (count > this.instanceLeft) { this.foundCount = count; return C_INSTANCE_BUDGET; }
    this.instanceLeft -= count;
    this.diag.instanceTests += count;
    const l = b.local;
    const e = W.elements;
    for (let i = 0; i < count; i++) {
      const x = l[i * 4], y = l[i * 4 + 1], z = l[i * 4 + 2];
      const wx = e[0] * x + e[4] * y + e[8] * z + e[12];
      const wy = e[1] * x + e[5] * y + e[9] * z + e[13];
      const wz = e[2] * x + e[6] * y + e[10] * z + e[14];
      if (this.hits(wx, wy, wz, l[i * 4 + 3] * scale + this.foreignSlack, behindOk)) {
        if (this.budgetHit) return C_CELL_BUDGET;
        this.foundIndex = i; this.foundCount = count;
        return C_INSTANCE;
      }
    }
    return 0;
  }

  /** Per-instance local spheres (centre and radius in the pool's own space) and their aggregate, rebuilt when the pool's instance data changes. */
  private poolBounds(m: THREE.InstancedMesh, gs: THREE.Sphere, count: number): PoolBounds | null {
    const v = m.instanceMatrix.version;
    let b = this.pools.get(m);
    if (b && b.version === v && b.count === count) return b;
    // A rebuild costs O(count): never for a huge pool, and a second one that would pass the per-call budget waits for the next call.
    if (count > POOL_BUILD_MAX || (this.rebuilt && count > this.rebuildLeft)) return null;
    this.rebuilt = true;
    this.rebuildLeft -= count;
    const a = m.instanceMatrix.array;
    const local = new Float32Array(count * 4);
    let x0 = Infinity, y0 = Infinity, z0 = Infinity, x1 = -Infinity, y1 = -Infinity, z1 = -Infinity;
    for (let i = 0; i < count; i++) {
      const o = i * 16;
      const sx = Math.hypot(a[o], a[o + 1], a[o + 2]), sy = Math.hypot(a[o + 4], a[o + 5], a[o + 6]), sz = Math.hypot(a[o + 8], a[o + 9], a[o + 10]);
      const cx = a[o] * gs.center.x + a[o + 4] * gs.center.y + a[o + 8] * gs.center.z + a[o + 12];
      const cy = a[o + 1] * gs.center.x + a[o + 5] * gs.center.y + a[o + 9] * gs.center.z + a[o + 13];
      const cz = a[o + 2] * gs.center.x + a[o + 6] * gs.center.y + a[o + 10] * gs.center.z + a[o + 14];
      const r = gs.radius * Math.max(sx, sy, sz);
      local[i * 4] = cx; local[i * 4 + 1] = cy; local[i * 4 + 2] = cz; local[i * 4 + 3] = r;
      if (cx - r < x0) x0 = cx - r; if (cx + r > x1) x1 = cx + r;
      if (cy - r < y0) y0 = cy - r; if (cy + r > y1) y1 = cy + r;
      if (cz - r < z0) z0 = cz - r; if (cz + r > z1) z1 = cz + r;
    }
    const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    // A sphere around the box's centre holding every instance sphere (the box's half diagonal).
    const r = Math.hypot(x1 - x0, y1 - y0, z1 - z0) / 2;
    b = { version: v, count, local, cx, cy, cz, r };
    this.pools.set(m, b);
    return b;
  }

  /**
   * Project a world sphere to the occupancy grid: fills `rect` with [gx0, gy0, gx1, gy1, nearDepth, farDepth] and returns true, or
   * false when it draws nothing (wholly behind the near plane or off the viewport).
   */
  private project(cx: number, cy: number, cz: number, r: number): boolean {
    const t = this.view;
    const vx = t[0] * cx + t[4] * cy + t[8] * cz + t[12];
    const vy = t[1] * cx + t[5] * cy + t[9] * cz + t[13];
    const d = -(t[2] * cx + t[6] * cy + t[10] * cz + t[14]);
    const far = d + r;
    if (far < this.near) return false;
    const nearD = Math.max(d - r, this.near);
    // x / depth over the box [vx - r, vx + r] x [nearD, far] is monotone in each variable: its extremes are at the corners.
    const fx0 = Math.min((vx - r) / nearD, (vx - r) / far), fx1 = Math.max((vx + r) / nearD, (vx + r) / far);
    const fy0 = Math.min((vy - r) / nearD, (vy - r) / far), fy1 = Math.max((vy + r) / nearD, (vy + r) / far);
    let nx0 = this.p00 * fx0 - this.p02, nx1 = this.p00 * fx1 - this.p02;
    let ny0 = this.p11 * fy0 - this.p12, ny1 = this.p11 * fy1 - this.p12;
    if (nx0 > nx1) { const s = nx0; nx0 = nx1; nx1 = s; }
    if (ny0 > ny1) { const s = ny0; ny0 = ny1; ny1 = s; }
    const R = this.rect;
    if (!Number.isFinite(nx0 + nx1 + ny0 + ny1 + far)) {
      // Not computable: occupy / test the whole viewport at depth 0 .. infinity (never provably behind).
      R[0] = 0; R[1] = 0; R[2] = this.grid - 1; R[3] = this.grid - 1; R[4] = -Infinity; R[5] = Infinity;
      return true;
    }
    if (nx1 < -1 || nx0 > 1 || ny1 < -1 || ny0 > 1) return false;
    const G = this.grid;
    R[0] = cellOf(nx0, G); R[1] = cellOf(ny0, G); R[2] = cellOf(nx1, G); R[3] = cellOf(ny1, G);
    R[4] = d - r; R[5] = far;
    return true;
  }

  /** Occupy the cells a member's sphere may touch, remembering the farthest member depth in each. */
  private mark(cx: number, cy: number, cz: number, r: number): void {
    if (!this.project(cx, cy, cz, r)) return;
    const R = this.rect, far = R[5];
    const cells = (R[2] - R[0] + 1) * (R[3] - R[1] + 1);
    if (cells > this.cellsLeft) { this.cellBlown = true; return; }
    this.cellsLeft -= cells;
    for (let y = R[1]; y <= R[3]; y++) for (let x = R[0]; x <= R[2]; x++) {
      const i = y * this.grid + x;
      if (this.cellFar[i] < far) this.cellFar[i] = far;
    }
  }

  /** Whether a foreign sphere may share a pixel with an occupied cell it is not provably behind. */
  private hits(cx: number, cy: number, cz: number, r: number, behindOk: boolean): boolean {
    this.budgetHit = false;
    if (!this.project(cx, cy, cz, r)) return false;
    const R = this.rect, nearD = R[4];
    const cells = (R[2] - R[0] + 1) * (R[3] - R[1] + 1);
    // Out of cell budget: not tested, so it may overlap (the caller reports the budget as the reason).
    if (cells > this.cellsLeft) { this.budgetHit = true; return true; }
    this.cellsLeft -= cells;
    // Behind by more than the depth buffer can resolve (see BEHIND_STEPS).
    const behind = behindOk ? nearD - BEHIND_STEPS * nearD * nearD / (this.near * DEPTH_STEPS) : Infinity;
    for (let y = R[1]; y <= R[3]; y++) for (let x = R[0]; x <= R[2]; x++) {
      const f = this.cellFar[y * this.grid + x];
      if (f < 0) continue;
      if (behindOk && behind > f) continue;
      return true;
    }
    return false;
  }

  /** As `conflict`, but counts every such mesh (stopping at the first when `out` is null) and collects them into `out` (diagnostics). */
  conflicting(scene: THREE.Object3D, camera: THREE.Camera | null | undefined, out: THREE.Mesh[] | null): number {
    if (this.refs.length === 0) return 0;
    let frustum: THREE.Frustum | null = null;
    let w = 0;
    let hits = 0;
    for (let i = 0; i < this.refs.length; i++) {
      const m = this.refs[i].deref();
      if (!m) continue;
      this.refs[w++] = this.refs[i];
      if ((hits > 0 && !out) || m.renderOrder !== CLIP_LIST_RENDER_ORDER || clipBandOrderFreeSlot(m.material)) continue;
      if (this.excluded !== null && this.excluded(m)) continue;
      if (!shownUnder(m, scene)) continue;
      if (camera) {
        if (!m.layers.test(camera.layers)) continue;
        if ((m as THREE.InstancedMesh).isInstancedMesh && (m as THREE.InstancedMesh).count <= 0) continue;
        if (m.frustumCulled) {
          if (this.refreshing) {
            this.refreshCount++;
            if (this.refreshLeft-- > 0) m.updateWorldMatrix(true, false);
            else if (this.refreshOver === null) this.refreshOver = m;
          }
          if (!frustum) frustum = this.frustumOf(camera);
          if (!frustum.intersectsObject(m)) continue;
        }
      }
      hits++;
      out?.push(m);
    }
    this.refs.length = w;
    return hits;
  }

  private frustumOf(camera: THREE.Camera): THREE.Frustum {
    // This frame's camera (render() updates it again, to the same values): the pre-draw hook runs after the camera has moved.
    camera.updateWorldMatrix(true, false);
    this.projScreen.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    return this.frustum.setFromProjectionMatrix(this.projScreen, camera.coordinateSystem);
  }
}

/** The cell index (0 .. grid - 1) of an NDC coordinate, clamped to the viewport. */
function cellOf(ndc: number, grid: number): number {
  const c = Math.floor((ndc + 1) * 0.5 * grid);
  return c < 0 ? 0 : c >= grid ? grid - 1 : c;
}

/** A mesh's world bounding sphere into `out`; false when it has none to trust (skinned, morphing, empty or non-finite geometry). */
function meshSphere(m: THREE.Mesh, out: THREE.Sphere): boolean {
  const g = m.geometry;
  if (!g || (m as THREE.SkinnedMesh).isSkinnedMesh) return false;
  if (m.morphTargetInfluences && m.morphTargetInfluences.length > 0) return false;
  if (g.boundingSphere === null) g.computeBoundingSphere();
  const s = g.boundingSphere;
  if (!s || !(s.radius >= 0) || !Number.isFinite(s.radius) || !Number.isFinite(s.center.x + s.center.y + s.center.z)) return false;
  out.copy(s).applyMatrix4(m.matrixWorld);
  return Number.isFinite(out.radius);
}

/** Every material depth-tests LESS or LEQUAL (so a fragment behind an already drawn depth-writing one is rejected). */
function depthTestsNearest(material: THREE.Material | THREE.Material[] | null | undefined): boolean {
  if (!material) return false;
  const list = Array.isArray(material) ? material : [material];
  for (const x of list) {
    if (!x) continue;
    if (!x.depthTest || (x.depthFunc !== THREE.LessEqualDepth && x.depthFunc !== THREE.LessDepth)) return false;
  }
  return true;
}

/** A mesh's identity for the culprit report: its ancestor names (nearest first), instance count and world position. */
function describeMesh(m: THREE.Mesh): string {
  const chain: string[] = [];
  for (let p: THREE.Object3D | null = m; p && chain.length < 6; p = p.parent) chain.push(p.name || p.type);
  const inst = (m as THREE.InstancedMesh).isInstancedMesh ? ` x${(m as THREE.InstancedMesh).count}` : '';
  const e = m.matrixWorld.elements;
  return `${chain.join(' < ')}${inst} @(${e[12].toFixed(0)},${e[13].toFixed(0)},${e[14].toFixed(0)})`;
}

/** `o` is under `root` with every node on the way visible (three draws nothing below a hidden node). */
function shownUnder(o: THREE.Object3D, root: THREE.Object3D): boolean {
  for (let p: THREE.Object3D | null = o; p !== null; p = p.parent) {
    if (!p.visible) return false;
    if (p === root) return true;
  }
  return false;
}

/** Route MaterialFactory's clip-band hook to `guard` (one guard per page; a later install replaces it). Returns the uninstall. */
export function installClipOrderGuard(guard: ClipOrderGuard): () => void {
  const fn = (mesh: THREE.Mesh): void => guard.note(mesh);
  clipBandMeshHooks.noted = fn;
  return () => { if (clipBandMeshHooks.noted === fn) clipBandMeshHooks.noted = null; };
}

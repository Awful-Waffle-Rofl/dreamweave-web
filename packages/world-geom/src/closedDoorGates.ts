/**
 * DreamWeave perf (W3, owner decision 2026-12-19): a CLOSED, opaque door blocks the building doorway it stands in, and the rooms behind that doorway are not drawn from outside.
 *
 * Port of the three.js client's "rule 1" (fdf0e334 dreamweave/world/doorwayDoors.ts; design note docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md), re-seated on the
 * three-free records so it acts at the GATE level, like the far-interior rule (buildingGates.ts: whole cells dropped from the surface-cell pass), and NOT as a per-part cull. It reads
 * nothing of doorwayCull.ts or its flood: the cull may be off and this rule still holds.
 *
 * A door is a server object with ObjectDescriptionFlag.Door. Its open or closed state is its motion: the On / Off substate the server sends (CreateObject's initial motion, or a live
 * movement event) and the swing between the two. During a swing the Ethereal animation hook flips PhysicsState.Ethereal (EtherealHook @ 00526bc0 -> CPhysicsObj::set_ethereal @ 00511c40),
 * and ACE sends SetState with the same bit. A door counts as CLOSED only on positive evidence: its motion table is loaded, no motion is pending or playing, it rests in Off and it is
 * not Ethereal. Anything else (an On door, a swing, a door whose animation has not streamed in, a door a player holds open) is OPEN. Open is immediate (the first frame of an On
 * motion, or of any swing); closed needs the state to hold for DOOR_CLOSE_AFTER_FRAMES updates in a row (hysteresis).
 *
 * A door is paired with every gate whose doorway polygon it stands in: its origin is near the polygon's plane and inside the polygon's bounds. Pairing uses the door's position only,
 * so a door that is open (or has never been seen closed) is still a door OF the gate and keeps it open. A gate counts as BLOCKED only when it has at least one paired door, every
 * paired door is closed, opaque and has its geometry resident, and the paired doors' boxes cover every vertex of the doorway polygon (a door narrower than its doorway, or a wall-less
 * arch, never blocks). A gate whose punch is incomplete (a doorway polygon unresolved or skipped), or whose polygons do not share one plane, is never paired. An unpaired gate is
 * never blocked.
 *
 * What a blocked gate does is decided by applySurfaceCellVisibility (buildingGates.ts, `SurfaceView.closedDoorGates`): the doorway's punch stays (the door itself is held to the punch),
 * the door's own parts stay, and the ENTRY cells (`BuildingGate.entryCells`, the cells that open onto the doorway) stay; every other cell the gate reached is dropped unless another
 * open gate of the block reaches it. The entry cells are kept because killing them changed 31-92 px at the jambs in the three.js A/B (the door's own cell wall is seen past the leaf's
 * edge at an oblique angle).
 */

/** Updates in a row a door must read closed before it counts as closed (opening is immediate). */
export const DOOR_CLOSE_AFTER_FRAMES = 2;

/** MotionCommand low 16 bits: On = 0x4000000b, Off = 0x4000000c (animation/MotionCommands.ts). */
export const MOTION_ON_LOW = 0x000b;
export const MOTION_OFF_LOW = 0x000c;

/** A door's origin may stand this far (m) from its doorway polygon's plane to pair with it. */
export const DOOR_PAIR_PLANE_TOL = 0.75;
/** ... and this far (m) outside the polygon's in-plane bounds (a door's origin is its hinge, on the frame). */
export const DOOR_PAIR_BOUNDS_MARGIN = 1.0;
/** A paired door covers a doorway vertex when it lies inside the door's own box grown by this much (m) on every side. */
export const DOOR_COVER_MARGIN = 0.3;
/** Every vertex of a doorway polygon must lie this close (m) to the polygon's plane, or the gate is not paired at all. */
const FOOTPRINT_PLANE_TOL = 0.2;

/** A door's Setup as the rule reads it: its box in the root's local frame (renderer Y-up axes, ObjScale 1) and whether it lets the scene behind it show. */
export interface DoorGeometry {
  /** [minX, minY, minZ, maxX, maxY, maxZ]. */
  box: ArrayLike<number>;
  /** Any drawn part's surface is blended, alpha-tested or clip-mapped (see `surfaceSeeThrough`). */
  seeThrough: boolean;
  /**
   * [axis (0 x, 2 z: the leaf's thickness), a0, a1, b0 (y), b1, d0, d1]: a rectangle of the leaf's face filled by surfaces looking both ways, and the depths (along the axis)
   * those surfaces lie between (doorGeometry.ts). Null / absent: not known.
   */
  cover?: ArrayLike<number> | null;
}

/** What the host reads of one door (all raw; the classification is here). `pos` / `quat` / `scale` are the root's pose in the renderer's Y-up frame (an ObjectRecord's), read at update time. */
export interface DoorProbe {
  guid: number;
  /** PhysicsState Ethereal is set, or a collision check is holding it open (CHECK_ETHEREAL). */
  ethereal: boolean;
  /** Its motion table is loaded and its animation sequence exists. */
  motionKnown: boolean;
  /** A CreateObject / movement state is waiting for the animation to stream in. */
  pending: boolean;
  /** A motion is playing or queued, or a node is held for a streaming animation. */
  moving: boolean;
  /** The current substate's low 16 bits (MOTION_ON_LOW / MOTION_OFF_LOW for a door). */
  substate: number;
  /** x, y, z. */
  pos: ArrayLike<number>;
  /** x, y, z, w. */
  quat: ArrayLike<number>;
  /** ObjScale. */
  scale: number;
  /** Null while the Setup's geometry is not resident (a streamed-DAT miss): the door never blocks. */
  geometry: DoorGeometry | null;
  /** The door's live look is see-through (a translucency written on it, a hidden part): it never blocks. */
  liveSeeThrough: boolean;
  /** The door's Setup, and the part frames it is posed with (AC axes, model-local; read only while it reads closed). Null / absent: the parts stand at the Resting placement. */
  setupId?: number;
  pose?: ArrayLike<{ origin: { x: number; y: number; z: number }; orientation: { w: number; x: number; y: number; z: number } } | null | undefined> | null;
}

/** A door at rest in Off with nothing pending, playing or holding it open (the raw state, before hysteresis). */
export function doorRawClosed(p: Pick<DoorProbe, 'ethereal' | 'motionKnown' | 'pending' | 'moving' | 'substate'>): boolean {
  return p.motionKnown && !p.pending && !p.moving && !p.ethereal && p.substate === MOTION_OFF_LOW;
}

/** SurfaceType bits (dat-parser Surface.ts), repeated so this module imports nothing. */
const SURF_CLIP_MAP = 0x4;
const SURF_TRANSLUCENT = 0x10;
const SURF_ALPHA = 0x100;
const SURF_INV_ALPHA = 0x200;
const SURF_ADDITIVE = 0x10000;

/**
 * Whether one DAT surface lets the scene behind it show: any blend or cut-out bit (Translucent, Alpha, InvAlpha, Additive) or a clip-map (retail's clipmap surfaces: a grate's holes).
 * Conservative on purpose: a Translucent-only surface may still be opaque, but a door that reads see-through merely never blocks.
 */
export function surfaceSeeThrough(type: number): boolean {
  return (type & (SURF_CLIP_MAP | SURF_TRANSLUCENT | SURF_ALPHA | SURF_INV_ALPHA | SURF_ADDITIVE)) !== 0;
}

/** A doorway polygon's geometry in the renderer's Y-up world frame: its distinct vertices and the plane they share. */
export interface GateFootprint {
  /** x, y, z per distinct vertex. */
  verts: Float64Array;
  nx: number; ny: number; nz: number; d: number;
  /** In-plane axes and the polygon's extent along them. */
  ux: number; uy: number; uz: number; vx: number; vy: number; vz: number;
  uMin: number; uMax: number; vMin: number; vMax: number;
}

const footprints = new WeakMap<object, GateFootprint | null>();

/**
 * The footprint of a punch's triangles (world coordinates, 9 numbers per triangle: `DoorwayPunch.tris`). Null when the triangles are degenerate or do not share one plane (a gate with
 * doorway polygons in more than one plane is never paired). Cached per key.
 */
export function gateFootprint(key: object, tris: Float64Array | null | undefined): GateFootprint | null {
  if (footprints.has(key)) return footprints.get(key)!;
  const fp = tris ? buildFootprint(tris) : null;
  footprints.set(key, fp);
  return fp;
}

function buildFootprint(tris: Float64Array): GateFootprint | null {
  // The plane of the first triangle with area.
  let nx = 0, ny = 0, nz = 0;
  for (let t = 0; t + 8 < tris.length; t += 9) {
    const ax = tris[t + 3] - tris[t], ay = tris[t + 4] - tris[t + 1], az = tris[t + 5] - tris[t + 2];
    const bx = tris[t + 6] - tris[t], by = tris[t + 7] - tris[t + 1], bz = tris[t + 8] - tris[t + 2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
    const len = Math.hypot(cx, cy, cz);
    if (len > 1e-6) { nx = cx / len; ny = cy / len; nz = cz / len; break; }
  }
  if (nx === 0 && ny === 0 && nz === 0) return null;
  const d = -(nx * tris[0] + ny * tris[1] + nz * tris[2]);
  // Distinct vertices (a triangle fan repeats its first vertex).
  const vs: number[] = [];
  for (let i = 0; i + 2 < tris.length; i += 3) {
    const x = tris[i], y = tris[i + 1], z = tris[i + 2];
    if (Math.abs(nx * x + ny * y + nz * z + d) > FOOTPRINT_PLANE_TOL) return null;
    let dup = false;
    for (let k = 0; k < vs.length; k += 3) if (Math.abs(vs[k] - x) < 1e-6 && Math.abs(vs[k + 1] - y) < 1e-6 && Math.abs(vs[k + 2] - z) < 1e-6) { dup = true; break; }
    if (!dup) vs.push(x, y, z);
  }
  // In-plane axes: u = up x n (horizontal along the doorway), v = n x u. The renderer's up is +Y: u = (0,1,0) x n = (nz, 0, -nx).
  let ux = nz, uy = 0, uz = -nx;
  let ul = Math.hypot(ux, uy, uz);
  if (ul < 1e-6) { ux = 1; uy = 0; uz = 0; ul = 1; } // a horizontal doorway: any axis
  ux /= ul; uy /= ul; uz /= ul;
  const vx = ny * uz - nz * uy, vy = nz * ux - nx * uz, vz = nx * uy - ny * ux;
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (let k = 0; k < vs.length; k += 3) {
    const u = ux * vs[k] + uy * vs[k + 1] + uz * vs[k + 2];
    const v = vx * vs[k] + vy * vs[k + 1] + vz * vs[k + 2];
    if (u < uMin) uMin = u;
    if (u > uMax) uMax = u;
    if (v < vMin) vMin = v;
    if (v > vMax) vMax = v;
  }
  return { verts: Float64Array.from(vs), nx, ny, nz, d, ux, uy, uz, vx, vy, vz, uMin, uMax, vMin, vMax };
}

/** Whether a point stands in a doorway: near its plane and inside its in-plane bounds, both with the pairing margins. */
export function pointPairsWithFootprint(fp: GateFootprint, x: number, y: number, z: number,
  planeTol = DOOR_PAIR_PLANE_TOL, margin = DOOR_PAIR_BOUNDS_MARGIN): boolean {
  if (Math.abs(fp.nx * x + fp.ny * y + fp.nz * z + fp.d) > planeTol) return false;
  const u = fp.ux * x + fp.uy * y + fp.uz * z, v = fp.vx * x + fp.vy * y + fp.vz * z;
  return u >= fp.uMin - margin && u <= fp.uMax + margin && v >= fp.vMin - margin && v <= fp.vMax + margin;
}

/**
 * How far (m, the largest excess on any axis) a world point lies outside a door's box, the box in the root's local frame, carried by the root's pose (rotation `q` about the origin `pos`,
 * then `scale`). 0 when it is inside.
 */
export function doorBoxGap(box: ArrayLike<number>, pos: ArrayLike<number>, q: ArrayLike<number>, scale: number, x: number, y: number, z: number): number {
  // local = conj(q) * (p - pos) / scale
  const dx = x - pos[0], dy = y - pos[1], dz = z - pos[2];
  const qx = -q[0], qy = -q[1], qz = -q[2], qw = q[3];
  // t = 2 * cross(q.xyz, d); rotated = d + qw * t + cross(q.xyz, t)
  const tx = 2 * (qy * dz - qz * dy), ty = 2 * (qz * dx - qx * dz), tz = 2 * (qx * dy - qy * dx);
  const inv = scale > 1e-9 ? 1 / scale : 1;
  const lx = (dx + qw * tx + (qy * tz - qz * ty)) * inv;
  const ly = (dy + qw * ty + (qz * tx - qx * tz)) * inv;
  const lz = (dz + qw * tz + (qx * ty - qy * tx)) * inv;
  return Math.max(0, box[0] - lx, lx - box[3], box[1] - ly, ly - box[4], box[2] - lz, lz - box[5]);
}

/** A gate as the tracker reads it: any object (its footprint is read through `footprintOf`). */
export type DoorGateKey = object;

interface DoorEntry<G> {
  probe: DoorProbe;
  /** Consecutive updates the raw state read closed. */
  closedFrames: number;
  /** The gates this door pairs with, from the pairing generation below. */
  pairs: G[];
  pairGeneration: number;
  seeThrough: boolean;
  /** `updates` of the latest update that listed this door in `blockedDoors`. */
  listedAt: number;
}

/** The tracker's counters for the latest update (stats and the live reports). */
export interface DoorStats {
  doors: number;
  /** Doors whose hysteresis says closed. */
  closedDoors: number;
  /** Doors paired with at least one gate. */
  pairedDoors: number;
  /** Closed doors that are see-through or whose geometry is missing (they never block). */
  seeThroughDoors: number;
  /** Gates blocked this update. */
  blockedGates: number;
}

/**
 * Per-frame door state, pairing and hysteresis. `update` fills `blocked` with the gates that are blocked. `footprintOf` answers a gate's doorway footprint (null: never paired); `gatesOf`
 * lists the gates to pair against (called only when a door needs pairing for a new `generation`).
 */
export class DoorTracker<G extends DoorGateKey = DoorGateKey> {
  /** Updates a door must read closed in a row (tests lower it to prove the hysteresis matters). */
  closeAfterFrames = DOOR_CLOSE_AFTER_FRAMES;
  readonly stats: DoorStats = { doors: 0, closedDoors: 0, pairedDoors: 0, seeThroughDoors: 0, blockedGates: 0 };
  private readonly entries = new Map<number, DoorEntry<G>>();
  private readonly gateDoors = new Map<G, DoorEntry<G>[]>();
  private readonly pool: DoorEntry<G>[][] = [];
  private readonly live = new Set<number>();
  /** The gates blocked by the latest update. */
  readonly blocked = new Set<G>();
  /** The doors of the blocked gates (each once): the indoor view's backdrop clip reads their leaves (backdropDoors.ts). */
  readonly blockedDoors: DoorProbe[] = [];
  /** Entries of `blockedDoors` in use (the array is not shortened, so a steady frame allocates nothing for it). */
  blockedDoorCount = 0;
  private updates = 0;
  /** Per blocked gate: the worst doorway vertex's distance (m) outside the closed doors' boxes (0 = fully inside; at most DOOR_COVER_MARGIN). The live reports read it: the pixels a gap lets through. */
  readonly gaps = new Map<G, number>();

  clear(): void {
    this.entries.clear(); this.gateDoors.clear(); this.blocked.clear(); this.gaps.clear(); this.blockedDoorCount = 0;
    const st = this.stats;
    st.doors = 0; st.closedDoors = 0; st.pairedDoors = 0; st.seeThroughDoors = 0; st.blockedGates = 0;
  }

  update(
    probes: readonly DoorProbe[], gatesOf: () => Iterable<G>, generation: number, footprintOf: (g: G) => GateFootprint | null,
  ): void {
    this.blocked.clear(); this.gaps.clear(); this.blockedDoorCount = 0; this.updates++;
    const st = this.stats;
    st.doors = probes.length; st.closedDoors = 0; st.pairedDoors = 0; st.seeThroughDoors = 0; st.blockedGates = 0;
    // 1. Hysteresis: open at once, closed after the raw state has held.
    const live = this.live; live.clear();
    for (const p of probes) {
      live.add(p.guid);
      let e = this.entries.get(p.guid);
      if (!e) { e = { probe: p, closedFrames: 0, pairs: [], pairGeneration: -1, seeThrough: false, listedAt: 0 }; this.entries.set(p.guid, e); }
      e.probe = p;
      if (doorRawClosed(p)) e.closedFrames++; else e.closedFrames = 0;
    }
    if (this.entries.size !== probes.length) for (const g of [...this.entries.keys()]) if (!live.has(g)) this.entries.delete(g);
    // 2. Pairing (cached per generation), by position alone: an open door is still a door of its gate.
    let gates: G[] | null = null;
    for (const e of this.entries.values()) {
      if (e.pairGeneration === generation) continue;
      e.pairs.length = 0;
      gates ??= [...gatesOf()];
      const o = e.probe.pos;
      for (const g of gates) {
        const fp = footprintOf(g);
        if (fp && pointPairsWithFootprint(fp, o[0], o[1], o[2])) e.pairs.push(g);
      }
      e.pairGeneration = generation;
    }
    // 3. Gate -> every door paired with it.
    for (const l of this.gateDoors.values()) { l.length = 0; this.pool.push(l); }
    this.gateDoors.clear();
    for (const e of this.entries.values()) {
      if (e.closedFrames >= this.closeAfterFrames) {
        st.closedDoors++;
        e.seeThrough = e.probe.liveSeeThrough || e.probe.geometry === null || e.probe.geometry.seeThrough;
        if (e.seeThrough) st.seeThroughDoors++;
      }
      if (e.pairs.length > 0) st.pairedDoors++;
      for (const g of e.pairs) {
        let l = this.gateDoors.get(g);
        if (!l) { l = this.pool.pop() ?? []; this.gateDoors.set(g, l); }
        l.push(e);
      }
    }
    // 4. A gate is blocked when every paired door is closed and opaque and together they cover its doorway.
    for (const [g, list] of this.gateDoors) {
      const fp = footprintOf(g);
      if (!fp) continue;
      let all = true;
      for (const e of list) if (e.closedFrames < this.closeAfterFrames || e.seeThrough) { all = false; break; }
      if (!all) continue;
      // Covered when every doorway vertex lies inside some door's box (grown by DOOR_COVER_MARGIN).
      let covered = true, worst = 0;
      for (let k = 0; k < fp.verts.length && covered; k += 3) {
        let best = Infinity;
        for (const e of list) {
          const p = e.probe;
          best = Math.min(best, doorBoxGap(p.geometry!.box, p.pos, p.quat, p.scale, fp.verts[k], fp.verts[k + 1], fp.verts[k + 2]));
        }
        if (best > DOOR_COVER_MARGIN) covered = false;
        if (best > worst) worst = best;
      }
      if (!covered) continue;
      this.blocked.add(g); this.gaps.set(g, worst);
      for (const e of list) if (e.listedAt !== this.updates) { e.listedAt = this.updates; this.blockedDoors[this.blockedDoorCount++] = e.probe; }
      st.blockedGates++;
    }
  }
}

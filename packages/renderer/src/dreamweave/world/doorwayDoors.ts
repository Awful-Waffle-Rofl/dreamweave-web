/**
 * DreamWeave perf (rule 1 of the doorway occlusion candidate; design:
 * docs/superpowers/specs/2026-12-06-doorway-occlusion-design.md): a CLOSED, opaque door blocks the doorway it stands in.
 *
 * A door is a server object with ObjectDescriptionFlag.Door (ServerObjectManager.collectDoors). Its open or closed state is
 * its motion: the On / Off substate the server sends (CreateObject's initial motion, or a live movement event) and the swing
 * (the link animation between the two). During a swing the Ethereal animation hook flips PhysicsState.Ethereal (EtherealHook
 * @ 00526bc0 -> CPhysicsObj::set_ethereal @ 00511c40), and ACE sends SetState with the same bit. A door counts as CLOSED
 * only on positive evidence: its motion table is loaded, no motion is pending or playing, it rests in Off and it is not
 * Ethereal. Anything else (an On door, a swing, a door whose animation has not streamed in, a door a player holds open) is
 * OPEN. Open is immediate (the first frame of an On motion, or of any swing); closed needs the state to hold for
 * DOOR_CLOSE_AFTER_FRAMES updates in a row (hysteresis: it opens at once and closes only after the swing has finished).
 *
 * A door is paired with the building gate whose doorway polygon it stands in: its origin is near the polygon's plane and
 * inside the polygon's bounds. A gate counts as BLOCKED only when it has at least one paired door, every paired door is
 * closed and opaque, and the paired doors' boxes cover every vertex of the doorway polygon (so a door narrower than its
 * doorway, or a wall-less arch, never blocks). A door is see-through when any of its drawn part materials is
 * transparent, has opacity under 1, alphaTest above 0, alphaToCoverage or is a clip-list surface (retail's clipmap
 * surfaces), or when its setup is in DOOR_SEE_THROUGH_SETUP_IDS. An unpaired gate is never blocked.
 *
 * What a blocked gate does is decided by doorwayRectCull.ts: the doorway's punch stays (the door itself is a server object
 * held to the punch, objectClip.ts, and draws only through it), the door's own parts stay, and every wall, furniture mesh
 * and other object part behind it loses its rectangle.
 */
import * as THREE from 'three';
import { CLIP_LIST_KEY } from '../../models/RetailLighting.js';

/** Updates in a row a door must read closed before it counts as closed (opening is immediate). */
export const DOOR_CLOSE_AFTER_FRAMES = 2;

/** MotionCommand low 16 bits: On = 0x4000000b, Off = 0x4000000c (animation/MotionCommands.ts). */
export const MOTION_ON_LOW = 0x000b;
export const MOTION_OFF_LOW = 0x000c;

/**
 * Setup ids of doors that are see-through although their materials say opaque (a grate, a portcullis built from an opaque
 * surface with gaps in the mesh). Add an id here when a live look finds one the material test misses.
 */
export const DOOR_SEE_THROUGH_SETUP_IDS: ReadonlySet<number> = new Set<number>([]);

/** A door's origin may stand this far (m) from its doorway polygon's plane to pair with it. */
export const DOOR_PAIR_PLANE_TOL = 0.75;
/** ... and this far (m) outside the polygon's in-plane bounds (a door's origin is its hinge, on the frame). */
export const DOOR_PAIR_BOUNDS_MARGIN = 1.0;
/** A paired door covers a doorway vertex when it lies inside the door's own box grown by this much (m) on every side. */
export const DOOR_COVER_MARGIN = 0.3;
/** Every vertex of a doorway polygon must lie this close (m) to the polygon's plane, or the gate is not paired at all. */
const FOOTPRINT_PLANE_TOL = 0.2;

/** What ServerObjectManager.collectDoors reads of one door (all raw; the classification is here). */
export interface DoorProbe {
  guid: number;
  /** The object's root group (its parts are the draw). */
  root: THREE.Object3D;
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
  /** The setup id (DOOR_SEE_THROUGH_SETUP_IDS). */
  setupId: number;
}

/** A door at rest in Off with nothing pending, playing or holding it open (the raw state, before hysteresis). */
export function doorRawClosed(p: Pick<DoorProbe, 'ethereal' | 'motionKnown' | 'pending' | 'moving' | 'substate'>): boolean {
  return p.motionKnown && !p.pending && !p.moving && !p.ethereal && p.substate === MOTION_OFF_LOW;
}

/** Whether one material lets the scene behind it show: transparent, translucent, alpha-tested, alpha-to-coverage or a clip-list surface. */
export function materialSeeThrough(m: THREE.Material | null | undefined): boolean {
  if (!m) return false;
  if (m.transparent || m.opacity < 1 || m.alphaTest > 0 || m.alphaToCoverage) return true;
  return m.userData?.[CLIP_LIST_KEY] === true;
}

/** Whether a door is see-through: any drawn part's material is, or its setup is on the allowlist. */
export function doorSeeThrough(root: THREE.Object3D, setupId: number, allow: ReadonlySet<number> = DOOR_SEE_THROUGH_SETUP_IDS): boolean {
  if (allow.has(setupId)) return true;
  let found = false;
  root.traverse((o) => {
    if (found) return;
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || !mesh.visible || /^particle/.test(o.name)) return;
    const mats = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
    for (const m of mats) if (materialSeeThrough(m)) { found = true; return; }
  });
  return found;
}

/** A doorway polygon's geometry in world (three) coordinates: its distinct vertices and the plane they share. */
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
 * The footprint of a punch's triangles (world coordinates, 9 numbers per triangle: PortalPunch's group via
 * punchWorldTriangles). Null when the triangles are degenerate or do not share one plane (a gate with doorway polygons in
 * more than one plane is never paired). Cached per key.
 */
export function gateFootprint(key: object, tris: Float64Array | null): GateFootprint | null {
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
  // In-plane axes: u = up x n (horizontal along the doorway), v = n x u.
  // three's up is +Y: u = (0,1,0) x n = (nz, 0, -nx)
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

/** Whether a point (world coordinates) stands in a doorway: near its plane and inside its in-plane bounds, both with the pairing margins. */
export function pointPairsWithFootprint(fp: GateFootprint, x: number, y: number, z: number,
  planeTol = DOOR_PAIR_PLANE_TOL, margin = DOOR_PAIR_BOUNDS_MARGIN): boolean {
  if (Math.abs(fp.nx * x + fp.ny * y + fp.nz * z + fp.d) > planeTol) return false;
  const u = fp.ux * x + fp.uy * y + fp.uz * z, v = fp.vx * x + fp.vy * y + fp.vz * z;
  return u >= fp.uMin - margin && u <= fp.uMax + margin && v >= fp.vMin - margin && v <= fp.vMax + margin;
}

/** A door's own box in its root's local frame, and the inverse of the root's world matrix (read while it was closed and at rest). */
interface DoorBox { box: THREE.Box3; inv: THREE.Matrix4; ox: number; oy: number; oz: number }

const tmpBox = new THREE.Box3();
const tmpInv = new THREE.Matrix4();
const tmpM = new THREE.Matrix4();
const tmpV = new THREE.Vector3();

/** The box of a door's drawn parts in the root's local frame; null when it has none. */
export function doorLocalBox(root: THREE.Object3D): DoorBox | null {
  root.updateWorldMatrix(true, true);
  const inv = tmpInv.copy(root.matrixWorld).invert();
  const box = new THREE.Box3();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh || /^particle/.test(o.name) || !mesh.geometry) return;
    if (!mesh.geometry.boundingBox) mesh.geometry.computeBoundingBox();
    const bb = mesh.geometry.boundingBox;
    if (!bb || bb.isEmpty()) return;
    tmpBox.copy(bb).applyMatrix4(tmpM.multiplyMatrices(inv, mesh.matrixWorld));
    box.union(tmpBox);
  });
  if (box.isEmpty()) return null;
  const e = root.matrixWorld.elements;
  return { box, inv: inv.clone(), ox: e[12], oy: e[13], oz: e[14] };
}

/** How far (m, the largest excess on any axis) a world point lies outside a door's box; 0 when it is inside. */
export function doorBoxGap(b: DoorBox, x: number, y: number, z: number): number {
  tmpV.set(x, y, z).applyMatrix4(b.inv);
  const { min, max } = b.box;
  return Math.max(0, min.x - tmpV.x, tmpV.x - max.x, min.y - tmpV.y, tmpV.y - max.y, min.z - tmpV.z, tmpV.z - max.z);
}

/** Whether a world point lies inside a door's box grown by `margin` on every side. */
export function doorBoxCovers(b: DoorBox, x: number, y: number, z: number, margin = DOOR_COVER_MARGIN): boolean {
  return doorBoxGap(b, x, y, z) <= margin;
}

/** A gate as the tracker reads it: any object with a punch (its footprint is read through `footprintOf`). */
export type DoorGateKey = object;

interface DoorEntry {
  probe: DoorProbe;
  /** Consecutive updates the raw state read closed. */
  closedFrames: number;
  box: DoorBox | null;
  /** The gates this door pairs with, from the pairing generation below. */
  pairs: DoorGateKey[];
  pairGeneration: number;
  seeThrough: boolean;
}

/** The tracker's counters for the latest update (stats and the live reports). */
export interface DoorStats {
  doors: number;
  /** Doors whose hysteresis says closed. */
  closedDoors: number;
  /** Doors paired with at least one gate. */
  pairedDoors: number;
  /** Closed doors that are see-through (they never block). */
  seeThroughDoors: number;
  /** Gates blocked this update. */
  blockedGates: number;
}

/**
 * Per-frame door state, pairing and hysteresis. `update` fills `blocked` with the gates that are blocked, each with the roots
 * of the doors that block it. `footprintOf` answers a gate's doorway footprint (null: never paired).
 */
export class DoorTracker {
  /** Updates a door must read closed in a row (tests lower it to prove the hysteresis matters). */
  closeAfterFrames = DOOR_CLOSE_AFTER_FRAMES;
  readonly stats: DoorStats = { doors: 0, closedDoors: 0, pairedDoors: 0, seeThroughDoors: 0, blockedGates: 0 };
  private readonly entries = new Map<number, DoorEntry>();
  private readonly gateDoors = new Map<DoorGateKey, DoorEntry[]>();
  private readonly pool: DoorEntry[][] = [];
  /** The gates blocked by the latest update, each with the roots of the doors that block it. */
  readonly blocked = new Map<DoorGateKey, THREE.Object3D[]>();
  /** Per gate with closed opaque doors: the worst doorway vertex's distance (m) outside the doors' boxes (live reports; 0 = fully inside). */
  readonly gaps = new Map<DoorGateKey, number>();
  private readonly rootPool: THREE.Object3D[][] = [];
  /** The see-through test, replaceable by a test that proves it matters. */
  seeThroughTest: (root: THREE.Object3D, setupId: number) => boolean = doorSeeThrough;

  clear(): void { this.entries.clear(); this.gateDoors.clear(); }

  update<G extends DoorGateKey>(
    probes: readonly DoorProbe[], gates: readonly G[], generation: number, footprintOf: (g: G) => GateFootprint | null,
  ): void {
    for (const l of this.blocked.values()) { l.length = 0; this.rootPool.push(l); }
    this.blocked.clear();
    this.gaps.clear();
    const st = this.stats;
    st.doors = probes.length; st.closedDoors = 0; st.pairedDoors = 0; st.seeThroughDoors = 0; st.blockedGates = 0;
    // 1. Hysteresis: open at once, closed after the raw state has held.
    const live = new Set<number>();
    for (const p of probes) {
      live.add(p.guid);
      let e = this.entries.get(p.guid);
      if (!e) { e = { probe: p, closedFrames: 0, box: null, pairs: [], pairGeneration: -1, seeThrough: false }; this.entries.set(p.guid, e); }
      else if (e.probe.root !== p.root) { e.box = null; e.pairGeneration = -1; }
      e.probe = p;
      if (doorRawClosed(p)) e.closedFrames++; else e.closedFrames = 0;
    }
    for (const g of [...this.entries.keys()]) if (!live.has(g)) this.entries.delete(g);
    // 2. Pairing (cached per generation) for the doors that read closed; the box is taken while the door rests closed.
    for (const e of this.entries.values()) {
      if (e.closedFrames < this.closeAfterFrames) continue;
      if (!e.box) { e.box = doorLocalBox(e.probe.root); e.pairGeneration = -1; }
      if (!e.box) continue;
      if (e.pairGeneration !== generation) {
        e.pairs.length = 0;
        for (const g of gates) {
          const fp = footprintOf(g);
          if (fp && pointPairsWithFootprint(fp, e.box.ox, e.box.oy, e.box.oz)) e.pairs.push(g);
        }
        e.pairGeneration = generation;
      }
    }
    // 3. Gate -> every door paired with it (a door that is open or not yet known to rest closed still counts as a door of the gate).
    //    A door that is not closed keeps the pairs it had when it last rested closed; a door never seen closed has none, so a
    //    gate whose only door has never rested closed is unpaired and stays as it is.
    for (const l of this.gateDoors.values()) { l.length = 0; this.pool.push(l); }
    this.gateDoors.clear();
    for (const e of this.entries.values()) {
      if (e.closedFrames >= this.closeAfterFrames) {
        st.closedDoors++;
        e.seeThrough = this.seeThroughTest(e.probe.root, e.probe.setupId);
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
      const fp = footprintOf(g as G);
      if (!fp) continue;
      let all = true;
      for (const e of list) if (e.closedFrames < this.closeAfterFrames || e.seeThrough || !e.box) { all = false; break; }
      if (!all) continue;
      // The doorway is covered when every vertex lies inside some door's box (grown by DOOR_COVER_MARGIN); `gaps` keeps the worst vertex's best gap for the live reports.
      let worst = 0;
      for (let k = 0; k < fp.verts.length; k += 3) {
        let best = Infinity;
        for (const e of list) best = Math.min(best, doorBoxGap(e.box!, fp.verts[k], fp.verts[k + 1], fp.verts[k + 2]));
        if (best > worst) worst = best;
      }
      this.gaps.set(g, worst);
      if (worst > DOOR_COVER_MARGIN) continue;
      const roots = this.rootPool.pop() ?? [];
      for (const e of list) roots.push(e.probe.root);
      this.blocked.set(g, roots);
      st.blockedGates++;
    }
  }
}

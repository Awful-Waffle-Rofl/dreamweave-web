/**
 * DreamWeave fork, auto-play: Patrol's ground markers (design "Patrol"). The next PATROL_MARKERS_SHOWN points of the
 * route the character will run to are drawn as glowing rings lying on the ground; the next one is brighter and larger,
 * and they all go when Patrol stops. The whole route loop is drawn between them as a ground ribbon (routePath.ts, owner 2026-12-05; a 1 px GL line was invisible in play). THREE-FREE:
 * the ring mesh and the ribbon's fixed-size buffers are defined once in the marker record (packages/world-geom/src/records/markers.ts) and `emit()` writes the frame's items
 * (the ribbon, then the rings) into it, so an update allocates nothing and a marker costs one draw. Nothing is read from the dats. Points are in render-world axes
 * (x east, y height, z north); main.ts places them, at most every 250 ms.
 */
import { RibbonBuffers } from './routePath.js';
import { flatRing, linearOfHex } from '../markerGeometry.js';
import { BLEND_NORMAL, CULL_NONE, SHADE_COLOR, type MarkerRecord } from '@ac/world-geom/records/markers.js';

/** How many upcoming points are shown, the next one first. */
export const PATROL_MARKERS_SHOWN = 3;
/** Opacity of the route ribbon (its bright and dim parts differ in colour, not opacity). */
export const PATROL_RIBBON_OPACITY = 0.8;

/** The reusable render-frame point buffer main.ts fills each update (one slot per ring). */
export function createPatrolScratch(): Array<{ x: number; y: number; z: number }> {
  return Array.from({ length: PATROL_MARKERS_SHOWN }, () => ({ x: 0, y: 0, z: 0 }));
}
/** Opacity of the next point's ring and of the later ones. */
export const PATROL_NEXT_OPACITY = 0.95;
export const PATROL_LATER_OPACITY = 0.35;
const RING_INNER_M = 0.9, RING_OUTER_M = 1.3, RING_SEGMENTS = 28, NEXT_SCALE = 1.35, LIFT_M = 0.12;
/**
 * Depth-tested (owner 2026-12-07: walls, ceilings, floors above and hills must hide the route; only what is naturally in
 * view shows), never depth-written (a blended item only tests). The negative polygon offset pulls the flat ribbon and rings toward the camera so they
 * win against the floor they lie on (they are also lifted a few cm) without z-fighting.
 */
export const PATROL_OFFSET_FACTOR = -2, PATROL_OFFSET_UNITS = -2;
/** Draw order of the ribbon and the rings (after the alpha world). */
export const PATROL_ORDER = 11;
/** Ring colours (sRGB hex, as the three materials had them) as the LINEAR r, g, b the record's items carry. */
export const PATROL_COLOR_NEXT = linearOfHex(0x7fe9ff), PATROL_COLOR_LATER = linearOfHex(0x3aa6c8);

export class PatrolMarkerOverlay {
  /** The route ribbon: fixed-size position, colour and index buffers, its drawn count following the path drawn. */
  readonly ribbonBuffers = new RibbonBuffers();
  private readonly ringMesh: number;
  private readonly ribbonMesh: number;
  /** The ring places (x, y, z already lifted) and how many are shown. */
  private readonly ringAt = new Float64Array(PATROL_MARKERS_SHOWN * 3);
  private ringCount = 0;
  /** Index values the ribbon draws (0: nothing). */
  private ribbonCount = 0;

  constructor(private readonly record: MarkerRecord) {
    const ring = flatRing(RING_INNER_M, RING_OUTER_M, RING_SEGMENTS);
    this.ringMesh = record.allocMeshId();
    record.defineMesh(this.ringMesh, ring.positions, ring.indices, ring.normals);
    // The ribbon's buffers are rewritten in place by routePath.buildRibbon: the record keeps the arrays and `showRibbon` touches the mesh.
    this.ribbonMesh = record.allocMeshId();
    record.defineMesh(this.ribbonMesh, this.ribbonBuffers.position, this.ribbonBuffers.index, null, this.ribbonBuffers.color, true);
  }

  /** Whether anything is shown. */
  get visible(): boolean { return this.ringCount > 0 || this.ribbonCount > 0; }
  /** The rings shown now (tests): their places, the next one first. */
  get shownRings(): number { return this.ringCount; }
  ringPlace(i: number): { x: number; y: number; z: number } { return { x: this.ringAt[i * 3], y: this.ringAt[i * 3 + 1], z: this.ringAt[i * 3 + 2] }; }
  /** The ribbon's drawn index count (tests; 0: hidden). */
  get ribbonIndexCount(): number { return this.ribbonCount; }

  /** Shows the PATROL_MARKERS_SHOWN points from `next` on (wrapping round the route), `next` brightest; no points clears. */
  setPoints(points: ReadonlyArray<{ x: number; y: number; z: number }>, next: number): void {
    const n = points.length;
    if (!n) { this.clear(); return; }
    const shown = Math.min(PATROL_MARKERS_SHOWN, n);
    const start = ((Math.trunc(next) % n) + n) % n;
    for (let i = 0; i < shown; i++) {
      const p = points[(start + i) % n];
      this.ringAt[i * 3] = p.x; this.ringAt[i * 3 + 1] = p.y + LIFT_M; this.ringAt[i * 3 + 2] = p.z;
    }
    this.ringCount = shown;
  }

  /**
   * Shows the ribbon RibbonBuffers holds (routePath.buildRibbon wrote it; `vertices` is its return): the drawn count follows
   * the path, and fewer than two path vertices draw nothing.
   */
  showRibbon(vertices: number): void {
    const pathVerts = vertices >> 1;
    this.record.touchMesh(this.ribbonMesh);
    this.ribbonCount = pathVerts >= 2 ? (pathVerts - 1) * 6 : 0;
  }

  /** Writes this frame's items into the record (call once per drawn frame, after the record's `begin()`): the ribbon, then each ring. Allocates nothing. */
  emit(): void {
    const rec = this.record;
    if (this.ribbonCount > 0) {
      const it = rec.next();
      it.mesh = this.ribbonMesh;
      it.r = it.g = it.b = 1; it.a = PATROL_RIBBON_OPACITY;
      it.blend = BLEND_NORMAL; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
      it.offsetFactor = PATROL_OFFSET_FACTOR; it.offsetUnits = PATROL_OFFSET_UNITS; it.order = PATROL_ORDER;
      it.count = this.ribbonCount;
    }
    for (let i = 0; i < this.ringCount; i++) {
      const it = rec.next();
      const c = i === 0 ? PATROL_COLOR_NEXT : PATROL_COLOR_LATER;
      it.mesh = this.ringMesh;
      it.x = this.ringAt[i * 3]; it.y = this.ringAt[i * 3 + 1]; it.z = this.ringAt[i * 3 + 2];
      it.sx = it.sy = it.sz = i === 0 ? NEXT_SCALE : 1;
      it.r = c[0]; it.g = c[1]; it.b = c[2]; it.a = i === 0 ? PATROL_NEXT_OPACITY : PATROL_LATER_OPACITY;
      it.blend = BLEND_NORMAL; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
      it.offsetFactor = PATROL_OFFSET_FACTOR; it.offsetUnits = PATROL_OFFSET_UNITS; it.order = PATROL_ORDER;
    }
  }

  clear(): void {
    this.ringCount = 0;
    this.ribbonCount = 0;
  }

  dispose(): void {
    this.clear();
    this.record.removeMesh(this.ringMesh);
    this.record.removeMesh(this.ribbonMesh);
  }
}

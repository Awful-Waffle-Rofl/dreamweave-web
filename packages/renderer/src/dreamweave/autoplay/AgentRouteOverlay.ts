/**
 * DreamWeave fork, Auto Play P3 F28: the agent walker's PLANNED ROUTE drawn in the world, so a watcher can see why it picks
 * a route. Walking legs are a trail of ground dots, redrawn on every re-plan; doorways on the route get a small ring; a jump or
 * drop gets a ring at its take-off, a ring at its planned landing and an arc of dots between them (one colour of its own); a
 * jump that has landed leaves a marker where it really came down (red when it landed off the plan; the last few are kept); a
 * portal the walk is going to enter has its own colour. Each kind has its own colour (ROUTE_COLORS).
 *
 * Reads a WalkRouteSnapshot (agent/walkRoute.ts: plain data the walker fills; the overlay never touches the walker) and draws
 * only what it holds, so it shows only while the agent walker is walking, and only while the tracker's switch is on (main.ts
 * switches it on in the agent test bundle alone). THREE-FREE, like PatrolMarkerOverlay: two meshes (a dot and a ring) are
 * defined once in the marker record (packages/world-geom/src/records/markers.ts) and `emit()` writes the frame's items into it
 * from preallocated typed arrays, so a steady frame allocates nothing. `update()` converts the snapshot to render axes (x east, y height,
 * z north) at most a few times a second (main.ts).
 *
 * Indoors the points are drawn at the floor height the walker's legs carry, and only the ones inside the viewer's own dungeon
 * landblock (the dungeon's render frame is that landblock's, so a point of another landblock has no place in it). A point whose
 * height is unknown (NaN) takes the ground's.
 */
import { flatRing, linearOfHex } from '../markerGeometry.js';
import type { RouteRenderCtx } from './routeRender.js';
import type { WalkRouteSnapshot } from '../../agent/walkRoute.js';
import { BLEND_NORMAL, CULL_NONE, SHADE_COLOR, type MarkerRecord } from '@ac/world-geom/records/markers.js';

/** What a drawn item is. */
export const RouteMark = { Walk: 0, Doorway: 1, TakeOff: 2, LandingPlan: 3, Arc: 4, LandedOk: 5, LandedOff: 6, Portal: 7, PortalCore: 8, Ahead: 9, AheadEnd: 10, BenchSource: 11, BenchTarget: 12, BenchScale: 13, BenchOk: 14, BenchOff: 15 } as const;

/** Each kind's colour (sRGB hex). Walk dots are cyan, doorways yellow, jumps and drops magenta (rings and arc), a landing as planned green, off the plan red, a portal blue; the unsearched straight line ahead is dim orange (it is a guess, not a path), ended by an orange ring where it is cut. */
export const ROUTE_HEX: Readonly<Record<number, number>> = {
  [RouteMark.Walk]: 0x7fe9ff, [RouteMark.Doorway]: 0xffd54a,
  [RouteMark.TakeOff]: 0xe05cff, [RouteMark.LandingPlan]: 0xe05cff, [RouteMark.Arc]: 0xe05cff,
  [RouteMark.LandedOk]: 0x5aff7a, [RouteMark.LandedOff]: 0xff3030,
  [RouteMark.Portal]: 0x6a7bff, [RouteMark.PortalCore]: 0x6a7bff,
  [RouteMark.Ahead]: 0xff9a3c, [RouteMark.AheadEnd]: 0xff9a3c,
  // The jump bench: the take-off ring is cyan, the target ring (radius = the touchdown tolerance) white, a faint 1 m ring of the same white for scale, a touchdown dot green inside the tolerance and red outside.
  [RouteMark.BenchSource]: 0x4fd8ff, [RouteMark.BenchTarget]: 0xffffff, [RouteMark.BenchScale]: 0xffffff,
  [RouteMark.BenchOk]: 0x5aff7a, [RouteMark.BenchOff]: 0xff3030,
};
/** The linear r, g, b the items carry, by kind. */
export const ROUTE_COLORS: ReadonlyArray<readonly [number, number, number]> = Array.from({ length: 16 }, (_, k) => linearOfHex(ROUTE_HEX[k]));

/** Spacing of the walking trail's dots and the count of an arc's, metres / dots. */
export const ROUTE_DOT_SPACING_M = 1.5;
/** The unsearched stretch ahead (a straight line through the doorways to the goal) is dotted sparser. */
export const ROUTE_AHEAD_SPACING_M = 3;
export const ROUTE_ARC_DOTS = 10;
/** Most items drawn (a walking trail of 24 legs, the doorways, the jumps' rings and arcs, the landings and the portal fit). */
export const ROUTE_MAX_MARKS = 512;
const LIFT_M = 0.12;
const LANDBLOCK_M = 192;
/** Item sizes: the dot mesh is 0.18 m in radius, the ring 0.72-1.0 m. */
const SCALE: ReadonlyArray<number> = [1, 0.8, 1.25, 1.1, 0.9, 3, 3, 1.8, 4, 0.8, 1.4, 1.25, 1, 1, 1.2, 1.2];
const IS_RING: ReadonlyArray<boolean> = [false, true, true, true, false, false, false, true, false, false, true, true, true, true, false, false];
/** The bench target ring's mesh is 0.72-1.0 m, so scaling it by the tolerance puts its OUTER edge at the tolerance; the scale ring is the unscaled 1 m one. */
export const BENCH_SCALE_RING_M = 1;
/** Item opacity by kind: the line ahead is dimmer than a searched path. */
const ALPHA: ReadonlyArray<number> = [0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.85, 0.5, 0.85, 0.9, 0.95, 0.3, 0.95, 0.95];
/** As Patrol's: depth-tested (walls hide the route), never depth-written; the polygon offset beats z-fighting with the floor. */
const OFFSET_FACTOR = -2, OFFSET_UNITS = -2, ORDER = 11;

/**
 * The overlay's starting state: ON in the agent test bundle (`build` is DW_AGENT_BUILD), unless the page was opened with
 * `?agentRoute=0` (also `off`, `false`, `no`); always OFF in any other bundle, whatever the page says. Later,
 * `__acAgent.walkRoute.setEnabled(false | true)` (or `acDebug.agentRoute(false | true)` where the debug tools are on) flips it.
 */
export function agentRouteStartsOn(build: boolean, search: string): boolean {
  if (!build) return false;
  const v = new URLSearchParams(search).get('agentRoute');
  return v === null || !/^(0|off|false|no)$/i.test(v.trim());
}

/** What `update` needs about the view: Patrol's render context plus where the viewer's feet are in render axes (the walk's first stretch starts there). */
export interface RouteViewCtx extends RouteRenderCtx {
  viewX: number; viewY: number; viewZ: number;
  /** The viewer's dungeon landblock id (0xXXYY0000), 0 or absent outdoors: a snapshot planned in this frame is drawn without the 0..192 m test (a dungeon's cells sit at negative local coordinates). */
  lbId?: number;
}

export class AgentRouteOverlay {
  private readonly dotMesh: number;
  private readonly ringMesh: number;
  private readonly at = new Float64Array(ROUTE_MAX_MARKS * 3);
  private readonly kind = new Uint8Array(ROUTE_MAX_MARKS);
  private readonly scl = new Float32Array(ROUTE_MAX_MARKS);
  private n = 0;
  /** Reused result of `place` (no per-call object). */
  private px = 0; private py = 0; private pz = 0;
  /** The snapshot last laid out (a snapshot is a new object whenever the route changes; `update` still re-lays it, since the body moves). */
  private seen: WalkRouteSnapshot | null = null;
  /** The snapshot being laid out was planned in the viewer's own dungeon landblock: `place` skips the 0..192 m test. */
  private ownFrame = false;

  constructor(private readonly record: MarkerRecord) {
    const dot = flatRing(0, 0.18, 10), ring = flatRing(0.72, 1.0, 28);
    this.dotMesh = record.allocMeshId();
    record.defineMesh(this.dotMesh, dot.positions, dot.indices, dot.normals);
    this.ringMesh = record.allocMeshId();
    record.defineMesh(this.ringMesh, ring.positions, ring.indices, ring.normals);
  }

  /** How many items are laid out (tests). */
  get count(): number { return this.n; }
  /** Item `i`'s scale: for a bench target ring, its outer radius in metres (tests). */
  scaleAt(i: number): number { return this.scl[i]; }
  /** The kind of item `i` (tests). */
  kindAt(i: number): number { return this.kind[i]; }
  /** Item `i`'s render place (tests). */
  placeAt(i: number): { x: number; y: number; z: number } { return { x: this.at[i * 3], y: this.at[i * 3 + 1], z: this.at[i * 3 + 2] }; }
  /** How many items of `kind` are laid out (tests). */
  countOf(kind: number): number { let c = 0; for (let i = 0; i < this.n; i++) if (this.kind[i] === kind) c++; return c; }
  /** The snapshot last laid out (tests). */
  get lastSnapshot(): WalkRouteSnapshot | null { return this.seen; }

  /** Lays the snapshot out in render axes. A null, switched-off or inactive snapshot draws nothing. Allocates nothing. */
  update(snap: WalkRouteSnapshot | null, ctx: RouteViewCtx): void {
    this.n = 0;
    this.seen = snap;
    this.ownFrame = !!snap && !!ctx.inDungeon && snap.frame !== undefined && ctx.lbId !== undefined && ctx.lbId !== 0 && snap.frame === ctx.lbId;
    if (!snap || !snap.enabled) return;
    // The bench's rings come first and need no walk: the take-off ring, the target ring at the touchdown tolerance, a faint 1 m ring for scale, and the last few touchdowns.
    const bench = snap.bench;
    if (bench) {
      if (bench.target && this.place(ctx, bench.target.x, bench.target.y, bench.target.z)) {
        this.add(RouteMark.BenchTarget, this.px, this.py, this.pz, Math.max(0.05, bench.tolM));
        this.add(RouteMark.BenchScale, this.px, this.py, this.pz, BENCH_SCALE_RING_M);
      }
      if (bench.source && this.place(ctx, bench.source.x, bench.source.y, bench.source.z)) this.add(RouteMark.BenchSource, this.px, this.py, this.pz);
      for (let i = 0; i < bench.landings.length; i++) {
        const l = bench.landings[i];
        if (this.place(ctx, l.at.x, l.at.y, l.at.z)) this.add(l.ok ? RouteMark.BenchOk : RouteMark.BenchOff, this.px, this.py, this.pz);
      }
    }
    if (!snap.active) return;
    // The markers that carry meaning come first, so a long trail can never push them past the cap; the walking dots fill what is left.
    const segs = snap.segments;
    const doors = snap.doorways;
    for (let i = 0; i < doors.length; i++) if (this.place(ctx, doors[i].x, doors[i].y, doors[i].z)) this.add(RouteMark.Doorway, this.px, this.py, this.pz);
    const ports = snap.portals;
    for (let i = 0; i < ports.length; i++) {
      if (!this.place(ctx, ports[i].x, ports[i].y, ports[i].z)) continue;
      this.add(RouteMark.Portal, this.px, this.py, this.pz);
      this.add(RouteMark.PortalCore, this.px, this.py, this.pz);
    }
    const lands = snap.landings;
    for (let i = 0; i < lands.length; i++) if (this.place(ctx, lands[i].at.x, lands[i].at.y, lands[i].at.z)) this.add(lands[i].off ? RouteMark.LandedOff : RouteMark.LandedOk, this.px, this.py, this.pz);
    if (snap.aheadEnd && this.place(ctx, snap.aheadEnd.x, snap.aheadEnd.y, snap.aheadEnd.z)) this.add(RouteMark.AheadEnd, this.px, this.py, this.pz);
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.kind === 'walk' || !this.place(ctx, s.a.x, s.a.y, s.a.z)) continue;
      const ax = this.px, ay = this.py, az = this.pz;
      if (!this.place(ctx, s.b.x, s.b.y, s.b.z)) continue;
      const bx = this.px, by = this.py, bz = this.pz;
      this.add(RouteMark.TakeOff, ax, ay, az);
      this.add(RouteMark.LandingPlan, bx, by, bz);
      for (let k = 1; k <= ROUTE_ARC_DOTS; k++) {
        const t = k / (ROUTE_ARC_DOTS + 1);
        this.add(RouteMark.Arc, ax + (bx - ax) * t, ay + (by - ay) * t + 4 * s.lift * t * (1 - t), az + (bz - az) * t);
      }
    }
    for (let i = 0; i < segs.length; i++) {
      const s = segs[i];
      if (s.kind !== 'walk') continue;
      let ax: number, ay: number, az: number;
      if (s.fromBody) { ax = ctx.viewX; ay = ctx.viewY; az = ctx.viewZ; } else {
        if (!this.place(ctx, s.a.x, s.a.y, s.a.z)) continue;
        ax = this.px; ay = this.py; az = this.pz;
      }
      if (!this.place(ctx, s.b.x, s.b.y, s.b.z)) continue;
      this.trail(ax, ay, az, this.px, this.py, this.pz, s.ahead ? ROUTE_AHEAD_SPACING_M : ROUTE_DOT_SPACING_M, s.ahead ? RouteMark.Ahead : RouteMark.Walk);
    }
  }

  /** Dots along the walk from (ax, ay, az) to (bx, by, bz), ROUTE_DOT_SPACING_M apart, the last one at the end. */
  private trail(ax: number, ay: number, az: number, bx: number, by: number, bz: number, spacing: number, kind: number): void {
    const len = Math.hypot(bx - ax, bz - az);
    const steps = Math.max(1, Math.round(len / spacing));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      this.add(kind, ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t);
    }
  }

  /** Render place of a global point into px, py, pz (the height lifted a little); false when it has none here (another landblock, not finite). */
  private place(ctx: RouteViewCtx, gx: number, gy: number, gz: number): boolean {
    let x = gx, z = gy;
    if (ctx.inDungeon) {
      if (!this.ownFrame && (gx < ctx.lbX || gx >= ctx.lbX + LANDBLOCK_M || gy < ctx.lbY || gy >= ctx.lbY + LANDBLOCK_M)) return false;
      x = gx - ctx.lbX - ctx.offX; z = gy - ctx.lbY - ctx.offY;
    }
    let y = gz;
    if (!Number.isFinite(y)) y = ctx.groundY(x, z) ?? ctx.feetY;
    if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return false;
    this.px = x; this.py = y + LIFT_M; this.pz = z;
    return true;
  }

  private add(kind: number, x: number, y: number, z: number, scale: number = SCALE[kind]): void {
    if (this.n >= ROUTE_MAX_MARKS) return;
    const i = this.n++;
    this.kind[i] = kind;
    this.scl[i] = scale;
    this.at[i * 3] = x; this.at[i * 3 + 1] = y; this.at[i * 3 + 2] = z;
  }

  /** Writes this frame's items into the record (call once per drawn frame, after the record's `begin()`). Allocates nothing. */
  emit(): void {
    const rec = this.record;
    for (let i = 0; i < this.n; i++) {
      const k = this.kind[i];
      const it = rec.next();
      const c = ROUTE_COLORS[k], s = this.scl[i];
      it.mesh = IS_RING[k] ? this.ringMesh : this.dotMesh;
      it.x = this.at[i * 3]; it.y = this.at[i * 3 + 1]; it.z = this.at[i * 3 + 2];
      it.sx = it.sy = it.sz = s;
      it.r = c[0]; it.g = c[1]; it.b = c[2]; it.a = ALPHA[k];
      it.blend = BLEND_NORMAL; it.shade = SHADE_COLOR; it.cull = CULL_NONE;
      it.offsetFactor = OFFSET_FACTOR; it.offsetUnits = OFFSET_UNITS; it.order = ORDER;
    }
  }

  clear(): void { this.n = 0; this.seen = null; }

  dispose(): void {
    this.clear();
    this.record.removeMesh(this.dotMesh);
    this.record.removeMesh(this.ringMesh);
  }
}

/**
 * VirindiTank's Show Nav Lines (docs/vtank-parity-gaps.md §4.5): the loaded
 * route drawn in the 3D world. Off by default (the ShowNavLines option, the
 * Options tab's switch).
 *
 * What is drawn follows MOSS's facts (MossTankPanel.NavLines): a line through
 * the route's points in order, closing back to the first on a circular route;
 * no line out of a portal, recall or jump point (the character doesn't walk
 * that leg); a 24-segment ring of the arrival radius (Follow/Nav Min, clamped
 * to 0.15–50 m) round each point; the point the macro walks to next in its own
 * colour (0x80FF40), the rest 0xFF40FF; a hair (5 cm) above the ground, the
 * line following the terrain outdoors; at most 2048 points; nothing in portal
 * space. MOSS rebuilds the lines only when something they depend on changes;
 * so does this.
 *
 * Cheap by design: one vertex-coloured ribbon mesh in the marker record,
 * rebuilt only when the route, its current point, the radius or the frame
 * (outdoor / dungeon) change. acgl2 draws it (MarkerPass has triangles only,
 * so each segment is a thin ribbon, not a one-pixel line). Its own module;
 * main.ts only feeds it.
 */
import { BLEND_OPAQUE, CULL_NONE, SHADE_COLOR, type MarkerRecord } from '@ac/world-geom/records/markers.js';

/** A route point in the render world's frame (x, z on the ground plane; y up; null: height unknown). */
export interface NavLinePoint {
  x: number;
  z: number;
  y: number | null;
  /** A portal, recall or jump point: no line leaves it. */
  noLegOut?: boolean;
}

export interface NavLinesRoute {
  points: NavLinePoint[];
  circular: boolean;
  /** The point walked to next (-1: none). */
  current: number;
  /** The arrival radius, metres (VTank's Follow/Nav Min). */
  radius: number;
  /** Outdoors the line follows the ground between points; in a dungeon it runs straight. */
  outdoor: boolean;
}

export const NAV_LINE_COLOR = 0xff40ff;
export const NAV_CURRENT_COLOR = 0x80ff40;
export const NAV_LINE_MAX_POINTS = 2048;
export const NAV_LINE_LIFT = 0.05;
const RING_SEGMENTS = 24;
/** Outdoors a leg is cut every few metres so it follows the ground. */
const LEG_STEP = 4;

/** The ground height under a point (null when not known), searched from `fromY`. */
export type NavGround = (x: number, z: number, fromY: number | null) => number | null;

/**
 * The line segments for a route: pairs of points (x, y, z) and a colour per
 * vertex. Pure, so the shape is testable without a renderer.
 */
export function navLineSegments(route: NavLinesRoute, ground: NavGround): { positions: number[]; colors: number[] } {
  const positions: number[] = [];
  const colors: number[] = [];
  const pts = route.points.slice(0, NAV_LINE_MAX_POINTS);
  const heightAt = (x: number, z: number, near: number | null): number => {
    const g = ground(x, z, near === null ? null : near + 0.5);
    return (g ?? near ?? 0) + NAV_LINE_LIFT;
  };
  const yOf = pts.map((p) => (p.y !== null ? p.y + NAV_LINE_LIFT : heightAt(p.x, p.z, null)));
  const push = (ax: number, ay: number, az: number, bx: number, by: number, bz: number, color: number) => {
    positions.push(ax, ay, az, bx, by, bz);
    const r = ((color >> 16) & 0xff) / 255, g = ((color >> 8) & 0xff) / 255, b = (color & 0xff) / 255;
    colors.push(r, g, b, r, g, b);
  };
  const radius = Math.max(0.15, Math.min(50, route.radius));
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    const color = i === route.current ? NAV_CURRENT_COLOR : NAV_LINE_COLOR;
    // The arrival ring, at the point's own height.
    for (let j = 0; j < RING_SEGMENTS; j++) {
      const a = (j * Math.PI * 2) / RING_SEGMENTS, b = ((j + 1) * Math.PI * 2) / RING_SEGMENTS;
      push(p.x + Math.cos(a) * radius, yOf[i], p.z + Math.sin(a) * radius, p.x + Math.cos(b) * radius, yOf[i], p.z + Math.sin(b) * radius, color);
    }
    let next = i + 1;
    if (next === pts.length && route.circular) next = 0;
    if (next >= pts.length || next === i || p.noLegOut) continue;
    const q = pts[next];
    const len = Math.hypot(q.x - p.x, q.z - p.z);
    const n = route.outdoor ? Math.max(1, Math.ceil(len / LEG_STEP)) : 1;
    let px = p.x, py = yOf[i], pz = p.z;
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      const x = p.x + (q.x - p.x) * t, z = p.z + (q.z - p.z) * t;
      const y = k === n ? yOf[next] : heightAt(x, z, yOf[i] + (yOf[next] - yOf[i]) * t);
      push(px, py, pz, x, y, z, NAV_LINE_COLOR);
      px = x; py = y; pz = z;
    }
  }
  return { positions, colors };
}

/** A stable key for what the lines depend on: unchanged, nothing is rebuilt. */
export function navLinesKey(route: NavLinesRoute | null): string {
  if (!route) return '';
  const r = (v: number | null) => (v === null ? 'n' : v.toFixed(2));
  return `${route.circular ? 'c' : 'l'}|${route.current}|${route.radius}|${route.outdoor ? 'o' : 'd'}|${route.points.map((p) => `${r(p.x)},${r(p.z)},${r(p.y)}${p.noLegOut ? '!' : ''}`).join(';')}`;
}

/** Half the ribbon's width, metres. three's lines were one device pixel wide; acgl2's marker pass draws triangles only, so a segment is a thin world-space ribbon (see `navLineRibbon`). */
export const NAV_LINE_HALF_WIDTH = 0.04;
/** three's `renderOrder` of the old line object (opaque items draw in the host's order; kept for parity of intent). */
export const NAV_LINE_ORDER = 10;

export interface NavLineRibbon {
  /** The mesh's origin in world coordinates (f64): the item's position. Vertices are relative to it. */
  origin: [number, number, number];
  positions: Float32Array;
  colors: Float32Array;
  indices: Uint32Array;
}

/**
 * The segments as triangles: each segment becomes a cross of two thin quads (one flat in the horizontal plane, one standing vertically through the segment), so a line is
 * visible from above and from the side, with a hair's width of `NAV_LINE_HALF_WIDTH` either side. Vertices carry the segment's colour. Pure.
 */
export function navLineRibbon(positions: ArrayLike<number>, colors: ArrayLike<number>): NavLineRibbon | null {
  const segs = (positions.length / 6) | 0;
  if (segs === 0) return null;
  const ox = positions[0], oy = positions[1], oz = positions[2];
  const pos = new Float32Array(segs * 8 * 3), col = new Float32Array(segs * 8 * 3), idx = new Uint32Array(segs * 12);
  let v = 0, ii = 0, kept = 0;
  const W = NAV_LINE_HALF_WIDTH;
  for (let i = 0; i < segs; i++) {
    const p = i * 6;
    const ax = positions[p] - ox, ay = positions[p + 1] - oy, az = positions[p + 2] - oz;
    const bx = positions[p + 3] - ox, by = positions[p + 4] - oy, bz = positions[p + 5] - oz;
    const dx = bx - ax, dy = by - ay, dz = bz - az;
    if (dx * dx + dy * dy + dz * dz < 1e-12) continue;
    // side = d x up, normalised (a vertical segment takes +x), then up2 = side x d, normalised.
    let sx = -dz, sy = 0, sz = dx;
    let sl = Math.hypot(sx, sz);
    if (sl < 1e-9) { sx = 1; sz = 0; sl = 1; }
    sx = (sx / sl) * W; sz = (sz / sl) * W;
    let ux = sy * dz - sz * dy, uy = sz * dx - sx * dz, uz = sx * dy - sy * dx;
    const ul = Math.hypot(ux, uy, uz) || 1;
    ux = (ux / ul) * W; uy = (uy / ul) * W; uz = (uz / ul) * W;
    const base = v;
    const put = (x: number, y: number, z: number): void => {
      pos[v * 3] = x; pos[v * 3 + 1] = y; pos[v * 3 + 2] = z;
      col[v * 3] = colors[p]; col[v * 3 + 1] = colors[p + 1]; col[v * 3 + 2] = colors[p + 2];
      v++;
    };
    put(ax - sx, ay - sy, az - sz); put(ax + sx, ay + sy, az + sz); put(bx + sx, by + sy, bz + sz); put(bx - sx, by - sy, bz - sz);
    put(ax - ux, ay - uy, az - uz); put(ax + ux, ay + uy, az + uz); put(bx + ux, by + uy, bz + uz); put(bx - ux, by - uy, bz - uz);
    for (const q of [base, base + 4]) { idx[ii++] = q; idx[ii++] = q + 1; idx[ii++] = q + 2; idx[ii++] = q; idx[ii++] = q + 2; idx[ii++] = q + 3; }
    kept++;
  }
  if (kept === 0) return null;
  return { origin: [ox, oy, oz], positions: pos.subarray(0, v * 3), colors: col.subarray(0, v * 3), indices: idx.subarray(0, ii) };
}

/**
 * The route lines, written to the marker record (packages/world-geom/src/records/markers.ts): one mesh, rebuilt when the route changes, and one opaque item per frame while
 * a route is shown. `update` (a few times a second) builds the mesh; `emit` (every frame the world draws) writes the item. `update(null)` removes the mesh.
 */
export class NavLinesOverlay {
  private readonly meshId: number;
  private key = '';
  private origin: [number, number, number] = [0, 0, 0];
  private shown = false;
  /** Whether the last update rebuilt the mesh (for tests: an unchanged route costs nothing). */
  rebuilt = false;

  constructor(private readonly rec: MarkerRecord) {
    this.meshId = rec.allocMeshId();
  }

  /** Whether an item is written each frame. */
  get visible(): boolean { return this.shown; }

  update(route: NavLinesRoute | null, ground: NavGround): void {
    this.rebuilt = false;
    const key = navLinesKey(route && route.points.length ? route : null);
    if (!key) {
      if (this.shown) this.rec.removeMesh(this.meshId);
      this.shown = false;
      this.key = '';
      return;
    }
    if (key === this.key) return;
    this.key = key;
    const { positions, colors } = navLineSegments(route!, ground);
    const ribbon = navLineRibbon(positions, colors);
    if (!ribbon || !this.rec.defineMesh(this.meshId, ribbon.positions, ribbon.indices, null, ribbon.colors)) {
      this.rec.removeMesh(this.meshId);
      this.shown = false;
      return;
    }
    this.origin = ribbon.origin;
    this.shown = true;
    this.rebuilt = true;
  }

  /** Once per frame the world draws, after `begin()`: this frame's item. No allocation. */
  emit(): void {
    if (!this.shown) return;
    const it = this.rec.next();
    it.mesh = this.meshId;
    it.x = this.origin[0]; it.y = this.origin[1]; it.z = this.origin[2];
    it.blend = BLEND_OPAQUE; it.shade = SHADE_COLOR; it.cull = CULL_NONE; it.order = NAV_LINE_ORDER;
  }

  dispose(): void {
    this.rec.removeMesh(this.meshId);
    this.shown = false;
    this.key = '';
  }
}

/**
 * A route's points in the render world: each point's map coordinates as
 * global metres (`parse`, AgentApi parseMapCoords), moved into the world's
 * frame (`toWorld`: outdoors the same, in a dungeon its stream-offset frame),
 * its recorded height (VTank's map units × 240) when it has one, and whether
 * a leg leaves it (not from a recall, a portal or a jump).
 */
export function routeNavPoints(
  route: { points: string[]; z?: Array<number | null>; stops?: Array<{ at: number; do: Array<{ kind: string; vt?: { objectClass?: number } }> }> },
  parse: (coords: string) => { x: number; y: number } | null,
  toWorld: (gx: number, gy: number) => { x: number; z: number },
): NavLinePoint[] {
  const z = route.z?.length === route.points.length ? route.z : null;
  const out: NavLinePoint[] = [];
  route.points.forEach((c, i) => {
    const g = parse(c);
    if (!g) return;
    const w = toWorld(g.x, g.y);
    const steps = route.stops?.find((s) => s.at === i)?.do ?? [];
    const noLegOut = steps.some((a) => a.kind === 'cast' || a.kind === 'use-portal' || a.kind === 'jump' || (a.kind === 'use-object' && a.vt?.objectClass === 14));
    const h = z?.[i];
    out.push({ x: w.x, z: w.z, y: typeof h === 'number' ? h * 240 : null, ...(noLegOut ? { noLegOut: true } : {}) });
  });
  return out;
}

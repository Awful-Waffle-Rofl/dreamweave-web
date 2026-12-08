/**
 * DreamWeave fork, auto-play: the Patrol route drawn on the ground (owner 2026-12-05: "it is not clear where it is trying
 * to go"). Two parts, both pure and allocation-free per update:
 *
 * - RoutePathPlanner: one polyline per route leg (point i to point i+1, the last back to the first), in agent global
 *   metres, planned once when the route is set. Outdoors a leg is a straight line sampled every LEG_SAMPLE_M (heights left
 *   NaN: the ground's, resolved at each draw so streaming terrain is picked up). In a dungeon a leg is the walk's own
 *   cellPath.findRoute chain (the doorways the walk passes through, no drops, body-sized openings only), so a line never
 *   cuts a wall; legs are planned a few milliseconds a tick, starting with the character's own leg.
 * - buildRibbon: the loop from the character's feet, the leg it is on and the next one bright, the rest of the loop dim, as
 *   a flat triangle ribbon of fixed world width in preallocated buffers (RibbonBuffers). Past RIBBON_MAX_PATH_VERTS path
 *   vertices the dim tail is cut off, never the bright part.
 */
import * as THREE from 'three';
import type { RoutePoint } from './controller.js';
import type { RouteRenderCtx } from './routeRender.js';
import { findRouteViaOutside, floorsAt, type CellGraph, type Vec3 } from '../../agent/cellPath.js';

/** Outdoor legs are sampled this often (metres), so the line follows the terrain. */
export const LEG_SAMPLE_M = 2;
/** The most samples one straight leg carries. */
export const LEG_MAX_SAMPLES = 256;
/** Path vertices in one ribbon; the ribbon has two vertices (left, right) per path vertex: 4096 in all. */
export const RIBBON_MAX_PATH_VERTS = 2048;
/** The ribbon's width and how far it floats over the ground (metres). */
export const RIBBON_WIDTH_M = 0.35;
export const RIBBON_LIFT_M = 0.15;
/** The bright part's colour is the next ring's; the dim part is a darker blue-green (sRGB hex, as a material's `color` takes it). */
export const RIBBON_BRIGHT_HEX = 0x7fe9ff;
export const RIBBON_DIM_HEX = 0x2a7a96;
/**
 * Their linear RGB, from THREE.Color (which converts sRGB hex to the linear working space, as the rings' materials do):
 * vertex colours are not converted by three, so a raw sRGB triple would draw paler than the rings.
 */
const linear = (hex: number): readonly [number, number, number] => { const c = new THREE.Color(hex); return [c.r, c.g, c.b]; };
export const RIBBON_BRIGHT_RGB = linear(RIBBON_BRIGHT_HEX);
export const RIBBON_DIM_RGB = linear(RIBBON_DIM_HEX);

/** The planner's cache key for a dungeon: the LANDBLOCK of the live cell id (it changes at every doorway; the legs must not), -1 outdoors. */
export const dungeonKeyOf = (inDungeon: boolean, cellOrLandblockId: number): number => (inDungeon ? (cellOrLandblockId & 0xffff0000) >>> 0 : -1);

/** Least time between two tries at a cell graph that was still streaming (ms): loading one reads the whole landblock. */
export const GRAPH_RETRY_MS = 1000;

/** What leg planning needs of a dungeon's cell graph, in the graph's landblock frame. */
export interface LegDeps {
  /** The cell standing at `p` (a tour point's own cell), or null. */
  cellAt(p: Vec3): number | null;
  /** The walk's route between two cells (doorways then `to`), or null when there is none. */
  route(fromCell: number, from: Vec3, toCell: number, to: Vec3): ReadonlyArray<Vec3 & { feet?: number }> | null;
}

/** LegDeps over a real cell graph: the cell whose floor is under the point at its height, the walk's own search (findRouteViaOutside, maxDrop 0). */
export function cellGraphLegDeps(g: CellGraph): LegDeps {
  return {
    cellAt(p) {
      let best: number | null = null, bestDz = Infinity;
      for (const f of floorsAt(g, p.x, p.y)) {
        const dz = Math.abs(f.z - p.z);
        if (dz < bestDz) { bestDz = dz; best = f.cell; }
      }
      return bestDz <= 1.5 ? best : null;
    },
    // The walk's own search (host.route, with noDrops): body-sized openings first, then any opening, counter spots.
    route: (fc, from, tc, to) => findRouteViaOutside(g, fc, from, tc, to, { maxDrop: 0 }),
  };
}

export interface DungeonLegCtx { lbX: number; lbY: number; deps: LegDeps }

/** What the planner worker answers for a route's legs: one flat polyline per leg, `notReady` (its graph is incomplete: ask again later), or null (it is gone: plan here). */
export type RemoteLegsAnswer = { legs: Float64Array[] } | { notReady: true } | null;

/** A straight leg `a` to `b` sampled every LEG_SAMPLE_M (flat x, y, z; a NaN y is the ground's). */
export function straightLeg(a: RoutePoint, b: RoutePoint): Float64Array {
  const len = Math.hypot(b.x - a.x, b.z - a.z);
  const segs = Math.max(1, Math.min(LEG_MAX_SAMPLES - 1, Math.ceil(len / LEG_SAMPLE_M)));
  const out = new Float64Array((segs + 1) * 3);
  const both = Number.isFinite(a.y) && Number.isFinite(b.y);
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    out[i * 3] = a.x + (b.x - a.x) * t;
    out[i * 3 + 1] = both ? a.y + (b.y - a.y) * t : Number.NaN;
    out[i * 3 + 2] = a.z + (b.z - a.z) * t;
  }
  return out;
}

/**
 * One dungeon leg: the walk's doorway chain from `a` to `b` (global frame in and out). Each doorway stands on its floor
 * (`feet`, else its z), so the ribbon lies on the floor, not at the middle of the opening. No cell or no route: the straight
 * leg (the walk will find its own way; the line is a hint).
 */
export function dungeonLeg(a: RoutePoint, b: RoutePoint, c: DungeonLegCtx): Float64Array {
  const from = { x: a.x - c.lbX, y: a.z - c.lbY, z: a.y };
  const to = { x: b.x - c.lbX, y: b.z - c.lbY, z: b.y };
  let chain: ReadonlyArray<Vec3 & { feet?: number }> | null = null;
  if ([from.x, from.y, from.z, to.x, to.y, to.z].every(Number.isFinite)) {
    const ca = c.deps.cellAt(from), cb = c.deps.cellAt(to);
    if (ca !== null && cb !== null) chain = c.deps.route(ca, from, cb, to);
  }
  if (!chain || !chain.length) return straightLeg(a, b);
  const out = new Float64Array((chain.length + 2) * 3);
  let n = 0;
  const add = (x: number, y: number, z: number): void => {
    if (![x, y, z].every(Number.isFinite)) return;
    if (n && Math.hypot(x - out[(n - 1) * 3], z - out[(n - 1) * 3 + 2]) < 0.05 && Math.abs(y - out[(n - 1) * 3 + 1]) < 0.3) return;
    out[n * 3] = x; out[n * 3 + 1] = y; out[n * 3 + 2] = z; n++;
  };
  add(a.x, a.y, a.z);
  for (const p of chain) add(p.x + c.lbX, (p.feet ?? p.z), p.y + c.lbY);
  add(b.x, b.y, b.z);
  if (n < 2) return straightLeg(a, b);
  return out.slice(0, n * 3);
}

/** Plans and caches the legs of one route. */
export class RoutePathPlanner {
  points: ReadonlyArray<RoutePoint> = [];
  legs: Array<Float64Array | null> = [];
  private dungeon: DungeonLegCtx | null = null;
  private dungeonKey = -1;
  /** A dungeon's graph was not ready at the last sync: look again, but not before `retryAt`. */
  private awaitingGraph = false;
  private retryAt = 0;

  /** Whether the cached legs are for this route and dungeon (planned, or being planned by the worker). */
  private sameRoute(points: ReadonlyArray<RoutePoint>, dungeonKey: number): boolean {
    return points === this.points && dungeonKey === this.dungeonKey;
  }

  /** Whether `sync` would keep the cached legs: the same route, and not one still waiting on the planner worker (that is planned here instead). */
  private same(points: ReadonlyArray<RoutePoint>, dungeonKey: number): boolean {
    return this.sameRoute(points, dungeonKey) && !this.remote;
  }

  /** A dungeon route whose legs the planner worker is planning (planner/plannerClient.ts); null once they landed or when planned here. */
  private remote: { inFlight: boolean; retryAt: number } | null = null;
  /** Bumped at every new route, so an answer for an earlier one is ignored. */
  private remoteToken = 0;
  private remoteNow = 0;

  /**
   * Sets the route. The legs are kept while the same array is passed with the same `dungeonKey` (-1 outdoors, else the
   * dungeon landblock id); a new route, or entering or leaving a dungeon, replans. `dungeon` is read only when a plan starts.
   */
  sync(points: ReadonlyArray<RoutePoint>, dungeonKey: number, dungeon: () => DungeonLegCtx | null, now: number = performance.now()): void {
    if (this.same(points, dungeonKey) && !this.awaitingGraph) return;
    if (this.same(points, dungeonKey) && now < this.retryAt) return;
    this.points = points;
    this.dungeonKey = dungeonKey;
    this.remote = null;
    this.remoteToken++;
    const n = points.length;
    this.legs = new Array<Float64Array | null>(n >= 2 ? n : 0).fill(null);
    this.dungeon = null;
    this.awaitingGraph = false;
    if (n < 2) return;
    if (dungeonKey < 0) {
      for (let i = 0; i < n; i++) this.legs[i] = straightLeg(points[i], points[(i + 1) % n]);
      return;
    }
    this.dungeon = dungeon();
    // No graph yet (or one still streaming): draw no legs and look again after GRAPH_RETRY_MS, rather than cache straight lines
    // through walls or load the landblock four times a second.
    if (!this.dungeon) { this.awaitingGraph = true; this.retryAt = now + GRAPH_RETRY_MS; }
  }

  /**
   * `sync` for a dungeon route whose legs the planner worker plans (updatePatrolRibbon, while the worker is available): straight
   * placeholder legs now, all of `ask`'s polylines when they land (one `ask` per route; the same route and dungeon keep what
   * is cached). `notReady` (the worker's graph is incomplete: a file is still streaming) asks again after GRAPH_RETRY_MS, like
   * the local graph retry. A null answer (the worker failed) forgets the route, so the next `sync` plans it here, as before.
   */
  syncRemote(points: ReadonlyArray<RoutePoint>, dungeonKey: number, ask: () => Promise<RemoteLegsAnswer>, now: number = performance.now()): void {
    this.remoteNow = now;
    if (this.sameRoute(points, dungeonKey)) {
      const r = this.remote;
      if (r && !r.inFlight && now >= r.retryAt) this.askRemote(r, ask);
      return;
    }
    this.points = points;
    this.dungeonKey = dungeonKey;
    this.remote = null;
    this.remoteToken++;
    this.dungeon = null;
    this.awaitingGraph = false;
    const n = points.length;
    this.legs = new Array<Float64Array | null>(n >= 2 ? n : 0).fill(null);
    if (n < 2) return;
    for (let i = 0; i < n; i++) this.legs[i] = straightLeg(points[i], points[(i + 1) % n]);
    const r = { inFlight: false, retryAt: 0 };
    this.remote = r;
    this.askRemote(r, ask);
  }

  private askRemote(r: { inFlight: boolean; retryAt: number }, ask: () => Promise<RemoteLegsAnswer>): void {
    const token = this.remoteToken;
    const n = this.legs.length;
    r.inFlight = true;
    let answer: Promise<RemoteLegsAnswer>;
    try { answer = ask(); } catch { answer = Promise.resolve(null); }
    answer.then((a) => {
      if (token !== this.remoteToken || this.remote !== r) return; // another route since, or planned here since
      r.inFlight = false;
      if (a && 'legs' in a && a.legs.length === n) { this.legs = a.legs.slice(); this.remote = null; return; }
      if (a && 'notReady' in a) { r.retryAt = this.remoteNow + GRAPH_RETRY_MS; return; }
      // The worker is gone (or answered what was not asked): forget the route; the next `sync` plans it here.
      this.remote = null;
      this.points = [];
    }, () => {
      if (token !== this.remoteToken || this.remote !== r) return;
      this.remote = null;
      this.points = [];
    });
  }

  /** Plans unplanned dungeon legs, the one the character is on (ending at `next`) first, for about `budgetMs`. Returns whether any is left. */
  step(next: number, budgetMs: number, now: () => number = () => performance.now()): boolean {
    const n = this.legs.length;
    if (!this.dungeon || n < 2) return false;
    const t0 = now();
    const start = (((Math.trunc(Number.isFinite(next) ? next : 0) - 1) % n) + n) % n;
    for (let k = 0; k < n; k++) {
      const i = (start + k) % n;
      if (this.legs[i]) continue;
      this.legs[i] = dungeonLeg(this.points[i], this.points[(i + 1) % n], this.dungeon);
      if (now() - t0 >= budgetMs) break;
    }
    return this.legs.some((l) => !l);
  }
}

/** The ribbon's preallocated buffers, handed to the mesh once; an update only rewrites them. */
export class RibbonBuffers {
  readonly position = new Float32Array(RIBBON_MAX_PATH_VERTS * 2 * 3);
  readonly color = new Float32Array(RIBBON_MAX_PATH_VERTS * 2 * 3);
  /** Two triangles per path segment, fixed for the buffer's size. */
  readonly index = new Uint16Array((RIBBON_MAX_PATH_VERTS - 1) * 6);
  /** The path in the render frame (x, y, z) and each vertex's part: 1 bright, 0 dim. */
  readonly px = new Float32Array(RIBBON_MAX_PATH_VERTS);
  readonly py = new Float32Array(RIBBON_MAX_PATH_VERTS);
  readonly pz = new Float32Array(RIBBON_MAX_PATH_VERTS);
  readonly bright = new Uint8Array(RIBBON_MAX_PATH_VERTS);
  /** Path vertices written by the last build. */
  count = 0;
  constructor() {
    for (let k = 0; k < RIBBON_MAX_PATH_VERTS - 1; k++) {
      const a = 2 * k, o = k * 6;
      this.index[o] = a; this.index[o + 1] = a + 1; this.index[o + 2] = a + 2;
      this.index[o + 3] = a + 1; this.index[o + 4] = a + 3; this.index[o + 5] = a + 2;
    }
  }
}

/** Builds one ribbon; its fields are scratch, so a build allocates nothing. */
class RibbonBuilder {
  private b!: RibbonBuffers;
  private ctx!: RouteRenderCtx;
  // The last converted vertex (render frame).
  private cx = 0; private cy = 0; private cz = 0; private cok = false;
  /** The last converted vertex was finite in x, z but has no known ground (terrain not streamed there). */
  private unresolved = false;
  /** The line ended at an unresolved vertex: nothing more is added, so no segment floats at the feet's height. */
  private stopped = false;

  run(b: RibbonBuffers, pl: RoutePathPlanner, next: number, ctx: RouteRenderCtx, fx: number, fy: number, fz: number): number {
    this.b = b; this.ctx = ctx; b.count = 0; this.stopped = false; this.unresolved = false;
    const n = pl.legs.length;
    if (n < 2) return 0;
    const nx = ((Math.trunc(Number.isFinite(next) ? next : 0) % n) + n) % n;
    const L = (nx - 1 + n) % n;
    const legL = pl.legs[L], legN = pl.legs[nx];
    // The character's place on its own leg: the nearest point of the leg's segments.
    let seg = -1, qx = fx, qy = fy, qz = fz;
    if (legL && legL.length >= 6) {
      let best = Infinity;
      for (let j = 0; j + 1 < legL.length / 3; j++) {
        this.conv(ctx, legL, j); const ax = this.cx, ay = this.cy, az = this.cz, aok = this.cok;
        this.conv(ctx, legL, j + 1);
        if (!aok || !this.cok) continue;
        const dx = this.cx - ax, dz = this.cz - az, l2 = dx * dx + dz * dz;
        const t = l2 > 1e-9 ? Math.max(0, Math.min(1, ((fx - ax) * dx + (fz - az) * dz) / l2)) : 0;
        const ex = ax + dx * t, ez = az + dz * t, d = (fx - ex) ** 2 + (fz - ez) ** 2;
        if (d < best) { best = d; seg = j; qx = ex; qy = ay + (this.cy - ay) * t; qz = ez; }
      }
    }
    // Bright: the feet, the nearest point of the leg, the rest of the leg, the next leg.
    this.push(fx, fy, fz, 1);
    if (seg >= 0 && legL) {
      this.push(qx, qy, qz, 1);
      for (let j = seg + 1; j < legL.length / 3; j++) { this.conv(ctx, legL, j); this.pushC(1); }
    } else {
      // No leg to follow yet (a dungeon leg not planned): straight to the next point.
      const p = pl.points[nx];
      this.convPoint(ctx, p.x, p.y, p.z); this.pushC(1);
    }
    if (legN) {
      for (let j = 1; j < legN.length / 3; j++) { this.conv(ctx, legN, j); this.pushC(1); }
    }
    // Dim: the legs after, round to the character's own leg, up to where it stands. An unplanned leg ends the line.
    if (legN) {
      const last = b.count - 1;
      this.push(b.px[last], b.py[last], b.pz[last], 0); // the colour changes at a doubled vertex, so the join is sharp
      let ok = true;
      for (let k = 1; k <= n - 2 && ok; k++) {
        const leg = pl.legs[(nx + k) % n];
        if (!leg) { ok = false; break; }
        for (let j = 1; j < leg.length / 3; j++) { this.conv(ctx, leg, j); this.pushC(0); }
      }
      if (ok && legL && seg >= 0) {
        for (let j = 1; j <= seg; j++) { this.conv(ctx, legL, j); this.pushC(0); }
        this.push(qx, qy, qz, 0);
      }
    }
    return this.write();
  }

  /** Leg vertex `j` (global) to the render frame into cx, cy, cz; cok false when it is not finite. */
  private conv(ctx: RouteRenderCtx, leg: Float64Array, j: number): void {
    this.convPoint(ctx, leg[j * 3], leg[j * 3 + 1], leg[j * 3 + 2]);
  }

  private convPoint(ctx: RouteRenderCtx, gx: number, gy: number, gz: number): void {
    const x = ctx.inDungeon ? gx - ctx.lbX - ctx.offX : gx;
    const z = ctx.inDungeon ? gz - ctx.lbY - ctx.offY : gz;
    const xzOk = Number.isFinite(x) && Number.isFinite(z);
    let y = gy;
    if (!Number.isFinite(y) && xzOk) { const g = ctx.groundY(x, z); y = g !== null && Number.isFinite(g) ? g : Number.NaN; }
    this.cx = x; this.cy = y + RIBBON_LIFT_M; this.cz = z;
    this.cok = xzOk && Number.isFinite(y);
    this.unresolved = xzOk && !Number.isFinite(y);
  }

  private pushC(bright: number): void {
    if (this.cok) this.push(this.cx, this.cy, this.cz, bright);
    else if (this.unresolved) this.stopped = true;
  }

  private push(x: number, y: number, z: number, bright: number): void {
    const b = this.b;
    if (this.stopped || b.count >= RIBBON_MAX_PATH_VERTS || !Number.isFinite(x + y + z)) return;
    const i = b.count++;
    b.px[i] = x; b.py[i] = y; b.pz[i] = z; b.bright[i] = bright;
  }

  /** The path's ribbon: left and right of each vertex along the averaged direction of its two segments. Returns the vertex count (2 per path vertex), 0 for fewer than two. */
  private write(): number {
    const b = this.b, n = b.count;
    if (n < 2) { b.count = 0; return 0; }
    const hw = RIBBON_WIDTH_M / 2;
    for (let i = 0; i < n; i++) {
      let ax = 0, az = 0, bx = 0, bz = 0;
      if (i > 0) { ax = b.px[i] - b.px[i - 1]; az = b.pz[i] - b.pz[i - 1]; const l = Math.hypot(ax, az); if (l > 1e-4) { ax /= l; az /= l; } else { ax = 0; az = 0; } }
      if (i < n - 1) { bx = b.px[i + 1] - b.px[i]; bz = b.pz[i + 1] - b.pz[i]; const l = Math.hypot(bx, bz); if (l > 1e-4) { bx /= l; bz /= l; } else { bx = 0; bz = 0; } }
      let dx = ax + bx, dz = az + bz;
      const dl = Math.hypot(dx, dz);
      if (dl < 1e-3) { dx = bx || ax; dz = bz || az; } else { dx /= dl; dz /= dl; }
      if (dx === 0 && dz === 0) dx = 1; // a lone point: any direction
      // The corner's miter, held to 2x the half width so a hairpin cannot spike.
      const rx = bx !== 0 || bz !== 0 ? bx : ax, rz = bx !== 0 || bz !== 0 ? bz : az;
      const cos = Math.max(0.5, Math.abs(dx * rx + dz * rz));
      const w = hw / cos;
      const nx = -dz * w, nz = dx * w;
      const o = i * 6;
      b.position[o] = b.px[i] + nx; b.position[o + 1] = b.py[i]; b.position[o + 2] = b.pz[i] + nz;
      b.position[o + 3] = b.px[i] - nx; b.position[o + 4] = b.py[i]; b.position[o + 5] = b.pz[i] - nz;
      const rgb = b.bright[i] ? RIBBON_BRIGHT_RGB : RIBBON_DIM_RGB;
      for (let k = 0; k < 2; k++) { b.color[o + k * 3] = rgb[0]; b.color[o + k * 3 + 1] = rgb[1]; b.color[o + k * 3 + 2] = rgb[2]; }
    }
    return n * 2;
  }
}

const builder = new RibbonBuilder();

/**
 * Writes the loop's ribbon into `b` for a character at render-frame (fx, fy, fz) heading for point `next`; returns the ribbon's
 * vertex count (0 when there is nothing to draw). Allocates nothing. `ctx` is routeRender's (the same frame conversion).
 */
export function buildRibbon(b: RibbonBuffers, planner: RoutePathPlanner, next: number, ctx: RouteRenderCtx, fx: number, fy: number, fz: number): number {
  if (!Number.isFinite(fx) || !Number.isFinite(fy) || !Number.isFinite(fz)) return 0;
  return builder.run(b, planner, next, ctx, fx, fy + RIBBON_LIFT_M, fz);
}

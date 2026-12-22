/**
 * DreamWeave fork, auto-play: the planning of a route's legs, free of three.js and of the agent stack, so the planner worker
 * (planner/plannerCore.ts) can import it without bundling either. routePath.ts re-exports everything here (its ribbon drawing
 * keeps the three.js colours), so every existing import of these names keeps working.
 */
import type { RoutePoint } from './controller.js';
import { findRouteViaOutside, floorsAt, type CellGraph, type Vec3 } from '../../agent/cellPath.js';

/** Outdoor legs are sampled this often (metres), so the line follows the terrain. */
export const LEG_SAMPLE_M = 2;
/** The most samples one straight leg carries. */
export const LEG_MAX_SAMPLES = 256;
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
    // The walker's search (host.route, with noDrops) without its use-range limit, so a hint still draws the way to a counter or
    // window spot: body-sized openings first, then a spot outside a low opening, then any opening.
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

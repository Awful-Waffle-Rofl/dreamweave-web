/**
 * Cut-out cards that sample across the border of their picture.
 *
 * Retail samples a surface batch with TEXADDRESS_WRAP when any of its polygons is stippled and CLAMP otherwise (world-geom `GfxObjGeometry.clampUV`). Many leaf cards are stippled, so wrapped,
 * without ever tiling: a redwood branch (0x010036DA, texture 0x0500260D) runs u 0 to 1 and tiles only in v. At u = 1 the filter then mixes in the column at u = 0, where the branches leave
 * the picture fully opaque, and each one shows as a short dash floating at the card's outer edge. Retail's alpha test (reference 200) throws a half-mixed texel away; Multiple Pass Alpha
 * blends it, so it shows.
 *
 * The rule here, for cut-out surfaces only: an axis along which the batch reaches the border of its picture and never crosses it is clamped on that axis. Nothing but the filtered border texel
 * changes, as with retail's own clamp. An axis that tiles stays wrapped. So does one that stays clear of both borders: it has nothing to bleed, and a script may scroll it (the one scrolling
 * cut-out in the shipped data, 0x01002A65, tiles in u and sits at a constant v = 0.5).
 */
import type { WrapMode } from '../gl/TextureArrays.js';

/** How a surface's texture layer wraps, as the low bits of a binding key. 0 and 1 are retail's two modes (the old `clamp` flag). */
export const WRAP_REPEAT = 0;
export const WRAP_CLAMP = 1;
export const WRAP_CLAMP_U = 2;
export const WRAP_CLAMP_V = 3;
export const WRAP_MODES: readonly WrapMode[] = ['repeat', 'clamp', 'clampU', 'clampV'];

/** A batch may pass a border by this much (picture widths) and still count as ending there: modelled UVs miss by up to a few thousandths. */
export const BORDER_SLACK = 1 / 128;
/** A batch that comes this close to a border reaches it: the coarser mip levels filter that far across. */
export const BORDER_REACH = 1 / 16;

/** The whole picture (integer period) an axis range lies in when it reaches a border of it and crosses none; null when it tiles or stays clear of both. */
export function borderPeriod(lo: number, hi: number): number | null {
  const k = Math.floor(lo + BORDER_SLACK);
  if (!(hi <= k + 1 + BORDER_SLACK)) return null;
  return lo < k + BORDER_REACH || hi > k + 1 - BORDER_REACH ? k : null;
}

/** What one surface batch draws with: its wrap code, and the whole pictures to take off its UVs so the clamped axis runs 0 to 1. */
export interface CardEdge { wrap: number; du: number; dv: number }

export interface CardGeometry {
  uvs: ArrayLike<number>;
  indices: ArrayLike<number>;
  /** Per triangle. */
  surfaceIndices: ArrayLike<number>;
  /** Per triangle: retail clamps it already. */
  clampUV: ArrayLike<boolean>;
}

/** Per surface index, the wrapped cut-out batches that clamp on at least one axis; null when there is none. */
export function cardEdges(g: CardGeometry, isCutout: (surfaceIndex: number) => boolean): Map<number, CardEdge> | null {
  const range = new Map<number, [number, number, number, number]>();
  const cutout = new Map<number, boolean>();
  for (let t = 0; t < g.surfaceIndices.length; t++) {
    if (g.clampUV[t]) continue;
    const si = g.surfaceIndices[t];
    let c = cutout.get(si);
    if (c === undefined) { c = isCutout(si); cutout.set(si, c); }
    if (!c) continue;
    let r = range.get(si);
    if (!r) { r = [Infinity, -Infinity, Infinity, -Infinity]; range.set(si, r); }
    for (let i = t * 3; i < t * 3 + 3; i++) {
      const u = g.uvs[g.indices[i] * 2], v = g.uvs[g.indices[i] * 2 + 1];
      if (u < r[0]) r[0] = u; if (u > r[1]) r[1] = u;
      if (v < r[2]) r[2] = v; if (v > r[3]) r[3] = v;
    }
  }
  let out: Map<number, CardEdge> | null = null;
  for (const [si, r] of range) {
    const u = borderPeriod(r[0], r[1]), v = borderPeriod(r[2], r[3]);
    if (u === null && v === null) continue;
    (out ??= new Map()).set(si, { wrap: u === null ? WRAP_CLAMP_V : v === null ? WRAP_CLAMP_U : WRAP_CLAMP, du: u ?? 0, dv: v ?? 0 });
  }
  return out;
}

export interface CardVertices { positions: Float32Array; normals: Float32Array; uvs: Float32Array }

/**
 * Take each batch's whole pictures off its UVs. A clamped axis must run 0 to 1, but many cards are modelled one picture along (u 1 to 2). A vertex can be shared with a batch that does not
 * move, so a moved corner gets a vertex of its own, appended; `indices` (three per triangle, `surfaceOf` per triangle) is rewritten in place. Returns `v` itself when no batch moves.
 */
export function moveCardUvs(v: CardVertices, indices: number[], surfaceOf: (triangle: number) => number, edges: ReadonlyMap<number, CardEdge>): CardVertices {
  const from: number[] = [], du: number[] = [], dv: number[] = [];
  const base = v.positions.length / 3;
  const made = new Map<string, number>();
  for (let t = 0; t * 3 < indices.length; t++) {
    const e = edges.get(surfaceOf(t));
    if (!e || (e.du === 0 && e.dv === 0)) continue;
    for (let i = t * 3; i < t * 3 + 3; i++) {
      const k = `${indices[i]}:${e.du}:${e.dv}`;
      let n = made.get(k);
      if (n === undefined) { n = base + from.length; made.set(k, n); from.push(indices[i]); du.push(e.du); dv.push(e.dv); }
      indices[i] = n;
    }
  }
  if (from.length === 0) return v;
  const grow = (a: Float32Array, per: number): Float32Array => {
    const b = new Float32Array(a.length + from.length * per);
    b.set(a);
    for (let i = 0; i < from.length; i++) for (let c = 0; c < per; c++) b[a.length + i * per + c] = a[from[i] * per + c];
    return b;
  };
  const uvs = grow(v.uvs, 2);
  for (let i = 0; i < from.length; i++) { uvs[(base + i) * 2] -= du[i]; uvs[(base + i) * 2 + 1] -= dv[i]; }
  return { positions: grow(v.positions, 3), normals: grow(v.normals, 3), uvs };
}

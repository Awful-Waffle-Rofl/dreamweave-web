/**
 * Quest marker glyph meshes: the "?" and "!" as small 3D solids, and the matcap painters that shade them.
 * Three-free: the solids are plain arrays (positions, per-face normals, indices) built by a small extruder that follows three's ExtrudeGeometry (the pre-acgl2 build)
 * step for step - same contour winding, same mitred bevel vectors, same layers - so the glyph is the same shape; only the ear-clipping diagonals of the flat caps may differ.
 * Only the matcap painter needs a canvas and it returns null without one.
 *
 * Glyph space: the body's bottom sits at y = 0 (the outline shell reaches about 0.02 below), it is about
 * GLYPH_HEIGHT tall at scale 1 and lies in the local XY plane facing +Z. The "?" is asymmetric (its hook's free end is at x < 0), so the mesh is built mirrored (mirrorX) for the
 * mirrored world camera (see QuestMarkerOverlay).
 */
/** Glyph height in metres at scale 1. */
export const GLYPH_HEIGHT = 0.5;

/** 'gloss' is the shipped look (lit gem); 'toon' is the two-tone alternative. Change this one line to switch. */
export type QuestMarkerStyle = 'gloss' | 'toon';
export const QUEST_MARKER_STYLE: QuestMarkerStyle = 'gloss';

/** How far the outline shell grows every part of the glyph, per style (metres at scale 1). */
export const OUTLINE_PAD: Readonly<Record<QuestMarkerStyle, number>> = { gloss: 0.012, toon: 0.02 };

/**
 * Detail: the body gets a one-step chamfer on every edge (the cut facets catch the matcap like a cut gem); the
 * outline shell is a plain prism (it is only seen as a thin rim), so it costs fewer triangles.
 */
export interface GlyphDetail { chamfer: boolean }
export const FULL_DETAIL: GlyphDetail = { chamfer: true };
export const COARSE_DETAIL: GlyphDetail = { chamfer: false };

/** Front-to-back thickness of the flat slab, and the chamfer cut into each face edge. */
const SLAB = 0.05;
const CHAMFER_DEPTH = 0.018;
export const CHAMFER_WIDTH = 0.014;
/** Half the stroke width of the "?" before the chamfer adds its width. */
export const ASK_HALF = 0.034;

export type P = readonly [number, number];

// The "?" centreline: a squared-off hook, from its free end (upper left) over the top, down the right side, a
// diagonal back to the middle, then the short stem. Straight runs and hard corners, no curves. The right-side run
// must stay long enough that the outline shell's inner mitres do not cross over it (a test pins this).
export const ASK_PATH: readonly P[] = [
  [-0.105, 0.37], [-0.062, 0.445], [0.062, 0.445], [0.105, 0.395], [0.105, 0.33], [0, 0.265], [0, 0.19],
];

/** The free end of the "?" hook in glyph space (x < 0, upper left): the start of the path. */
export function askHookEnd(): { x: number; y: number; z: number } {
  return { x: ASK_PATH[0][0], y: ASK_PATH[0][1], z: 0 };
}

function sub(a: P, b: P): P { return [a[0] - b[0], a[1] - b[1]]; }
function unit(v: P): P { const l = Math.hypot(v[0], v[1]); return [v[0] / l, v[1] / l]; }
/** Left normal of a direction. */
function left(v: P): P { return [-v[1], v[0]]; }

/** A stroke of half-width `h` along `path`, as one closed outline (square ends, mitred corners). */
export function strokeOutline(path: readonly P[], h: number): P[] {
  const l: P[] = [], r: P[] = [];
  for (let i = 0; i < path.length; i++) {
    const dIn = i > 0 ? unit(sub(path[i], path[i - 1])) : null;
    const dOut = i < path.length - 1 ? unit(sub(path[i + 1], path[i])) : null;
    let n: P, k = h;
    if (dIn && dOut) {
      const a = left(dIn), b = left(dOut);
      n = unit([a[0] + b[0], a[1] + b[1]]);
      k = h / (n[0] * a[0] + n[1] * a[1]); // mitre length
    } else n = left((dIn ?? dOut)!);
    l.push([path[i][0] + n[0] * k, path[i][1] + n[1] * k]);
    r.push([path[i][0] - n[0] * k, path[i][1] - n[1] * k]);
  }
  return [...l, ...r.reverse()];
}

/** Signed area: positive when the polygon winds counter-clockwise. */
function area(poly: readonly P[]): number {
  let a = 0;
  for (let i = 0; i < poly.length; i++) { const p = poly[i], q = poly[(i + 1) % poly.length]; a += p[0] * q[1] - q[0] * p[1]; }
  return a * 0.5;
}

/** Grows a simple polygon outward by `d` (mitred), whichever way it winds. */
export function grow(poly: readonly P[], d: number): P[] {
  if (d === 0) return [...poly];
  const out = area(poly) > 0 ? -1 : 1; // CCW: outward is the right normal
  return poly.map((p, i) => {
    const prev = poly[(i + poly.length - 1) % poly.length], next = poly[(i + 1) % poly.length];
    const a = left(unit(sub(p, prev))), b = left(unit(sub(next, p)));
    const n = unit([a[0] + b[0], a[1] + b[1]]);
    const k = d / (n[0] * a[0] + n[1] * a[1]);
    return [p[0] + out * n[0] * k, p[1] + out * n[1] * k] as P;
  });
}

/** A diamond (the dot under both glyphs), centred at (x, y) with half-diagonal r. */
function diamond(x: number, y: number, r: number): P[] {
  return [[x, y + r], [x + r * 0.9, y], [x, y - r], [x - r * 0.9, y]];
}

// ---- the solid ------------------------------------------------------------------------------------------------------------------------------

/** A glyph solid, wound counter-clockwise from outside for the UNMIRRORED right-handed view (the record's convention): flat per-face normals, welded corners. */
export interface GlyphMesh { positions: Float32Array; normals: Float32Array; indices: Uint32Array }

/** Ear-clips a simple polygon given in order (either winding); returns index triples of triangles that wind counter-clockwise. */
function earClip(poly: readonly P[]): number[] {
  const n = poly.length;
  const idx: number[] = [];
  for (let i = 0; i < n; i++) idx.push(i);
  if (area(poly) < 0) idx.reverse();
  const out: number[] = [];
  const cross = (a: P, b: P, c: P): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
  const inside = (a: P, b: P, c: P, p: P): boolean => cross(a, b, p) >= -1e-12 && cross(b, c, p) >= -1e-12 && cross(c, a, p) >= -1e-12;
  let guard = n * n + 8;
  while (idx.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let i = 0; i < idx.length; i++) {
      const ia = idx[(i + idx.length - 1) % idx.length], ib = idx[i], ic = idx[(i + 1) % idx.length];
      const a = poly[ia], b = poly[ib], c = poly[ic];
      if (cross(a, b, c) <= 1e-14) continue; // reflex or collinear: not an ear
      let ear = true;
      for (let j = 0; j < idx.length && ear; j++) {
        const k = idx[j];
        if (k === ia || k === ib || k === ic) continue;
        if (inside(a, b, c, poly[k])) ear = false;
      }
      if (!ear) continue;
      out.push(ia, ib, ic);
      idx.splice(i, 1);
      clipped = true;
      break;
    }
    if (!clipped) break; // degenerate input: stop rather than loop
  }
  if (idx.length === 3) out.push(idx[0], idx[1], idx[2]);
  return out;
}

/** three's ExtrudeGeometry getBevelVec: the shift of `pt` along the two adjacent edges' mitre for a contour that winds clockwise (shifting by +size grows it). */
function bevelVec(pt: P, prev: P, next: P): P {
  const px = pt[0] - prev[0], py = pt[1] - prev[1];
  const nx = next[0] - pt[0], ny = next[1] - pt[1];
  const prevLenSq = px * px + py * py;
  const col = px * ny - py * nx;
  let tx: number, ty: number, shrink: number;
  if (Math.abs(col) > Number.EPSILON) {
    const prevLen = Math.sqrt(prevLenSq), nextLen = Math.sqrt(nx * nx + ny * ny);
    const ppx = prev[0] - py / prevLen, ppy = prev[1] + px / prevLen;
    const pnx = next[0] - ny / nextLen, pny = next[1] + nx / nextLen;
    const sf = ((pnx - ppx) * ny - (pny - ppy) * nx) / (px * ny - py * nx);
    tx = ppx + px * sf - pt[0]; ty = ppy + py * sf - pt[1];
    const lenSq = tx * tx + ty * ty;
    if (lenSq <= 2) return [tx, ty];
    shrink = Math.sqrt(lenSq / 2);
  } else {
    let same = false;
    if (px > Number.EPSILON) { if (nx > Number.EPSILON) same = true; }
    else if (px < -Number.EPSILON) { if (nx < -Number.EPSILON) same = true; }
    else if (Math.sign(py) === Math.sign(ny)) same = true;
    if (same) { tx = -py; ty = px; shrink = Math.sqrt(prevLenSq); }
    else { tx = px; ty = py; shrink = Math.sqrt(prevLenSq / 2); }
  }
  return [tx / shrink, ty / shrink];
}

/** Accumulates triangles as flat-shaded vertices and welds identical (position, normal) pairs, as three's mergeVertices did on the unindexed extrusion. */
class Welder {
  readonly positions: number[] = [];
  readonly normals: number[] = [];
  readonly indices: number[] = [];
  private readonly seen = new Map<string, number>();
  tri(a: readonly number[], b: readonly number[], c: readonly number[]): void {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    const l = Math.hypot(nx, ny, nz);
    if (!(l > 1e-12)) return; // a sliver: no face
    nx /= l; ny /= l; nz /= l;
    for (const p of [a, b, c]) {
      const key = `${Math.round(p[0] * 1e4)},${Math.round(p[1] * 1e4)},${Math.round(p[2] * 1e4)},${Math.round(nx * 1e4)},${Math.round(ny * 1e4)},${Math.round(nz * 1e4)}`;
      let at = this.seen.get(key);
      if (at === undefined) { at = this.positions.length / 3; this.seen.set(key, at); this.positions.push(p[0], p[1], p[2]); this.normals.push(nx, ny, nz); }
      this.indices.push(at);
    }
  }
}

/**
 * Extrudes one polygon into `w`: `depth` front to back from z = zShift, with a one-segment bevel (`thickness` deep, `size` wide) when given. Mirrors ExtrudeGeometry's layers:
 * the contour at z = -thickness, grown by `size` at 0 and at depth, the contour again at depth + thickness; no bevel is two layers.
 */
function extrude(w: Welder, poly: readonly P[], depth: number, bevel: { thickness: number; size: number } | null, zShift: number): void {
  const contour: P[] = area(poly) > 0 ? [...poly].reverse() : [...poly]; // clockwise, as three's contour
  const n = contour.length;
  type V = { x: number; y: number; z: number };
  const layers: V[][] = [];
  const make = (shift: number, z: number, mov: P[] | null): void => { layers.push(contour.map((p, i) => ({ x: p[0] + (mov ? mov[i][0] * shift : 0), y: p[1] + (mov ? mov[i][1] * shift : 0), z: z + zShift }))); };
  if (bevel) {
    const mov = contour.map((p, i) => bevelVec(p, contour[(i + n - 1) % n], contour[(i + 1) % n]));
    make(0, -bevel.thickness, mov); make(bevel.size, 0, mov); make(bevel.size, depth, mov); make(0, depth + bevel.thickness, mov);
  } else { make(0, 0, null); make(0, depth, null); }
  // The caps: the first layer's contour faces -z, the last +z.
  const tris = earClip(contour);
  const first = layers[0], last = layers[layers.length - 1];
  const pt = (l: V[], i: number): number[] => [l[i].x, l[i].y, l[i].z];
  for (let t = 0; t < tris.length; t += 3) {
    w.tri(pt(last, tris[t]), pt(last, tris[t + 1]), pt(last, tris[t + 2]));
    w.tri(pt(first, tris[t + 2]), pt(first, tris[t + 1]), pt(first, tris[t]));
  }
  // The walls: the outward side of a clockwise contour is left of its travel direction.
  for (let s = 0; s + 1 < layers.length; s++) {
    for (let i = 0; i < n; i++) {
      const k = (i + 1) % n;
      const ox = -(contour[k][1] - contour[i][1]), oy = contour[k][0] - contour[i][0];
      const a = pt(layers[s], i), b = pt(layers[s], k), c = pt(layers[s + 1], k), d = pt(layers[s + 1], i);
      for (const [p, q, r] of [[a, b, c], [a, c, d]]) {
        const nx = (q[1] - p[1]) * (r[2] - p[2]) - (q[2] - p[2]) * (r[1] - p[1]);
        const ny = (q[2] - p[2]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[2] - p[2]);
        if (nx * ox + ny * oy >= 0) w.tri(p, q, r); else w.tri(p, r, q);
      }
    }
  }
}

/**
 * Extrudes outlines into slabs centred on z = 0. The body is chamfered; with `pad` (the outline shell) every face
 * is pushed out by pad beyond the chamfered body's extent, as an unchamfered prism.
 */
function slab(polys: readonly P[][], pad: number, d: GlyphDetail): GlyphMesh {
  const w = new Welder();
  for (const poly of polys) {
    const chamfer = d.chamfer && pad === 0;
    const grown = chamfer ? poly : grow(poly, CHAMFER_WIDTH + pad);
    const depth = chamfer ? SLAB : SLAB + 2 * (CHAMFER_DEPTH + pad);
    extrude(w, grown, depth, chamfer ? { thickness: CHAMFER_DEPTH, size: CHAMFER_WIDTH } : null, -depth / 2);
  }
  return { positions: Float32Array.from(w.positions), normals: Float32Array.from(w.normals), indices: Uint32Array.from(w.indices) };
}

/** "!": a blade that narrows to a point, over a diamond dot. `pad` grows every face (the outline shell). */
export function bangGeometry(pad: number, d: GlyphDetail = FULL_DETAIL): GlyphMesh {
  const blade: P[] = [[-0.06, 0.455], [0.06, 0.455], [0.026, 0.2], [0, 0.17], [-0.026, 0.2]];
  return slab([blade, diamond(0, 0.07, 0.05)], pad, d);
}

/** "?": a squared-off hook with a short stem, over a diamond dot. */
export function askGeometry(pad: number, d: GlyphDetail = FULL_DETAIL): GlyphMesh {
  return slab([strokeOutline(ASK_PATH, ASK_HALF), diamond(0, 0.07, 0.05)], pad, d);
}

/**
 * The mesh as the world draws it: x negated and the winding reversed. The world camera mirrors clip-space x, so the asymmetric "?" would read backwards; the mirror is baked in
 * here, once, and acgl2's own mirrored view then shows the glyph the right way round (the item's scale stays positive).
 */
export function mirrorX(m: GlyphMesh): GlyphMesh {
  const positions = Float32Array.from(m.positions), normals = Float32Array.from(m.normals), indices = Uint32Array.from(m.indices);
  for (let i = 0; i < positions.length; i += 3) { positions[i] = -positions[i]; normals[i] = -normals[i]; }
  for (let i = 0; i < indices.length; i += 3) { const b = indices[i + 1]; indices[i + 1] = indices[i + 2]; indices[i + 2] = b; }
  return { positions, normals, indices };
}

// ---- colour ---------------------------------------------------------------------------------------------------------------------------------

const toLinear = (c: number): number => (c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4));
const toSrgb = (c: number): number => (c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055);
const hex2 = (c: number): string => Math.round(Math.max(0, Math.min(1, toSrgb(c))) * 255).toString(16).padStart(2, '0');

/** A '#rrggbb' sRGB colour as LINEAR r, g, b (what the record's item colours are). */
export function linearOfHex(hex: string): [number, number, number] {
  const v = parseInt(hex.slice(1), 16);
  return [toLinear(((v >> 16) & 255) / 255), toLinear(((v >> 8) & 255) / 255), toLinear((v & 255) / 255)];
}

function shade(hex: string, f: number): string {
  const c = linearOfHex(hex);
  const o = f >= 1 ? c.map((x) => x + (1 - x) * (f - 1)) : c.map((x) => x * f);
  return '#' + hex2(o[0]) + hex2(o[1]) + hex2(o[2]);
}

/** Draws a matcap onto a 2D context of size x size. Exported so the painter can be exercised with a stub context. */
export function paintMatcap(g: CanvasRenderingContext2D, s: number, hex: string, style: QuestMarkerStyle): void {
  if (style === 'toon') {
    g.fillStyle = shade(hex, 0.62); g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
    g.fillStyle = hex; g.beginPath(); g.arc(s * 0.43, s * 0.42, s * 0.42, 0, Math.PI * 2); g.fill();
    g.fillStyle = shade(hex, 1.55); g.beginPath(); g.ellipse(s * 0.34, s * 0.3, s * 0.09, s * 0.055, -0.6, 0, Math.PI * 2); g.fill();
    return;
  }
  const base = g.createRadialGradient(s * 0.4, s * 0.36, s * 0.02, s / 2, s / 2, s / 2);
  base.addColorStop(0, shade(hex, 1.35)); base.addColorStop(0.45, hex);
  base.addColorStop(0.85, shade(hex, 0.55)); base.addColorStop(1, shade(hex, 0.75));
  g.fillStyle = base; g.beginPath(); g.arc(s / 2, s / 2, s / 2, 0, Math.PI * 2); g.fill();
  const hi = g.createRadialGradient(s * 0.33, s * 0.28, 0, s * 0.33, s * 0.28, s * 0.16);
  hi.addColorStop(0, 'rgba(255,255,255,0.95)'); hi.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = hi; g.fillRect(0, 0, s, s);
}

/** A matcap canvas in `hex`, or null when it cannot be drawn (no document, or no 2D context). */
export function matcap(hex: string, style: QuestMarkerStyle = QUEST_MARKER_STYLE): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const size = 256;
  const cv = document.createElement('canvas');
  cv.width = cv.height = size;
  const g = cv.getContext('2d');
  if (!g) return null;
  // acgl2's matcap shader samples by VIEW-space normal and the world mirror is projection-only, so a highlight painted upper left would show upper right in game: paint the matcap flipped on X.
  g.translate(size, 0);
  g.scale(-1, 1);
  paintMatcap(g, size, hex, style);
  return cv;
}

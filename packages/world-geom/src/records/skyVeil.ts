/**
 * The sky record of the `sky` Enhanced effect (C4-vl): the Veil night sky and clear nights. The gfx `sky` feature writes it in the before-hook phase of each frame; acgl2's host adopter
 * (dreamweave/acgl2/skyVeilAdopter.ts) reads it and mirrors it into acgl2's `SkyVeil` and sky pass. Three-free: no THREE type, no renderer import.
 *
 * - The Veil: `on` says the Veil stands in for the retail star dome this frame. `rot` is the REF-to-world matrix (row-major 3x3, applied to column vectors), `opacity` the dome's, `pixelRatio`
 *   and `maxPointSize` the star splat's. The data (the six baked cube faces, the star catalog) is set once per build (`setSkyVeilData`, which bumps `dataVersion`), never per frame; the sphere is a
 *   constant (`veilSphere`).
 * - Clear nights: `cloudScale` is the factor the sky pass multiplies the cloud layers' opacity by this frame (1 = retail: day, a Classic/off frame, a sealed interior, a weather night).
 *
 * Written in place: a frame allocates nothing once the data is set.
 */

/** The star catalog as the bake makes it: the fields of dreamweave/gfx/sky/stars.ts `VeilStars`. */
export interface SkyVeilStars {
  readonly count: number;
  readonly dir: Float32Array;
  readonly color: Float32Array;
  readonly sigma: Float32Array;
  readonly halo: Float32Array;
}

export interface SkyVeilRecord {
  /** The Veil stands in for the retail star dome this frame. */
  on: boolean;
  /** REF direction -> world direction (row-major 3x3). */
  readonly rot: Float64Array;
  /** The dome's driven opacity (1 - translucency). */
  opacity: number;
  pixelRatio: number;
  maxPointSize: number;
  /** The baked cube (six RGBA8 faces, `cubeSize` square, CubeFace order) or null before the first build. Replaced, never edited in place. */
  faces: Uint8Array[] | null;
  cubeSize: number;
  stars: SkyVeilStars | null;
  /** Bumped by `setSkyVeilData` and `dropSkyVeilData`: a reader re-copies the data when it differs from the version it holds. */
  dataVersion: number;
  /** Clear nights: the cloud layers' opacity factor this frame (1 = retail). */
  cloudScale: number;
}

export function createSkyVeilRecord(): SkyVeilRecord {
  return { on: false, rot: new Float64Array(9), opacity: 1, pixelRatio: 1, maxPointSize: 1, faces: null, cubeSize: 0, stars: null, dataVersion: 0, cloudScale: 1 };
}

/** The shared record the gfx `sky` feature writes and acgl2's adopter reads. */
export const skyVeil: SkyVeilRecord = createSkyVeilRecord();

/** Nothing this frame: the Veil does not stand in and the clouds are retail. The data stays (a later frame reuses it). */
export function clearSkyVeilRecord(r: SkyVeilRecord): void {
  r.on = false;
  r.cloudScale = 1;
}

/** Hold the baked data of one build. False (nothing changed) for a shape the sky cannot take. */
export function setSkyVeilData(r: SkyVeilRecord, faces: readonly Uint8Array[], size: number, stars: SkyVeilStars): boolean {
  if (faces.length !== 6 || !(size > 0)) return false;
  for (const f of faces) if (f.length !== size * size * 4) return false;
  if (stars.dir.length !== stars.count * 3 || stars.color.length !== stars.count * 3 || stars.sigma.length !== stars.count || stars.halo.length !== stars.count) return false;
  r.faces = faces.slice();
  r.cubeSize = size;
  r.stars = stars;
  r.dataVersion++;
  return true;
}

/** Forget the data (the effect went off): the next build sets it again. */
export function dropSkyVeilData(r: SkyVeilRecord): void {
  if (r.faces === null && r.stars === null) return;
  r.faces = null; r.cubeSize = 0; r.stars = null;
  r.dataVersion++;
}

/**
 * The unit sphere the Veil's sky is drawn on: the tessellation of THREE.SphereGeometry(1, 96, 48), vertex for vertex (the layout the acgl2 sky pass and its winding were written
 * against). Positions xyz, then the triangle indices. `radius` scales it as THREE.SphereGeometry(radius, ...) does (the sky gradient's sphere is the same tessellation at 500, 32, 16).
 */
export const VEIL_SPHERE_WIDTH_SEGMENTS = 96;
export const VEIL_SPHERE_HEIGHT_SEGMENTS = 48;

export interface VeilSphere { readonly positions: Float32Array; readonly indices: Uint16Array }

export function buildVeilSphere(widthSegments = VEIL_SPHERE_WIDTH_SEGMENTS, heightSegments = VEIL_SPHERE_HEIGHT_SEGMENTS, radius = 1): VeilSphere {
  const w = widthSegments, h = heightSegments;
  const positions = new Float32Array((w + 1) * (h + 1) * 3);
  const grid: number[][] = [];
  let n = 0;
  for (let iy = 0; iy <= h; iy++) {
    const row: number[] = [];
    const v = iy / h;
    const theta = v * Math.PI;
    const sinTheta = iy === 0 || iy === h ? 0 : Math.sin(theta); // three writes the pole rows exactly (x = z = 0); Math.sin(Math.PI) is 1.2e-16, so the pole rows are special-cased here to match it bit for bit
    for (let ix = 0; ix <= w; ix++) {
      const u = ix / w;
      const phi = u * Math.PI * 2;
      positions[n * 3] = -radius * Math.cos(phi) * sinTheta; // three's own operation order, so a radius other than 1 rounds the same way
      positions[n * 3 + 1] = radius * Math.cos(theta);
      positions[n * 3 + 2] = radius * Math.sin(phi) * sinTheta;
      row.push(n++);
    }
    grid.push(row);
  }
  const idx: number[] = [];
  for (let iy = 0; iy < h; iy++) {
    for (let ix = 0; ix < w; ix++) {
      const a = grid[iy][ix + 1], b = grid[iy][ix], c = grid[iy + 1][ix], d = grid[iy + 1][ix + 1];
      if (iy !== 0) idx.push(a, b, d);
      if (iy !== h - 1) idx.push(b, c, d);
    }
  }
  return { positions, indices: Uint16Array.from(idx) };
}

let sphere: VeilSphere | null = null;
/** The constant sphere, built on first use. */
export function veilSphere(): VeilSphere { return sphere ??= buildVeilSphere(); }

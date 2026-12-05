/**
 * The world map bake: renders the whole landscape (255 x 255 landblocks) into one
 * FULL_SIZE x FULL_SIZE RGBA picture, parchment-toned, with terrain relief, water,
 * roads and buildings. Pure: no Node APIs and no DAT access. The caller supplies
 * the landscape through `WorldMapSource` (tools/lib/world-map-source.ts reads it
 * from the pinned cell.dat and portal.dat).
 *
 * Ported from the owner-approved prototype (dw-map-mockup scripts/build-hd.mts,
 * STEPS=3). Every number below is the prototype's; changing any of them changes
 * the picture, so bump WORLD_MAP_BAKE_VERSION with it (and re-render the DAT test's golden).
 *
 * Geometry: image pixel (px, py) is north-up; landblock (0, 0) is the south-west
 * corner, so landblock row lby covers image rows up to FULL_SIZE - lby * 16.
 */
import { FULL_SIZE, MAP_CELLS, SEA_RGB } from '../worldMapFormat.ts';

/**
 * Bumped on any visual change to the bake (any constant here, the tone, the source decoding).
 * 2: the outermost terrain vertices of the world copy their inward neighbour (clampBoundaryTypes).
 */
export const WORLD_MAP_BAKE_VERSION = 2;
/** Landblocks a side. */
export const LANDBLOCKS = 255;
/** Image pixels per landblock side: 8 cells x FULL_PX_PER_CELL (2). */
export const PX_PER_LANDBLOCK = 16;
/** Vertices a side of a landblock's terrain grid. */
const VERTS = 9;
/** Metres a landscape cell side. */
const CELL_M = 24;
/** Metres per image pixel. */
const M_PER_PX = 12;

// ---- tone (the parchment grade every land pixel passes through)
export const TONE_DESATURATE = 0.45;
export const TONE_K = 0.82;
export const TONE_BLUE_K = 0.9;
export const TONE_PARCHMENT: readonly [number, number, number] = [232, 214, 170];
export const TONE_PARCHMENT_WEIGHT = 0.18;
export const TONE_RED_LIFT = 6;
/** Luminance weights used by the tone desaturation and the grain tiles. */
export const LUM_R = 0.3;
export const LUM_G = 0.59;
export const LUM_B = 0.11;
/** Missing landblocks (ocean beyond the map, unbuilt blocks): this colour, put through the tone. */
export const MISSING_COLOR = 0x1d213b;

// ---- relief
/** Light direction before normalising: from the north-west, 45 degrees up. */
export const LIGHT_VECTOR: readonly [number, number, number] = [-1, 1, Math.SQRT2];
export const RELIEF_MIN = 0.55;
export const RELIEF_MAX = 1.3;

// ---- grain
export const GRAIN_TILE = 64;
export const GRAIN_AMPLITUDE = 0.15;

// ---- water
export const SEA_COLOR: readonly [number, number, number] = SEA_RGB;
export const FRESH_COLOR: readonly [number, number, number] = [60, 98, 110];
export const WATER_EDGE_LO = 0.25;
export const WATER_EDGE_HI = 0.75;
/** Terrain types drawn as sea (shallow sea, shallow still sea, deep sea). */
export const SEA_TYPES: readonly number[] = [18, 19, 20];
/**
 * Terrain types drawn as fresh water: running water, standing fresh water and
 * type 22 (FauxWaterRunning), which shares WaterRunning's texture and region colour.
 */
export const FRESH_TYPES: readonly number[] = [16, 17, 22];

// ---- roads
export const ROAD_WIDTH = 1.1;
export const ROAD_ALPHA = 0.85;
export const ROAD_COLOR: readonly [number, number, number] = [128, 100, 70];

// ---- buildings
export const BUILDING_COLOR: readonly [number, number, number] = [74, 48, 34];
export const BUILDING_HALO_COLOR: readonly [number, number, number] = [236, 222, 190];
export const BUILDING_HALO_ALPHA = 0.35;

export interface WorldMapLandblock {
  /** 81 terrain words, index x * 9 + y: bits 0-1 road, bits 2-6 terrain type. */
  terrain: ArrayLike<number>;
  /** 81 height-table indices (low 8 bits used), same indexing. */
  heights: ArrayLike<number>;
}

export interface WorldMapSource {
  readLandblock(lbx: number, lby: number): WorldMapLandblock | null;
  /** Building origins in landblock-local metres (x east, y north). */
  readBuildings(lbx: number, lby: number): ReadonlyArray<{ x: number; y: number }>;
  /** Metres by height index. */
  heightTable: ArrayLike<number>;
  /** Region colour [r, g, b] per terrain type. */
  terrainColors: ReadonlyArray<readonly [number, number, number]>;
  /** One GRAIN_TILE^2 luminance modulation tile per terrain type, in [-1, 1] (zeros for none). */
  grain: ReadonlyArray<Float32Array>;
  roadColor: readonly [number, number, number];
}

/**
 * A grain tile from a decoded terrain texture: box-downsample the luminance to
 * GRAIN_TILE^2, then normalise to zero mean and clamp (x - mean) / (2 sd) to [-1, 1].
 */
export function buildGrainTile(rgba: ArrayLike<number>, width: number, height: number): Float32Array {
  const T = GRAIN_TILE;
  const g = new Float32Array(T * T);
  const lum = new Float32Array(T * T);
  let s = 0, s2 = 0;
  for (let y = 0; y < T; y++) {
    for (let x = 0; x < T; x++) {
      const x0 = Math.floor((x * width) / T), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * width) / T));
      const y0 = Math.floor((y * height) / T), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * height) / T));
      let a = 0, n = 0;
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0; xx < x1; xx++) {
          const o = (yy * width + xx) * 4;
          a += LUM_R * rgba[o] + LUM_G * rgba[o + 1] + LUM_B * rgba[o + 2];
          n++;
        }
      }
      const v = a / n;
      lum[y * T + x] = v;
      s += v;
      s2 += v * v;
    }
  }
  const m = s / lum.length;
  const sd = Math.sqrt(Math.max(1e-6, s2 / lum.length - m * m));
  for (let i = 0; i < lum.length; i++) g[i] = Math.max(-1, Math.min(1, (lum[i] - m) / (2 * sd)));
  return g;
}

/** Box-filter a square RGBA picture from `from` to `to` pixels a side (`from` a multiple of `to`). */
export function downscale(rgba: ArrayLike<number>, from: number, to: number): Uint8ClampedArray {
  if (!Number.isInteger(from / to) || from < to) throw new RangeError(`downscale: ${from} is not a multiple of ${to}`);
  const f = from / to;
  const out = new Uint8ClampedArray(to * to * 4);
  const n = f * f;
  for (let y = 0; y < to; y++) {
    for (let x = 0; x < to; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let yy = 0; yy < f; yy++) {
        for (let xx = 0; xx < f; xx++) {
          const o = ((y * f + yy) * from + (x * f + xx)) * 4;
          r += rgba[o]; g += rgba[o + 1]; b += rgba[o + 2]; a += rgba[o + 3];
        }
      }
      const o = (y * to + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return out;
}

/**
 * The world's outermost vertex ring is not ocean in the DATs: on the west edge (landblock x = 0, vertex x = 0)
 * 1895 of 2295 vertices are terrain type 11, on the south edge (landblock y = 0, vertex y = 0) 1900 of 2295 are
 * types 6 and 11, while the ring just inside is sea. Drawn as land they left a one pixel parchment strip down the
 * west side of the picture and along its south side. The ring only closes the terrain grid, so each boundary
 * vertex takes its inward neighbour's type (rewrites `vt`, 81 types indexed x * 9 + y, in place).
 */
export function clampBoundaryTypes(vt: Uint8Array, lbx: number, lby: number): void {
  const last = LANDBLOCKS - 1;
  for (let k = 0; k < VERTS; k++) {
    if (lbx === 0) vt[k] = vt[VERTS + k];
    if (lbx === last) vt[(VERTS - 1) * VERTS + k] = vt[(VERTS - 2) * VERTS + k];
    if (lby === 0) vt[k * VERTS] = vt[k * VERTS + 1];
    if (lby === last) vt[k * VERTS + VERTS - 1] = vt[k * VERTS + VERTS - 2];
  }
}

const smoothstep = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

const LIGHT = ((): [number, number, number] => {
  const v = LIGHT_VECTOR;
  const l = Math.hypot(v[0], v[1], v[2]);
  return [v[0] / l, v[1] / l, v[2] / l];
})();

type Seg = [number, number, number, number];

/**
 * Bake the map. Returns FULL_SIZE x FULL_SIZE RGBA, opaque. Pixel bytes are stored
 * the way the prototype's Uint8Array stored them (truncation, not rounding), so the
 * result matches it bit for bit.
 */
export function bakeWorldMap(src: WorldMapSource): Uint8ClampedArray {
  const S = FULL_SIZE;
  if (S !== MAP_CELLS * 2 || S !== LANDBLOCKS * PX_PER_LANDBLOCK) throw new Error('worldMapBake: geometry constants disagree');
  const img = new Uint8Array(S * S * 4);
  const NT = src.terrainColors.length;
  const isWater = new Uint8Array(32);
  for (const t of SEA_TYPES) isWater[t] = 1;
  for (const t of FRESH_TYPES) isWater[t] = 1;
  const isSea = new Uint8Array(32);
  for (const t of SEA_TYPES) isSea[t] = 1;

  const tone = (r: number, g: number, b: number, o: number): void => {
    const l = LUM_R * r + LUM_G * g + LUM_B * b;
    r = l + (r - l) * TONE_DESATURATE; g = l + (g - l) * TONE_DESATURATE; b = l + (b - l) * TONE_DESATURATE;
    const k = TONE_K, pw = TONE_PARCHMENT_WEIGHT;
    img[o] = Math.min(255, r * k + TONE_PARCHMENT[0] * pw + TONE_RED_LIFT);
    img[o + 1] = Math.min(255, g * k + TONE_PARCHMENT[1] * pw);
    img[o + 2] = Math.min(255, b * k * TONE_BLUE_K + TONE_PARCHMENT[2] * pw);
    img[o + 3] = 255;
  };
  const mr = (MISSING_COLOR >>> 16) & 255, mg = (MISSING_COLOR >>> 8) & 255, mb = MISSING_COLOR & 255;
  for (let i = 0; i < S * S; i++) tone(mr, mg, mb, i * 4);

  const roadSegs: Seg[] = [];
  const bldgs: Array<[number, number]> = [];

  for (let lbx = 0; lbx < LANDBLOCKS; lbx++) {
    for (let lby = 0; lby < LANDBLOCKS; lby++) {
      const lb = src.readLandblock(lbx, lby);
      if (!lb) continue;
      const T = lb.terrain;
      const Hh = new Float32Array(81);
      for (let i = 0; i < 81; i++) Hh[i] = src.heightTable[lb.heights[i] & 255] ?? 0;
      const vt = new Uint8Array(81), vroad = new Uint8Array(81);
      for (let i = 0; i < 81; i++) { vt[i] = (T[i] >> 2) & 31; vroad[i] = (T[i] & 3) !== 0 ? 1 : 0; }
      clampBoundaryTypes(vt, lbx, lby);

      for (let py = 0; py < PX_PER_LANDBLOCK; py++) {
        for (let px = 0; px < PX_PER_LANDBLOCK; px++) {
          const u = (px + 0.5) / 2, v = (py + 0.5) / 2;
          const cx = Math.min(7, Math.floor(u)), cy = Math.min(7, Math.floor(v));
          const fu = u - cx, fv = v - cy;
          const i00 = cx * VERTS + cy, i10 = (cx + 1) * VERTS + cy, i01 = cx * VERTS + cy + 1, i11 = (cx + 1) * VERTS + cy + 1;
          const w = [(1 - fu) * (1 - fv), fu * (1 - fv), (1 - fu) * fv, fu * fv], ix = [i00, i10, i01, i11];
          let wl = 0, wsea = 0, wfresh = 0, r = 0, g = 0, b = 0, gr = 0;
          const gpx = lbx * PX_PER_LANDBLOCK + px, gpy = lby * PX_PER_LANDBLOCK + py;
          for (let k = 0; k < 4; k++) {
            const t = vt[ix[k]] % NT;
            if (isWater[t]) { if (isSea[t]) wsea += w[k]; else wfresh += w[k]; continue; }
            wl += w[k];
            const c = src.terrainColors[t];
            r += c[0] * w[k]; g += c[1] * w[k]; b += c[2] * w[k];
            gr += src.grain[t][(gpy % GRAIN_TILE) * GRAIN_TILE + (gpx % GRAIN_TILE)] * w[k];
          }
          const o = ((S - 1 - gpy) * S + gpx) * 4;
          const ww = wsea + wfresh;
          const wsm = smoothstep(WATER_EDGE_LO, WATER_EDGE_HI, ww);
          if (wl > 0 && wsm < 1) {
            r /= wl; g /= wl; b /= wl; gr /= wl;
            // exact bilinear-surface gradient inside the cell (keeps per-cell dune and ridge detail)
            const dzdx = ((1 - fv) * (Hh[i10] - Hh[i00]) + fv * (Hh[i11] - Hh[i01])) / CELL_M;
            const dzdy = ((1 - fu) * (Hh[i01] - Hh[i00]) + fu * (Hh[i11] - Hh[i10])) / CELL_M;
            const l = Math.hypot(dzdx, dzdy, 1);
            const s = Math.max(RELIEF_MIN, Math.min(RELIEF_MAX, ((-dzdx * LIGHT[0] - dzdy * LIGHT[1] + LIGHT[2]) / l) / LIGHT[2]));
            const m = s * (1 + GRAIN_AMPLITUDE * gr);
            tone(r * m, g * m, b * m, o);
          }
          if (wsm > 0) {
            const c = wsea >= wfresh ? SEA_COLOR : FRESH_COLOR;
            if (wsm >= 1) { img[o] = c[0]; img[o + 1] = c[1]; img[o + 2] = c[2]; img[o + 3] = 255; }
            else {
              img[o] = img[o] * (1 - wsm) + c[0] * wsm;
              img[o + 1] = img[o + 1] * (1 - wsm) + c[1] * wsm;
              img[o + 2] = img[o + 2] * (1 - wsm) + c[2] * wsm;
            }
          }
        }
      }

      // roads: segments between adjacent road vertices
      const gv = (x: number, y: number): [number, number] => [(lbx * 8 + x) * 2, S - (lby * 8 + y) * 2];
      for (let x = 0; x < VERTS; x++) {
        for (let y = 0; y < VERTS; y++) {
          if (!vroad[x * VERTS + y] || isWater[vt[x * VERTS + y]]) continue;
          const e = (x2: number, y2: number): boolean => x2 < VERTS && y2 < VERTS && y2 >= 0 && vroad[x2 * VERTS + y2] !== 0 && !isWater[vt[x2 * VERTS + y2]];
          const a = gv(x, y);
          if (e(x + 1, y)) roadSegs.push([...a, ...gv(x + 1, y)] as Seg);
          if (e(x, y + 1)) roadSegs.push([...a, ...gv(x, y + 1)] as Seg);
          if (e(x + 1, y + 1) && !e(x + 1, y) && !e(x, y + 1)) roadSegs.push([...a, ...gv(x + 1, y + 1)] as Seg);
          if (e(x + 1, y - 1) && !e(x + 1, y) && !e(x, y - 1)) roadSegs.push([...a, ...gv(x + 1, y - 1)] as Seg);
        }
      }
      for (const bd of src.readBuildings(lbx, lby)) {
        bldgs.push([lbx * PX_PER_LANDBLOCK + bd.x / M_PER_PX, S - (lby * PX_PER_LANDBLOCK + bd.y / M_PER_PX)]);
      }
    }
  }

  const blend = (x: number, y: number, c: readonly number[], a: number): void => {
    if (x < 0 || y < 0 || x >= S || y >= S || a <= 0) return;
    const o = (y * S + x) * 4;
    img[o] = img[o] * (1 - a) + c[0] * a; img[o + 1] = img[o + 1] * (1 - a) + c[1] * a; img[o + 2] = img[o + 2] * (1 - a) + c[2] * a;
  };
  // roads: antialiased lines drawn after the tone
  for (const [x0, y0, x1, y1] of roadSegs) {
    const minx = Math.floor(Math.min(x0, x1) - 2), maxx = Math.ceil(Math.max(x0, x1) + 2);
    const miny = Math.floor(Math.min(y0, y1) - 2), maxy = Math.ceil(Math.max(y0, y1) + 2);
    const dx = x1 - x0, dy = y1 - y0, L2 = dx * dx + dy * dy;
    for (let y = miny; y < maxy; y++) {
      for (let x = minx; x < maxx; x++) {
        const pxc = x + 0.5, pyc = y + 0.5;
        const t = Math.max(0, Math.min(1, ((pxc - x0) * dx + (pyc - y0) * dy) / L2));
        const dist = Math.hypot(pxc - (x0 + t * dx), pyc - (y0 + t * dy));
        blend(x, y, src.roadColor, Math.max(0, Math.min(1, ROAD_WIDTH / 2 + 0.5 - dist)) * ROAD_ALPHA);
      }
    }
  }
  for (const [bx, by] of bldgs) {
    const x = Math.round(bx), y = Math.round(by);
    for (let dy = -2; dy <= 1; dy++) for (let dx = -2; dx <= 1; dx++) blend(x + dx, y + dy, BUILDING_HALO_COLOR, BUILDING_HALO_ALPHA);
    for (let dy = -1; dy <= 0; dy++) for (let dx = -1; dx <= 0; dx++) blend(x + dx, y + dy, BUILDING_COLOR, 1);
  }
  return new Uint8ClampedArray(img.buffer);
}

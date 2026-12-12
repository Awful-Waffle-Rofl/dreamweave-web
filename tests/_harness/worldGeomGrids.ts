/**
 * The input grids of the @ac/world-geom carve golden tests. Each driver takes the functions to run, so
 * tools/wg-carve-golden-gen.ts feeds it the ORIGINAL renderer functions (the golden values) and the tests feed
 * it the carved module (the check). Nothing here is expected output.
 */
import { Digest, canon } from './worldGeomGolden.js';

export const hex = (n: number): string => `0x${(n >>> 0).toString(16)}`;

// ---------------------------------------------------------------- surface state

/** SurfaceType bits the draw state, delay list or texture test read (Base1Image, Base1ClipMap, Translucent, Alpha, InvAlpha, Additive). */
export const SURFACE_BITS = [0x2, 0x4, 0x10, 0x100, 0x200, 0x10000] as const;

export interface SurfaceImpl {
  surfaceDrawState(type: number): { blend: boolean; src: number; dst: number; alphaTest: boolean; depthWrite: boolean; fog: boolean };
  surfaceDelayList(type: number): string;
  surfaceIsTextured(surface: { type: number } | null): boolean;
  surfaceBlendsAdditive(type: number): boolean;
}

/** One readable row: the type and every output of the four functions. */
export function surfaceRow(impl: SurfaceImpl, type: number): string {
  const s = impl.surfaceDrawState(type);
  return `${hex(type)} blend=${s.blend} src=${s.src} dst=${s.dst} test=${s.alphaTest} depth=${s.depthWrite} fog=${s.fog} `
    + `list=${impl.surfaceDelayList(type)} tex=${impl.surfaceIsTextured({ type })} add=${impl.surfaceBlendsAdditive(type)}`;
}

/** All 64 combinations of the six bits the functions read. */
export function surfaceTable(impl: SurfaceImpl): string[] {
  const rows: string[] = [];
  for (let m = 0; m < 64; m++) {
    let type = 0;
    SURFACE_BITS.forEach((b, i) => { if (m & (1 << i)) type |= b; });
    rows.push(surfaceRow(impl, type));
  }
  return rows;
}

/** Every type in 0..0x1ffff under each of four high-bit patterns (bits the functions must ignore), as one digest. */
export function surfaceFullDigest(impl: SurfaceImpl): string {
  const d = new Digest();
  for (const hi of [0, 0x10000000, 0x40000000, 0x80000000 | 0]) {
    for (let low = 0; low <= 0x1ffff; low++) {
      const type = hi | low;
      d.add([impl.surfaceDrawState(type), impl.surfaceDelayList(type), impl.surfaceIsTextured({ type }), impl.surfaceBlendsAdditive(type)]);
    }
  }
  return d.hex();
}

/** The textures alphaTestRefFor sees: none, palettized, not, no flag, and a truthy non-true flag (the test is `=== true`). */
export const ALPHA_TEXTURES: Array<{ name: string; tex: { userData?: Record<string, unknown> } | null }> = [
  { name: 'null', tex: null },
  { name: 'paletted', tex: { userData: { acPaletted: true } } },
  { name: 'notPaletted', tex: { userData: { acPaletted: false } } },
  { name: 'noFlag', tex: { userData: {} } },
  { name: 'noUserData', tex: {} },
  { name: 'truthyString', tex: { userData: { acPaletted: 'yes' } } },
];

// ---------------------------------------------------------------- degrade

export interface Lod { gfxObjId: number; degradeMode: number; minDist: number; idealDist: number; maxDist: number }
const lod = (gfxObjId: number, minDist: number, idealDist: number, maxDist: number): Lod => ({ gfxObjId, degradeMode: 1, minDist, idealDist, maxDist });

/** Chains: a typical tree, a two-level rock, a zero-range placeholder, an all-invalid chain, a single level, empty. */
export const DEGRADE_CHAINS: Record<string, Lod[]> = {
  tree: [lod(0x01000010, 10, 25, 40), lod(0x01000011, 30, 50, 90), lod(0x01000012, 80, 100, 160), lod(0, 150, 200, 300)],
  rock: [lod(0x01000020, 5, 12, 20), lod(0, 15, 30, 60)],
  placeholder: [lod(0x010001ec, 0, 0, 0), lod(0, 0, 0, 0)],
  allInvalid: [lod(0, 5, 10, 20), lod(0xffffffff, 10, 20, 40)],
  single: [lod(0x01000030, 0, 40, 80)],
  empty: [],
};

export interface DegradeImpl {
  selectDegradeLevel(degrades: readonly Lod[], distance: number, degradeDistance: number, bias: number, forceLevel?: number, disabled?: boolean): number;
  chainNeverDraws(degrades: readonly Lod[]): boolean;
  degradeLevelDerived(degMul: number): unknown;
  RETAIL_DEGRADE_PREFS: unknown;
  MAX_CELL_2D_DEGRADE_DISTANCE: number;
  LAND_CELL_SIZE: number;
  STARTUP_OBJECT_DISTANCE_2DSQ: number;
  STARTUP_PARTICLE_DISTANCE_2DSQ: number;
  INVALID_DID: number;
  DegradeMode: Record<string, unknown>;
}

const DISTANCES = [33.333333333333336, 61.80339887498949, 87.12345678901234, 142.857142857142, 0.1 + 0.2, -5, -0.001, 0, 0.5, 10, 24.999, 25, 49.99, 50, 50.001, 74.9, 75, 80, 99.99, 100, 125.5, 160, 175, 250, 1e4, Infinity, NaN];
const DEGRADE_DISTANCES = [0, 25, 50, 100];
const BIASES = [0.3333333333333333, -0.6180339887498949, 0.8660254037844386, -1, -0.75, -0.25, -1e-9, 0, 1e-9, 0.25, 0.5, 0.7, 1, 1.5, -2];
const FORCES = [-1, 0, 1, 3, 9, -3];

/** selectDegradeLevel over chains x distances x degradeDistance x bias x force x disabled, as a digest. */
export function selectGridDigest(impl: DegradeImpl): string {
  const d = new Digest();
  for (const [name, chain] of Object.entries(DEGRADE_CHAINS)) {
    for (const dist of DISTANCES) for (const dd of DEGRADE_DISTANCES) for (const bias of BIASES) {
      for (const force of FORCES) {
        d.add([name, dist, dd, bias, force, impl.selectDegradeLevel(chain, dist, dd, bias, force, false)]);
      }
      d.add([name, dist, dd, bias, 'omitted', impl.selectDegradeLevel(chain, dist, dd, bias)]);
      d.add([name, dist, dd, bias, 'disabled', impl.selectDegradeLevel(chain, dist, dd, bias, -1, true), impl.selectDegradeLevel(chain, dist, dd, bias, 2, true)]);
    }
  }
  return d.hex();
}

/** Readable level picks of the tree chain: [distance, degradeDistance, bias] -> level. */
export const SELECT_SAMPLES: Array<[number, number, number]> = [
  [0, 50, 0], [74.9, 50, 0], [75, 50, 0], [80, 50, 0], [100, 50, 0], [124.9, 50, 0], [200, 50, 0], [1e4, 50, 0],
  [60, 0, 1], [60, 0, -1], [60, 0, 0.5], [40, 0, -0.5], [45, 50, 1], [120, 100, 0.25],
];

export function selectSamples(impl: DegradeImpl): number[] {
  return SELECT_SAMPLES.map(([dist, dd, bias]) => impl.selectDegradeLevel(DEGRADE_CHAINS.tree, dist, dd, bias));
}

export function chainNeverDrawsTable(impl: DegradeImpl): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  for (const [name, chain] of Object.entries(DEGRADE_CHAINS)) out[name] = impl.chainNeverDraws(chain);
  // a valid first level, a zero-range middle level, and an invalid last level
  out.validFirst = impl.chainNeverDraws([lod(1, 0, 5, 9), lod(0, 0, 0, 0)]);
  out.zeroMiddle = impl.chainNeverDraws([lod(7, 0, 0, 0), lod(0, 0, 0, 0), lod(0, 0, 0, 0)]);
  out.validLast = impl.chainNeverDraws([lod(0, 0, 0, 0), lod(5, 0, 0, 0)]);
  out.partialZero = impl.chainNeverDraws([lod(0, 0, 0, 1), lod(0, 0, 0, 0)]);
  // a valid level whose max alone is non-zero, and one whose min alone is: both can draw
  out.validMaxOnly = impl.chainNeverDraws([lod(7, 0, 0, 1), lod(0, 0, 0, 0)]);
  out.validMinOnly = impl.chainNeverDraws([lod(7, 1, 0, 0), lod(0, 0, 0, 0)]);
  out.validIdealOnly = impl.chainNeverDraws([lod(7, 0, 1, 0), lod(0, 0, 0, 0)]);
  return out;
}

export const DEG_MULS = [-3, -1, -0.75, -0.5, -1e-9, -0, 0, 1e-9, 0.2, 0.5, 0.999, 1, 1.5, 7, NaN];

export function degradeDerivedGrid(impl: DegradeImpl): unknown[] {
  return DEG_MULS.map((m) => impl.degradeLevelDerived(m));
}

export function degradeConstants(impl: DegradeImpl): unknown {
  return {
    prefs: impl.RETAIL_DEGRADE_PREFS,
    maxCell2d: impl.MAX_CELL_2D_DEGRADE_DISTANCE, landCellSize: impl.LAND_CELL_SIZE,
    startupObject: impl.STARTUP_OBJECT_DISTANCE_2DSQ, startupParticle: impl.STARTUP_PARTICLE_DISTANCE_2DSQ,
    invalidDid: impl.INVALID_DID, mode: impl.DegradeMode,
  };
}

export type V3 = { x: number; y: number; z: number };
export interface CellImpl {
  /** A land cell centre as a plain {x,y,z} (`out` filled and returned). */
  center(x: number, z: number): V3;
  /** The viewer's horizontal distance to the cell containing `pos`, and the centre it left in `out`. */
  distance(pos: V3, viewer: V3): { dist: number; center: V3 };
}

const CELL_XZ = [-100.5, -48, -24.001, -24, -0.0001, 0, 0.0001, 11.99, 12, 23.999, 24, 24.001, 47.99, 48, 96, 191.9, 1234.567, 1e5];
const VIEWERS: V3[] = [{ x: 0, y: 0, z: 0 }, { x: 10, y: 3.5, z: -7 }, { x: -300.25, y: 120, z: 450.75 }, { x: 95.999, y: -2, z: 96 }];

export function cellGrid(impl: CellImpl): { centers: unknown[]; distances: unknown[] } {
  const centers: unknown[] = [];
  const distances: unknown[] = [];
  for (const x of CELL_XZ) for (const z of CELL_XZ) centers.push(impl.center(x, z));
  for (const x of CELL_XZ) for (const z of CELL_XZ) for (const v of VIEWERS) {
    distances.push(impl.distance({ x, y: 5, z }, v));
  }
  return { centers, distances };
}

// ---------------------------------------------------------------- lighting

export type Rgb = [number, number, number];

export interface LightingImpl {
  [name: string]: unknown;
}

/** The constants of the lighting module that carve into lightingMath, by name. */
export const LIGHTING_CONSTANTS = [
  'LSCAPE_LIGHT_MINIMUM', 'RETAIL_OBJECT_AMBIENT_SUN_FRACTION', 'DUNGEON_LIGHT_MINIMUM', 'DUNGEON_AMBIENT_COLOR',
  'RETAIL_LIGHT_RANGE_ADJUST', 'RETAIL_F_EPSILON', 'RETAIL_AMBIENT_BOOST', 'RETAIL_STATIC_LIGHT_FACTOR',
  'RETAIL_LIGHT_POINT_RANGE', 'DAT_DYNAMIC_DECAY_MIN', 'DAT_DYNAMIC_DECAY_THRESHOLD', 'RETAIL_STATIC_RANGE_SCALE',
  'AC1999_POINT_WRAP_BIAS', 'AC1999_POINT_WRAP_SCALE',
] as const;

const FALLOFFS = [0, 0.1, 1, 2.5, 5, 10, 25, 3.7, 7.3];
const INTENSITIES = [-1, 0, 0.5, 1, 3, 100, 0.37, 2.9];
const s = Math.SQRT1_2;
const NORMALS: Rgb[] = [[0, 1, 0], [0, -1, 0], [1, 0, 0], [0, 0, 1], [s, s, 0], [0.6, 0.8, 0], [-0.267, 0.534, 0.801], [0, 0, 0], [0.3162277660168379, -0.5, 0.8090169943749475], [-0.7313537016191705, 0.3141592653589793, 0.6018150231520483]];
const VERTEX: Rgb = [1.5, -0.25, 3];
const LIGHT_POS: Rgb[] = [[1.5, 0.5, 3], [1.5, -0.25, 3], [4, 2, 1], [1.5, 30, 3], [-2, 1.25, 7.5], [1.5, 0.2, 3.9], [1.5, -0.25, 3.5], [3.14159, -2.71828, 1.41421], [0.57721, 1.61803, -0.30103]];
const COLOURS: Rgb[] = [[1, 1, 1], [0.784313725490196, 0.5882352941176471, 0.25098039215686274], [0, 0, 0.4], [0.3, 0.7, 0.11]];

/** The pure functions of the lighting module over grids, as digests, plus the constants as a table. */
export function lightingDigests(impl: LightingImpl): Record<string, string> {
  const f = (n: string) => impl[n] as (...a: never[]) => unknown;
  const out: Record<string, string> = {};
  const d = (name: string, fill: (dg: Digest) => void) => { const dg = new Digest(); fill(dg); out[name] = dg.hex(); };

  const scalars = [0.3, 0.7071067811865476, 1.2345678901234567, 3.14159, 17.3, -5, -1, -0.5, -0.0031308, 0, 0.0031308, 0.0031309, 0.04045, 0.04046, 0.1, 0.5, 0.75, 1, 1.5, 2, 10, 100, NaN, Infinity];
  d('retailLightRange', (dg) => FALLOFFS.concat(scalars).forEach((v) => dg.add(f('retailLightRange')(v as never))));
  d('retailStaticLightDecay', (dg) => INTENSITIES.concat(scalars).forEach((v) => dg.add(f('retailStaticLightDecay')(v as never))));
  d('isRetailStaticLightDecay', (dg) => scalars.forEach((v) => dg.add(f('isRetailStaticLightDecay')(v as never))));
  d('retailDynamicLightDecay', (dg) => INTENSITIES.concat(scalars).forEach((v) => dg.add(f('retailDynamicLightDecay')(v as never))));
  d('retailObjectAmbientScale', (dg) => { for (const a of scalars) for (const b of scalars) dg.add(f('retailObjectAmbientScale')(a as never, b as never)); });
  d('srgb', (dg) => scalars.concat([0.002, 0.2, 0.3, 0.9, 0.999]).forEach((v) => dg.add([f('srgbToLinear')(v as never), f('linearToSrgb')(v as never)])));
  d('retailD3DAttenuation', (dg) => { for (const dist of scalars) for (const range of scalars) dg.add(f('retailD3DAttenuation')(dist as never, range as never)); });
  d('retailShade', (dg) => { for (const t of COLOURS) for (const l of COLOURS.concat(NORMALS)) dg.add(f('retailShade')(t as never, l as never)); });
  d('retailLightSum', (dg) => {
    for (const n of NORMALS) for (const sun of NORMALS) for (const sc of COLOURS) for (const ac of COLOURS) for (const lvl of [0, 0.2, 0.5, 1, 1.7]) {
      dg.add(f('retailLightSum')(n as never, sun.map((c) => c * 0.8) as never, sc as never, ac as never, lvl as never));
    }
  });
  for (const fn of ['retailHardwarePointLight', 'retailStaticPointLight']) {
    d(fn, (dg) => {
      for (const n of NORMALS) for (const lp of LIGHT_POS) for (const c of COLOURS) for (const i of INTENSITIES) for (const fo of FALLOFFS) {
        dg.add(f(fn)(VERTEX as never, n as never, lp as never, c as never, i as never, fo as never));
      }
    });
  }
  d('ac1999PointLight', (dg) => {
    for (const n of NORMALS) for (const lp of LIGHT_POS) for (const i of INTENSITIES) for (const fo of FALLOFFS) for (const side of [1, -1, 0]) {
      dg.add(f('ac1999PointLight')(VERTEX as never, n as never, lp as never, i as never, fo as never, side as never));
    }
    dg.add(f('ac1999PointLight')(VERTEX as never, NORMALS[0] as never, LIGHT_POS[0] as never, 1 as never, 5 as never));
  });
  d('retailLightReachesPart', (dg) => {
    for (const lp of LIGHT_POS) for (const fo of FALLOFFS) for (const centre of LIGHT_POS) for (const r of [0, 0.5, 2, -1]) {
      dg.add(f('retailLightReachesPart')(lp as never, fo as never, centre as never, r as never));
    }
  });
  return out;
}

/** Readable samples: the values most worth reading in a review, in a fixed order. */
export function lightingSamples(impl: LightingImpl): unknown[] {
  const f = (n: string) => impl[n] as (...a: never[]) => unknown;
  return [
    f('retailLightRange')(4 as never),
    f('retailStaticLightDecay')(3 as never), f('isRetailStaticLightDecay')(-3 as never), f('isRetailStaticLightDecay')(0 as never),
    f('retailDynamicLightDecay')(0.5 as never), f('retailDynamicLightDecay')(-7 as never),
    f('retailObjectAmbientScale')(0.6 as never, 0.3 as never), f('retailObjectAmbientScale')(0.6 as never, 0 as never),
    f('srgbToLinear')(0.5 as never), f('linearToSrgb')(0.5 as never),
    f('retailD3DAttenuation')(2 as never, 5 as never), f('retailD3DAttenuation')(0.001 as never, 5 as never), f('retailD3DAttenuation')(5 as never, 5 as never),
    f('retailShade')([0.5, 0.25, 1] as never, [0.5, 1, 0.1] as never),
    f('retailHardwarePointLight')(VERTEX as never, NORMALS[0] as never, LIGHT_POS[0] as never, COLOURS[1] as never, 1 as never, 5 as never),
    f('retailStaticPointLight')(VERTEX as never, NORMALS[0] as never, LIGHT_POS[0] as never, COLOURS[1] as never, 1 as never, 5 as never),
    f('retailStaticPointLight')(VERTEX as never, NORMALS[2] as never, LIGHT_POS[2] as never, COLOURS[0] as never, 3 as never, 10 as never),
    f('ac1999PointLight')(VERTEX as never, NORMALS[0] as never, LIGHT_POS[0] as never, 1 as never, 5 as never),
    f('ac1999PointLight')(VERTEX as never, NORMALS[0] as never, LIGHT_POS[2] as never, 2 as never, 10 as never, -1 as never),
    f('retailLightReachesPart')(LIGHT_POS[0] as never, 1 as never, VERTEX as never, 0.5 as never),
    f('retailLightSum')(NORMALS[0] as never, [0, 0.8, 0] as never, COLOURS[1] as never, COLOURS[2] as never, 0.5 as never),
  ];
}

export function lightingConstants(impl: LightingImpl): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of LIGHTING_CONSTANTS) out[k] = impl[k];
  return out;
}

// ---------------------------------------------------------------- AC frame

export interface FrameCase { name: string; origin: V3; quat: { w: number; x: number; y: number; z: number }; scale?: V3 }

const ORIGINS: V3[] = [{ x: 0, y: 0, z: 0 }, { x: 1, y: 2, z: 3 }, { x: -4.5, y: 0, z: 12.25 }, { x: 1000.125, y: -999.5, z: 0.5 }, { x: 0.1, y: 0.2, z: -0.3 }];
const r = Math.SQRT1_2;
const QUATS: FrameCase['quat'][] = [
  { w: 1, x: 0, y: 0, z: 0 },
  { w: r, x: r, y: 0, z: 0 }, { w: r, x: 0, y: r, z: 0 }, { w: r, x: 0, y: 0, z: r },
  { w: 0, x: 0, y: 0, z: 1 },
  { w: 0.5, x: 0.5, y: 0.5, z: 0.5 },
  { w: 0.9238795325112867, x: 0, y: 0, z: 0.3826834323650898 },
  { w: 1, x: 1, y: 2, z: 3 },
  { w: -0.6, x: 0.8, y: 0, z: 0 },
];
// Fixed-seed "ugly" orientations: nothing here is exactly representable, so a reassociated sum or product (for example
// `(1 - yy - zz)` for `(1 - (yy + zz))`) changes the last bit of some element. Quarter turns and halves, as above, cannot see that.
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rnd = mulberry32(0x5eed1234);
const RANDOM_UNIT: FrameCase['quat'][] = [];
while (RANDOM_UNIT.length < 40) {
  const x = rnd() * 2 - 1, y = rnd() * 2 - 1, z = rnd() * 2 - 1, w = rnd() * 2 - 1;
  const n = Math.sqrt(x * x + y * y + z * z + w * w);
  if (n > 0.1) RANDOM_UNIT.push({ x: x / n, y: y / n, z: z / n, w: w / n });
}
// Not normalised (the module, like three's compose, does not normalise).
const NON_UNIT: FrameCase['quat'][] = [
  { x: 0.137, y: 0.291, z: -0.483, w: 0.917 }, { x: 0.3141592653589793, y: -0.2718281828459045, z: 0.5772156649015329, w: 0.6931471805599453 },
  { x: 1.7, y: -0.31, z: 0.113, w: 0.29 }, { x: -0.0713, y: 0.0042, z: 0.1999, w: 1.3 }, { x: 0.61, y: 0.62, z: 0.63, w: -0.64 }, { x: 2.2, y: 1.1, z: -3.3, w: 0.7 },
];
QUATS.push(...RANDOM_UNIT, ...NON_UNIT);
const SCALES: Array<V3 | undefined> = [
  undefined, { x: 1, y: 1, z: 1 }, { x: 2, y: 3, z: 4 }, { x: 0.5, y: -1, z: 0.001 },
  { x: 1.1, y: 0.9, z: 1.3 }, { x: 0.3, y: 7.7, z: -2.2 }, { x: 0.7071067811865476, y: 1.4142135623730951, z: 3.3333333333333335 },
];

export const FRAME_CASES: FrameCase[] = [];
ORIGINS.forEach((o, oi) => QUATS.forEach((q, qi) => SCALES.forEach((sc, si) => FRAME_CASES.push({ name: `o${oi}q${qi}s${si}`, origin: o, quat: q, scale: sc }))));

/** Case names whose full 16-element matrix is pinned as a readable literal. */
export const FRAME_LITERAL_CASES = ['o0q0s0', 'o1q0s0', 'o1q1s0', 'o2q2s2', 'o3q3s3', 'o1q4s1', 'o4q5s2', 'o4q6s0', 'o2q7s2', 'o3q8s3'];

/** matrixOf returns the 16 column-major elements for one case. */
export function frameMatrices(matrixOf: (c: FrameCase) => ArrayLike<number>): Map<string, number[]> {
  const out = new Map<string, number[]>();
  for (const c of FRAME_CASES) out.set(c.name, Array.from(matrixOf(c)));
  return out;
}

export function frameDigest(m: Map<string, number[]>): string {
  const d = new Digest();
  for (const c of FRAME_CASES) d.add([c.name, m.get(c.name)]);
  return d.hex();
}

// ---------------------------------------------------------------- reversed vertices

/** A geometry the reversed-vertex builder reads: the fields buildReversedVertices touches. */
export interface GeomLike { positions: Float32Array; normals: Float32Array; uvs: Float32Array; indices: Uint16Array; doubleSided: boolean[] }

/** Named synthetic geometries: mixed, none double-sided, all double-sided, shared vertices, and one at the 16-bit limit. */
export function syntheticGeoms(): Record<string, GeomLike> {
  const mk = (verts: number, tris: Array<[number, number, number, boolean]>): GeomLike => {
    const positions = new Float32Array(verts * 3), normals = new Float32Array(verts * 3), uvs = new Float32Array(verts * 2);
    for (let v = 0; v < verts; v++) {
      positions.set([v * 0.5, (v % 7) - 3, v * 0.125 - 1], v * 3);
      normals.set([Math.sin(v), Math.cos(v), (v % 3) - 1], v * 3);
      uvs.set([(v % 5) * 0.25, ((v * 3) % 7) / 7], v * 2);
    }
    return { positions, normals, uvs, indices: new Uint16Array(tris.flatMap((t) => [t[0], t[1], t[2]])), doubleSided: tris.map((t) => t[3]) };
  };
  const out: Record<string, GeomLike> = {
    mixed: mk(8, [[0, 1, 2, false], [2, 3, 4, true], [4, 5, 6, true], [1, 6, 7, false], [3, 7, 0, true]]),
    none: mk(5, [[0, 1, 2, false], [2, 3, 4, false]]),
    all: mk(6, [[0, 1, 2, true], [3, 4, 5, true], [0, 2, 4, true]]),
    shared: mk(4, [[0, 1, 2, true], [0, 2, 3, true], [1, 2, 3, true]]),
    empty: mk(0, []),
  };
  // 65530 base vertices + 6 reversed = 65536 fits exactly; + 7 does not (index buffer is 16-bit).
  const fit: Array<[number, number, number, boolean]> = [[0, 1, 2, true], [3, 4, 5, true]];
  out.limitFits = mk(65530, fit);
  // 65531 + 6 = 65537 does not.
  out.limitOver = mk(65531, fit);
  return out;
}

// ---------------------------------------------------------------- GfxObj geometry (GfxObjMesh)

interface Poly { vertexIndices: number[]; posUVIndices: number[]; negUVIndices: number[]; posSurface: number; negSurface: number; sidesType: number; stippling: number }

/** Synthetic GfxObjs (the shape tests/verify-render-gfxobj-mesh-build.ts and verify-perf-one-program-mesh.ts use): cast to GfxObj by the caller. */
export function syntheticGfxObjs(): Record<string, unknown> {
  const mkVerts = (uvSets: number[]): Map<number, unknown> => {
    const vertices = new Map<number, unknown>();
    [[0, 0, 0], [1, 0, 0.5], [0, 1, 0.25], [1, 1, -1], [2, 0.5, 3]].forEach(([x, y, z], i) => vertices.set(i, {
      origin: { x, y, z }, normal: { x: 0.1 * i, y: -0.2, z: 1 - 0.1 * i },
      uvs: Array.from({ length: uvSets[i] ?? 1 }, (_, k) => ({ u: 0.1 * i + 0.01 * k, v: 0.2 + 0.3 * k })),
    }));
    return vertices;
  };
  const tri = (v: number[], over: Partial<Poly> = {}): Poly => ({
    vertexIndices: v, posUVIndices: v.map(() => 0), negUVIndices: [], posSurface: 0, negSurface: 0, sidesType: 0, stippling: 0, ...over,
  });
  const obj = (polys: Poly[], uvSets: number[] = [1, 1, 1, 1, 1], physicsOnly = false): unknown => ({
    surfaces: [0x08000001, 0x08000002, 0x08000003],
    vertexArray: { vertices: mkVerts(uvSets) },
    polygons: physicsOnly ? [] : polys,
    polygonMap: new Map(),
    physicsPolygons: new Map(polys.map((p, i) => [i, p])),
    drawingBSP: null,
  });
  return {
    mixed: obj([
      tri([0, 1, 2], { sidesType: 1, stippling: 1 }), tri([1, 3, 2], { sidesType: 0 }), tri([2, 3, 4], { sidesType: 1, posSurface: 1, stippling: 4 }),
      tri([0, 1, 3, 2], { sidesType: 2, posSurface: 1, negSurface: 2, negUVIndices: [1, 1, 1, 1], posUVIndices: [0, 1, 0, 1] }),
    ], [2, 1, 2, 1, 1]),
    sides2: obj([tri([0, 1, 2], { sidesType: 2, posSurface: 0, negSurface: 1, negUVIndices: [1, 1, 1] })], [2, 2, 2, 1, 1]),
    physicsOnly: obj([tri([0, 1, 2])], [1, 1, 1, 1, 1], true),
    noVertexArray: { surfaces: [], vertexArray: null, polygons: [], polygonMap: new Map(), physicsPolygons: new Map(), drawingBSP: null },
  };
}

export const STIPPLE_POLYS = [
  { posSurface: 0, stippling: 0 }, { posSurface: 1, stippling: 1 }, { posSurface: 2, stippling: 127 }, { posSurface: 3, stippling: 128 },
  { posSurface: 4, stippling: 255 }, { posSurface: 5, stippling: 0x101 }, { posSurface: 1, stippling: 0 },
];

export { canon };

// ---------------------------------------------------------------- frame via SceneryInstancer.getPartList

/** One Setup whose parts are FRAME_CASES, in order (placement 0x65 frames, defaultScale per part). */
export function frameCaseSetup(): unknown {
  const frames = FRAME_CASES.map((c) => ({ origin: c.origin, orientation: c.quat }));
  return {
    parts: FRAME_CASES.map((_, i) => 0x01000000 + i),
    placementFrames: new Map([[0x65, { frames }]]),
    defaultScale: FRAME_CASES.map((c) => c.scale),
    parentIndex: [],
  };
}

/** The Setup id the instancer is asked for. */
export const FRAME_SETUP_ID = 0x02000abc;

/** Part matrices as the instancer's private getPartList produced them (a Matrix4's 16 elements per case). */
export function frameMatricesViaInstancer(inst: unknown): Map<string, number[]> {
  const parts = (inst as { getPartList(id: number): Array<{ localMatrix: { elements: number[] } }> }).getPartList(FRAME_SETUP_ID);
  const out = new Map<string, number[]>();
  FRAME_CASES.forEach((c, i) => out.set(c.name, Array.from(parts[i].localMatrix.elements)));
  return out;
}

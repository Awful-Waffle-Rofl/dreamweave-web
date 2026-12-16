/**
 * Enhanced water, level 1 (Low): the numbers and the field encoding, three-free. A port of the pre-acgl2 build's `gfx/water/contract.ts`, `constants.ts` and the
 * level-1 half of `patch.ts` (`WATER_LOOK`), read at commit 95ea11c5 (`git show 95ea11c5:packages/renderer/src/dreamweave/gfx/water/<file>`); each constant
 * names its old line. What is NOT here: the level 2 and 3 uniforms (ripples, glints, Fresnel mix, foam, mirror), which are E12 / E13.
 *
 * The field is two toroidal grids of edge N: the per-vertex RGBA8 (R water flag, G shore distance, B/A flow axis) and the per-cell R8 (1 where the cell's BASE
 * type is water). Level 1 reads only B/A (the flow); G and the cell grid are built because level 2's depth tint and foam read them (E12), and uploaded when it does.
 */

/** Water terrain types: 0x10 running water, 0x11-0x14 still water (lakes and seas). 95ea11c5 water/contract.ts:39-40. */
export const WATER_TYPE_MIN = 0x10;
export const WATER_TYPE_MAX = 0x14;
/** The running-water type: the only one the flow axis moves. contract.ts:42. */
export const RUNNING_WATER_TYPE = 0x10;

export function isWaterType(terrainType: number): boolean {
  return terrainType >= WATER_TYPE_MIN && terrainType <= WATER_TYPE_MAX;
}

/** Vertex spacing of the field (the terrain's cell size), metres. contract.ts:187. */
export const FIELD_SPACING_M = 24;
/** Vertices (and cells) per landblock edge in the toroidal index (a block's 9th vertex row is its neighbour's 1st). contract.ts:189. */
export const FIELD_BLOCK_VERTS = 8;
/** Shore distance cap, metres: the G channel 0..1 encodes 0..FIELD_SHORE_CAP_M. contract.ts:191. */
export const FIELD_SHORE_CAP_M = 96;
/** The noise repeats every this many metres, so `rel.xz + noiseOff` stays small near 32 km. contract.ts:193. */
export const WATER_NOISE_PERIOD_M = 384;
/** Texel-centre offset of the per-vertex grid, in texels: vertex i's texel centre is (i + 0.5) / N. contract.ts:195. */
export const FIELD_VERTEX_TEXEL_OFFSET = 0.5;
/** Shore distance is computed with this many vertices of margin from loaded neighbours. constants.ts:10. */
export const FIELD_MARGIN_VERTS = 4;
/** Field drain budget per frame, milliseconds (0 at steady state: nothing queued, nothing run). constants.ts:8. */
export const FIELD_DRAIN_BUDGET_MS = 1;
/** The streamed radius the field is sized for when the host gives none: the largest one (2601 blocks fit MAX_BLOCKS). */
export const FIELD_DEFAULT_RADIUS = 25;
/** Every Low drift and flow rate divides this, and so do the warp noise's scroll rates (see `waterClock`), so the water clock wraps without a pop. */
export const WATER_TIME_PERIOD_S = 12000;

/**
 * The toroidal field's edge N, in vertices (= cells), for a streamed radius of R landblocks: 8 * (2R + 3), i.e. the (2R + 1)-block grid plus one block of margin on
 * each side. R = 25 gives 424. contract.ts:201.
 */
export function fieldSize(loadRadius: number): number {
  return FIELD_BLOCK_VERTS * (2 * Math.max(0, Math.floor(loadRadius)) + 3);
}

/**
 * Toroidal addressing. World vertex (vx, vz) = (blockX * 8 + col, blockY * 8 + row), at world (vx * 24, vz * 24); world cell (cx, cz) is the cell whose SW corner is
 * that vertex. Both live at texel (v mod N, z mod N), in row-major data index (z mod N) * N + (x mod N): x along world +X, rows along world +Z. contract.ts:210.
 */
export function fieldTexelIndex(vx: number, vz: number, n: number): number {
  const m = (a: number): number => ((a % n) + n) % n;
  return m(vz) * n + m(vx);
}

/** camVertex: the camera's world (x, z) / 24, each reduced mod N in JS double precision, so the uniform stays small and a region-origin shift never rebuilds the field. contract.ts:219. */
export function camVertex(cameraX: number, cameraZ: number, n: number): [number, number] {
  return [camVertexAxis(cameraX, n), camVertexAxis(cameraZ, n)];
}
/** One axis of `camVertex`, allocation-free (the per-frame path calls this, never the tuple form). */
export function camVertexAxis(worldCoord: number, n: number): number {
  return (((worldCoord / FIELD_SPACING_M) % n) + n) % n;
}

/**
 * Where a fragment samples, given its camera-relative world offset `rel` (metres) and the field transform `xf` (the Water block's `u_waXf`): p = xf.xy + rel.xz / 24 is
 * the position in vertex units; the per-vertex field (linear) samples at (p + xf.w) * xf.z. A JS mirror of the GLSL, for tests. contract.ts:229.
 */
export function fieldUv(xf: readonly [number, number, number, number], relX: number, relZ: number): [number, number] {
  const px = xf[0] + relX / FIELD_SPACING_M, pz = xf[1] + relZ / FIELD_SPACING_M;
  return [(px + xf[3]) * xf[2], (pz + xf[3]) * xf[2]];
}

/** The per-vertex field's channels (RGBA8, each byte / 255 reads as 0..1). contract.ts:265. */
export const FIELD_CHANNEL = Object.freeze({ water: 0, shore: 1, flowX: 2, flowZ: 3 } as const);
/** Byte for 0.5 (128 / 255 = 0.502; the shader treats |axis| < 1/255 as still). */
export const FIELD_STILL = 128;

export function encodeShore(distanceM: number): number {
  return Math.round(Math.min(1, Math.max(0, distanceM / FIELD_SHORE_CAP_M)) * 255);
}
export function decodeShore(byte: number): number {
  return (byte / 255) * FIELD_SHORE_CAP_M;
}
/** Bytes of the flow axis for a unit direction (dirX, dirZ) toward still water and a speed 0..1; speed 0 is still. contract.ts:275. */
export function encodeFlow(dirX: number, dirZ: number, speed: number): [number, number] {
  const s = Math.min(1, Math.max(0, speed));
  if (s === 0) return [FIELD_STILL, FIELD_STILL];
  const enc = (v: number): number => Math.round((0.5 + 0.5 * s * v) * 255);
  return [enc(dirX), enc(dirZ)];
}

/**
 * The Low look values, in the units the old patch used: `drift` and `flowTiles` are terrain TEXTURE REPEATS per second and `warp` the noise warp in repeats (the old vMapUv already
 * carries the texture repeat: patch.ts:79-81, TerrainRenderer.ts:254-257, :498). The shader converts them to cell fractions by multiplying by 1 / crop (shaders/water.ts). 95ea11c5 water/patch.ts:83-101 (WATER_LOOK; the ripple, mirror and foam entries are level 2 and 3).
 */
export const WATER_LOOK = Object.freeze({
  /** Still-water drift, texture repeats per second (x, y). patch.ts:85. */
  drift: Object.freeze([0.006, 0.004] as const),
  /** Noise warp of the map sample, texture repeats at full noise. patch.ts:87. */
  warp: 0.03,
  /** Warp noise lattice (cells per WATER_NOISE_PERIOD_M: 16 m cells). patch.ts:89. */
  warpLattice: 24,
  /** Warp noise scroll, lattice cells per second (x, y): the `dwWaTime * 0.15, dwWaTime * 0.11` of patch.ts:257. */
  warpScroll: Object.freeze([0.15, 0.11] as const),
  /** Running water: flow speed at full axis magnitude, texture repeats per second. patch.ts:91. */
  flowTiles: 0.12,
  /** Running water: flow-map cycles per second (each phase shows one cycle). patch.ts:93. */
  flowRate: 0.35,
  /** Schlick F0 of water. patch.ts:101. */
  fresnelF0: 0.02,
});
/** Low: the sky tint's strength, times Fresnel (3.3 L1; stronger turns the sea milky grey). constants.ts:13. */
export const WATER_L1_SKY_MIX = 0.2;
/** The sky gradient's blend from the horizon to the zenith colour: `smoothstep(0, WATER_SKY_BLEND_Y, y)`. patch.ts:249-250 (`dwWaSky`). */
export const WATER_SKY_BLEND_Y = 0.6;

/**
 * The water clock: the host's cloud time wrapped at WATER_TIME_PERIOD_S. 12000 s is the least period at which every term the old shader advanced with time returns to the same
 * phase: the drift (0.006 and 0.004 repeats per s: 72 and 48 repeats), the flow cycle (0.35 per s: 4200 cycles) and the warp noise scroll (0.15 and 0.11 lattice cells per s against the
 * 24-cell lattice: 75 and 55 lattice periods). The old code passed the unwrapped cloud time and let float precision decide; this one wraps it, so a long session keeps its precision.
 */
export function waterClock(seconds: number): number {
  return ((seconds % WATER_TIME_PERIOD_S) + WATER_TIME_PERIOD_S) % WATER_TIME_PERIOD_S;
}

// ------------------------------------------------------------------------------------------------ the Water uniform block

/** The std140 `Water` block (gl/Units.ts UBO_BINDING_WATER): four vec4s. */
export const WATER_BLOCK_FLOATS = 16;
export const WATER_BLOCK_BYTES = WATER_BLOCK_FLOATS * 4;
/**
 * Float offsets of every member of the `Water` block.
 *   xf    [0..3]   (camVertex.x, camVertex.y, 1 / N, FIELD_VERTEX_TEXEL_OFFSET): `fieldUv`'s transform.
 *   misc  [4..7]   (time on the water clock, ACTIVE level (the seam E12 reads: 1 Low, 2 Medium, 3 High), camera x mod WATER_NOISE_PERIOD_M, camera z mod WATER_NOISE_PERIOD_M)
 *   skyH  [8..11]  rgb = the horizon sky colour (display values: the sky gradient record's `bottom`); w = 1 tint on, 0 tint off (the sky colours are not real yet)
 *   skyZ  [12..15] rgb = the zenith sky colour (the record's `top`)
 */
export const WATER_BLOCK_OFFSET = { xf: 0, time: 4, level: 5, noiseX: 6, noiseZ: 7, skyH: 8, skyZ: 12 } as const;

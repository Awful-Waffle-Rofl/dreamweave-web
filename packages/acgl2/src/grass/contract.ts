/**
 * Enhanced passive grass (PoC): the shared contract. NOT retail. Short blades drawn on grassy landscape terrain near the character (the camera when the frame has no anchor), generated on the GPU from the
 * instance id plus a small character-centred window of terrain data; no per-blade CPU work. The parts build against this file only:
 *
 * - `GrassField` (grass/GrassField.ts): pure data, no GL. Packs the window block (heights, grass density, road, the cell split direction and the building mask)
 *   from the terrain the World already holds, rewriting it only when the window centre cell changes.
 * - `GrassPass` (grass/GrassPass.ts) and the `grass` program (shaders/grass.ts): one attribute-less instanced draw, after the opaque terrain.
 * - The host (renderer dreamweave/acgl2/grassHost.ts): the `grass` Enhanced effect and the `?acgl2grass` knob decide whether `FrameInput.grass` is set.
 *
 * Off = nothing: no `FrameInput.grass` (the Classic preset, and any frame with the effect off) means no field, no program compile, no buffer and no GL call.
 *
 * Why a uniform block and not a texture: all 16 texture units are taken (gl/Units.ts), and the window is small (100 vertices + 81 cells = 181 vec4, 2896 bytes),
 * so it rides uniform buffer binding UBO_BINDING_GRASS.
 */

/** Terrain cell edge, metres (a landblock is 8 x 8 cells of 24 m). */
export const GRASS_CELL_M = 24;
/** The window is GRASS_WIN_CELLS x GRASS_WIN_CELLS terrain cells (and one more vertex per side). */
export const GRASS_WIN_CELLS = 9;
export const GRASS_WIN_VERTS = GRASS_WIN_CELLS + 1;
/**
 * The window's south-west cell is the window CENTRE cell minus GRASS_WIN_BACK on each axis, so the window is centred on that cell (4 cells each side). The centre cell follows the character
 * (the distance rule: grass is decided from where the character is, never from the camera) with GRASS_WIN_HYST_CELLS of hysteresis: it stays put while the character is within one cell of it, so
 * the character can stand anywhere from one cell behind to one cell ahead of the centre cell, i.e. in a 3 cell (72 m) span. The window must reach GRASS_MAX_RADIUS_M past both ends of that span:
 * 72 m + 2 * 70 m = 212 m <= 9 * 24 = 216 m. (The old 8 cell window, 3 back, was enough only without the hysteresis: it reaches 72 m behind and 96 m ahead of the camera cell.)
 */
export const GRASS_WIN_BACK = 4;
/** The window centre cell moves only when the character's cell is MORE than this many cells away from it on an axis (one 24 m cell: the owner's grass gap). With no anchor the window follows the camera's cell exactly. */
export const GRASS_WIN_HYST_CELLS = 1;
/** The largest draw radius the window supports, metres. */
export const GRASS_MAX_RADIUS_M = 70;

/** Uniform buffer binding of the `Grass` block (0-2 are Frame, Lights, Water): defined beside the other bindings in gl/Units.ts, re-exported here with the block layout. */
export { UBO_BINDING_GRASS } from '../gl/Units.js';
/**
 * The `Grass` block, std140, all vec4:
 *   vec4 g_vtx[100]  per window vertex (col + row * 10, col along world +X, row along world +Z):
 *                    x = terrain height (m, absolute: the land height table value), y = grass density 0..1 (GRASS_DENSITY_BY_TYPE of the vertex's own terrain type, road vertices included; 0 for water or an unloaded block),
 *                    z = 1 on a road vertex (bits 0-1 of its terrain byte nonzero) else 0, w = the vertex's terrain type (0..31), -1 for a vertex of a block that is not loaded.
 *   vec4 g_cell[81]  per window cell (col + row * 9): x = 1 when world-geom `computeCellSplitDir(blockX, blockY, cellX, cellY)` is true, which is the diagonal NW-SE
 *                    (triangles sw-nw-se and se-nw-ne, LandblockMesh.buildGeometry), else 0 (diagonal SW-NE: sw-nw-ne and sw-ne-se); here S = row 0, W = col 0 of the cell;
 *                    y = 1 when the landcell holds a building (world-geom `buildingCellMask` of the landblock's buildings) or the block is not loaded, else 0;
 *                    z = the landcell's block slot + 1 (the slot the `land` program reads its per-cell layers by; 0 = unknown, then the vertex densities decide alone), w = cellX + 8 * cellY (0..63) inside that block.
 *                    With z the grass program reads the SAME per-cell layer texture, alpha maps and block-offset texture the `land` program composites the ground from (shaders/grassGround.ts), so a blade grows
 *                    only where the drawn ground is grass.
 * The block's float count is GRASS_BLOCK_FLOATS; GrassField.data is exactly that long.
 */
export const GRASS_VTX_VEC4 = GRASS_WIN_VERTS * GRASS_WIN_VERTS;
export const GRASS_CELL_VEC4 = GRASS_WIN_CELLS * GRASS_WIN_CELLS;
export const GRASS_BLOCK_FLOATS = (GRASS_VTX_VEC4 + GRASS_CELL_VEC4) * 4;
/** Offset (floats) of g_cell[0] in the block. */
export const GRASS_CELL_OFFSET = GRASS_VTX_VEC4 * 4;

/** Index of window vertex (col, row) in g_vtx, and of window cell (col, row) in g_cell. */
export function grassVtxIndex(col: number, row: number): number { return col + row * GRASS_WIN_VERTS; }
export function grassCellIndex(col: number, row: number): number { return col + row * GRASS_WIN_CELLS; }

/**
 * Grass density by terrain type (bits 2-6 of a terrain byte), by WHAT THE TERRAIN TEXTURE LOOKS LIKE, not by the type's name: every type drawn green gets the same full density, so grass is even
 * wherever the ground reads as grass; types that only partly read as green are sparse. Decoded texture averages (dat probe, 2026-12-22, gamma-space RGB): 1 Grassland 90,94,48; 3 LushGrass 96,94,36; 9 PatchyGrassland 70,72,37 (a solid dark green,
 * not patchy); 21 forestfloor 90,95,42 (plain green grass); 28 Moss 70,72,37 (looks the same as 9). Sparse (owner decisions): 14 SemiBarrenRock 89,83,56,
 * rock with green moss patches, 0.25; 4 MarshSparseSwamp 68,47,21 (brown), 0.45; 8 PatchyDirt 98,80,58 (brown), 0.15. 29 DarkMoss 65,55,23 is brown and bare. Every other type (rock, sand, snow, ice, dirt, water 16-20) is bare. The ids follow the region's TerrainDesc order (tests/verify-acgl2-grass-types-dat.ts). A road
 * vertex keeps the density of its own type (the dat gives a road vertex a grass type with the road bits set): only the road SURFACE is bare, by `GRASS_ROAD_CUTOFF`.
 */
export const GRASS_DENSITY_BY_TYPE: Readonly<Record<number, number>> = Object.freeze({ 1: 1, 3: 1, 4: 0.45, 8: 0.15, 9: 1, 14: 0.25, 21: 1, 28: 1 });
/**
 * Soft edge of the placement gate: the share of the drawn ground that is a grass type (the land composite's weights summed over the grass types, shaders/grassGround.ts `grassGroundBlend`) below
 * GRASS_COVER_LO grows nothing, above GRASS_COVER_HI grows the type's full density, and in between rises smoothly (smoothstep), so a grass-to-rock blend thins out over the blend instead of ending on a line.
 */
export const GRASS_COVER_LO = 0.4;
export const GRASS_COVER_HI = 0.8;
/**
 * A blade is rejected where the bilinear road weight (g_vtx.z, 1 on a road vertex, interpolated over the 24 m cell) is above this. 0.6 leaves about 9.6 m bare on each side of a line of road vertices
 * (the weight falls 1/24 per metre) and keeps the verge: the road mesh is one cell wide and the road weight is the only thing that says where it is.
 */
export const GRASS_ROAD_CUTOFF = 0.6;
export function grassDensityOfType(type: number): number { return GRASS_DENSITY_BY_TYPE[type] ?? 0; }

/** What the host hands acgl2 per frame (`FrameInput.grass`). Absent or null: no grass this frame, and nothing is created. Every field is a tunable. */
export interface GrassInput {
  /** Blades per square metre at full density near the camera (the lattice spacing is 1 / sqrt(density)). */
  density: number;
  /** Draw radius, metres (clamped to GRASS_MAX_RADIUS_M). Blades thin out with distance. */
  radiusM: number;
  /** Blade height (m) and base width (m) at full size; each blade varies by a hash. */
  heightM: number;
  widthM: number;
  /** The fraction of `radiusM` the SHELL styles' edge fade covers (the V4 bayer dither). Blades and cards use `fadeBandM`. */
  fadeFraction: number;
  /** The distance, metres, over which a blade or card rises out of the ground as the character approaches (shaders/grass.ts GLSL_GRASS_GROW). 0 = a hard on / off switch with no fade at the outer edge either (not the look before the band, which dithered its outer edge over `fadeFraction`). `?acgl2grassband=N`, `knobs.grassBand`. */
  fadeBandM: number;
  /** The density left at the edge before the fade, 0..1 (thinning is linear in distance from 0 to radiusM). */
  farDensity: number;
  /** Wind gain on the V5 sway (0 = still). */
  wind: number;
  /** Frame clock, seconds (the sway's clock: the same `timeSec` the foliage sway reads). */
  timeSec: number;
  /**
   * Look selector (`GRASS_STYLES`, the `?acgl2grassstyle=N` knob): absent = today's blades through the `grass` program with nothing styled compiled or uploaded. A number (0..GRASS_STYLE_COUNT - 1) draws that style
   * and compiles only the program(s) it draws with (`grassProgramsNeeded`; a look change compiles the missing ones once); 0 draws today's blades. The host fills the tunables above from the style's table entry (`grassInputForStyle`).
   */
  style?: number | undefined;
  /**
   * Receive the sun shadow (shaders/shadow.ts GLSL_SHADOW_RECEIVE_GRASS): the grass programs are compiled WITH one shadow-map tap at each blade's root (the whole blade takes that factor; a card averages five taps over its footprint), and the draw
   * runs inside the shadow pass's receiver span. Absent or false: the programs are compiled WITHOUT it: no receiver text, no uniform writes, no
   * sampler binds. A change compiles a replacement set while the live one keeps drawing, and swaps once it has linked (no frame without grass). The host sets it from the `shadows` effect (High). Whether a
   * given frame HAS a shadow is the shadow pass's own state (`u_shA.x`): a frame with none takes the uniform branch and pays one compare.
   */
  receiveShadow?: boolean | undefined;
  /**
   * Place blades by the ground the land shader draws (shaders/grassGround.ts). Absent or true: on (the shipped placement). False: the placement as it was before it existed, the bilinear mix of the four corner
   * densities of the cell (the field packs no block slot, so the program takes its fallback), for the paired cost A/B and a before/after shot (`__ac.acgl2.knobs.grassGround = false`).
   */
  ground?: boolean | undefined;
}

/** Blades per square metre at full density of today's blade look (style 0) and the PoC defaults. Halved from 6 on the owner's word that the grass was twice too thick (2026-12-21). */
export const GRASS_DEFAULT_DENSITY = 3;
/** The shipped look's lattice density (the procedural cards, styles 5 and 8): halved from 2.2 with the rest (owner, 2026-12-21). */
export const GRASS_DEFAULT_CARD_DENSITY = 1.1;
/** The shipped rise band, metres (GrassInput.fadeBandM): at a running 8 m/s a card takes a second to come up. */
export const GRASS_DEFAULT_FADE_BAND_M = 8;

/** The PoC defaults (the knob and the effect start from these). */
export const GRASS_DEFAULTS: Readonly<Omit<GrassInput, 'timeSec'>> = Object.freeze({
  density: GRASS_DEFAULT_DENSITY, radiusM: 50, heightM: 0.4, widthM: 0.06, fadeFraction: 0.2, fadeBandM: GRASS_DEFAULT_FADE_BAND_M, farDensity: 0.25, wind: 1,
});

/**
 * The program a style draws with ('grass' is today's blade program, untouched; the others are the styled family, shaders/grassStyles.ts). 'grassCover' is ground cover (shaders/groundCover.ts): the card
 * style's plants, each worked out once by a capture program before they are drawn.
 */
export type GrassStyleProgram = 'grass' | 'grassBlade' | 'grassCard' | 'grassShell' | 'grassCover';

/**
 * One look option (dev switch). A flat table of tunables: a field a style does not use is 0. `density`, `radiusM`, `heightM`, `widthM`, `fadeFraction`, `farDensity` and `wind` become the frame's
 * `GrassInput` fields (`grassInputForStyle`), so a numeric `?acgl2grass=<density>` knob still overrides the density.
 */
export interface GrassStyleDef {
  name: string;
  /** One line for the review sheet. */
  summary: string;
  program: GrassStyleProgram;
  /** Lattice points (blades, clumps or cards) per square metre; for shells unused (the grid is `shellGridM`). */
  density: number;
  radiusM: number;
  heightM: number;
  widthM: number;
  fadeFraction: number;
  fadeBandM: number;
  farDensity: number;
  wind: number;
  /** Blade strip: pairs of side vertices under the tip (the blade has 2 * pairs + 1 vertices). */
  pairs: number;
  /** Blades per clump (a clump is one lattice point): min and max, equal = 1 is a single blade. */
  tuftMin: number;
  tuftMax: number;
  /** Height variation (a hash scales the height from 1 - v to 1 + v) and the per-blade colour value jitter. */
  heightVar: number;
  colorJitter: number;
  /** The tip's bend, as a fraction of the blade height (quadratic in the height fraction). */
  curve: number;
  /** The top fraction of each blade that fades out by alpha (0 = opaque). Soft styles use alpha-to-coverage when the target is multisampled, else a bayer dither. */
  tipFade: number;
  /** World-space patch noise: its period (m, 0 = no patches) and the smoothstep edges (noise below `patchLow` = bare, above `patchHigh` = full). */
  patchPeriodM: number;
  patchLow: number;
  patchHigh: number;
  /**
   * Cards in patches (the card program only; `varyHeight` 0 = off): how much the card height varies by patch and by clump, the patch noise period (m), how far a card moves up the patch field's
   * gradient (m per unit of gradient) and how far it moves toward its clump centre (a share, scaled per clump). shaders/grassStyles.ts GLSL_GRASS_VARY.
   */
  varyHeight: number;
  varyPeriodM: number;
  varyShiftM: number;
  varyPull: number;
  /** Crossed cards: quads per instance, quad width (m), blades the fragment shader draws per quad. */
  cardQuads: number;
  cardWidthM: number;
  cardBlades: number;
  /** Ground cover: past this many metres from the lattice centre a plant's second and third card narrow away (0 = never). */
  coverFarM: number;
  /** Shell fuzz: shell count, lift per shell (m), strand cell edge (m), grid spacing (m; 24 / spacing must be a whole number so the grid tiles the terrain cells). */
  shells: number;
  shellStepM: number;
  strandM: number;
  shellGridM: number;
  /** A second draw on top (the hybrid): the style whose program draws it and the density and radius it uses (-1 = none). */
  layer2Style: number;
  layer2Density: number;
  layer2RadiusM: number;
}

const NO: Omit<GrassStyleDef, 'name' | 'summary' | 'program'> = {
  density: 0, radiusM: 0, heightM: 0, widthM: 0, fadeFraction: 0.2, fadeBandM: GRASS_DEFAULT_FADE_BAND_M, farDensity: 0.25, wind: 1, pairs: 0, tuftMin: 1, tuftMax: 1, heightVar: 0, colorJitter: 0, curve: 0, tipFade: 0,
  patchPeriodM: 0, patchLow: 0, patchHigh: 0, varyHeight: 0, varyPeriodM: 0, varyShiftM: 0, varyPull: 0, cardQuads: 0, cardWidthM: 0, cardBlades: 0, coverFarM: 0, shells: 0, shellStepM: 0, strandM: 0, shellGridM: 0, layer2Style: -1, layer2Density: 0, layer2RadiusM: 0,
};

/** Number of looks, and the table (index = the `?acgl2grassstyle` value). Style 0 mirrors GRASS_DEFAULTS and draws through the unchanged `grass` program. */
export const GRASS_STYLES: readonly Readonly<GrassStyleDef>[] = Object.freeze([
  { ...NO, name: 'current', summary: 'today: 7-vertex blades, 3 per m2, 6 cm wide, 0.4 m tall', program: 'grass', density: GRASS_DEFAULT_DENSITY, radiusM: 50, heightM: 0.4, widthM: 0.06, fadeFraction: 0.2, farDensity: 0.25, wind: 1 },
  { ...NO, name: 'thin blades', summary: 'thin curved blades, rounded normals, ground-matched colour', program: 'grassBlade', density: 36, radiusM: 28, heightM: 0.3, widthM: 0.015, fadeFraction: 0.25, farDensity: 0.35,
    pairs: 4, heightVar: 0.17, colorJitter: 0.18, curve: 0.35 },
  { ...NO, name: 'tufts', summary: 'clumps of 4-6 thin blades fanning out from one root', program: 'grassBlade', density: 5, radiusM: 40, heightM: 0.32, widthM: 0.018, fadeFraction: 0.25, farDensity: 0.4,
    pairs: 3, tuftMin: 4, tuftMax: 6, heightVar: 0.2, colorJitter: 0.18, curve: 0.4 },
  { ...NO, name: 'wispy', summary: 'thin blades whose top 40 percent fades out (A2C or dither)', program: 'grassBlade', density: 36, radiusM: 28, heightM: 0.3, widthM: 0.017, fadeFraction: 0.25, farDensity: 0.35,
    pairs: 4, heightVar: 0.17, colorJitter: 0.18, curve: 0.35, tipFade: 0.4 },
  { ...NO, name: 'patches', summary: 'tufts gated by a 9 m world noise: bare gaps, denser clumps, colour by patch', program: 'grassBlade', density: 7, radiusM: 40, heightM: 0.32, widthM: 0.018, fadeFraction: 0.25, farDensity: 0.4,
    pairs: 3, tuftMin: 4, tuftMax: 6, heightVar: 0.2, colorJitter: 0.18, curve: 0.4, patchPeriodM: 9, patchLow: 0.4, patchHigh: 0.6 },
  { ...NO, name: 'procedural cards', summary: '3 crossed 0.4 m quads per card, the fragment shader draws the blades (alpha tested), 1.1 cards per m2', program: 'grassCard', density: GRASS_DEFAULT_CARD_DENSITY, radiusM: 32, heightM: 0.38, widthM: 0.4, fadeFraction: 0.25, farDensity: 0.4,
    colorJitter: 0.18, curve: 0.3, tipFade: 0.2, cardQuads: 3, cardWidthM: 0.4, cardBlades: 6 },
  { ...NO, name: 'shell fuzz', summary: '8 shells of the terrain 4 cm apart, hashed strand mask, a short lawn', program: 'grassShell', radiusM: 22, heightM: 0.32, fadeFraction: 0.3, farDensity: 1,
    colorJitter: 0.18, shells: 8, shellStepM: 0.04, strandM: 0.028, shellGridM: 1 },
  { ...NO, name: 'hybrid', summary: 'shell fuzz (6 shells) plus sparse thin blades on top, 2 draws', program: 'grassShell', radiusM: 20, heightM: 0.3, fadeFraction: 0.3, farDensity: 1,
    colorJitter: 0.18, shells: 6, shellStepM: 0.04, strandM: 0.028, shellGridM: 1, layer2Style: 1, layer2Density: 14, layer2RadiusM: 24 },
  { ...NO, name: 'cards in patches', summary: 'the style 5 cards moved into 11 m patches and 3 m clumps, height / lean / tint shared by clump', program: 'grassCard', density: GRASS_DEFAULT_CARD_DENSITY, radiusM: 32, heightM: 0.38, widthM: 0.4, fadeFraction: 0.25, farDensity: 0.4,
    colorJitter: 0.1, curve: 0.3, tipFade: 0.2, cardQuads: 3, cardWidthM: 0.4, cardBlades: 6, varyHeight: 0.24, varyPeriodM: 11, varyShiftM: 11, varyPull: 0.35 },
  // style 8's plants (every placement field is the same), each worked out once a frame and drawn from pictures (shaders/groundCover.ts)
  { ...NO, name: 'ground cover', summary: 'the cards in patches, each plant worked out once a frame and drawn from plant pictures (the shipped look)', program: 'grassCover', density: GRASS_DEFAULT_CARD_DENSITY, radiusM: 32, heightM: 0.38, widthM: 0.4, fadeFraction: 0.25, farDensity: 0.4,
    colorJitter: 0.1, curve: 0.3, tipFade: 0.2, cardQuads: 3, cardWidthM: 0.4, cardBlades: 6, varyHeight: 0.24, varyPeriodM: 11, varyShiftM: 11, varyPull: 0.35, coverFarM: 26 },
] as GrassStyleDef[]);
export const GRASS_STYLE_COUNT = GRASS_STYLES.length;
/** The look drawn when no dev style is selected: 9, ground cover. It is 8's plants (the procedural cards in patches and clumps, owner pick 2026-12-24 from in-game stills) drawn the cheaper way. */
export const GRASS_DEFAULT_STYLE = 9;

/** The ground tone each terrain type reads as in the terrain texture, as gamma-space texel values. ESTIMATES (the grass shader cannot sample the terrain texture: all 16 texture units are taken), tuned by eye against the shots. */
export const GRASS_GROUND_TONES: Readonly<Record<number, readonly [number, number, number]>> = Object.freeze({
  1: [0.34, 0.44, 0.17], 3: [0.22, 0.37, 0.13], 4: [0.35, 0.39, 0.21], 8: [0.44, 0.42, 0.22], 9: [0.39, 0.46, 0.2],
  21: [0.34, 0.44, 0.16], 28: [0.39, 0.46, 0.2], // forestfloor's texture is type 1's green; Moss's is type 9's, so each takes that tone (type 9's was tuned by eye and is lighter than its dark texture)
  14: [0.27, 0.33, 0.16], // SemiBarrenRock: from its moss (the green-dominant texels average 70,73,43, scaled as type 1's tone is to its own), not the rock average: the blades grow out of the moss
});
export const GRASS_GROUND_TONE_DEFAULT: readonly [number, number, number] = [0.34, 0.44, 0.17];

/** The style's table entry for a frame's `style` value (non-integer or out of range = style 0). */
export function grassStyleDef(style: number | undefined): Readonly<GrassStyleDef> {
  return style !== undefined && Number.isInteger(style) && style >= 0 && style < GRASS_STYLES.length ? GRASS_STYLES[style]! : GRASS_STYLES[0]!;
}

/** One bit per grass program, so a frame's needs and a compiled set are plain integers (nothing is allocated asking). */
export const GRASS_PROGRAM_BITS: Readonly<Record<GrassStyleProgram, number>> = Object.freeze({ grass: 1, grassBlade: 2, grassCard: 4, grassShell: 8, grassCover: 16 });
/** The programs in bit order (the order a set is listed in). */
export const GRASS_PROGRAM_ORDER: readonly GrassStyleProgram[] = Object.freeze(['grass', 'grassBlade', 'grassCard', 'grassShell', 'grassCover'] as GrassStyleProgram[]);
const programMaskOfStyle = (d: Readonly<GrassStyleDef>): number => GRASS_PROGRAM_BITS[d.program] | (d.layer2Style >= 0 ? GRASS_PROGRAM_BITS[grassStyleDef(d.layer2Style).program] : 0);
/** `grassProgramMask` per style, built once (the table is frozen). */
const STYLE_PROGRAM_MASKS: readonly number[] = GRASS_STYLES.map(programMaskOfStyle);

/**
 * The grass programs a frame's input draws with, as a bit mask (`GRASS_PROGRAM_BITS`): the style's own program plus the second layer's when the style has one (the hybrid). An unstyled input draws today's
 * blades: `grass` alone. Called every frame: it allocates nothing. The host compiles exactly this set (shaders/index.ts `grassProgramSources`), so a look nobody selected costs no compile and cannot fail the one
 * that is shipped.
 */
export function grassProgramMask(input: Pick<GrassInput, 'style'>): number {
  const s = input.style;
  if (s === undefined) return GRASS_PROGRAM_BITS.grass;
  return STYLE_PROGRAM_MASKS[Number.isInteger(s) && s >= 0 && s < GRASS_STYLES.length ? s : 0]!;
}

/** The program names in a mask, in `GRASS_PROGRAM_ORDER` (allocates: for compiles and tests, never per frame). */
export function grassProgramsOfMask(mask: number): GrassStyleProgram[] { return GRASS_PROGRAM_ORDER.filter((p) => (mask & GRASS_PROGRAM_BITS[p]) !== 0); }

/** The programs a frame's input draws with, by name (`grassProgramMask` decoded; allocates, so tests and tools only). */
export function grassProgramsNeeded(input: Pick<GrassInput, 'style'>): GrassStyleProgram[] { return grassProgramsOfMask(grassProgramMask(input)); }

/** Fill `out`'s tunables from style `style`'s table entry (and set `out.style`); `timeSec` is left alone. Allocates nothing. Returns `out`. */
export function grassInputForStyle(style: number, out: GrassInput): GrassInput {
  const d = grassStyleDef(style);
  out.style = Number.isInteger(style) && style >= 0 && style < GRASS_STYLES.length ? style : 0;
  out.density = d.density; out.radiusM = d.radiusM; out.heightM = d.heightM; out.widthM = d.widthM; out.fadeFraction = d.fadeFraction; out.fadeBandM = d.fadeBandM; out.farDensity = d.farDensity; out.wind = d.wind;
  return out;
}

/** A loaded block's terrain as the World holds it (acgl2 world/Terrain.ts BlockSource): 81 heights (land height table indices, or raw * 2 m without a table) and 81 terrain bytes, vertex (col, row) at col * 9 + row. */
export interface GrassBlockTerrain {
  heights: ArrayLike<number>;
  terrain: ArrayLike<number>;
  landHeightTable?: Float32Array;
}

/** What GrassField reads (implemented by the World). Every method allocates nothing. */
export interface GrassTerrainSource {
  /** The terrain of world block (bx, by) (0..255 each), or null when it is not loaded. */
  grassTerrain(bx: number, by: number): GrassBlockTerrain | null;
  /** True when landcell (cellX, cellY) (0..7, x east, y north) of block (bx, by) holds a building (world-geom `buildingCellMask` of the block's LandblockInfo buildings). False when unknown. */
  grassBuildingCell(bx: number, by: number, cellX: number, cellY: number): boolean;
  /** A counter that changes whenever any block's terrain attaches or drops or its building cells are set: GrassField repacks when it moves. */
  grassGeneration(): number;
  /**
   * The slot of block (bx, by) in the world's block tables (the one the `land` program reads its cell layers and block origin by), or -1 when the block has none. Optional: a source without it packs
   * slot 0 (unknown) and the grass falls back to the vertex densities alone.
   */
  grassBlockSlot?(bx: number, by: number): number;
}

/** GrassField's surface (grass/GrassField.ts), which GrassPass and Acgl2 use. */
export interface GrassFieldApi {
  /** The packed `Grass` block, GRASS_BLOCK_FLOATS long, reused. */
  readonly data: Float32Array;
  /** World vertex coordinates of the window's south-west vertex (integers: world x = originVx * 24 m, world z = originVz * 24 m). */
  readonly originVx: number;
  readonly originVz: number;
  /** Window cells packed with a block slot in the last repack (GrassStats.groundCells). */
  readonly groundCells?: number;
  /** Window cells (of 81) whose block has terrain loaded in the last repack (GrassStats.loadedCells). */
  readonly loadedCells?: number;
  /** Whether the last repack packed block slots (GrassStats.groundArmed). */
  readonly groundArmed?: boolean;
  /** The lowest and highest ground in the window, whole metres (the card program's view test). A stand-in without them gets no early view test. */
  readonly minY?: number;
  readonly maxY?: number;
  /** Pack the land's block slots into the window (true, the default) or leave them 0 (the old placement); a change repacks at the next `update`. Optional: a test's stand-in may omit it. */
  setGround?(on: boolean): void;
  /** Repack when the window centre cell or the source's generation changed since the last call. Returns true when `data` changed (upload it). Allocates nothing. */
  update(camX: number, camZ: number, src: GrassTerrainSource): boolean;
  /** `update` for a window centre cell (`floor(x / GRASS_CELL_M)`, `floor(z / GRASS_CELL_M)`; GrassPass keeps the hysteresis): whole numbers, so calling it every frame boxes nothing. */
  updateCell(cellX: number, cellZ: number, src: GrassTerrainSource): boolean;
  readonly rebuilds: number;
}

/** Counters for the frame stats and tests. */
export interface GrassStats {
  /** Instances submitted (the lattice size; a hybrid adds both draws'), and draw calls made (0, 1, or 2 for the hybrid) in the last frame. */
  instances: number;
  draws: number;
  /** The look drawn (0 when no style was asked), the sample count of the target the last draw saw (0 until a styled draw ran), and how a soft edge was resolved: 'none' (no soft edge), 'a2c' or 'dither'. */
  style: number;
  samples: number;
  edge: 'none' | 'a2c' | 'dither';
  /** Window rebuilds since creation (the window centre cell changed, or a block in the window attached or dropped). */
  rebuilds: number;
  /**
   * Window cells (of 81) that carry the land's block slot, i.e. take the ground read (shaders/grassGround.ts) in the last window pack. 0 with the ground knob off, or when the blocks in the window have no terrain
   * slot yet: the placement is then the vertex densities alone (the old look). Read it in the console: `acDebug.acgl2Info().grass.groundCells`.
   */
  groundCells: number;
  /**
   * Window cells (of 81) whose block has terrain loaded in the last window pack. With `groundArmed` true, `groundCells` equals this (a loaded block always has a slot); a gap, or a `groundCells` of 0 with this above 0,
   * means the ground read is switched off or the pack never saw the slots. 0 loaded cells means the window is over blocks that have not attached yet.
   */
  loadedCells: number;
  /** The last window pack carried the land's block slots (the ground knob is not off). False: the placement is the old bilinear one by request. */
  groundArmed: boolean;
}

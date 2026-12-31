/**
 * Enhanced water, level 1 (Low): the numbers and the field encoding, three-free. A port of the pre-acgl2 build's `gfx/water/contract.ts`, `constants.ts` and the
 * level-1 half of `patch.ts` (`WATER_LOOK`), read at commit 95ea11c5 (`git show 95ea11c5:packages/renderer/src/dreamweave/gfx/water/<file>`); each constant
 * names its old line. Level 2 (Medium, E12: sky reflection, ripples, sun and moon glints, shore foam, depth tint) is the second half of this file (`WATER_LOOK2` and below); the level 3 mirror is E13 and is not here.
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
 * phase: the drift (0.006 and 0.004 repeats per s: 72 and 48 repeats; also at 1/8 of it on a reduced block at level 1, and at 3/8 of it in the broad pattern of level 2), the flow cycle (0.35 per s: 4200 cycles) and the warp noise scroll (0.15 and 0.11 lattice cells per s against the
 * 24-cell lattice: 75 and 55 lattice periods). The old code passed the unwrapped cloud time and let float precision decide; this one wraps it, so a long session keeps its precision.
 * That holds for the LEVEL 1 terms only. The level 2 ripple and foam terms (0.9, 0.55, -0.7, 1.1, 0.35 cells per second, the 0.9 rad per second pulse) do not divide this period, so they do not
 * ride this clock: see `WATER_PHASE_RATES`.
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

// ------------------------------------------------------------------------------------------------ level 2 (Medium and High: E12)

/**
 * The level 2 look values, ported from 95ea11c5 `water/patch.ts:83-101` (`WATER_LOOK`: the ripple and foam entries) unchanged. The ripples' lattice is in noise cells per WATER_NOISE_PERIOD_M and their
 * scroll in lattice cells per second, so neither depends on the terrain texture's repeat (the drift's rate-unit trap of E11 does not apply: no rate here is in texture repeats).
 */
export const WATER_LOOK2 = Object.freeze({
  /** Ripple octaves: lattice (cells per period) and scroll (lattice cells per second, x and z). patch.ts:94-95. */
  rippleLattice: Object.freeze([384, 768] as const),
  rippleScroll: Object.freeze([[0.9, 0.55], [-0.7, 1.1]] as const),
  /** Ripple slope scale, and the distance (m) over which ripples fade to flat. patch.ts:97-98. */
  rippleAmp: 0.15,
  rippleFade: Object.freeze([80, 500] as const),
  /**
   * The ripples are computed, not sampled, so nothing filters them the way mipmaps filter a texture. A pixel of far water covers many ripples; drawn as they are, each pixel shows one of them picked by chance and the sea
   * sparkles when anything moves. An octave therefore fades out over this range of the pixel's footprint, measured in that octave's cells (1 at the first value, 0 at the second).
   */
  rippleKeep: Object.freeze([0.35, 1.0] as const),
  /**
   * What replaces the faded octaves, so the far sea still reads as water: larger ripples whose cell is `cellPerPixel` footprints, up to `maxCellM` metres, at `share` of the slope variance that was faded out
   * (the rest only roughens the reflection). 0.6 is the owner's pick in the live comparison ("Strong", 2026-12-26).
   */
  rippleFar: Object.freeze({ share: 0.6, cellPerPixel: 2.5, maxCellM: 32 } as const),
  /** Foam: colour (display, before the light), noise lattice, scroll (cells per second) and pulse rate (rad per second). patch.ts:105-108. */
  foamColor: Object.freeze([0.92, 0.95, 0.96] as const),
  foamLattice: 192,
  foamScroll: 0.35,
  foamPulse: 0.9,
  /** Foam fades out between these distances (m); coarse (reduced) blocks draw none. patch.ts:110. */
  foamFade: Object.freeze([300, 450] as const),
  /**
   * The foam's peak opacity multiplier (1 = the foam colour at full weight, as before; 0 = no foam). The host may override it live (`gfxDebug.set('waterFoamStrength', n)`); a frame that carries none gets this.
   * 0.2: the foam is toned down from full opacity (a night shore drew a bright, saturated band against dark ground); the default was picked in a live preview, 2026-12-22.
   */
  foamStrength: 0.2,
  /**
   * The water pattern by distance from the character, metres: the small one (the full blocks' texture size) up to the first, the broad one (`farPattern` times as large, the size retail draws a block of 4 cells a side with) from
   * the second, a cross fade between. The broad one drifts and flows `farPace` times as fast in metres, so it still reads as moving at that range (at landTexScale 1 and 2;
   * below that its size is held to a block's 192 m, and it runs at the same 8.6 m a second as at scale 1). Both are the same on every block, whatever its cell count, so the ring
   * where the ground detail drops does not show in the water.
   */
  farBlend: [120, 400] as const,
  farPattern: 8,
  farPace: 3,
});
/** The variance of one component of `dwWaNoised`'s derivative, per lattice cell: E[(6t(1-t))^2] * 2 Var(hash) * E[(1-u)^2 + u^2] = 1.2 * (1/6) * (26/35). It turns a faded octave into the slope variance the shading averages over. */
export const WATER_NOISE_SLOPE_VAR = 26 / 175;
/** The Fresnel reflection's cap. 95ea11c5 water/constants.ts:16. */
export const WATER_FRESNEL_MAX = 0.3;
/** How far the reflection takes on the water's own hue on the GRADIENT sky (constants.ts:19) and on the REAL sky (the probe cube; constants.ts:28). */
export const WATER_REFL_TINT = 0.6;
export const WATER_REFL_TINT_SKY = 0.2;
/** The sun glint's and the moon glint's exponents (constants.ts:30, :42). Their strengths and fades are the host's (world-geom records/water.ts): the Water block carries them already applied. */
export const WATER_GLINT_POWER = 200;
export const WATER_MOON_GLINT_POWER = 60;
/** Foam draws where the water share is within this band (constants.ts:57). */
export const WATER_FOAM_BAND: readonly [number, number] = Object.freeze([0.35, 0.8]) as readonly [number, number];
/** The night look (uniforms.ts:99 `WATER_NIGHT_DEFAULTS`): the body's colour factor at full night, and the cap's boost at full night (the cap itself is WATER_FRESNEL_MAX). The night WEIGHT is the host's (records/water.ts `waterNightness`). */
export const WATER_NIGHT_BODY = 0.35;
export const WATER_NIGHT_REFL_BOOST = 0.35;
/**
 * The mip level the reflection reads the sky cube at. The old shader sampled with `textureCube` and the hardware picked the level from the screen-space derivatives; the land program's water
 * code runs per fragment inside divergent control flow (a cell with no water skips it), where derivatives are undefined, so the level is fixed. 1 is the smoothing the ripples' tilt (about
 * 12 degrees) asks of a 128 px cube (0.7 degrees a texel at level 0).
 */
export const WATER_SKY_LOD = 1;

/**
 * The depth tint presets (uniforms.ts:132, LINEAR RGB multipliers reached at the field's shore cap): fresh still water, sea, running water. The old build multiplied its LINEAR light by them;
 * acgl2's lit colour is display-encoded, so the shader multiplies by the sRGB encoding of each (`WATER_TINTS_DISPLAY`), which is the same perceived darkening.
 */
export const WATER_TINTS = Object.freeze({
  fresh: Object.freeze([0.8, 0.9, 0.86] as const),
  sea: Object.freeze([0.66, 0.79, 0.9] as const),
  running: Object.freeze([0.9, 0.96, 0.95] as const),
});
/** 0x11 fresh; 0x12-0x14 sea; 0x10 running (uniforms.ts:138 `waterTintPreset`). */
export function waterTintPreset(terrainType: number): keyof typeof WATER_TINTS {
  if (terrainType === RUNNING_WATER_TYPE) return 'running';
  return terrainType === 0x11 ? 'fresh' : 'sea';
}
/** The sRGB transfer (linear to display) of one channel. */
export function srgbEncode(c: number): number {
  return c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}
export const WATER_TINTS_DISPLAY = Object.freeze({
  fresh: Object.freeze(WATER_TINTS.fresh.map(srgbEncode)),
  sea: Object.freeze(WATER_TINTS.sea.map(srgbEncode)),
  running: Object.freeze(WATER_TINTS.running.map(srgbEncode)),
});

/**
 * The level 2 Water block (the `landWater2` program declares it; the level 1 program declares only the first WATER_BLOCK_FLOATS, a prefix of this buffer). Float offsets, after the level 1 members:
 *   sun    [16..19] xyz = unit direction TOWARD the sun, w = night 0..1 (`waterNightness`; 0 indoors)
 *   sunCol [20..23] rgb = the sun glint colour, already faded by the sun's elevation (0 at night); w = the sky reflection's weight: 0 = the gradient, 1 = the probe's cube
 *   moon0  [24..27] xyz = unit direction toward Moon A, w = its glint strength (0 while hidden)
 *   moon1  [28..31] xyz = unit direction toward Moon B, w = its glint strength
 *   rip    [32..35] the two ripple octaves' scroll (x, y, x, y), each already reduced to its lattice (WATER_PHASE_RATES)
 *   foam   [36..39] x = the foam lattice's scroll, y = the foam pulse phase (radians, reduced to 2 pi), z = the foam strength (peak opacity multiplier, WATER_LOOK2.foamStrength); w unused
 *   anchor [40..43] xyz = the CHARACTER minus the camera, metres (zero with no anchor: `FrameInput.anchorChar` absent); w unused. The ripple's and the foam's distance fades measure from the character, not the camera
 *                   (the distance rule: turning the camera on its boom must not change what is drawn), so the shader takes the fade distance from `rel - anchor.xyz`
 */
export const WATER_BLOCK2_FLOATS = 44;
export const WATER_BLOCK2_BYTES = WATER_BLOCK2_FLOATS * 4;
export const WATER_BLOCK2_OFFSET = { sun: 16, night: 19, sunCol: 20, skyOn: 23, moon0: 24, moon1: 28, rip: 32, foam: 36, anchor: 40 } as const;
/**
 * The level 2 time terms, written by the host side of the block from the UNWRAPPED cloud time in doubles, each reduced to its own period before it becomes a Float32: the ripple octaves' scroll
 * (x and y of octave 0, then of octave 1; period = that octave's lattice, in noise cells), the foam's lattice scroll (its lattice) and the foam pulse phase (2 pi). The shader adds them as they
 * are, so none of these terms depends on the water clock's wrap (`WATER_TIME_PERIOD_S`, which only the level 1 terms ride) and none pops: the ripples' and the foam's 0.9, 0.55, -0.7, 1.1 and 0.35
 * cells per second do not divide the 12000 s period, and the pulse's 0.9 rad per second cannot divide any. Block lanes: rip[0..3] then foam[0] (scroll) and foam[1] (pulse phase), at
 * `WATER_BLOCK2_OFFSET.rip` and `.foam`. The foam's third lane (`foam + 2`) carries the foam strength (not a phase), written as it is: `FrameInput.water.foamStrength`, else WATER_LOOK2.foamStrength.
 */
export const WATER_PHASE_RATES = new Float64Array([WATER_LOOK2.rippleScroll[0][0], WATER_LOOK2.rippleScroll[0][1], WATER_LOOK2.rippleScroll[1][0], WATER_LOOK2.rippleScroll[1][1], WATER_LOOK2.foamScroll, WATER_LOOK2.foamPulse]);
export const WATER_PHASE_PERIODS = new Float64Array([WATER_LOOK2.rippleLattice[0], WATER_LOOK2.rippleLattice[0], WATER_LOOK2.rippleLattice[1], WATER_LOOK2.rippleLattice[1], WATER_LOOK2.foamLattice, 2 * Math.PI]);
/** The active level from which the level 2 look draws (E11's block carries 1 Low, 2 Medium, 3 High; 3 draws the level 2 look until E13). */
export const WATER_LEVEL2 = 2;

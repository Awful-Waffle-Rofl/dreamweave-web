/** Fixed texture units and uniform-buffer binding points every acgl2 program uses. */
export const TEX_UNIT_PARTS = 0;
export const TEX_UNIT_SURFACES = 1;
/** The one `sampler2DArray` unit: a draw-list bucket change rebinds this unit only. */
export const TEX_UNIT_ARRAY = 2;

/** The `land` program's terrain-texture array, alpha-map array and per-cell layer texture (RGBA32UI). */
export const TEX_UNIT_TERRAIN = 3;
export const TEX_UNIT_ALPHA = 4;
export const TEX_UNIT_CELLS = 5;

/** The block-offset texture (RGBA32F, vertex stage only: the `land` and part-fetch vertex shaders). */
export const TEX_UNIT_BLOCKS = 6;

/**
 * The detail textures (plain `sampler2D`, fragment stage): the `mesh` program samples the BUILDING detail at unit 7, the `cell` program the
 * ENVIRONMENT detail at unit 8 (retail's building and environment detail surfaces are separate CSurfaces, `LScape::SetDetailTexturing` @ 00506b40;
 * they are the same image in the EoL region, in which case both units hold the same GL texture).
 */
export const TEX_UNIT_DETAIL_BUILDING = 7;
export const TEX_UNIT_DETAIL_ENV = 8;

/** The horizon ring's haze probe (`samplerCube`, fragment stage): a cube map the host owns, bound only while the ring draws. */
export const TEX_UNIT_HAZE = 9;

/** The sky's cloud-detail noise (`sampler2D`, fragment stage): bound only while a cloud layer with detail draws (M6). */
export const TEX_UNIT_SKY_NOISE = 10;

/** The sun shadow map (`sampler2DShadow`, fragment stage of `land` and `mesh`): the host's near cascade depth texture, or a 1x1 placeholder depth texture while shadows are off. */
export const TEX_UNIT_SHADOW = 12;

export const UBO_BINDING_FRAME = 0;
/** The std140 `Lights` block (gl/Lights.ts): the `cell` program's lights and light sets. */
export const UBO_BINDING_LIGHTS = 1;

/** The Veil's baked cube (M6): a samplerCube, own unit. */
export const TEX_UNIT_SKY_VEIL = 11;

/** The world markers' texture (M6, `world/Markers.ts`): a quest glyph's matcap or a label's text, a plain `sampler2D` bound per drawn marker item after the alpha pass. */
export const TEX_UNIT_MARKER = 13;

/**
 * The per-part UV velocity texture (RGBA32F, vertex stage of the `mesh` and `cell` programs): one texel (u, v, 0, 0) per part row, read only for a part whose texel-3 flag
 * says it scrolls (`gl/DataTextures.ts`, PART_UV_FLAG). Written for a PhysicsScript TextureVelocity hook (retail CPhysics::AddGfxVelocity @ 00509b60).
 */
export const TEX_UNIT_PART_UV = 14;

/**
 * The water field (E11: `sampler2D`, fragment stage of the `landWater` program only): the per-vertex RGBA8 field of `water/WaterSystem.ts`, linear filter, repeat wrap.
 * Bound only on a frame the water program draws; every other program leaves the unit alone.
 */
export const TEX_UNIT_WATER = 15;
/**
 * Particle records on the card (particles/GpuStore.ts): the record and header textures (`usampler2D`, vertex stage of the `particle` program only). Past the 16
 * fragment units on purpose (not TEX_UNIT_ exports, which the unit guard holds to 0..15): the store asks for MAX_COMBINED_TEXTURE_IMAGE_UNITS >= 18 (WebGL2 guarantees 32).
 */
export const PARTICLE_REC_UNIT = 16;
export const PARTICLE_HEAD_UNIT = 17;

/** The std140 `Water` block (water/contract.ts WATER_BLOCK_OFFSET): the field transform, clock, level and sky colours of the `landWater` program. */
export const UBO_BINDING_WATER = 2;
/** The std140 `Grass` block (grass/contract.ts GRASS_BLOCK_FLOATS): the passive grass PoC's terrain window, read by the `grass` program only. */
export const UBO_BINDING_GRASS = 3;
/** The std140 `Highlight` block (gl/Highlight.ts): the hover highlight's part-row ranges, colour and style, read by the `mesh` and `cell` program families only. Bindings 0-4 are in use; WebGL2 guarantees at least 24. */
export const UBO_BINDING_HIGHLIGHT = 4;

/**
 * The water's sky reflection (E12: `samplerCube`, fragment stage of the `landWater2` program only): the sky probe's cube (`Acgl2.createSkyProbe(SKY_PROBE_WATER)`), bound only on a frame that program draws.
 * All 16 units are taken, so it SHARES unit 11 with the Veil's baked cube on purpose (not a TEX_UNIT_ export: the unique-slot guard, tests/verify-acgl2-texture-units.ts, is about accidental
 * collisions). Safe because both are `samplerCube`, no program samples both (`landWater2` has no `u_veilCube`, the sky programs no `u_waSkyCube`: tests/verify-acgl2-water-level2.ts pins it), the
 * Veil draws in the sky pass before the world and every bind of either goes through the state cache, so whichever draws next binds its own cube. A probe's face draw also uses unit 11 and unbinds it.
 */
export const WATER_SKY_CUBE_UNIT = TEX_UNIT_SKY_VEIL;

/**
 * The soft-glow depth snapshot (`sampler2D u_softDepth`, fragment stage of `mesh`, `cell`, `particle` and `marker`): a single-sample copy of the opaque depth, bound only while the alpha list and the
 * markers draw (`draw/SoftDepth.ts`). All 16 units are taken, so it SHARES unit 10 with the sky's cloud-detail noise on purpose (not a TEX_UNIT_ export: the unique-slot guard is about accidental
 * collisions). Safe because no program has both samplers (only the `sky` programs read `u_skyNoise`, and none of them has `u_softDepth`), the sky draws before the alpha list, and every bind of
 * either goes through the state cache, so whichever draws next binds its own texture.
 */
export const SOFT_DEPTH_UNIT = TEX_UNIT_SKY_NOISE;

/**
 * The rain's roof cover map (`highp sampler2D u_rainCover`, VERTEX stage of the `rain` program only, read with texelFetch; `rain/RainCover.ts`). All 16 units are taken, so it SHARES unit 13 with the
 * world markers' texture on purpose (not a TEX_UNIT_ export: the unique-slot guard is about accidental collisions). Safe because no program has both samplers (tests/verify-acgl2-rain-cover.ts pins it),
 * the `shadow` program that draws INTO the map samples neither (no feedback loop), no sampler object is ever bound on the unit, and both bind their own texture through the state cache before they draw:
 * the drops in the after-world sky pass, the markers after the alpha list.
 */
export const RAIN_COVER_UNIT = TEX_UNIT_MARKER;

/**
 * The ground cover's plant pictures (`mediump sampler2DArray u_plants`, fragment stage of the `grassCover` program only; `grass/PlantPictures.ts` draws them). All 16 units are taken, so it SHARES
 * the array unit 2 on purpose (not a TEX_UNIT_ export: the unique-slot guard is about accidental collisions). Safe because both are `sampler2DArray`, no program has both `u_plants` and `u_tex`,
 * every bind goes through the state cache, so whichever draws next binds its own array, and the program that draws INTO the pictures (`grassBake`) samples nothing (no feedback loop).
 */
export const PLANT_PICTURE_UNIT = TEX_UNIT_ARRAY;

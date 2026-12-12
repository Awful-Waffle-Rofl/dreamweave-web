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

export const UBO_BINDING_FRAME = 0;
/** The std140 `Lights` block (gl/Lights.ts): the `cell` program's lights and light sets. */
export const UBO_BINDING_LIGHTS = 1;

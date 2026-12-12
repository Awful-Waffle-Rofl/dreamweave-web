/** Fixed texture units and uniform-buffer binding points every acgl2 program uses. */
export const TEX_UNIT_PARTS = 0;
export const TEX_UNIT_SURFACES = 1;
/** The one `sampler2DArray` unit: a draw-list bucket change rebinds this unit only. */
export const TEX_UNIT_ARRAY = 2;

export const UBO_BINDING_FRAME = 0;
export const UBO_BINDING_BLOCKS = 1;

/** Part flag bits (`World.flags`), in a module of their own so the list fill can read them without importing the World. */
export const PART_BUILDING = 1;
/** Marks a generated scenery part (informational: diagnostics and tests read it; drawing does not). */
export const PART_SCENERY = 2;
/**
 * A part filed in an ENV CELL's list (a cell stab, or the cell's own mesh), not in the 24 m grid: `cull` never reaches it through the grid, the cell draw
 * path does (A2.5). `pickLevel` takes the env-cell distance rule for it (no land-cell step: `CObjCell::GetViewerDistance` is 0 in a cell).
 */
export const PART_CELL = 4;
/** The env cell's own mesh part (one per cell, drawn with the cell program; its punch mesh, if any, is the part's `punchOf`). */
export const PART_CELL_MESH = 8;

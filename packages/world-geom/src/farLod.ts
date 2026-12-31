/**
 * Far-terrain LOD schemes (Enhanced Graphics): how many cells per side each landblock is drawn with, by its
 * Chebyshev block distance d from the viewer's block.
 *
 * - `retail`: LScape::get_block_orient exactly (retailBlockLod): d <= 1 8x8, d = 2 4x4, d = 3..4 2x2, d >= 5 1x1,
 *   with retail's own seam rule (the ring-edge direction and its near-edge clamp). Classic always uses it.
 * - `medium`: the retail bands, except d >= 5 is 2x2.
 * - `high`: d <= 2 8x8, d = 3..4 4x4, d >= 5 4x4.
 * - `ultra` and `full` are trials with no menu value yet (the acgl2 `farDetail` knob): d <= 5 8x8 and 4x4 past it, and 8x8 everywhere.
 *
 * Why: a reduced cell takes its terrain type from its corners, so one water corner paints a whole 192 m cell
 * of a distant hillside as water (and the Medium and High water shader reflects it). More cells per far block
 * means fewer such cells.
 *
 * Retail's seam rule hides the 8x8/4x4 crack by lowering the coarse edge and only handles the retail band
 * layout. The other two schemes create neighbour pairs retail never has (8x8 beside 4x4 at d = 2 and 3, equal
 * 2x2 or 4x4 blocks at d = 4 and 5), so they derive each side's seam from the neighbour's actual cell count
 * (EdgeStitch): the FINER block of a pair moves its edge onto the coarser block's line, and a pair with equal
 * counts moves nothing. Equal heights on both sides of every shared edge: no cracks.
 */
import { BlockDirection, retailBlockLod, type BlockLod, type EdgeStitch } from './LandblockMesh.js';

export type FarLodScheme = 'retail' | 'medium' | 'high' | 'ultra' | 'full';

/** The setting's values, in menu order: the stored number is the index. */
export const FAR_LOD_SCHEMES: readonly FarLodScheme[] = ['retail', 'medium', 'high'];

/** Cells per side by Chebyshev distance: `[maxD, side]` bands in order, the last open-ended. */
export const FAR_LOD_BANDS: Readonly<Record<FarLodScheme, ReadonlyArray<readonly [number, 8 | 4 | 2 | 1]>>> = {
  retail: [[1, 8], [2, 4], [4, 2], [Infinity, 1]],
  medium: [[1, 8], [2, 4], [4, 2], [Infinity, 2]],
  high: [[2, 8], [4, 4], [Infinity, 4]],
  ultra: [[5, 8], [Infinity, 4]],
  full: [[Infinity, 8]],
};

/** Cells per side a block at Chebyshev distance `d` is drawn with under `scheme`. */
export function farLodSideCells(scheme: FarLodScheme, d: number): 8 | 4 | 2 | 1 {
  for (const [maxD, side] of FAR_LOD_BANDS[scheme]) if (d <= maxD) return side;
  return FAR_LOD_BANDS[scheme][FAR_LOD_BANDS[scheme].length - 1][1];
}

/** Whether the ground's texture size goes by distance instead of by a block's cell count: the schemes that keep full cells past the few near blocks, where the small texture is a flat tone. */
export function farLodByDistance(scheme: FarLodScheme): boolean { return scheme === 'ultra' || scheme === 'full'; }

/** A stored setting value (0 retail, 1 medium, 2 high) as a scheme; anything else is retail. */
export function farLodSchemeFromSetting(v: unknown): FarLodScheme {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < FAR_LOD_SCHEMES.length ? FAR_LOD_SCHEMES[v] : 'retail';
}

/** The scheme actually drawn: Classic (and no Enhanced pipeline at all) is always retail, whatever the setting says. */
export function effectiveFarLodScheme(enhanced: boolean, setting: unknown): FarLodScheme {
  return enhanced ? farLodSchemeFromSetting(setting) : 'retail';
}

const chebyshev = (dx: number, dy: number): number => Math.max(Math.abs(dx), Math.abs(dy));

/** The LOD of the block at offset (dx east, dy north) from the viewer's block under `scheme`. */
export function farLodBlock(scheme: FarLodScheme, dx: number, dy: number): BlockLod {
  if (scheme === 'retail') return retailBlockLod(dx, dy);
  const sideCells = farLodSideCells(scheme, chebyshev(dx, dy));
  const ratio = (nx: number, ny: number): number => Math.max(1, sideCells / farLodSideCells(scheme, chebyshev(nx, ny)));
  const stitch: EdgeStitch = { n: ratio(dx, dy + 1), s: ratio(dx, dy - 1), e: ratio(dx + 1, dy), w: ratio(dx - 1, dy) };
  const none = stitch.n === 1 && stitch.s === 1 && stitch.e === 1 && stitch.w === 1;
  return none
    ? { sideCells, dir: BlockDirection.IN_VIEWER_BLOCK }
    : { sideCells, dir: BlockDirection.IN_VIEWER_BLOCK, stitch };
}

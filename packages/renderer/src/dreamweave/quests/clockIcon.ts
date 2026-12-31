/**
 * The cooldown clock: shape data only (24 px box, stroked), so the Quests window's tracker and the Quest List draw the same glyph; each window turns it into an
 * <svg> with its own helper.
 */
export const CLOCK_SHAPES: Array<[string, Array<[string, string]>]> = [
  ['circle', [['cx', '12'], ['cy', '12'], ['r', '9.5']]],
  ['path', [['d', 'M12 6.5V12l3.5 2']]],
];

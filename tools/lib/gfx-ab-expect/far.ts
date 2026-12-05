/**
 * gfx-ab rows owned by far haze (effect `haze`, on from Low): a longer fog end by tier, eased, and a fog colour taken from the sky
 * in the view direction (a 16 px cube probe of the sky).
 *
 * Far shading (`farShading`, PR 2) adds one judged row on far-hill and a dusk info row (FARSHADING_MIN_PCT below).
 *
 * Scenes: `far-hill` is the far-distance spike's vantage 1 (a hilltop looking east over a long valley) at noon; `far-hill-sunset`
 * is the same view near dusk with a non-Sunny day group pinned (DAY_GROUP_SUNSET below says which and why); `far-hill-night` is
 * the same view at night, report only, for the look review.
 *
 * What proves the effect draws: the probe row (`fx:haze-probe` makes the haze fog colour flat magenta, but only where the colour
 * path is live, `dwHazeOn` > 0), whose floor the far terrain alone must clear, plus the row against `fx:none`. gfx-ab captures every
 * variant of a scene in ONE page task, so no wall time passes between captures: the eased fog END never moves inside a capture
 * task (the fog extension is read on the sky's own fog tick), and these rows see the fog COLOUR only. The reach is judged in the
 * owner's look review, from captures taken after the ease settles. Classic is proven unchanged by the base table's `classic@end`
 * row, and a sealed dungeon has no haze.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

export const FAR_HILL_TELELOC = '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0';
const FAR_HILL_LOOK = { az: 80, alt: -2, hfov: 90 };

/**
 * The day group the sunset scene pins. A live survey (2026-12-02, Classic, this view, t 0.70 to 0.85 in each of the region's four
 * groups) found: Sunny stays a blue day sky over the whole range (the spike's captures could not show a sunset); Cloudy and
 * Rainy keep their overcast cream dome and only darken; Clear turns pink and violet over the hills from about t 0.74, strongest
 * near 0.78 before the ground goes dark.
 */
export const DAY_GROUP_SUNSET = 'Clear';

/** Noon on the hill, the stock Sunny pin. */
export const FAR_HILL_NOON: SceneDef = { name: 'far-hill', teleport: FAR_HILL_TELELOC, timeOfDay: 0.5, look: FAR_HILL_LOOK };
/** Near dusk on the hill, with a day group whose sky shows a sunset (the Sunny group does not). */
export const FAR_HILL_SUNSET: SceneDef = { name: 'far-hill-sunset', teleport: FAR_HILL_TELELOC, timeOfDay: 0.78, dayGroup: DAY_GROUP_SUNSET, look: FAR_HILL_LOOK };
/** Night on the hill (report only). */
export const FAR_HILL_NIGHT: SceneDef = { name: 'far-hill-night', teleport: FAR_HILL_TELELOC, timeOfDay: 0.02, look: FAR_HILL_LOOK };

/**
 * Measured 2026-12-02 on the RTX 4080 SUPER, pct over 2/255, far-hill, two live runs:
 * - far-haze-t7-expect1: probe row 11.08 (the far hills and mountains go magenta, the near ground does not); against fx:none
 *   11.00 (max diff 51). Also sunset probe 11.08, against fx:none 8.98; night probe 55.05 (the night fog is short, so most of
 *   the frame is fogged), against fx:none 11.12. Every Classic row 0.00.
 * - far-haze-t7-expect2 (after the luminance cap and the star-free probe): probe row 7.98, against fx:none 7.89.
 * The two runs differ by about 3 points on the same view, so the floors sit at 3: a bit under half the lower run (as
 * skydetail.ts keeps its floors well under the measurement), still far above the 0.00 of a patch that never applies.
 */
/** Probe row: the haze colour reaches the far terrain (11.08 and 7.98 measured). */
export const HAZE_PROBE_MIN_PCT = 3;
/** The haze colour against no effect at all (11.00 and 7.89 measured). */
export const HAZE_VS_NONE_MIN_PCT = 3;

/**
 * farShading (PR 2): the reduced-LOD blocks lit from full-resolution normals. Measured 2026-12-02 (RTX 4080 SUPER, pct over
 * 2/255), far-hill against fx:none: 0.1604 at draw distance 8 (t10-expect-dd8) and 0.1607 at 15 (t10-expect-dd15), max diff 8;
 * dusk 0.455. Small by nature: fx:farShading runs without haze, so the fog end is retail (2400 m at noon) and most reduced
 * blocks sit inside the fog. Every Classic row reads 0.00, so 0.16 is real. The floor sits near a third of it.
 */
export const FARSHADING_MIN_PCT = 0.05;

/**
 * Horizon ring (PR 3, Medium and High). Measured 2026-12-02 on the RTX 4080 SUPER, far-hill, pct over 2/255:
 * - fx:horizon against fx:horizon-probe: 5.05 at draw distance 8 (t13-expect-dd8); 1.95 at 15, twice (the ring starts at the
 *   grid edge, so a longer draw distance leaves less of it in frame). Every Classic row 0.00, the dungeon rows identical.
 * - low against medium: 8.85 at 8; 6.39 and 12.41 at 15 (two runs).
 * The floors sit near a third of the lowest run, as skydetail.ts keeps its floors well under the measurement.
 */
/** fx:horizon against fx:horizon-probe: the ring draws (a ring that never builds leaves these identical). */
export const HORIZON_PROBE_MIN_PCT = 0.6;
/**
 * low against medium: Medium moves the far frame. This does NOT isolate the ring (Medium also adds ao, bloom, lights and
 * waterdetail); the probe row above is the ring's own test.
 */
export const MEDIUM_VS_LOW_MIN_PCT = 2;

export const FAR_TABLE: GfxExpectTable = {
  id: 'far',
  scenes: [FAR_HILL_NOON, FAR_HILL_SUNSET, FAR_HILL_NIGHT],
  rows: [
    {
      scene: 'far-hill', a: 'fx:haze', b: 'fx:haze-probe', expect: 'differs', minPctOver: HAZE_PROBE_MIN_PCT,
      note: 'the haze colour patch reaches the far terrain (a patch that never applied leaves these identical)',
    },
    {
      scene: 'far-hill', a: 'fx:none', b: 'fx:haze', expect: 'differs', minPctOver: HAZE_VS_NONE_MIN_PCT,
      note: 'the sky-matched fog colour moves the far frame',
    },
    {
      scene: 'far-hill', a: 'fx:none', b: 'fx:farShading', expect: 'differs', minPctOver: FARSHADING_MIN_PCT,
      note: 'far terrain lit from full-res normals moves the far hills (a rebuild that never happened leaves these identical)',
    },
    { scene: 'far-hill-sunset', a: 'fx:none', b: 'fx:farShading', expect: 'any', note: 'far shading at dusk: report only' },
    {
      scene: 'far-hill', a: 'fx:horizon', b: 'fx:horizon-probe', expect: 'differs', minPctOver: HORIZON_PROBE_MIN_PCT,
      note: 'the horizon ring draws past the grid edge (a ring that never builds leaves these identical)',
    },
    {
      scene: 'far-hill', a: 'low', b: 'medium', expect: 'differs', minPctOver: MEDIUM_VS_LOW_MIN_PCT,
      note: 'Medium moves the far frame (ring plus ao, bloom, lights, waterdetail: not a ring-only test; the probe row is)',
    },
    { scene: 'far-hill-sunset', a: 'fx:horizon', b: 'fx:horizon-probe', expect: 'any', note: 'the ring at dusk: report only' },
    { scene: 'far-hill-night', a: 'fx:horizon', b: 'fx:horizon-probe', expect: 'any', note: 'the ring at night: report only' },
    // gfx-ab rows compare pixels only; it cannot assert on the debug report (horizon.reason === 'sealed') at a capture.
    { scene: 'dungeon', a: 'fx:horizon', b: 'fx:horizon-probe', expect: 'identical', note: 'nothing leaks into a sealed interior' },
    { scene: 'far-hill-sunset', a: 'fx:haze', b: 'fx:haze-probe', expect: 'any', note: 'the probe at dusk: report only' },
    { scene: 'far-hill-sunset', a: 'fx:none', b: 'fx:haze', expect: 'any', note: 'the haze colour at dusk: report only' },
    { scene: 'far-hill-night', a: 'fx:haze', b: 'fx:haze-probe', expect: 'any', note: 'the probe at night: report only' },
    { scene: 'far-hill-night', a: 'fx:none', b: 'fx:haze', expect: 'any', note: 'the haze colour at night: report only' },
    { scene: 'dungeon', b: 'fx:haze', expect: 'identical', note: 'a sealed interior has no haze' },
    { scene: 'dungeon', a: 'fx:haze', b: 'fx:haze-probe', expect: 'identical', note: 'nor does the probe reach a dungeon frame' },
  ],
};

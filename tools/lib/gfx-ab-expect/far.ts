/**
 * gfx-ab rows owned by far haze and the horizon ring.
 *
 * Scenes: `far-hill` is the far-distance spike's vantage 1 (a hilltop looking east over a long valley) at noon; `far-hill-sunset`
 * is the same view near dusk with a non-Sunny day group pinned (DAY_GROUP_SUNSET below says which and why); `far-hill-night` is
 * the same view at night, report only, for the look review.
 *
 * Haze under acgl2 keeps only the fog reach (the eased fog end), which gfx-ab cannot see: it captures every variant of a scene in
 * ONE page task, so no wall time passes and the eased end never moves inside a capture. The sky-matched fog colour and far shading
 * rows went with those effects (docs/acgl2-dropped-enhanced.md); what is left is the horizon ring's rows and the sealed-dungeon
 * haze row. Classic is proven unchanged by the base table's `classic@end` row.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

const FAR_HILL_TELELOC = '@teleloc 0xAAB10027 [96 144 126] 1 0 0 0';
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
    { scene: 'dungeon', b: 'fx:haze', expect: 'identical', note: 'a sealed interior has no haze' },
  ],
};

/**
 * gfx-ab rows owned by sky detail (effect `skydetail`, on from Low): 1.5x moons with the baked "M2" disc, the rebuilt
 * "S3" sun, and smooth dithered sampling of the retail day dome. `holtburg-noon-sun` looks up at the noon sun: its row
 * against Classic is the sun's proof, since the dome moves nothing over the tolerance at noon.
 *
 * Scenes: `holtburg-night-moons` is Holtburg at t = 0.08, when both moons are up (Moon A shows only for t 0.04..0.21,
 * Moon B for 0..0.23, so the stock midnight t = 0.02 has neither in view), looking at the pair; `holtburg-noon-dome` is
 * Holtburg at noon looking low over the horizon, where the dome's gradients band. `holtburg-night-nomoon` is the same
 * night clock looking away from the moons: its row against Classic shows how much of the moon row the dome alone
 * explains.
 *
 * What proves the effect draws: the moon row and the sun row against Classic, whose floors the moons and the sun alone must clear (acgl2 draws the baked discs and the scaled moons;
 * the dome's sampling and dither are sub-level by design, so the dome has no row of its own). The old probe rows (`fx:skydetail-probe` painted the patched three materials magenta) went
 * with the three patch: acgl2's sky detail has no probe, and the rows against Classic isolate the effect without one. Classic is proven unchanged by the base table's `classic@end`
 * row, and a sealed dungeon has no sky.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';

const HOLTBURG = '@teleloc 0xA9B40019 [84.3 5.0 94] 0.9969 0 0 -0.0785';
// Every scene here looks at the sky, and the judged floors below are measured there, so each hides the sky-cell emitters
// (SceneDef.skyEmitters: they spawn on real time and change the sky between runs).

/** Both moons up, the camera on the pair. */
export const HOLTBURG_NIGHT_MOONS: SceneDef = { name: 'holtburg-night-moons', teleport: HOLTBURG, timeOfDay: 0.08, look: { az: 52, alt: 35, hfov: 70 }, skyEmitters: 'hidden' };
/** The same clock, looking away from the moons. */
export const HOLTBURG_NIGHT_NOMOON: SceneDef = { name: 'holtburg-night-nomoon', teleport: HOLTBURG, timeOfDay: 0.08, look: { az: 232, alt: 35, hfov: 70 }, skyEmitters: 'hidden' };
/** Noon, looking up at the sun (up for t 0.16..0.94; at t 0.5 it stands about 75 degrees high in the east). */
export const HOLTBURG_NOON_SUN: SceneDef = { name: 'holtburg-noon-sun', teleport: HOLTBURG, timeOfDay: 0.5, look: { az: 90, alt: 72, hfov: 60 }, skyEmitters: 'hidden' };
/** Noon, low over the horizon (the dome's gradients). */
export const HOLTBURG_NOON_DOME: SceneDef = { name: 'holtburg-noon-dome', teleport: HOLTBURG, timeOfDay: 0.5, look: { az: 140, alt: 12, hfov: 80 }, skyEmitters: 'hidden' };

/**
 * Measured 2026-12-02 (RTX 4080 SUPER, run skydetail-1, pct over 2/255): night-moons against Classic 12.66; night-nomoon against Classic 0.00 (the dome alone moves nothing at night);
 * noon-dome against Classic 0.00 over 2/255 (max diff 2: the B-spline and dither are sub-level by design).
 */
/**
 * The sun row against Classic: the rebuilt sun alone must move at least this percent of the frame (the dome moves
 * nothing over the tolerance at noon, see above). Measured 2026-12-02 (RTX 4080 SUPER, run skysun-1): 2.94.
 */
export const SKYDETAIL_SUN_MIN_PCT = 1;
/** The moon row against Classic: the 1.5x moons alone must move at least this percent of the frame (about 12.7% measured). */
export const SKYDETAIL_MOONS_MIN_PCT = 4;

export const SKYDETAIL_TABLE: GfxExpectTable = {
  id: 'skydetail',
  scenes: [HOLTBURG_NIGHT_MOONS, HOLTBURG_NIGHT_NOMOON, HOLTBURG_NOON_DOME, HOLTBURG_NOON_SUN],
  rows: [
    {
      scene: 'holtburg-night-moons', b: 'fx:skydetail', expect: 'differs', minPctOver: SKYDETAIL_MOONS_MIN_PCT,
      note: 'the 1.5x baked moons (the no-moon row shows the dome alone moves nothing at night)',
    },
    {
      scene: 'holtburg-noon-sun', b: 'fx:skydetail', expect: 'differs', minPctOver: SKYDETAIL_SUN_MIN_PCT,
      note: 'the rebuilt sun (the dome alone moves nothing over the tolerance at noon)',
    },
    { scene: 'holtburg-noon-sun', b: 'low', expect: 'any', note: 'Low with the rebuilt sun, for the look review' },
    { scene: 'holtburg-night-nomoon', b: 'fx:skydetail', expect: 'any', note: 'the dome alone at night: report only' },
    { scene: 'holtburg-noon-dome', b: 'fx:skydetail', expect: 'any', note: 'the smooth dithered dome: subtle by design, report only' },
    { scene: 'holtburg-night-moons', b: 'low', expect: 'any', note: 'Low with sky detail, for the look review' },
    { scene: 'holtburg-noon-dome', b: 'low', expect: 'any', note: 'Low with sky detail, for the look review' },
    { scene: 'dungeon', b: 'fx:skydetail', expect: 'identical', note: 'a sealed interior has no sky' },
  ],
};

/**
 * gfx-ab rows owned by the sunset (effect `sunset`, on from Low): a warm dusk and dawn glow on the western (and eastern) sky, the
 * sun's colour pulled toward it, the fog tinted toward it, and the Earth-shadow belt opposite the sun. Its strength S is 0 at
 * noon and at midnight, so those frames must not move.
 *
 * Scenes (all on the far-hill vantage, hfov 90, sky emitters hidden): `far-hill-dusk-west` is t 0.88 looking west low over the
 * horizon, where the sun has just set (its elevation is about -12 degrees); `far-hill-dusk-east` looks the other way, at the
 * belt (report only); the Sunny and Cloudy west scenes are report only too (those groups keep a blue or overcast dome); `far-hill-dawn-east`
 * is the morning mirror at SUNSET_DAWN_T; `far-hill-noon-west` and `far-hill-midnight-west` are the S = 0 controls.
 *
 * What proves the effect draws: the probe rows (`fx:sunset-probe` paints flat magenta wherever S > 0, so the dusk row proves the
 * patch reaches the frame and the noon row, identical, proves S = 0 reaches the GPU at noon), plus the rows against `fx:none`.
 * Low without sunset (`fx:low-nosunset`) equals `low` at noon and midnight (the Global Constraint: no cost or change when S = 0).
 * Classic is proven unchanged by the base table's `classic@end` row, and a sealed dungeon has no sky.
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectTable } from './types.ts';
import { FAR_HILL_TELELOC } from './far.ts';

/** Dawn clock, provisional: Task 9 sets it from the live sunset report (sun elevation -14..-8 degrees). */
export const SUNSET_DAWN_T = 0.21;
/** Provisional floors (pct over 2/255); Task 9 replaces them with about a third of the measured value. */
export const SUNSET_PROBE_MIN_PCT = 5;
export const SUNSET_DUSK_MIN_PCT = 3;
export const SUNSET_DAWN_MIN_PCT = 1;

const west = { az: 270, alt: 4, hfov: 90 };
const east = { az: 90, alt: 4, hfov: 90 };

/** Dusk, looking west low over the horizon (Clear group: the sky that turns pink and violet). */
export const SUNSET_DUSK_WEST: SceneDef = { name: 'far-hill-dusk-west', teleport: FAR_HILL_TELELOC, timeOfDay: 0.88, dayGroup: 'Clear', look: west, skyEmitters: 'hidden' };
/** Dusk, looking east at the Earth-shadow belt. */
export const SUNSET_DUSK_EAST: SceneDef = { name: 'far-hill-dusk-east', teleport: FAR_HILL_TELELOC, timeOfDay: 0.88, dayGroup: 'Clear', look: east, skyEmitters: 'hidden' };
/** Dusk west under the Sunny group (report only). */
export const SUNSET_DUSK_WEST_SUNNY: SceneDef = { name: 'far-hill-dusk-west-sunny', teleport: FAR_HILL_TELELOC, timeOfDay: 0.88, dayGroup: 'Sunny', look: west, skyEmitters: 'hidden' };
/** Dusk west under the Cloudy group (report only). */
export const SUNSET_DUSK_WEST_CLOUDY: SceneDef = { name: 'far-hill-dusk-west-cloudy', teleport: FAR_HILL_TELELOC, timeOfDay: 0.88, dayGroup: 'Cloudy', look: west, skyEmitters: 'hidden' };
/** Dawn, looking east. */
export const SUNSET_DAWN_EAST: SceneDef = { name: 'far-hill-dawn-east', teleport: FAR_HILL_TELELOC, timeOfDay: SUNSET_DAWN_T, dayGroup: 'Clear', look: east, skyEmitters: 'hidden' };
/** Noon, S = 0. */
export const SUNSET_NOON_WEST: SceneDef = { name: 'far-hill-noon-west', teleport: FAR_HILL_TELELOC, timeOfDay: 0.5, dayGroup: 'Clear', look: west, skyEmitters: 'hidden' };
/** Midnight, S = 0. */
export const SUNSET_MIDNIGHT_WEST: SceneDef = { name: 'far-hill-midnight-west', teleport: FAR_HILL_TELELOC, timeOfDay: 0.02, dayGroup: 'Clear', look: west, skyEmitters: 'hidden' };

export const SUNSET_TABLE: GfxExpectTable = {
  id: 'sunset',
  scenes: [SUNSET_DUSK_WEST, SUNSET_DUSK_EAST, SUNSET_DUSK_WEST_SUNNY, SUNSET_DUSK_WEST_CLOUDY, SUNSET_DAWN_EAST, SUNSET_NOON_WEST, SUNSET_MIDNIGHT_WEST],
  rows: [
    {
      scene: 'far-hill-dusk-west', a: 'fx:sunset', b: 'fx:sunset-probe', expect: 'differs', minPctOver: SUNSET_PROBE_MIN_PCT,
      note: 'the patched programs reach the dusk frame (a patch that never applied leaves these identical)',
    },
    {
      scene: 'far-hill-dusk-west', a: 'fx:none', b: 'fx:sunset', expect: 'differs', minPctOver: SUNSET_DUSK_MIN_PCT,
      note: 'the dusk glow moves the western sky',
    },
    {
      scene: 'far-hill-dawn-east', a: 'fx:none', b: 'fx:sunset', expect: 'differs', minPctOver: SUNSET_DAWN_MIN_PCT,
      note: 'the dawn glow moves the eastern sky',
    },
    { scene: 'far-hill-noon-west', a: 'fx:none', b: 'fx:sunset', expect: 'identical', note: 'S = 0 at noon: nothing moves' },
    {
      scene: 'far-hill-noon-west', a: 'fx:sunset', b: 'fx:sunset-probe', expect: 'identical',
      note: 'the probe paints only where S > 0, so S = 0 reaches the GPU at noon',
    },
    { scene: 'far-hill-midnight-west', a: 'fx:none', b: 'fx:sunset', expect: 'identical', note: 'S = 0 at midnight: nothing moves' },
    { scene: 'far-hill-noon-west', a: 'low', b: 'fx:low-nosunset', expect: 'identical', note: 'Low with sunset costs nothing at noon (Global Constraint)' },
    { scene: 'far-hill-midnight-west', a: 'low', b: 'fx:low-nosunset', expect: 'identical', note: 'nor at midnight (Global Constraint)' },
    { scene: 'far-hill-dusk-east', a: 'fx:none', b: 'fx:sunset', expect: 'any', note: 'the Earth-shadow belt: report only' },
    { scene: 'far-hill-dusk-west-sunny', a: 'fx:none', b: 'fx:sunset', expect: 'any', note: 'the Sunny group at dusk: report only' },
    { scene: 'far-hill-dusk-west-cloudy', a: 'fx:none', b: 'fx:sunset', expect: 'any', note: 'the Cloudy group at dusk: report only' },
    { scene: 'far-hill-dusk-west', a: 'low', b: 'fx:low-nosunset', expect: 'any', note: 'what the sunset adds to Low at dusk, for the look review' },
    { scene: 'dungeon', b: 'fx:sunset', expect: 'identical', note: 'a sealed interior has no sky' },
    { scene: 'dungeon', a: 'fx:sunset', b: 'fx:sunset-probe', expect: 'identical', note: 'nor does the probe reach a dungeon frame' },
  ],
};

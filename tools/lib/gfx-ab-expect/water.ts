/**
 * gfx-ab rows owned by Enhanced water (effects `water` Low, `waterdetail` Medium, `watermirror` High; plan
 * docs/superpowers/plans/2026-12-02-enhanced-water.md, section 5, rows of `--expect water`).
 *
 * Scenes (this table adds them): `holtburg-river-noon`, `coast-noon`, `coast-dusk`. The stock `holtburg-noon` (no water in
 * view) and `dungeon` (sealed) come from gfx-ab-lib's SCENES and carry the "no water" rows.
 *
 * Teleloc format, as every scene writes it: `@teleloc 0x<landblock:4 hex><cell:4 hex> [x y z] qw qx qy qz`. The cell is the
 * OUTDOOR cell index inside the landblock, `cx * 8 + cy + 1` with cx = floor(x / 24) and cy = floor(y / 24) (x east, y north,
 * both landblock-local metres, 0..192); check against the stock scene: (84.3, 5.0) is cx 3, cy 0, so 3 * 8 + 0 + 1 = 25 = 0x19 in
 * `0xA9B40019`. z is the terrain height at (x, y) (the stock scene stands at the terrain height 94 exactly). The quaternion is the
 * player's heading (clockwise from north `h` as w = cos(h/2), z = -sin(h/2), x = y = 0, up to sign); the camera itself is set by the
 * scene's `look`, so the heading only has to be sensible.
 *
 * Both places were found by an offline dat scan (the 9x9 height grid and terrain types of the landblocks, TerrainCollision's
 * triangle interpolation for z), NOT by looking at an engine frame: the framing is a mock-camera estimate until a gfx-ab run shows it.
 *  - River: landblock 0xADB4 has a 28 m water body (terrain type 0x10) over its whole west and south-west; a bank at 28-37 m runs
 *    diagonally east of it. Standing on the bank at local (140, 66), cell cx 5, cy 2 -> 43 = 0x2B, z = 31.5, looking west-north-west
 *    (az 292), the view crosses the water to the far north-west bank (about 100 m away). No building is in the landblock (its
 *    LandblockInfo lists none); Holtburg's buildings are four landblocks west.
 *  - Coast: landblock 0xE8D2's west edge is the east shore of the 0 m sea (type 0x14 over 0xE7D2..0xE7D4 and the north of 0xE8D2).
 *    Standing on the low shore at local (6, 66), cell cx 0, cy 2 -> 3 = 0x03, z = 1.0, looking north-north-west (az 345, 100 degrees
 *    wide) the frame holds open sea, the 170 m cliff of 0xE7D4 about 400 m out (bearing about 335) and, at its right edge, the 94 m
 *    hills of 0xE8D2 about 50 m out.
 * Dusk is a clock of 0.72 (noon is 0.5; the sun is low). Every water scene pins the High tier's option rows (textureTier:
 * Very High landscape and environment texture detail, anisotropic filtering, draw distance 15 and detail textures on),
 * the owner's own setting, so the captures use the texture path players on High see.
 *
 * Night (the moon glint, owner ruling 2026-12-03): the same two places at a clock of 0.16, before dawn. Measured on the EoL
 * DATs (headless SkyboxRenderer, every day group alike): the moons are up only between 0.02 and 0.23, and at 0.16 Moon A
 * stands at elevation 34 deg, azimuth 328 and Moon B at 51 deg, azimuth 295 (degrees clockwise from north), both over the
 * water to the west, while the sun's own glint is still 0.027 (the dawn ramp starts at 0.17). On flat water a moon's glint
 * lies at the moon's azimuth, as far below the horizon as the moon is above it, and the Medium ripples spread it by about
 * 12 deg; so the night looks aim west-north-west and well down (Moon A's path at 22-46 deg below the horizon). Midnight
 * (0.0) has no moon up at all (Moon B at -19 deg). The framing is the same mock-camera estimate as the noon scenes.
 * The river's first look (az 305, alt -25) aimed mostly at the grass of the near bank: live, its mirror projected 4.21%
 * and the moon-glint row changed 0.004% of the frame. It now looks along the river (az 270, alt -6, the live sweep's
 * water-rich range az 250-290 [flicker6b]): an offline terrain ray-march from the scene's chase-camera estimate puts
 * water on 19.9% of the screen there (9.9% at the old look), with Moon B's azimuth (295) inside the 80 degree view.
 * Moon A's glint path (22-46 deg below the horizon) stays below this frame. The coast night look already shows water on
 * about 34% of the screen by the same ray-march, so it is unchanged.
 *
 * The real sky reflection (Medium and High, plan /mnt/c/Users/<windows-user>/Documents/dw-web-water-real-sky-plan.md): the cube
 * holds the sky the frame draws, so it is visible only under the `medium` and `high` PRESETS (`fx:waterdetail` turns on no
 * Veil, clouds or sky detail). Its rows compare each preset with the capture switched off (`+waterSkyCapture=0`, the
 * gradient), prove the cube reaches the frame (`+waterSkyProbe=1`: magenta faces), and that Low never samples it. Cost:
 *   npx tsx tools/gfx-ab.ts --expect water --cost-variants medium,medium+waterSkyCapture=0,medium+waterSkyWallClock=1,medium+waterSkyFullRate=1
 * (Classic is always measured too). gfx-ab freezes the time of day, which holds the sky's cloud clock, so plain `medium`
 * never starts a refresh cycle and reads the capture as nearly free; `+waterSkyWallClock=1` runs the schedule on the wall
 * clock instead, which is the shipped cost. `+waterSkyFullRate=1` renders all six faces every frame (the worst frame).
 * The amortised shipped cost per frame is, with F the frame rate and f1 the CPU time of one face (fullRate's time / 6):
 *   cost_per_frame = 6 * f1 / (WATER_SKY_CYCLE_S * F)    (one six-face cycle per 0.5 s)
 * and no single frame pays more than f1, except the rare full refresh (6 * f1).
 */
import type { SceneDef } from '../gfx-ab-lib.ts';
import type { GfxExpectRow, GfxExpectTable } from './types.ts';

/** The Holtburg-area river at noon: the bank looking across the 28 m water to the far bank. */
export const HOLTBURG_RIVER_NOON: SceneDef = {
  name: 'holtburg-river-noon', teleport: '@teleloc 0xADB4002B [140 66 31.5] 0.8290 0 0 0.5592', timeOfDay: 0.5,
  look: { az: 292, alt: -4, hfov: 80 }, textureTier: 'high',
};
/** The 0 m sea coast at noon, looking across the water toward the cliff. */
export const COAST_NOON: SceneDef = {
  name: 'coast-noon', teleport: '@teleloc 0xE8D20003 [6 66 1] 0.9914 0 0 0.1305', timeOfDay: 0.5,
  look: { az: 345, alt: 0, hfov: 100 }, textureTier: 'high',
};
/** The same coast at dusk (the low sun: the glint and sky tint). */
export const COAST_DUSK: SceneDef = {
  name: 'coast-dusk', teleport: '@teleloc 0xE8D20003 [6 66 1] 0.9914 0 0 0.1305', timeOfDay: 0.72,
  look: { az: 345, alt: 0, hfov: 100 }, textureTier: 'high',
};

/** The river before dawn, both moons up over the water (the moon glint). */
export const HOLTBURG_RIVER_NIGHT: SceneDef = {
  name: 'holtburg-river-night', teleport: '@teleloc 0xADB4002B [140 66 31.5] 0.8290 0 0 0.5592', timeOfDay: 0.16,
  look: { az: 270, alt: -6, hfov: 80 }, textureTier: 'high',
};
/** The coast before dawn, looking out to sea under the moons. */
export const COAST_NIGHT: SceneDef = {
  name: 'coast-night', teleport: '@teleloc 0xE8D20003 [6 66 1] 0.9914 0 0 0.1305', timeOfDay: 0.16,
  look: { az: 320, alt: -20, hfov: 100 }, textureTier: 'high',
};

/** The judged floors (percent of pixels over the tolerance), from the plan's table. */
export const WATER_VS_CLASSIC_MIN_PCT = 1;
export const WATER_PROBE_RIVER_MIN_PCT = 3;
export const WATER_PROBE_COAST_MIN_PCT = 10;

const RIVER = 'holtburg-river-noon';
const COAST = 'coast-noon';
const DUSK = 'coast-dusk';
const RIVER_NIGHT = 'holtburg-river-night';
const COAST_NIGHT_NAME = 'coast-night';
const HOLT = 'holtburg-noon';
const DUNGEON = 'dungeon';

export const WATER_ROWS: readonly GfxExpectRow[] = [
  // classic vs fx:water
  { scene: RIVER, b: 'fx:water', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'Low water (flow, sky tint) changes the river' },
  { scene: COAST, b: 'fx:water', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'Low water changes the sea' },
  { scene: DUSK, b: 'fx:water', expect: 'any', note: 'Low water at dusk: report only' },
  { scene: HOLT, b: 'fx:water', expect: 'any', note: 'the stock noon frame: no water, report only' },
  { scene: DUNGEON, b: 'fx:water', expect: 'identical', note: 'a sealed interior has no water' },
  // fx:water vs fx:water-probe
  { scene: RIVER, a: 'fx:water', b: 'fx:water-probe', expect: 'differs', minPctOver: WATER_PROBE_RIVER_MIN_PCT, note: 'the patched water program reaches the frame (a patch that never applied leaves these identical)' },
  { scene: COAST, a: 'fx:water', b: 'fx:water-probe', expect: 'differs', minPctOver: WATER_PROBE_COAST_MIN_PCT, note: 'the patched water program reaches the sea frame' },
  { scene: DUSK, a: 'fx:water', b: 'fx:water-probe', expect: 'any', note: 'the probe at dusk: report only' },
  { scene: HOLT, a: 'fx:water', b: 'fx:water-probe', expect: 'any', note: 'the probe in the stock noon frame: report only' },
  { scene: DUNGEON, a: 'fx:water', b: 'fx:water-probe', expect: 'identical', note: 'nor does the probe reach a dungeon frame' },
  // fx:water vs fx:waterdetail
  { scene: RIVER, a: 'fx:water', b: 'fx:waterdetail', expect: 'differs', note: 'Medium detail (ripples, glint, foam, depth tint) changes the river' },
  { scene: COAST, a: 'fx:water', b: 'fx:waterdetail', expect: 'differs', note: 'Medium detail changes the sea' },
  { scene: DUSK, a: 'fx:water', b: 'fx:waterdetail', expect: 'any', note: 'Medium detail at dusk: report only' },
  { scene: HOLT, a: 'fx:water', b: 'fx:waterdetail', expect: 'any', note: 'the stock noon frame: report only' },
  { scene: DUNGEON, a: 'fx:water', b: 'fx:waterdetail', expect: 'identical', note: 'a sealed interior has no water' },
  // fx:waterdetail vs fx:watermirror
  { scene: RIVER, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'differs', note: 'the High mirror shows the banks in the river' },
  { scene: COAST, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'differs', note: 'the High mirror shows the cliff and shore in the sea' },
  { scene: DUSK, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'any', note: 'the High mirror at dusk: report only' },
  { scene: HOLT, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'identical', note: 'no water in view: the mirror is skipped, so High equals Medium here' },
  { scene: DUNGEON, a: 'fx:waterdetail', b: 'fx:watermirror', expect: 'identical', note: 'a sealed interior renders no mirror' },
  // medium vs fx:high-shed
  { scene: RIVER, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a shed High (High programs compiled, Medium active) draws no mirror, so it equals Medium; if it differs, check info().water.mirror.rendered === false before failing the plan' },
  { scene: COAST, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a shed High equals Medium at the coast' },
  { scene: DUSK, a: 'medium', b: 'fx:high-shed', expect: 'any', note: 'a shed High at dusk: report only' },
  { scene: HOLT, a: 'medium', b: 'fx:high-shed', expect: 'any', note: 'a shed High in the stock noon frame: report only' },
  { scene: DUNGEON, a: 'medium', b: 'fx:high-shed', expect: 'identical', note: 'a sealed interior: a shed High equals Medium' },
  // night: the moon glint (report only until the first night captures set the floors)
  { scene: RIVER_NIGHT, b: 'fx:waterdetail', expect: 'any', note: 'Medium water at night against Classic: report only' },
  { scene: COAST_NIGHT_NAME, b: 'fx:waterdetail', expect: 'any', note: 'Medium sea at night against Classic: report only' },
  { scene: RIVER_NIGHT, a: 'fx:waterdetail+waterMoonGlint=0', b: 'fx:waterdetail', expect: 'any', note: 'the moon glint on Medium (control: the same capture with the glint off); expect a path of changed pixels toward Moon A' },
  { scene: COAST_NIGHT_NAME, a: 'fx:waterdetail+waterMoonGlint=0', b: 'fx:waterdetail', expect: 'any', note: 'the moon glint on the Medium sea, against the same capture with it off' },
  { scene: RIVER_NIGHT, a: 'fx:watermirror+waterMoonGlint=0', b: 'fx:watermirror', expect: 'any', note: 'the moon glint on High: hidden only where the mirror image covers the water' },
  { scene: COAST_NIGHT_NAME, a: 'fx:watermirror+waterMoonGlint=0', b: 'fx:watermirror', expect: 'any', note: 'the moon glint on the High sea' },
  { scene: RIVER_NIGHT, a: 'fx:water', b: 'fx:water+waterMoonGlint=0', expect: 'identical', note: 'Low has no moon glint: the switch changes nothing' },
  // the real sky reflection: each preset against the gradient (report only until the owner's noon and night renders)
  { scene: RIVER, a: 'medium+waterSkyCapture=0', b: 'medium', expect: 'any', note: 'Medium reflects the real sky (clouds, sun) instead of the fog gradient' },
  { scene: COAST, a: 'medium+waterSkyCapture=0', b: 'medium', expect: 'any', note: 'the Medium sea reflects the real sky' },
  { scene: RIVER_NIGHT, a: 'medium+waterSkyCapture=0', b: 'medium', expect: 'any', note: 'Medium at night: the Veil glow, stars and moons in the river' },
  { scene: COAST_NIGHT_NAME, a: 'medium+waterSkyCapture=0', b: 'medium', expect: 'any', note: 'the Medium sea at night reflects the Veil and the moons (the moon reflection must sit inside the glint path toward Moon A)' },
  { scene: RIVER, a: 'high+waterSkyCapture=0', b: 'high', expect: 'any', note: 'High: the real sky where the mirror image does not cover the water' },
  { scene: COAST, a: 'high+waterSkyCapture=0', b: 'high', expect: 'any', note: 'the High sea: the real sky beyond the mirrored cliff' },
  { scene: RIVER_NIGHT, a: 'high+waterSkyCapture=0', b: 'high', expect: 'any', note: 'High at night against the gradient' },
  { scene: COAST_NIGHT_NAME, a: 'high+waterSkyCapture=0', b: 'high', expect: 'any', note: 'the High sea at night against the gradient' },
  // the cube reaches the frame: its faces cleared magenta show through the Fresnel term
  { scene: RIVER, a: 'medium', b: 'medium+waterSkyProbe=1', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'the sky cube reaches the Medium river (a capture that never binds leaves these identical)' },
  { scene: COAST, a: 'medium', b: 'medium+waterSkyProbe=1', expect: 'differs', minPctOver: WATER_VS_CLASSIC_MIN_PCT, note: 'the sky cube reaches the Medium sea' },
  { scene: COAST, a: 'high', b: 'high+waterSkyProbe=1', expect: 'differs', note: 'the sky cube reaches the High sea, where the mirror leaves it uncovered' },
  // Low never samples the cube (its program does not even declare it)
  { scene: RIVER, a: 'fx:water', b: 'fx:water+waterSkyProbe=1', expect: 'identical', note: 'Low keeps the gradient: the sky probe changes nothing' },
  { scene: COAST, a: 'fx:water', b: 'fx:water+waterSkyProbe=1', expect: 'identical', note: 'Low keeps the gradient at the coast' },
  { scene: COAST_NIGHT_NAME, a: 'fx:water', b: 'fx:water+waterSkyProbe=1', expect: 'identical', note: 'Low keeps the gradient at night' },
  // gates
  { scene: DUNGEON, a: 'medium', b: 'medium+waterSkyCapture=0', expect: 'identical', note: 'a sealed interior captures no sky' },
  { scene: COAST, a: 'fx:high-shed', b: 'fx:high-shed+waterSkyCapture=0', expect: 'differs', note: 'a shed High (Medium active) still reflects the real sky: the capture follows the ACTIVE level' },
];

export const WATER_TABLE: GfxExpectTable = {
  id: 'water',
  rows: WATER_ROWS,
  scenes: [HOLTBURG_RIVER_NOON, COAST_NOON, COAST_DUSK, HOLTBURG_RIVER_NIGHT, COAST_NIGHT],
};

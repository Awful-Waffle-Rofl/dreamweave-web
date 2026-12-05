/**
 * The world map bake against the real DATs, on the WHOLE map. Local only: set
 * ACJS_DAT_DIR to the folder holding client_cell_1.dat and client_portal.dat.
 * With ACJS_DAT_DIR unset and no dat/ in the checkout the suite warns SKIPPED; with
 * it set but the DATs missing the suite FAILS (a typo must not read as green).
 *
 * Goldens: taken ONCE from the PROTOTYPE's code path, not from the module under test:
 *   /home/danie/repos/dw-map-mockup/scripts/golden-full.mts
 *   sha256 a8ecf08e144495d4b9fd3c77f49d99d3a8395ecf6c39131c92202271c226ebf2
 * That script is dw-map-mockup scripts/build-hd.mts (STEPS=3) with its output
 * replaced by the sha256 of the full 4080x4080 RGBA buffer after the building
 * pass, and of one crop. Changing any bake constant must change these hashes; a new
 * golden must come from a deliberate re-render, with GOLDEN_BAKE_VERSION bumped.
 *
 *
 * Bake version 2 (2026-12-05, edge strip fix): the full-map golden below is no longer the prototype's. It was taken
 * from the module after clampBoundaryTypes; the module at version 1 reproduced the prototype's hash
 * (80672bcb...), and the two bakes differ in exactly 7235 pixels, all in picture column 0 and rows 4078-4079
 * (the west and south edge strips). The crop golden is interior and is still the prototype's.
 *
 * Mutation log (each run against the DAT test, then reverted):
 *   TONE_K 0.82 -> 0.83, SEA_TYPES [18,19,20] -> [18,19], -> [19,20], ROAD_ALPHA 0.85
 *   -> 0.80: each fails the full-map hash.
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DAT_PINS } from '../packages/renderer/src/dreamweave/files/pins.ts';
import { FULL_SIZE } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { WORLD_MAP_BAKE_VERSION, bakeWorldMap } from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { openWorldMapSource } from '../tools/lib/world-map-source.ts';

const GOLDEN_BAKE_VERSION = 2;
const GOLDEN_FULL_SHA256 = '80bd609e2213ea876c9081ad0b39c37d1871ba4df4fdfa4082049d06832ddf30';
/** 32 x 32 px at (960, 2216): crosses the seam between landblocks x=60 and x=61 (row 115), sea on both sides. */
const CROP = { x: 960, y: 2216, w: 32, h: 32 };
const GOLDEN_CROP_SHA256 = 'e19b834bf9cafbfbea464fcef9172b72a0e454d6f46f9fd0a1a3f0577fbdb5f1';

const have = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
const requested = !!process.env.ACJS_DAT_DIR;
const SKIPPED = 'SKIPPED: ACJS_DAT_DIR unset and no dat/ here; the whole-map bake golden was NOT checked';
describe.runIf(!have && !requested)('world map bake: DATs absent', () => {
  // a skipped file prints nothing, so this is a real (passing) test whose only job is to warn
  it(SKIPPED, () => { console.warn(`verify-dreamweave-worldmap-bake-dat: ${SKIPPED}`); });
});

describe.runIf(!have && requested)('world map bake: DATs required', () => {
  it('ACJS_DAT_DIR is set, so client_cell_1.dat and client_portal.dat must exist', () => {
    throw new Error(`ACJS_DAT_DIR=${process.env.ACJS_DAT_DIR} but ${DAT_PATHS.cell} or ${DAT_PATHS.portal} is missing`);
  });
});

describe.skipIf(!have)('world map bake against the prototype, whole map', () => {
  let img: Uint8ClampedArray;
  beforeAll(() => {
    // cheap identity check first: a different DAT build is "wrong DATs", not a hash regression
    for (const role of ['cell', 'portal'] as const) {
      const size = statSync(DAT_PATHS[role]).size;
      if (size !== DAT_PINS[role]!.size) throw new Error(`wrong DATs: ${DAT_PATHS[role]} is ${size} bytes, DAT_PINS.${role} is ${DAT_PINS[role]!.size}`);
    }
    img = bakeWorldMap(openWorldMapSource(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal)));
  }, 180_000);

  it('the golden was taken at the current bake version', () => {
    expect(GOLDEN_BAKE_VERSION).toBe(WORLD_MAP_BAKE_VERSION);
  });

  it('the full 4080 x 4080 map matches the golden byte for byte (the prototype except its edge strips)', () => {
    expect(img.length).toBe(FULL_SIZE * FULL_SIZE * 4);
    expect(createHash('sha256').update(img).digest('hex')).toBe(GOLDEN_FULL_SHA256);
  });

  it('a crop across a landblock seam, with sea, matches the prototype (and really holds sea)', () => {
    const h = createHash('sha256');
    let sea = 0;
    for (let y = CROP.y; y < CROP.y + CROP.h; y++) {
      const row = img.subarray((y * FULL_SIZE + CROP.x) * 4, (y * FULL_SIZE + CROP.x + CROP.w) * 4);
      h.update(row);
      for (let i = 0; i < row.length; i += 4) if (row[i] === 46 && row[i + 1] === 78 && row[i + 2] === 92) sea++;
    }
    expect(sea).toBeGreaterThan(0);
    expect(h.digest('hex')).toBe(GOLDEN_CROP_SHA256);
  });
});

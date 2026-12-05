/**
 * The world map bake against the real DATs (local only: skipped without them; set
 * ACJS_DAT_DIR to the folder holding client_cell_1.dat and client_portal.dat).
 *
 * Golden: the sha256 of the RGBA bytes of the 3x3 landblocks around Holtburg
 * (0xA9B4: landblocks 168..170 x 179..181) plus a 4 px margin (56 x 56 px, rows
 * top to bottom), taken ONCE from the PROTOTYPE's code path
 * (dw-map-mockup scripts/build-hd.mts, STEPS=3, loops cut to those nine landblocks), not
 * from the module under test. Changing any bake constant must change this hash,
 * and the new golden must come from a deliberate re-render.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { FULL_SIZE } from '../packages/renderer/src/dreamweave/map/worldMapFormat.ts';
import { bakeWorldMap } from '../packages/renderer/src/dreamweave/map/bake/worldMapBake.ts';
import { openWorldMapSource } from '../tools/lib/world-map-source.ts';

const GOLDEN_SHA256 = '7a4282dc257693ac6fba5424537e5b0b45fe1df8372f5af9aa6638afe05278ed';
const GOLDEN_BYTES = 56 * 56 * 4;

describe.skipIf(!existsSync(DAT_PATHS.cell) || !existsSync(DAT_PATHS.portal))('world map bake: Holtburg crop vs the prototype', () => {
  let img: Uint8ClampedArray;
  beforeAll(() => {
    const src = openWorldMapSource(openDat(DAT_PATHS.cell), openDat(DAT_PATHS.portal), { range: { lbx0: 168, lbx1: 170, lby0: 179, lby1: 181 } });
    img = bakeWorldMap(src);
  }, 120_000);

  it('the 3x3 crop around Holtburg matches the prototype byte for byte', () => {
    const x0 = 168 * 16 - 4, x1 = 171 * 16 + 4;
    const yTop = FULL_SIZE - 182 * 16 - 4, yBot = FULL_SIZE - 179 * 16 + 4;
    const h = createHash('sha256');
    let n = 0;
    for (let y = yTop; y < yBot; y++) {
      const row = img.subarray((y * FULL_SIZE + x0) * 4, (y * FULL_SIZE + x1) * 4);
      h.update(row);
      n += row.length;
    }
    expect(n).toBe(GOLDEN_BYTES);
    expect(h.digest('hex')).toBe(GOLDEN_SHA256);
  });
});

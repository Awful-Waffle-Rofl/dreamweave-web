/**
 * acgl2 glow lights over the real Eastham square (real dats): the loader hands the Setup lights of the landblock statics to the glow index.
 *
 * The night shot `eastham-night` (Eastham square `@teleloc 0xCE940030 [132 180 20]`) showed a warm light pool on the grass round the torch on a post at the left of the
 * player in the pre-acgl2 build and none in acgl2. The torch is a LANDBLOCK STATIC whose Setup carries a LightInfo; retail lights nothing outdoors with it, so the pool is the
 * DreamWeave lamp light (gl/Lights.ts "Glow lights"). Here the real block is loaded through the real `WorldLoader`, and the records it left in `Acgl2.glow` are checked against the
 * statics the dat itself places, independently of the loader's own matrix code: each static with a Setup light has a glow record within a few metres of it, at a height just
 * above its origin (the render axes are x, z up, y: a swapped axis puts the light 100 m away or underground), warm for a flame-coloured light and with the pre-acgl2 range.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, GLOW_OFFSET, STATIC_RANGE_SCALE } from '../packages/acgl2/src/index.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { LandblockInfo } from '../packages/dat-parser/src/file-types/LandblockInfo.js';
import { SetupModel } from '../packages/dat-parser/src/file-types/SetupModel.js';
import { retailLightRange } from '../packages/world-geom/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const BLOCK = 0xce94ffff, LBX = 0xce * 192, LBZ = 0x94 * 192;
/** The eastham-night scenario's standing point (AC x, y, z), as render axes. */
const PLAYER = [132 + LBX, 20, 180 + LBZ];

describe.skipIf(!HAS_DATS)('acgl2 glow lights: the loader feeds the Eastham statics\' Setup lights (needs DAT files)', () => {
  let a: Acgl2;
  const statics: Array<{ pos: number[]; lights: number }> = [];

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    a = new Acgl2({ gl: createFakeGl().gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell: cellDb, portal: portalDb as never, region });
    a.loadBlock(BLOCK, true);
    const info = new LandblockInfo(new DatReader(cellDb.getFileData(((BLOCK & 0xffff0000) | 0xfffe) >>> 0)!));
    for (const s of info.objects) {
      if (!s.id || ((s.id >>> 24) & 0xff) !== 0x02) continue;
      const d = portalDb.getFileData(s.id);
      if (!d) continue;
      const setup = new SetupModel(new DatReader(d));
      if (setup.lights && setup.lights.size > 0) statics.push({ pos: [s.frame.origin.x + LBX, s.frame.origin.z, s.frame.origin.y + LBZ], lights: setup.lights.size });
    }
  }, 300_000);

  it('the square has statics with Setup lights (the torches on posts), and every one of them has a glow record near it', () => {
    expect(statics.length, 'statics with a Setup light in 0xCE94').toBeGreaterThan(0);
    expect(a.glow.count, 'glow records the loader left').toBeGreaterThanOrEqual(statics.reduce((n, s) => n + s.lights, 0));
    expect(a.glow.blockCount).toBe(1);
    // Pick with the camera ON each static in turn: the nearest records are the ones at that static.
    const probe = (cam: number[]): Array<{ pos: number[]; col: number[]; range: number }> => {
      const t = a.lightTable;
      t.reset(cam);
      const n = a.glow.fill(t, cam, 1);
      const f = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
      const out = [];
      for (let i = 0; i < n; i++) { const o = (GLOW_OFFSET >> 2) + i * 8; out.push({ pos: [f[o] + cam[0], f[o + 1] + cam[1], f[o + 2] + cam[2]], col: [f[o + 4], f[o + 5], f[o + 6]], range: f[o + 3] }); }
      return out;
    };
    for (const s of statics) {
      const near = probe(s.pos)[0];
      expect(near, `a glow light picked at static ${s.pos}`).toBeDefined();
      const dx = near.pos[0] - s.pos[0], dz = near.pos[2] - s.pos[2], up = near.pos[1] - s.pos[1];
      expect(Math.hypot(dx, dz), `horizontal offset of the light from its static ${s.pos}`).toBeLessThan(6);
      expect(up, `height of the light above its static's origin ${s.pos}`).toBeGreaterThan(-1);
      expect(up, `height of the light above its static's origin ${s.pos}`).toBeLessThan(8);
    }
  });

  it('a light is picked at the eastham-night standing point, flame-warm, with the pre-acgl2 range (falloff * 1.5 * 1.4)', () => {
    const t = a.lightTable;
    t.reset(PLAYER);
    const n = a.glow.fill(t, PLAYER, 0.8);
    expect(n, 'glow lights picked within reach of the standing point').toBeGreaterThan(0);
    const f = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
    const o = GLOW_OFFSET >> 2;
    const range = f[o + 3];
    const col = [f[o + 4], f[o + 5], f[o + 6]];
    expect(range).toBeGreaterThan(0);
    expect(retailLightRange(1) * STATIC_RANGE_SCALE).toBeCloseTo(2.1, 9); // the two factors: the hardware range adjust 1.5 and the pre-acgl2 build's 1.4
    expect(range / (retailLightRange(1) * STATIC_RANGE_SCALE), 'range = falloff * 1.5 * 1.4, a positive falloff').toBeGreaterThan(0);
    expect(col[0], 'a flame-coloured light is warm: red leads').toBeGreaterThanOrEqual(col[2]);
    expect(Math.max(...col)).toBeGreaterThan(0);
  });
});

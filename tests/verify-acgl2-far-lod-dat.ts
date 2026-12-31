/**
 * The Distant Terrain Detail row reaches the terrain acgl2 DRAWS (Holtburg dats): under the Medium and High far-LOD schemes a block carries a seam plan
 * (`BlockLod.stitch`) that depends on its offset from the viewer, and a block that moves from one offset to another with the same side count must switch
 * to the mesh with the new seam plan. The mesh cache key used to ignore the plan (side count and retail direction only), so such a block kept a mesh
 * stitched for the wrong sides, which cracks the terrain. The test drives the real World through the real Acgl2: load a grid, move the viewer, and read
 * the LOD key of the mesh every block draws against the key of the LOD its new offset asks for.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Acgl2, type Acgl2Dats, type FrameInput } from '../packages/acgl2/src/index.js';
import { blockLodKey, farLodBlock, type FarLodScheme } from '../packages/world-geom/src/index.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const HOLTBURG = { bx: 0xa9, by: 0xb4 };
const R = 3;
const blockId = (bx: number, by: number): number => ((bx << 24) | (by << 16) | 0xffff) >>> 0;

function topDown(x: number, z: number, height: number, scheme: FarLodScheme, frameNo: number): FrameInput {
  const view = new Float64Array([1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, -x, -z, -height, 1]);
  const f = 1 / Math.tan((120 * Math.PI) / 360), near = 1, far = 20000;
  const proj = new Float32Array([f, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
  return {
    view, proj, cameraPos: new Float64Array([x, height, z]),
    env: { sunDir: new Float32Array([0.3, 0.8, 0.4]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
    degMul: 0, outputSrgb: true, frameNo, farLodScheme: scheme,
  };
}

vi.setConfig({ testTimeout: 300_000 });

describe.skipIf(!HAS_DATS)('acgl2 far-LOD terrain follows the viewer (Holtburg dats)', () => {
  let dats: Acgl2Dats;
  beforeAll(() => {
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const region = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    dats = { cell: cellDb, portal: portalDb, region } as unknown as Acgl2Dats;
  }, 300_000);

  /** Draw frames at the viewer block until every block's drawn mesh has the key of the LOD its offset asks for (the plan builds a few meshes a frame). */
  function settle(a: Acgl2, scheme: FarLodScheme, vx: number, vy: number, frame: { n: number }): { wrong: string[]; frames: number } {
    const w = a.world!;
    const target = { framebuffer: null, width: 32, height: 32 };
    let wrong: string[] = [];
    let frames = 0;
    for (; frames < 160; frames++) {
      a.beginFrame(topDown(vx * 192 + 96, vy * 192 + 96, 600, scheme, ++frame.n));
      a.drawOpaque(target); a.drawAlpha(target);
      wrong = [];
      for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) {
        const bx = vx + dx, by = vy + dy;
        const slot = w.slotOf(blockId(bx, by));
        if (slot < 0) continue;
        const want = blockLodKey(farLodBlock(scheme, dx, dy));
        const got = w.terrainLodKey(slot);
        if (got !== want) wrong.push(`block ${bx.toString(16)},${by.toString(16)} offset ${dx},${dy}: key ${got} want ${want}`);
      }
      if (wrong.length === 0) break;
    }
    return { wrong, frames };
  }

  for (const scheme of ['medium', 'high'] as const) { // High has one plan for every block (8 cells, no seam); Medium is the case a missed re-plan shows in
    it(`${scheme}: every block draws the mesh of its own seam plan, at the start and after the viewer moves east, east again and north`, () => {
      const fake = createFakeGl();
      const a = new Acgl2({ gl: fake.gl });
      expect(a.finishPrograms()).toBeNull();
      a.attachDats(dats);
      // Load the grid around the LAST viewer block so every position keeps the whole (2R+1)^2 window of loaded blocks it is judged on.
      const path: Array<[number, number]> = [[HOLTBURG.bx, HOLTBURG.by], [HOLTBURG.bx + 1, HOLTBURG.by], [HOLTBURG.bx + 2, HOLTBURG.by], [HOLTBURG.bx + 2, HOLTBURG.by + 1]];
      const loaded = new Set<number>();
      for (const [vx, vy] of path) for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) loaded.add(blockId(vx + dx, vy + dy));
      for (const id of loaded) a.loadBlock(id, false);
      const frame = { n: 0 };
      for (const [vx, vy] of path) {
        const { wrong } = settle(a, scheme, vx, vy, frame);
        expect(wrong, `viewer block ${vx.toString(16)},${vy.toString(16)}`).toEqual([]);
      }
    });
  }

  it('switching the scheme at a fixed viewer rebuilds exactly the blocks whose seam plan differs, retail -> medium -> high -> retail', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(dats);
    for (let dx = -R; dx <= R; dx++) for (let dy = -R; dy <= R; dy++) a.loadBlock(blockId(HOLTBURG.bx + dx, HOLTBURG.by + dy), false);
    const frame = { n: 0 };
    for (const scheme of ['retail', 'medium', 'high', 'retail'] as const) {
      const { wrong } = settle(a, scheme, HOLTBURG.bx, HOLTBURG.by, frame);
      expect(wrong, scheme).toEqual([]);
    }
  });
});

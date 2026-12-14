/**
 * Golden pin for the terrain-blend and road overlay layer plan on real landblocks.
 *
 * The quad counts below were captured from the ORIGINAL three.js TerrainRenderer's pooled overlay buckets, before its per-cell layer planning moved into
 * `planCellLayers` (@ac/world-geom), at origin world-geom-extract 87211c20, on the end-of-retail portal.dat / cell.dat. 12 blocks x LOD side
 * 8 / 4 / 2 / 1 (retailBlockLod offsets), covering full-road cells, two-code roads, roads over blends, three-overlay
 * blends and water edges. C3-tr deleted that renderer: the bucket hashes and bucket counts went with it (they hashed its vertex and uv
 * buffers), and what is pinned now is the plan acgl2 consumes: one used layer slot per original quad, at every block and LOD.
 *
 * Needs the client dats (DAT_PATHS; ACJS_DAT_DIR in a worktree without them). Without them the real-block test skips
 * (the run still prints passed), and the table-only test below still runs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS } from './_harness/dat.js';
import { GOLDEN_BLOCKS, GOLDEN_LODS, openGoldenWorld, lodAt, type GoldenWorld } from './_harness/terrainOverlayGolden.js';
import { planCellLayers, packCellLayers, unpackCellLayers, MAX_BLEND_LAYERS, MAX_ROAD_LAYERS } from '@ac/world-geom/terrainLayers.js';
import { cellBaseTerrainType } from '@ac/world-geom/TexMergeCodes.js';

type Side = 8 | 4 | 2 | 1;
const G = (quads: number) => ({ quads });

/** blockId -> LOD side -> quad count (from the original renderer's pooled buckets). */
const GOLDEN: Record<number, Record<Side, { quads: number }>> = {
  0xa9b4ffff: { 8: G(84), 4: G(27), 2: G(9), 1: G(2) },
  0xc88cffff: { 8: G(71), 4: G(19), 2: G(11), 1: G(3) },
  0x5ce7ffff: { 8: G(45), 4: G(17), 2: G(6), 1: G(1) },
  0x1eb1ffff: { 8: G(82), 4: G(28), 2: G(9), 1: G(3) },
  0xecf8ffff: { 8: G(114), 4: G(27), 2: G(6), 1: G(1) },
  0x472cffff: { 8: G(97), 4: G(24), 2: G(8), 1: G(2) },
  0x1fb1ffff: { 8: G(53), 4: G(20), 2: G(7), 1: G(3) },
  0xcdc1ffff: { 8: G(86), 4: G(24), 2: G(8), 1: G(2) },
  0xf518ffff: { 8: G(51), 4: G(23), 2: G(7), 1: G(2) },
  0xb96fffff: { 8: G(102), 4: G(26), 2: G(8), 1: G(1) },
  0xc1c9ffff: { 8: G(100), 4: G(29), 2: G(6), 1: G(2) },
  0x33d9ffff: { 8: G(55), 4: G(19), 2: G(3), 1: G(2) },
};

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe('terrain overlay golden table', () => {
  it('covers the 12 blocks at all four LODs, with a non-trivial quad count each', () => {
    expect(GOLDEN_BLOCKS.length).toBe(12);
    expect(GOLDEN_LODS.map((l) => l.side)).toEqual([8, 4, 2, 1]);
    for (const b of GOLDEN_BLOCKS) {
      for (const l of GOLDEN_LODS) {
        const g = GOLDEN[b.id]?.[l.side];
        expect(g, `missing golden for 0x${b.id.toString(16)} side ${l.side}`).toBeDefined();
        expect(g.quads).toBeGreaterThan(0);
      }
    }
  });
});

describe.skipIf(!HAS_DATS)('terrain overlay layer plan on real landblocks (golden quad counts from the original renderer)', () => {
  // Opening the dats and building 4 renderers per block is I/O-bound (the first block took 17 s on a loaded machine), so the
  // dats open once in beforeAll (60 s hook budget) and each block gets its own generous test timeout.
  let world: GoldenWorld | null = null;
  const getWorld = (): GoldenWorld => (world ??= openGoldenWorld());
  beforeAll(() => { getWorld(); });
  const BLOCK_TIMEOUT_MS = 120_000;

  it('planCellLayers on the same blocks: one used slot per pooled quad, base types agree, packing round-trips', () => {
    const w = getWorld();
    for (const b of GOLDEN_BLOCKS) {
      for (const l of GOLDEN_LODS) {
        const lod = lodAt(l.dx, l.dy);
        const view = w.view(b.id, lod);
        const plan = planCellLayers(view, w.texMerge);
        let used = 0;
        for (let c = 0; c < plan.cells; c++) {
          for (let i = 0; i < MAX_BLEND_LAYERS; i++) if (plan.blendMask[c] & (1 << i)) used++;
          for (let i = 0; i < MAX_ROAD_LAYERS; i++) if (plan.roadMask[c] & (1 << i)) used++;
          used += plan.roadFull[c];
          expect(plan.roadFull[c] === 1 && plan.roadMask[c] !== 0).toBe(false);
        }
        // Every used slot was exactly one quad in the original renderer's golden.
        expect(used, `0x${b.id.toString(16)} side ${l.side}`).toBe(GOLDEN[b.id][l.side].quads);
        // At full resolution the view's base type is TexMerge::GetTerrain's base for the cell's corners.
        if (l.side === 8) {
          for (let c = 0; c < plan.cells; c++) {
            const t = view.cellCornerTerrainTypes.slice(c * 4, c * 4 + 4);
            expect(plan.baseType[c]).toBe(cellBaseTerrainType(t[0], t[1], t[2], t[3]));
          }
        }
        const words = packCellLayers(plan);
        for (let c = 0; c < plan.cells; c++) {
          const u = unpackCellLayers(words, c);
          expect(u.reduced).toBe(l.side < 8);
          expect(u.baseType).toBe(plan.baseType[c]);
          expect(u.roadFull).toBe(plan.roadFull[c] === 1);
          for (let i = 0; i < MAX_BLEND_LAYERS; i++) {
            const s = c * MAX_BLEND_LAYERS + i;
            const lay = u.blend[i];
            if (!(plan.blendMask[c] & (1 << i))) { expect(lay).toBeNull(); continue; }
            expect(lay).toEqual({ terrainType: plan.blendType[s], terrainTex: plan.blendTex[s], alpha: plan.blendAlpha[s], rotation: plan.blendRot[s] });
          }
          for (let i = 0; i < MAX_ROAD_LAYERS; i++) {
            const s = c * MAX_ROAD_LAYERS + i;
            const lay = u.road[i];
            if (!(plan.roadMask[c] & (1 << i))) { expect(lay).toBeNull(); continue; }
            expect(lay?.alpha).toBe(plan.roadAlpha[s]);
            expect(lay?.rotation).toBe(plan.roadRot[s]);
            expect(lay?.terrainTex).toBe(plan.roadTex);
          }
        }
      }
    }
  }, BLOCK_TIMEOUT_MS);
});

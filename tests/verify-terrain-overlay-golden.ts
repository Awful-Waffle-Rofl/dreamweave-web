/**
 * Golden pin for TerrainRenderer's terrain-blend and road overlay buckets on real landblocks.
 *
 * The literals below were captured from the ORIGINAL TerrainRenderer, before its per-cell layer planning moved into
 * `planCellLayers` (@ac/world-geom), at origin world-geom-extract 87211c20, on the end-of-retail portal.dat / cell.dat.
 * Each hash covers every bucket the renderer pools for one block at one retail LOD (keys, layers, ranks, quad counts,
 * array-merge hooks and every vertex / uv / index): see tests/_harness/terrainOverlayGolden.ts. 12 blocks x LOD side
 * 8 / 4 / 2 / 1 (retailBlockLod offsets), covering full-road cells, two-code roads, roads over blends, three-overlay
 * blends and water edges.
 *
 * Needs the client dats (DAT_PATHS; ACJS_DAT_DIR in a worktree without them). Without them the 12 per-block tests skip
 * (the run still prints passed), and the table-only test below still runs.
 */
import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync } from 'node:fs';
import { DAT_PATHS } from './_harness/dat.js';
import {
  GOLDEN_BLOCKS, GOLDEN_LODS, openGoldenWorld, bucketSummary, lodAt, type GoldenWorld,
} from './_harness/terrainOverlayGolden.js';
import { planCellLayers, packCellLayers, unpackCellLayers, MAX_BLEND_LAYERS, MAX_ROAD_LAYERS } from '@ac/world-geom/terrainLayers.js';
import { cellBaseTerrainType } from '@ac/world-geom/TexMergeCodes.js';

type Side = 8 | 4 | 2 | 1;
const G = (hash: string, buckets: number, quads: number) => ({ hash, buckets, quads });

/** blockId -> LOD side -> hash, bucket count, quad count (from the original renderer). */
const GOLDEN: Record<number, Record<Side, { hash: string; buckets: number; quads: number }>> = {
  0xa9b4ffff: { 8: G('5e7bdfa8e13f86ab', 24, 84), 4: G('5dd630f9adaf5333', 17, 27), 2: G('7d5ba68245eb49e2', 8, 9), 1: G('a5bfa078ae35edc1', 2, 2) },
  0xc88cffff: { 8: G('08f15373da3e7b07', 17, 71), 4: G('4b3c99b7a3baf915', 11, 19), 2: G('8ec79af812688b7f', 8, 11), 1: G('f7861020486c5984', 3, 3) },
  0x5ce7ffff: { 8: G('ef5534809cbc2638', 11, 45), 4: G('04f557001e654513', 9, 17), 2: G('61f438d784ffbc92', 3, 6), 1: G('fc58ad6af7c97898', 1, 1) },
  0x1eb1ffff: { 8: G('33bc70c34363fd16', 18, 82), 4: G('2f533f9c2d27095e', 15, 28), 2: G('d9f33ea970006984', 9, 9), 1: G('3836938fc9563c22', 3, 3) },
  0xecf8ffff: { 8: G('e7b5687be03ea03f', 99, 114), 4: G('42e95948edfee09a', 21, 27), 2: G('6983d6a5cca019cf', 5, 6), 1: G('a1486927ce43b072', 1, 1) },
  0x472cffff: { 8: G('8bbcb6e16615887a', 46, 97), 4: G('69ca318c227e1b35', 17, 24), 2: G('14b781bde2211df0', 7, 8), 1: G('7677d52ae2e094c9', 2, 2) },
  0x1fb1ffff: { 8: G('10f40a8844f23891', 26, 53), 4: G('abdc0788eaee8a10', 13, 20), 2: G('8e627935a0fc71af', 7, 7), 1: G('0ffb5c9e47c4b719', 3, 3) },
  0xcdc1ffff: { 8: G('41ef057d30a1f74f', 41, 86), 4: G('db117ae8bea55e72', 19, 24), 2: G('3395c7cf1938b8f5', 8, 8), 1: G('4629677da3dd2aa3', 2, 2) },
  0xf518ffff: { 8: G('5a76a3d2eb029fe1', 24, 51), 4: G('373eee85d63d0723', 18, 23), 2: G('8042fb4522d04bd3', 7, 7), 1: G('a7c654cae92eca0c', 2, 2) },
  0xb96fffff: { 8: G('1ca7bea648f40d37', 24, 102), 4: G('8f6c01c3aec0a08d', 19, 26), 2: G('42d8f308189500cf', 8, 8), 1: G('29d3802f32151fb8', 1, 1) },
  0xc1c9ffff: { 8: G('7ed28fcc662295aa', 31, 100), 4: G('2cf51ca38b7df130', 18, 29), 2: G('7c2f940d372b6cf5', 5, 6), 1: G('482e77135ea33996', 2, 2) },
  0x33d9ffff: { 8: G('38103b20b9b4965e', 15, 55), 4: G('5d9baf94386d27cb', 10, 19), 2: G('a076238bafbaeefd', 3, 3), 1: G('1c4aad062c192295', 2, 2) },
};

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);

describe('terrain overlay golden table', () => {
  it('covers the 12 blocks at all four LODs, with distinct hashes and a non-trivial quad count each', () => {
    expect(GOLDEN_BLOCKS.length).toBe(12);
    expect(GOLDEN_LODS.map((l) => l.side)).toEqual([8, 4, 2, 1]);
    const seen = new Set<string>();
    for (const b of GOLDEN_BLOCKS) {
      for (const l of GOLDEN_LODS) {
        const g = GOLDEN[b.id]?.[l.side];
        expect(g, `missing golden for 0x${b.id.toString(16)} side ${l.side}`).toBeDefined();
        expect(g.quads).toBeGreaterThan(0);
        expect(g.buckets).toBeGreaterThan(0);
        seen.add(g.hash);
      }
    }
    expect(seen.size).toBe(48);
  });
});

describe.skipIf(!HAS_DATS)('TerrainRenderer overlay buckets on real landblocks (golden from the original renderer)', () => {
  // Opening the dats and building 4 renderers per block is I/O-bound (the first block took 17 s on a loaded machine), so the
  // dats open once in beforeAll (60 s hook budget) and each block gets its own generous test timeout.
  let world: GoldenWorld | null = null;
  const getWorld = (): GoldenWorld => (world ??= openGoldenWorld());
  beforeAll(() => { getWorld(); });
  const BLOCK_TIMEOUT_MS = 120_000;

  for (const b of GOLDEN_BLOCKS) {
    it(`0x${b.id.toString(16)} (${b.why}): buckets match the original at side 8, 4, 2 and 1`, () => {
      const w = getWorld();
      for (const l of GOLDEN_LODS) {
        const got = bucketSummary(w.renderer(b.id), b.id, lodAt(l.dx, l.dy));
        expect(got, `side ${l.side}`).toEqual(GOLDEN[b.id][l.side]);
      }
    }, BLOCK_TIMEOUT_MS);
  }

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
        // Every texture lookup succeeds in the stub, so every used slot is exactly one quad in the golden.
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

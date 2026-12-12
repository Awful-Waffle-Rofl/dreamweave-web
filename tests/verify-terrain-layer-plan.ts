/**
 * @ac/world-geom planCellLayers: the per-cell terrain layer plan and its RGBA32UI packing.
 *
 * Cells are hand-derived from the retail rules (TexMergeCodes.ts cites the decomp), not computed by the code under
 * test: for each cell the comments show the derivation. The real-data golden for the renderer built on this plan is
 * tests/verify-terrain-overlay-golden.ts.
 */
import { describe, it, expect } from 'vitest';
import {
  planCellLayers, packCellLayers, unpackCellLayers, MAX_BLEND_LAYERS, MAX_ROAD_LAYERS, PACKED_WORDS_PER_CELL,
  ROAD_TERRAIN_TYPE, type CellView, type LayerTexMerge, type CellLayers,
} from '@ac/world-geom/terrainLayers.js';

const CORNER_ALPHA = 0x05001371;
const SIDE_ALPHA = 0x05001441;
const ROAD_ALPHA_SIDE = 0x0500168e;
const ROAD_ALPHA_CORNER = 0x0500168d;

/** One corner map (code 8), one side map (code 9), one side and one corner road map: every pick has a single candidate. */
const MERGE: LayerTexMerge = {
  terrainDesc: [3, 4, 5, 6, 1, 2, ROAD_TERRAIN_TYPE].map((terrainType, i) => ({
    terrainType,
    terrainTex: { texGID: 0x05001400 + terrainType, texTiling: 1 + i },
  })) as LayerTexMerge['terrainDesc'],
  cornerTerrainMaps: [{ tCode: 8, texGID: CORNER_ALPHA }],
  sideTerrainMaps: [{ tCode: 9, texGID: SIDE_ALPHA }],
  roadMaps: [{ rCode: 9, roadTexGID: ROAD_ALPHA_SIDE }, { rCode: 8, roadTexGID: ROAD_ALPHA_CORNER }],
};
const texOf = (t: number): number => 0x05001400 + t;

/** A side x side view whose cells all have corner types 1 and no road, with `cells` overriding single cells. */
function view(cells: Record<number, { types?: number[]; roadMask?: number; base?: number }>, side = 8): CellView {
  const n = side * side;
  const cellCornerTerrainTypes = new Array(n * 4).fill(1);
  const cellCornerRoadBits = new Array(n * 4).fill(0);
  const cellRoadMasks = new Array(n).fill(0);
  const cellTerrainTypes = new Array(n).fill(1);
  for (const [c, o] of Object.entries(cells)) {
    const i = Number(c);
    if (o.types) for (let k = 0; k < 4; k++) cellCornerTerrainTypes[i * 4 + k] = o.types[k];
    if (o.roadMask !== undefined) cellRoadMasks[i] = o.roadMask;
    if (o.base !== undefined) cellTerrainTypes[i] = o.base;
  }
  return { side, positions: new Float32Array((side + 1) * (side + 1) * 3), cellTerrainTypes, cellRoadMasks, cellCornerTerrainTypes, cellCornerRoadBits };
}

describe('planCellLayers (hand-derived cells)', () => {
  it('a uniform cell has no layers; its base comes from the view', () => {
    const p = planCellLayers(view({ 9: { base: 4 } }), MERGE);
    expect(p.baseType[9]).toBe(4);
    expect(p.baseTex[9]).toBe(texOf(4));
    expect(p.blendMask[9]).toBe(0);
    expect(p.roadMask[9]).toBe(0);
    expect(p.roadFull[9]).toBe(0);
  });

  it('one odd NW corner: a single corner overlay (code 8) at rotation 0', () => {
    // corners SW,SE,NE,NW = 1,1,1,2: SW and SE pair up, so the base is type 1 and NW (type 2) overlays as corner code 8.
    // The corner map carries code 8, so no rotation is needed.
    const p = planCellLayers(view({ 5: { types: [1, 1, 1, 2] } }), MERGE);
    expect(p.blendMask[5]).toBe(0b001);
    const s = 5 * MAX_BLEND_LAYERS;
    expect([p.blendType[s], p.blendTex[s], p.blendAlpha[s], p.blendRot[s]]).toEqual([2, texOf(2), CORNER_ALPHA, 0]);
    // unused slots stay zero
    expect([p.blendType[s + 1], p.blendAlpha[s + 1], p.blendType[s + 2], p.blendAlpha[s + 2]]).toEqual([0, 0, 0, 0]);
  });

  it('a two-corner overlay widens to a side code and rotates the side map twice', () => {
    // corners 1,2,2,1: SW and NW pair (type 1) so it is the base; SE (code 2) opens an overlay of type 2 and NE (code 4)
    // adjoins it, widening to side code 2 + 4 = 6. The side map carries code 9; rotating 9 -> 3 -> 6 takes two steps.
    const p = planCellLayers(view({ 7: { types: [1, 2, 2, 1] } }), MERGE);
    expect(p.blendMask[7]).toBe(0b001);
    const s = 7 * MAX_BLEND_LAYERS;
    expect([p.blendType[s], p.blendAlpha[s], p.blendRot[s]]).toEqual([2, SIDE_ALPHA, 2]);
  });

  it('four different corners give three overlays in corner order, each with its own rotation', () => {
    // corners 3,4,5,6: SW is the base (type 3); SE(code 2, type 4), NE(code 4, type 5), NW(code 8, type 6) overlay in that order.
    // The corner map carries code 8; rotating 8 -> 1 -> 2 -> 4 reaches code 2 after two steps and code 4 after three.
    const p = planCellLayers(view({ 20: { types: [3, 4, 5, 6], base: 3 } }), MERGE);
    expect(p.blendMask[20]).toBe(0b111);
    const s = 20 * MAX_BLEND_LAYERS;
    expect(Array.from(p.blendType.subarray(s, s + 3))).toEqual([4, 5, 6]);
    expect(Array.from(p.blendTex.subarray(s, s + 3))).toEqual([texOf(4), texOf(5), texOf(6)]);
    expect(Array.from(p.blendAlpha.subarray(s, s + 3))).toEqual([CORNER_ALPHA, CORNER_ALPHA, CORNER_ALPHA]);
    expect(Array.from(p.blendRot.subarray(s, s + 3))).toEqual([2, 3, 0]);
  });

  it('two separate odd corners give two overlays, the second in slot 1', () => {
    // corners 1,2,1,3: SW and NE pair (type 1) so it is the base; SE (type 2, code 2) opens overlay 0 and NW (type 3, code 8)
    // cannot widen it, so it is overlay 1. Rotations: code 2 is two steps from 8, code 8 none.
    const p = planCellLayers(view({ 12: { types: [1, 2, 1, 3] } }), MERGE);
    expect(p.blendMask[12]).toBe(0b011);
    const s = 12 * MAX_BLEND_LAYERS;
    expect(Array.from(p.blendType.subarray(s, s + 3))).toEqual([2, 3, 0]);
    expect(Array.from(p.blendRot.subarray(s, s + 3))).toEqual([2, 0, 0]);
  });

  it('a cell whose alpha map cannot be found has no used slot', () => {
    // The same four-corner cell with no corner maps at all: findTerrainAlpha has nothing to pick from.
    const bare: LayerTexMerge = { ...MERGE, cornerTerrainMaps: [] };
    expect(planCellLayers(view({ 20: { types: [3, 4, 5, 6] } }), bare).blendMask[20]).toBe(0);
  });

  it('road: one SW corner uses the corner road map rotated once', () => {
    // road mask bit3 = SW -> corner code 1 (CORNER_SW), roadCodes gives [1, 0]. The corner road map carries code 8; 8 -> 1 is one step.
    // The side road map (code 9) rotates through 9, 3, 6, 12 and never reaches 1, so the corner map is the only match.
    const p = planCellLayers(view({ 3: { roadMask: 0b1000 } }), MERGE);
    expect(p.roadMask[3]).toBe(0b01);
    expect(p.roadFull[3]).toBe(0);
    expect([p.roadAlpha[3 * MAX_ROAD_LAYERS], p.roadRot[3 * MAX_ROAD_LAYERS]]).toEqual([ROAD_ALPHA_CORNER, 1]);
    expect(p.roadTex).toBe(texOf(ROAD_TERRAIN_TYPE));
  });

  it('road: three corners split into two side codes, 9 then 12, the second three rotations on', () => {
    // mask 0b1011 = SW, NE, NW -> corners 1 | 4 | 8 = 0xd -> roadCodes [9, 12]. The side road map carries 9: slot 0 needs none,
    // slot 1 needs 9 -> 3 -> 6 -> 12, three steps.
    const p = planCellLayers(view({ 11: { roadMask: 0b1011 } }), MERGE);
    expect(p.roadMask[11]).toBe(0b11);
    const s = 11 * MAX_ROAD_LAYERS;
    expect(Array.from(p.roadAlpha.subarray(s, s + 2))).toEqual([ROAD_ALPHA_SIDE, ROAD_ALPHA_SIDE]);
    expect(Array.from(p.roadRot.subarray(s, s + 2))).toEqual([0, 3]);
  });

  it('road: all four corners make a full-road cell with no road layers', () => {
    const p = planCellLayers(view({ 0: { roadMask: 0b1111 } }), MERGE);
    expect(p.roadFull[0]).toBe(1);
    expect(p.roadMask[0]).toBe(0);
  });

  it('a reduced block plans on its own side and flags itself reduced', () => {
    const v = view({ 2: { types: [1, 1, 1, 2] } }, 4);
    const p = planCellLayers(v, MERGE);
    expect([p.side, p.cells, p.reduced, p.blendMask.length]).toEqual([4, 16, true, 16]);
    expect(p.blendMask[2]).toBe(1);
    expect(planCellLayers(view({}), MERGE).reduced).toBe(false);
  });

  it('parts: each half plans alone and never touches the other half\'s tables', () => {
    const v = view({ 5: { types: [1, 1, 1, 2] }, 3: { roadMask: 0b1000 } });
    const blendOnly = planCellLayers(v, MERGE, { roads: false });
    expect(blendOnly.blendMask[5]).toBe(1);
    expect(blendOnly.roadMask[3]).toBe(0);
    const roadsOnly = planCellLayers(v, MERGE, { blend: false });
    expect(roadsOnly.blendMask[5]).toBe(0);
    expect(roadsOnly.roadMask[3]).toBe(1);
  });

  it('plans a half from a view that only fills that half\'s arrays (the renderer\'s test stubs do)', () => {
    const full = view({ 5: { types: [1, 1, 1, 2] }, 3: { roadMask: 0b1000 } });
    const noRoad = { ...full } as Partial<CellView>;
    delete noRoad.cellRoadMasks;
    delete noRoad.cellTerrainTypes;
    const blend = planCellLayers(noRoad as CellView, MERGE, { roads: false });
    expect(blend.blendMask[5]).toBe(1);
    expect(blend.baseType[5]).toBe(0);
    const noBlendArrays = { ...full } as Partial<CellView>;
    delete noBlendArrays.cellTerrainTypes;
    expect(planCellLayers(noBlendArrays as CellView, MERGE, { blend: false }).roadMask[3]).toBe(1);
  });

  it('is deterministic and does not retain its inputs', () => {
    const v = view({ 20: { types: [3, 4, 5, 6] }, 3: { roadMask: 0b1011 } });
    const a = planCellLayers(v, MERGE), b = planCellLayers(v, MERGE);
    expect(Array.from(a.blendAlpha)).toEqual(Array.from(b.blendAlpha));
    expect(a.blendMask).not.toBe(b.blendMask);
  });
});

describe('packCellLayers / unpackCellLayers (RGBA32UI x 2 per cell)', () => {
  const rich = (): CellLayers => planCellLayers(view({
    20: { types: [3, 4, 5, 6], base: 3 },
    7: { types: [1, 2, 2, 1], roadMask: 0b1011 },
    0: { roadMask: 0b1111 },
    3: { roadMask: 0b1000 },
    5: { types: [1, 1, 1, 2] },
  }), MERGE);

  it('is 8 words per cell and round-trips every cell', () => {
    const plan = rich();
    const words = packCellLayers(plan);
    expect(PACKED_WORDS_PER_CELL).toBe(8);
    expect(words.length).toBe(plan.cells * 8);
    for (let c = 0; c < plan.cells; c++) {
      const u = unpackCellLayers(words, c);
      expect(u.baseType).toBe(plan.baseType[c]);
      expect(u.baseTex).toBe(plan.baseTex[c]);
      expect(u.roadFull).toBe(plan.roadFull[c] === 1);
      expect(u.reduced).toBe(false);
      for (let i = 0; i < MAX_BLEND_LAYERS; i++) {
        const s = c * MAX_BLEND_LAYERS + i;
        const l = u.blend[i];
        if (!(plan.blendMask[c] & (1 << i))) { expect(l).toBeNull(); continue; }
        expect(l).toEqual({ terrainType: plan.blendType[s], terrainTex: plan.blendTex[s], alpha: plan.blendAlpha[s], rotation: plan.blendRot[s] });
      }
      for (let i = 0; i < MAX_ROAD_LAYERS; i++) {
        const s = c * MAX_ROAD_LAYERS + i;
        const l = u.road[i];
        if (!(plan.roadMask[c] & (1 << i))) { expect(l).toBeNull(); continue; }
        expect(l).toEqual({ terrainType: ROAD_TERRAIN_TYPE, terrainTex: plan.roadTex, alpha: plan.roadAlpha[s], rotation: plan.roadRot[s] });
      }
    }
  });

  it('pins the bit layout: the header word and the texel words of a three-overlay cell', () => {
    const words = packCellLayers(rich());
    const o = 20 * 8;
    // header: base 3, no full road, blendMask 0b111 at bit 6, no roads, not reduced, blend rotations [2,3,0] at bit 12 -> 2 | 3 << 2 | 0 << 4 = 14
    expect(words[o]).toBe((3 | (0b111 << 6) | (14 << 12)) >>> 0);
    expect(words[o + 1]).toBe(((texOf(4) & 0xffff) | ((texOf(5) & 0xffff) << 16)) >>> 0);
    expect(words[o + 2]).toBe(((texOf(6) & 0xffff) | ((texOf(ROAD_TERRAIN_TYPE) & 0xffff) << 16)) >>> 0);
    // base texture low 16, then blend types 4 | 5 << 5 | 6 << 10 above it
    expect(words[o + 3]).toBe(((texOf(3) & 0xffff) | ((4 | (5 << 5) | (6 << 10)) << 16)) >>> 0);
    expect(words[o + 4]).toBe(((CORNER_ALPHA & 0xffff) | ((CORNER_ALPHA & 0xffff) << 16)) >>> 0);
    expect(words[o + 5]).toBe((CORNER_ALPHA & 0xffff) >>> 0);
    expect([words[o + 6], words[o + 7]]).toEqual([0, 0]);
  });

  it('pins the road words: header road bits, rotations and the alpha maps in words 5 and 6', () => {
    const words = packCellLayers(rich());
    const o = 7 * 8; // roadMask 0b11, road rotations [0, 3]
    expect((words[o] >>> 9) & 3).toBe(3);
    expect((words[o] >>> 18) & 15).toBe(0 | (3 << 2));
    expect(words[o + 5] >>> 16).toBe(ROAD_ALPHA_SIDE & 0xffff);
    expect(words[o + 6] & 0xffff).toBe(ROAD_ALPHA_SIDE & 0xffff);
    expect((words[0] >>> 5) & 1).toBe(1); // cell 0 is a full-road cell
  });

  it('carries the reduced-block flag', () => {
    const plan = planCellLayers(view({}, 2), MERGE);
    expect(unpackCellLayers(packCellLayers(plan), 0).reduced).toBe(true);
  });

  it('rejects a texture id outside 0x0500xxxx and a buffer that is too small', () => {
    const plan = rich();
    plan.blendTex[20 * MAX_BLEND_LAYERS] = 0x06001234;
    expect(() => packCellLayers(plan)).toThrow(RangeError);
    expect(() => packCellLayers(rich(), new Uint32Array(7))).toThrow(RangeError);
  });
});

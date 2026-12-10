/**
 * Far-terrain LOD schemes (Enhanced Graphics, setting `farTerrainDetail`): Retail / Medium / High.
 *
 * (a) The band tables: cells per side by Chebyshev block distance for each scheme.
 * (b) Retail is byte-identical to origin/main 6a72a174: farLodBlock('retail') IS retailBlockLod, and the geometry
 *     built for every offset in -6..6 squared hashes to the golden table captured from that code
 *     (tests/fixtures/far-terrain-lod/retail-golden.json, made by tests/_harness/farTerrainFixture.ts).
 * (c) The seam plan: each side's ratio is the neighbour's coarseness, so equal-count pairs move nothing.
 * (d) Seam continuity through the real TerrainRenderer: on a world with continuous heights, the two edges of every
 *     adjacent pair of drawn blocks are the same polyline under Medium and High. Retail keeps its one hidden
 *     crack (8x8 beside 4x4, where the coarse edge is lowered below the fine one) and nothing else.
 * (e) A runtime scheme switch rebuilds only the blocks that draw differently, and switching back restores retail.
 * (f) Interactions: far shading on reduced blocks of the new schemes, per-cell texturing arrays at 4x4 and 2x2,
 *     collision source untouched, the Classic rule, tier defaults.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import { readFileSync } from 'node:fs';
import {
  LandblockMesh, BlockDirection, buildLandblockLod, retailBlockLod, stitchEdges, type BlockLod, type LandblockData,
} from '../packages/renderer/src/terrain/LandblockMesh.js';
import { TerrainRenderer } from '../packages/renderer/src/terrain/TerrainRenderer.js';
import { TerrainManager } from '../packages/renderer/src/terrain/TerrainManager.js';
import {
  FAR_LOD_SCHEMES, farLodBlock, farLodSideCells, farLodSchemeFromSetting, effectiveFarLodScheme, type FarLodScheme,
} from '../packages/renderer/src/terrain/farLod.js';
import type { GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { createFarTerrainDriver } from '../packages/renderer/src/dreamweave/gfx/farTerrain.js';
import { TIER_ROWS, TIER_ROW_KEYS, deriveTier, tierRowValues, visibleTierRows } from '../packages/renderer/src/dreamweave/gfx/qualityTiers.js';
import { CLASSIC_WORLD_RULES } from '../packages/renderer/src/era/EraWorldRules.js';
import { RING_SINK_M, RING_SKIRT_M, RING_SAMPLE_CELLS } from '../packages/renderer/src/dreamweave/gfx/horizon/ringGeometry.js';
import { GOLDEN_BLOCKS, hashOffset, roughBlock } from './_harness/farTerrainFixture.js';

const D = BlockDirection;
const SCHEMES: readonly FarLodScheme[] = FAR_LOD_SCHEMES;

describe('(a) band tables', () => {
  const expected: Record<FarLodScheme, number[]> = {
    // d = 0 .. 8
    retail: [8, 8, 4, 2, 2, 1, 1, 1, 1],
    medium: [8, 8, 4, 2, 2, 2, 2, 2, 2],
    high: [8, 8, 8, 4, 4, 4, 4, 4, 4],
  };
  it.each(SCHEMES)('%s: cells per side by distance', (scheme) => {
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8].map((d) => farLodSideCells(scheme, d))).toEqual(expected[scheme]);
    expect(farLodSideCells(scheme, 40)).toBe(expected[scheme][8]);
  });
  it('the setting index maps Retail / Medium / High, anything else is retail', () => {
    expect([0, 1, 2].map(farLodSchemeFromSetting)).toEqual(['retail', 'medium', 'high']);
    for (const bad of [-1, 3, 1.5, NaN, '1', null, undefined, true]) expect(farLodSchemeFromSetting(bad)).toBe('retail');
  });
  it('Classic (no Enhanced pipeline) is retail whatever the setting says', () => {
    for (const v of [0, 1, 2]) expect(effectiveFarLodScheme(false, v)).toBe('retail');
    expect([0, 1, 2].map((v) => effectiveFarLodScheme(true, v))).toEqual(['retail', 'medium', 'high']);
  });
});

describe('(b) Retail is byte-identical to the pre-change code', () => {
  const golden = JSON.parse(readFileSync(new URL('./fixtures/far-terrain-lod/retail-golden.json', import.meta.url), 'utf8')) as Record<string, string>;
  it('the golden table covers every offset in -6..6 squared', () => {
    expect(Object.keys(golden).length).toBe(13 * 13);
    expect(new Set(Object.values(golden)).size).toBeGreaterThan(20);
  });
  it('farLodBlock(retail) returns retailBlockLod unchanged for every offset in -8..8 squared', () => {
    for (let dx = -8; dx <= 8; dx++) for (let dy = -8; dy <= 8; dy++) {
      expect(farLodBlock('retail', dx, dy)).toEqual(retailBlockLod(dx, dy));
      expect('stitch' in farLodBlock('retail', dx, dy)).toBe(false);
    }
  });
  it('geometry and per-cell arrays of retailBlockLod match the golden hashes at every offset', () => {
    const bad: string[] = [];
    for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) {
      if (hashOffset(retailBlockLod, dx, dy) !== golden[`${dx},${dy}`]) bad.push(`${dx},${dy}`);
    }
    expect(bad).toEqual([]);
  });
  it('and so does the farLodBlock(retail) path the renderer takes', () => {
    const bad: string[] = [];
    for (let dx = -6; dx <= 6; dx++) for (let dy = -6; dy <= 6; dy++) {
      if (hashOffset((x, y) => farLodBlock('retail', x, y), dx, dy) !== golden[`${dx},${dy}`]) bad.push(`${dx},${dy}`);
    }
    expect(bad).toEqual([]);
  });
});

describe('(c) the seam plan', () => {
  const stitch = (scheme: FarLodScheme, dx: number, dy: number) => farLodBlock(scheme, dx, dy).stitch ?? null;
  it('Medium: a side is stitched where the neighbour has fewer cells; equal pairs move nothing', () => {
    expect(farLodBlock('medium', 0, 0)).toEqual({ sideCells: 8, dir: D.IN_VIEWER_BLOCK });
    expect(stitch('medium', 1, 0)).toEqual({ n: 1, s: 1, e: 2, w: 1 }); // 8x8 beside the 4x4 ring
    expect(stitch('medium', 2, 0)).toEqual({ n: 1, s: 1, e: 2, w: 1 }); // 4x4 beside 2x2
    expect(stitch('medium', 2, 2)).toEqual({ n: 2, s: 1, e: 2, w: 1 });
    expect(stitch('medium', 3, 0)).toBeNull(); // 2x2 between a 4x4 and a 2x2
    expect(stitch('medium', 4, 0)).toBeNull(); // 2x2 beside 2x2 at d = 5: no adjustment (retail: 2x2 beside 1x1)
    expect(stitch('medium', 5, 3)).toBeNull();
  });
  it('High: 8x8 meets 4x4 at d = 2 / 3, and 4x4 meets 4x4 from there out', () => {
    expect(stitch('high', 2, 0)).toEqual({ n: 1, s: 1, e: 2, w: 1 });
    expect(stitch('high', 2, 2)).toEqual({ n: 2, s: 1, e: 2, w: 1 });
    expect(stitch('high', 1, 0)).toBeNull();
    expect(stitch('high', 3, 0)).toBeNull();
    expect(stitch('high', 4, 0)).toBeNull();
    expect(stitch('high', 5, 0)).toBeNull();
    expect(farLodBlock('high', 7, -7).sideCells).toBe(4);
  });
  it('a block never stitches toward a finer neighbour', () => {
    for (const scheme of ['medium', 'high'] as const) {
      for (let dx = -9; dx <= 9; dx++) for (let dy = -9; dy <= 9; dy++) {
        const l = farLodBlock(scheme, dx, dy);
        for (const r of Object.values(l.stitch ?? {})) expect(r).toBeGreaterThanOrEqual(1);
        const side = l.sideCells;
        const nb = (x: number, y: number): number => farLodSideCells(scheme, Math.max(Math.abs(x), Math.abs(y)));
        expect(l.stitch?.n ?? 1).toBe(Math.max(1, side / nb(dx, dy + 1)));
        expect(l.stitch?.e ?? 1).toBe(Math.max(1, side / nb(dx + 1, dy)));
      }
    }
  });
  it('stitchEdges: ratio 2 averages the odd edge vertices, ratio 4 interpolates, corners and interior never move', () => {
    const side = 8, svc = 9;
    const pos = new Float32Array(svc * svc * 3);
    for (let x = 0; x < svc; x++) for (let y = 0; y < svc; y++) pos[(x * svc + y) * 3 + 1] = (x * 31 + y * 17) % 23;
    const orig = pos.slice();
    stitchEdges(pos, side, { n: 4, s: 1, e: 2, w: 1 });
    const h = (p: Float32Array, x: number, y: number): number => p[(x * svc + y) * 3 + 1];
    for (let i = 1; i < 8; i++) {
      // north edge (y = 8), ratio 4: multiples 0, 4, 8 stay
      const k = i % 4;
      const want = k === 0 ? h(orig, i, 8) : h(orig, i - k, 8) + (h(orig, i - k + 4, 8) - h(orig, i - k, 8)) * (k / 4);
      expect(h(pos, i, 8)).toBeCloseTo(want, 4);
    }
    for (const i of [1, 3, 5, 7]) expect(h(pos, 8, i)).toBeCloseTo((h(orig, 8, i - 1) + h(orig, 8, i + 1)) / 2, 4); // east, ratio 2
    for (const [x, y] of [[0, 0], [0, 8], [8, 0], [8, 8]]) expect(h(pos, x, y)).toBe(h(orig, x, y));
    for (let x = 1; x < 8; x++) for (let y = 1; y < 8; y++) expect(h(pos, x, y)).toBe(h(orig, x, y));
    for (let i = 1; i < 8; i++) { expect(h(pos, i, 0)).toBe(h(orig, i, 0)); expect(h(pos, 0, i)).toBe(h(orig, 0, i)); } // s and w untouched
  });
});

// ---- (d) through the real TerrainRenderer --------------------------------------------------------------------------

const noise = (gx: number, gy: number): number => {
  let h = Math.imul(gx | 0, 73856093) ^ Math.imul(gy | 0, 19349663);
  h = Math.imul(h ^ (h >>> 13), 0x5bd1e995);
  return ((h ^ (h >>> 15)) >>> 0) % 100;
};
/** A world whose blocks share their edge vertices: block (bx, by) vertex (x, y) is global vertex (bx*8+x, by*8+y). */
function worldBlock(bx: number, by: number): LandblockData {
  const heights: number[] = [];
  const terrain: number[] = [];
  for (let x = 0; x < 9; x++) for (let y = 0; y < 9; y++) {
    const gx = bx * 8 + x, gy = by * 8 + y;
    heights.push(noise(gx, gy));
    terrain.push(((noise(gy, gx) % 32) << 2) | (noise(gx + 7, gy + 3) % 9 === 0 ? 1 : 0));
  }
  return { heights, terrain, landblockId: TerrainManager.blockToFileId(bx, by) };
}
const CX = 0x40, CY = 0x40;
const fid = (x: number, y: number): number => TerrainManager.blockToFileId(x, y);

function rig(radius: number) {
  const blocks = new Map<number, LandblockMesh>();
  for (let x = CX - radius; x <= CX + radius; x++) for (let y = CY - radius; y <= CY + radius; y++) {
    blocks.set(fid(x, y), new LandblockMesh(worldBlock(x, y)));
  }
  let first = true;
  const manager = {
    clear: () => {},
    getLoadedMeshes: () => blocks,
    getMesh: (id: number) => blocks.get(id),
    update: () => { const loaded = first ? [...blocks.keys()] : []; first = false; return { loaded, unloaded: [] as number[] }; },
  } as unknown as TerrainManager;
  const tr = new TerrainRenderer(new THREE.Scene(), manager);
  tr.update(CX * 192 + 96, CY * 192 + 96);
  return { tr, blocks };
}

function posOf(tr: TerrainRenderer, id: number): { side: number; pos: Float32Array } {
  const mesh = tr.getMesh(id)!;
  return { side: tr.getBlockLod(id)!.sideCells, pos: mesh.geometry.getAttribute('position').array as Float32Array };
}
const hAt = (b: { side: number; pos: Float32Array }, x: number, y: number): number => b.pos[(x * (b.side + 1) + y) * 3 + 1];

/** Height of an edge polyline at fraction t (0..1) along the edge. */
function edgeAt(b: { side: number; pos: Float32Array }, which: 'n' | 's' | 'e' | 'w', t: number): number {
  const u = t * b.side;
  const i0 = Math.min(b.side - 1, Math.floor(u + 1e-9));
  const f = u - i0;
  const get = (i: number): number => (which === 'n' ? hAt(b, i, b.side) : which === 's' ? hAt(b, i, 0) : which === 'e' ? hAt(b, b.side, i) : hAt(b, 0, i));
  return get(i0) + (get(i0 + 1) - get(i0)) * f;
}

/** Every adjacent pair of drawn blocks: the worst height gap along their shared edge, and the pair's side counts. */
function seamGaps(tr: TerrainRenderer, radius: number, cx = CX, cy = CY): Array<{ a: [number, number]; b: [number, number]; sides: [number, number]; worst: number; coarseAbove: number }> {
  const out: Array<{ a: [number, number]; b: [number, number]; sides: [number, number]; worst: number; coarseAbove: number }> = [];
  const pairs: Array<[number, number, number, number, 'e' | 'n']> = [];
  for (let x = cx - radius; x <= cx + radius; x++) for (let y = cy - radius; y <= cy + radius; y++) {
    if (x < cx + radius) pairs.push([x, y, x + 1, y, 'e']);
    if (y < cy + radius) pairs.push([x, y, x, y + 1, 'n']);
  }
  for (const [ax, ay, bx, by, dir] of pairs) {
    const A = posOf(tr, fid(ax, ay)), B = posOf(tr, fid(bx, by));
    const fine = A.side >= B.side ? A : B, coarse = A.side >= B.side ? B : A;
    // A is the west / south block of the pair, B the east / north one.
    const fineEdge: 'n' | 's' | 'e' | 'w' = fine === A ? (dir === 'e' ? 'e' : 'n') : (dir === 'e' ? 'w' : 's');
    const coarseEdge = fineEdge === 'e' ? 'w' : fineEdge === 'w' ? 'e' : fineEdge === 'n' ? 's' : 'n';
    let worst = 0, coarseAbove = 0;
    for (let i = 0; i <= fine.side; i++) {
      const t = i / fine.side;
      const f = edgeAt(fine, fineEdge, t), c = edgeAt(coarse, coarseEdge, t);
      worst = Math.max(worst, Math.abs(f - c));
      coarseAbove = Math.max(coarseAbove, c - f);
    }
    out.push({ a: [ax, ay], b: [bx, by], sides: [A.side, B.side], worst, coarseAbove });
  }
  return out;
}

describe('(d) seam continuity through the real renderer', () => {
  const RADIUS = 9; // d up to 9 from the viewer's block, so every band transition (and its far corners) is present
  it.each(['medium', 'high'] as const)('%s: both edges of every adjacent pair are the same polyline (no cracks)', (scheme) => {
    const { tr } = rig(RADIUS);
    tr.setFarLodScheme(scheme);
    const gaps = seamGaps(tr, RADIUS);
    expect(gaps.length).toBe(2 * (2 * RADIUS + 1) * (2 * RADIUS));
    const mixed = gaps.filter((g) => g.sides[0] !== g.sides[1]);
    expect(mixed.length).toBeGreaterThanOrEqual(20); // the unequal pairs are really present
    const bad = gaps.filter((g) => g.worst > 1e-3);
    expect(bad).toEqual([]);
    // The pairs this scheme newly creates are in the set under test.
    const kinds = new Set(mixed.map((g) => [...g.sides].sort((p, q) => q - p).join('/')));
    expect([...kinds].sort()).toEqual(scheme === 'medium' ? ['4/2', '8/4'] : ['8/4']);
    const equalFar = gaps.filter((g) => g.sides[0] === g.sides[1] && g.sides[0] === (scheme === 'medium' ? 2 : 4));
    expect(equalFar.length).toBeGreaterThan(50);
  });

  it.each(['medium', 'high'] as const)('%s: the seams stay closed after the viewer moves east, then north (both sides of a changed seam rebuild)', (scheme) => {
    const R = 9, RIG = 12; // the rig holds more blocks than the 19 x 19 square checked, so every checked pair is drawn
    const { tr } = rig(RIG);
    tr.setFarLodScheme(scheme);
    tr.update((CX + 1) * 192 + 96, CY * 192 + 96);
    let gaps = seamGaps(tr, R, CX + 1, CY);
    expect(gaps.filter((g) => g.sides[0] !== g.sides[1]).length).toBeGreaterThanOrEqual(20);
    expect(gaps.filter((g) => g.worst > 1e-3)).toEqual([]);
    tr.update((CX + 1) * 192 + 96, (CY + 1) * 192 + 96);
    gaps = seamGaps(tr, R, CX + 1, CY + 1);
    expect(gaps.filter((g) => g.sides[0] !== g.sides[1]).length).toBeGreaterThanOrEqual(20);
    expect(gaps.filter((g) => g.worst > 1e-3)).toEqual([]);
    tr.update((CX - 2) * 192 + 96, (CY + 1) * 192 + 96); // and a hop of three blocks west
    gaps = seamGaps(tr, R, CX - 2, CY + 1);
    expect(gaps.filter((g) => g.worst > 1e-3)).toEqual([]);
  });

  it('retail: only the 8x8 / 4x4 pair has a gap (retail hides it rather than closing it)', () => {
    const { tr } = rig(RADIUS);
    const gaps = seamGaps(tr, RADIUS);
    const others = gaps.filter((g) => !(g.sides.includes(8) && g.sides.includes(4)));
    expect(others.filter((g) => g.worst > 1e-3)).toEqual([]);
    const hidden = gaps.filter((g) => g.sides.includes(8) && g.sides.includes(4));
    expect(hidden.length).toBeGreaterThan(5);
    expect(hidden.some((g) => g.worst > 1e-3)).toBe(true); // it is real, so the other two schemes' zero is not vacuous
  });

  it('a stitched full-resolution block keeps its interior and its far edges (only the coarser side moves)', () => {
    const { tr, blocks } = rig(RADIUS);
    tr.setFarLodScheme('medium');
    const lod = tr.getBlockLod(fid(CX + 1, CY))!; // 8x8 beside the 4x4 ring on its east side
    expect(lod.sideCells).toBe(8);
    expect(lod.stitch).toEqual({ n: 1, s: 1, e: 2, w: 1 });
    const drawn = posOf(tr, fid(CX + 1, CY));
    const raw = blocks.get(fid(CX + 1, CY))!.geometry.positions;
    for (let x = 0; x < 8; x++) for (let y = 0; y < 9; y++) expect(hAt(drawn, x, y)).toBe(raw[(x * 9 + y) * 3 + 1]);
    for (const y of [0, 2, 4, 6, 8]) expect(hAt(drawn, 8, y)).toBe(raw[(8 * 9 + y) * 3 + 1]);
    for (const y of [1, 3, 5, 7]) expect(hAt(drawn, 8, y)).toBeCloseTo((raw[(8 * 9 + y - 1) * 3 + 1] + raw[(8 * 9 + y + 1) * 3 + 1]) / 2, 3);
  });
});

describe('(d2) overlays follow the drawn mesh', () => {
  it('blend and road overlays are built from the heights the block is drawn with (stitched full-resolution and reduced alike)', () => {
    const { tr } = rig(8);
    // The test world has no alpha textures, so switch the overlay collectors on and record what they are handed.
    const priv = tr as unknown as Record<string, unknown>;
    const seen: Array<{ id: number; positions: Float32Array }> = [];
    const record = (view: { positions: Float32Array }, id: number): void => { seen.push({ id, positions: view.positions }); };
    priv.useTerrainBlend = true;
    priv.useRoads = true;
    priv.collectTerrainBlendBuckets = record;
    priv.collectRoadOverlayBuckets = () => {};
    tr.setFarLodScheme('medium');
    const stitched8 = fid(CX + 1, CY); // 8x8 beside the 4x4 ring: drawn from a stitched copy
    const stitched4 = fid(CX + 2, CY); // 4x4 beside the 2x2 band: reduced geometry with a stitch plan
    expect(tr.getBlockLod(stitched8)!.stitch).toBeDefined();
    expect(tr.getBlockLod(stitched4)!.stitch).toBeDefined();
    for (const id of [stitched8, stitched4]) expect(seen.some((c) => c.id === id)).toBe(true);
    for (const c of seen) {
      const drawn = tr.getMesh(c.id)!.geometry.getAttribute('position').array as Float32Array;
      expect(Array.from(c.positions)).toEqual(Array.from(drawn));
    }
    // ... and the stitched 8x8 block's drawn heights really differ from the raw mesh on the stitched edge, so the equality above bites.
    const raw = tr.getMesh(stitched8)!.geometry.getAttribute('position').array as Float32Array;
    const fresh = rig(8).blocks.get(stitched8)!.geometry.positions;
    expect(Array.from(raw)).not.toEqual(Array.from(fresh));
  });
});

describe('(e) switching the scheme at runtime', () => {
  const RADIUS = 8;
  const snapshot = (tr: TerrainRenderer): Map<number, { lod: BlockLod; pos: number[]; nrm: number[]; tris: number }> => {
    const m = new Map<number, { lod: BlockLod; pos: number[]; nrm: number[]; tris: number }>();
    for (let x = CX - RADIUS; x <= CX + RADIUS; x++) for (let y = CY - RADIUS; y <= CY + RADIUS; y++) {
      const mesh = tr.getMesh(fid(x, y))!;
      m.set(fid(x, y), {
        lod: tr.getBlockLod(fid(x, y))!,
        pos: Array.from(mesh.geometry.getAttribute('position').array as Float32Array),
        nrm: Array.from(mesh.geometry.getAttribute('normal').array as Float32Array),
        tris: mesh.geometry.getIndex()!.count / 3,
      });
    }
    return m;
  };
  it('rebuilds exactly the blocks that draw differently, and switching back restores the retail geometry', () => {
    const { tr } = rig(RADIUS);
    const retail0 = snapshot(tr);
    const centre = tr.getMesh(fid(CX, CY));
    const d3 = tr.getMesh(fid(CX + 3, CY)); // 2x2 with no seam in retail, and in Medium
    const far = tr.getMesh(fid(CX + 7, CY)); // 1x1 in retail, 2x2 in Medium, 4x4 in High
    tr.setFarLodScheme('medium');
    expect(tr.farLodSchemeInForce).toBe('medium');
    expect(tr.getMesh(fid(CX, CY))).toBe(centre); // 8x8 with no coarser neighbour: left alone
    expect(tr.getMesh(fid(CX + 3, CY))).toBe(d3);
    expect(tr.getMesh(fid(CX + 7, CY))).not.toBe(far);
    expect(tr.getBlockLod(fid(CX + 7, CY))!.sideCells).toBe(2);
    expect(tr.getMesh(fid(CX + 7, CY))!.geometry.getIndex()!.count / 3).toBe(8);
    tr.setFarLodScheme('high');
    expect(tr.getBlockLod(fid(CX + 7, CY))!.sideCells).toBe(4);
    expect(tr.getMesh(fid(CX + 7, CY))!.geometry.getIndex()!.count / 3).toBe(32);
    expect(tr.getBlockLod(fid(CX + 2, CY))!.sideCells).toBe(8); // d = 2 stays full resolution
    expect(tr.getMesh(fid(CX + 2, CY))!.geometry.getIndex()!.count / 3).toBe(128);
    tr.setFarLodScheme('retail');
    const back = snapshot(tr);
    for (const [id, was] of retail0) {
      const now = back.get(id)!;
      expect(now.lod).toEqual(was.lod);
      expect(now.tris).toBe(was.tris);
      expect(now.pos).toEqual(was.pos);
      expect(now.nrm).toEqual(was.nrm);
    }
  });
  it('an unchanged value rebuilds nothing, and the viewer moving afterwards uses the new bands', () => {
    const { tr } = rig(RADIUS);
    tr.setFarLodScheme('high');
    const m = tr.getMesh(fid(CX + 6, CY));
    tr.setFarLodScheme('high');
    expect(tr.getMesh(fid(CX + 6, CY))).toBe(m);
    tr.update((CX + 1) * 192 + 96, CY * 192 + 96); // one block east: the block at CX + 3 is now d = 2
    expect(tr.getBlockLod(fid(CX + 3, CY))!.sideCells).toBe(8);
    expect(tr.getBlockLod(fid(CX + 4, CY))!.sideCells).toBe(4);
    expect(tr.getBlockLod(fid(CX + 4, CY))!.stitch).toBeUndefined();
    expect(tr.getBlockLod(fid(CX + 3, CY))!.stitch).toEqual({ n: 1, s: 1, e: 2, w: 1 });
  });
  it('a viewer-less renderer builds full resolution under any scheme', () => {
    const { tr } = rig(2);
    tr.setFarLodScheme('high');
    expect(tr.getBlockLod(fid(CX, CY))!.sideCells).toBe(8);
  });
});

describe('(f) interactions', () => {
  it('far shading: reduced blocks of the new schemes take full-resolution normals, stitched or not', () => {
    const RADIUS = 7;
    const { tr, blocks } = rig(RADIUS);
    tr.setFarLodScheme('high');
    tr.setFullResFarNormals(true);
    for (const [dx, dy] of [[5, 0], [3, 0], [6, -4], [-7, 2]] as const) {
      const id = fid(CX + dx, CY + dy);
      const lod = tr.getBlockLod(id)!;
      expect(lod.sideCells).toBe(4);
      const want = buildLandblockLod(blocks.get(id)!.source, lod, { fullResNormals: true }).geometry.normals;
      expect(Array.from(tr.getMesh(id)!.geometry.getAttribute('normal').array as Float32Array)).toEqual(Array.from(want));
      const plain = buildLandblockLod(blocks.get(id)!.source, lod).geometry.normals;
      expect(Array.from(want)).not.toEqual(Array.from(plain)); // the option does something on these blocks
    }
    tr.setFullResFarNormals(false);
    const id = fid(CX + 5, CY);
    expect(Array.from(tr.getMesh(id)!.geometry.getAttribute('normal').array as Float32Array))
      .toEqual(Array.from(buildLandblockLod(blocks.get(id)!.source, tr.getBlockLod(id)!).geometry.normals));
  });

  it('per-cell texturing inputs exist at every cell of a 4x4 and a 2x2 far block (blend and road overlays read them)', () => {
    for (const side of [4, 2] as const) {
      const m = buildLandblockLod(GOLDEN_BLOCKS[0], { sideCells: side, dir: D.IN_VIEWER_BLOCK });
      expect(m.cellTerrainTypes.length).toBe(side * side);
      expect(m.cellRoadMasks.length).toBe(side * side);
      expect(m.cellCornerTerrainTypes.length).toBe(side * side * 4);
      expect(m.cellCornerRoadBits.length).toBe(side * side * 4);
      const stride = 8 / side;
      const word = (fx: number, fy: number): number => GOLDEN_BLOCKS[0].terrain![fx * 9 + fy];
      for (let x = 0; x < side; x++) for (let y = 0; y < side; y++) {
        const c = x * side + y;
        expect(m.cellCornerTerrainTypes[c * 4]).toBe((word(x * stride, y * stride) & 0x7f) >> 2); // SW
        expect(m.cellCornerTerrainTypes[c * 4 + 2]).toBe((word((x + 1) * stride, (y + 1) * stride) & 0x7f) >> 2); // NE
      }
    }
  });

  it('a stitched LOD keeps the per-cell arrays and diagonals of the unstitched one (only heights and normals differ)', () => {
    const lb = roughBlock(0x3a5cffff, 5);
    const plain = buildLandblockLod(lb, { sideCells: 4, dir: D.IN_VIEWER_BLOCK });
    const stitched = buildLandblockLod(lb, { sideCells: 4, dir: D.IN_VIEWER_BLOCK, stitch: { n: 2, s: 1, e: 2, w: 1 } });
    expect(stitched.cellTerrainTypes).toEqual(plain.cellTerrainTypes);
    expect(stitched.cellCornerTerrainTypes).toEqual(plain.cellCornerTerrainTypes);
    expect(Array.from(stitched.geometry.indices)).toEqual(Array.from(plain.geometry.indices));
    expect(Array.from(stitched.geometry.uvs)).toEqual(Array.from(plain.geometry.uvs));
    expect(Array.from(stitched.geometry.positions)).not.toEqual(Array.from(plain.geometry.positions));
  });

  it('collision keeps full-resolution terrain: the manager\'s mesh is never replaced or edited by any scheme', () => {
    const { tr, blocks } = rig(8);
    const before = new Map<number, number[]>();
    for (const [id, m] of blocks) before.set(id, Array.from(m.geometry.positions));
    for (const s of SCHEMES) tr.setFarLodScheme(s);
    tr.setFarLodScheme('high');
    for (const [id, m] of blocks) {
      expect(m.geometry.positions.length).toBe(81 * 3);
      expect(Array.from(m.geometry.positions)).toEqual(before.get(id));
    }
  });
});

describe('horizon ring skirt still covers the drawn terrain\'s edge', () => {
  /**
   * The horizon ring starts at the drawn grid's outer edge with a vertex every RING_SAMPLE_CELLS cells, RING_SINK_M below
   * the true height, and hangs a skirt RING_SKIRT_M below that (ringGeometry.ts). A gap opens where the ring's edge stands
   * above the drawn edge by more than the skirt. `deficit` = ring edge - drawn edge at each ring sample point.
   */
  function worstDeficit(scheme: FarLodScheme, radius: number): number {
    const { tr, blocks } = rig(radius);
    tr.setFarLodScheme(scheme);
    const step = RING_SAMPLE_CELLS;
    let worst = -Infinity;
    const trueH = (id: number, gx: number, gy: number): number => blocks.get(id)!.geometry.positions[(gx * 9 + gy) * 3 + 1];
    for (let i = CX - radius; i <= CX + radius; i++) {
      for (const [id, edge, gAt] of [
        [fid(i, CY + radius), 'n', (k: number) => [k, 8]],
        [fid(i, CY - radius), 's', (k: number) => [k, 0]],
        [fid(CX + radius, i), 'e', (k: number) => [8, k]],
        [fid(CX - radius, i), 'w', (k: number) => [0, k]],
      ] as const) {
        const drawn = posOf(tr, id);
        for (let k = 0; k <= 8; k += step) {
          const [gx, gy] = gAt(k);
          const ring = trueH(id, gx, gy) - RING_SINK_M;
          worst = Math.max(worst, ring - edgeAt(drawn, edge, k / 8));
        }
      }
    }
    return worst;
  }
  it('High draws the edge through every ring sample (ring never above it); Medium and High are no worse than retail', () => {
    const retail = worstDeficit('retail', 8);
    const medium = worstDeficit('medium', 8);
    const high = worstDeficit('high', 8);
    expect(retail).toBeGreaterThan(RING_SKIRT_M * 0.5); // the test world is rough enough that retail's 1x1 edge leaves a real gap
    expect(high).toBeCloseTo(-RING_SINK_M, 3);
    expect(medium).toBeLessThanOrEqual(retail + 1e-6);
    expect(high).toBeLessThanOrEqual(medium + 1e-6);
  });
});

describe('Classic keeps retail bands (the driver)', () => {
  function fakeGfx(active: string) {
    const subs = new Set<(s: GfxState) => void>();
    const st = { active };
    return {
      get: () => ({ chosen: st.active, active: st.active, effects: {}, chosenEffects: {} }) as never,
      subscribe: (fn: (s: GfxState) => void) => { subs.add(fn); return () => { subs.delete(fn); }; },
      set(a: string) { st.active = a; for (const f of [...subs]) f(this.get()); },
      subs,
    };
  }
  it('applies retail under Classic whatever the row holds, the row\'s scheme under any other tier, and follows tier changes', () => {
    const g = fakeGfx('classic');
    const calls: FarLodScheme[] = [];
    let setting: unknown = 2;
    const drv = createFarTerrainDriver(g, () => setting, () => ({ setFarLodScheme: (s) => calls.push(s) }));
    expect(drv.apply()).toBe('retail');
    g.set('medium');
    expect(calls.at(-1)).toBe('high');
    setting = 1;
    expect(drv.apply()).toBe('medium');
    g.set('classic');
    expect(calls.at(-1)).toBe('retail');
    drv.dispose();
    expect(g.subs.size).toBe(0);
  });
  it('without a gfx controller (the retail edition) it is retail', () => {
    const calls: FarLodScheme[] = [];
    const drv = createFarTerrainDriver(null, () => 2, () => ({ setFarLodScheme: (s) => calls.push(s) }));
    expect(drv.apply()).toBe('retail');
    expect(calls).toEqual(['retail']);
  });
  it('tolerates a terrain host that does not exist yet', () => {
    const drv = createFarTerrainDriver(fakeGfx('high'), () => 1, () => null);
    expect(drv.apply()).toBe('medium');
  });
});

describe('tier defaults', () => {
  it('Classic and Low are Retail (0), Medium is Medium (1), High is High (2); nothing is opt-in only', () => {
    expect([TIER_ROWS.classic, TIER_ROWS.low, TIER_ROWS.medium, TIER_ROWS.high].map((r) => r.farTerrainDetail)).toEqual([0, 0, 1, 2]);
    expect(TIER_ROW_KEYS).toContain('farTerrainDetail');
  });
  it('the row is part of a tier: moving it off the tier value reads as Custom, and every era offers it', () => {
    const vis = visibleTierRows(CLASSIC_WORLD_RULES);
    expect(vis.has('farTerrainDetail')).toBe(true);
    for (const tier of ['classic', 'low', 'medium', 'high'] as const) {
      const rows = { ...TIER_ROWS[tier] };
      expect(deriveTier(rows, tier, vis)).toBe(tier);
      expect(deriveTier({ ...rows, farTerrainDetail: ((rows.farTerrainDetail as number) + 1) % 3 }, tier, vis)).toBe('custom');
      expect(tierRowValues(tier, vis).farTerrainDetail).toBe(rows.farTerrainDetail);
    }
  });
});

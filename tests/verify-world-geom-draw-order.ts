/**
 * @ac/world-geom retailDrawOrder (N4.1): the retail client's draw order for alpha and clip geometry.
 *
 * Every expected value comes from tests/fixtures/world-geom-draw-order-golden.json, which was traced BY HAND from the
 * decompiled client (function names and addresses are cited per rule in that file) and committed before the module.
 * Nothing is computed by the module under test.
 */
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

vi.mock('three', () => { throw new Error('@ac/world-geom must not import three'); });

import {
  ALPHA_LIST_CAPACITY, CELL_FLUSH_FRACTION, CELL_FLUSH_THRESHOLD,
  SURFACE_IMMEDIATE, SURFACE_ALPHA, SURFACE_CLIP,
  ENTRY_IMMEDIATE, ENTRY_ALPHA, ENTRY_CLIP, ENTRY_LAND,
  FLUSH_BUILDING, FLUSH_CELL_THRESHOLD, FLUSH_LANDSCAPE_END, FLUSH_FRAME_END,
  landDefsGetDir, closestCellIndex, cellDrawOrder, blockDrawOrder, classifySurface,
  DrawPlan, RetailDrawPlanner,
  type DrawPart, type DrawCell, type DrawBlock, type Landscape, type IndoorCell,
} from '@ac/world-geom/retailDrawOrder.js';

const GOLDEN = JSON.parse(readFileSync(resolve(__dirname, 'fixtures/world-geom-draw-order-golden.json'), 'utf8')) as Record<string, any>;

// ---- fixture -> module inputs ---------------------------------------------------------------------------------------

const SURF: Record<string, number> = { o: SURFACE_IMMEDIATE, a: SURFACE_ALPHA, c: SURFACE_CLIP };
const surfaces = (s: string): number[] => Array.from(s, (ch) => SURF[ch]);

function toPart(p: any): DrawPart {
  return { id: p.id, sortKey: p.key, surfaces: surfaces(p.s), playerPart: p.player === true };
}
function toCell(c: any): DrawCell | null {
  if (c === null) return null;
  return {
    inView: c.inView !== false,
    landId: c.landId ?? -1,
    hasShadowObjects: c.shadow === true,
    building: c.building ? toPart(c.building) : null,
    parts: (c.parts ?? []).map(toPart),
  };
}
function toLandscape(l: any): Landscape {
  const blocks: (DrawBlock | null)[] = l.blocks.map((b: any) => (b === null ? null : { inView: b.inView, cells: b.cells.map(toCell) }));
  return {
    width: l.width, viewerBlockX: l.viewerBlock[0], viewerBlockY: l.viewerBlock[1],
    viewerCellX: l.viewerCell[0], viewerCellY: l.viewerCell[1], cellsPerSide: l.cellsPerSide, blocks,
  };
}
function toIndoor(c: any): IndoorCell {
  return { id: c.id, hasStructure: c.structure, envSurfaces: surfaces(c.env), parts: c.parts.map(toPart) };
}

/** The plan as one string: T<landId> terrain, o/a/c<id>.<surface> a draw, [<reason> ... ] one flush segment. */
function tokens(plan: DrawPlan): string {
  const REASON: Record<number, string> = { [FLUSH_BUILDING]: 'B', [FLUSH_CELL_THRESHOLD]: 'T', [FLUSH_LANDSCAPE_END]: 'L', [FLUSH_FRAME_END]: 'F' };
  const out: string[] = [];
  let f = 0;
  for (let i = 0; i < plan.count; i++) {
    if (f < plan.flushCount && plan.flushStart[f] === i) out.push(`[${REASON[plan.flushReason[f]]}`);
    const k = plan.kinds[i];
    if (k === ENTRY_LAND) out.push(`T${plan.ids[i]}`);
    else out.push(`${k === ENTRY_IMMEDIATE ? 'o' : k === ENTRY_ALPHA ? 'a' : 'c'}${plan.ids[i]}.${plan.surfaces[i]}`);
    if (f < plan.flushCount && plan.flushEnd[f] === i + 1) { out.push(']'); f++; }
  }
  return out.join(' ');
}

function run(sc: any, opts?: { alwaysDrawObjects?: boolean }): { plan: DrawPlan; landscape: Landscape | null } {
  const planner = new RetailDrawPlanner();
  const plan = new DrawPlan();
  if (sc.input.kind === 'landscape') {
    const landscape = toLandscape(sc.input);
    planner.planOutdoor(landscape, plan, opts);
    return { plan, landscape };
  }
  const landscape = sc.input.landscape ? toLandscape(sc.input.landscape) : null;
  planner.planIndoor(landscape, sc.input.cells.map(toIndoor), plan, opts);
  return { plan, landscape };
}

// ---- tests ----------------------------------------------------------------------------------------------------------

describe('retailDrawOrder: constants', () => {
  it('match the values read from the client', () => {
    expect(ALPHA_LIST_CAPACITY).toBe(GOLDEN.constants.alphaListCapacity);
    expect(CELL_FLUSH_FRACTION).toBe(GOLDEN.constants.cellFlushFraction);
    expect(CELL_FLUSH_THRESHOLD).toBe(GOLDEN.constants.cellFlushThreshold);
  });
});

describe('retailDrawOrder: LandDefs::get_dir and the closest cell', () => {
  it('get_dir answers the nine hand-read cases', () => {
    for (const c of GOLDEN.getDir.cases) expect(landDefsGetDir(c.dx, c.dy), `${c.dx},${c.dy}`).toBe(c.dir);
  });

  it('the closest cell of each Direction at n = 8', () => {
    const g = GOLDEN.closestCell;
    for (const c of g.cases) {
      expect(closestCellIndex(c.dir, g.viewerCell[0], g.viewerCell[1], g.n), c.name).toBe(g.n * c.xy[0] + c.xy[1]);
    }
  });

  it('divides the viewer cell by 8/n for a coarser grid', () => {
    const d = GOLDEN.closestCell.divisor;
    expect(closestCellIndex(d.dir, d.viewerCell[0], d.viewerCell[1], d.n)).toBe(d.n * d.xy[0] + d.xy[1]);
  });
});

describe('retailDrawOrder: land cell order inside a block (calc_draw_order)', () => {
  for (const c of GOLDEN.cellDrawOrder.cases as any[]) {
    it(c.name, () => {
      const out = new Int32Array(c.n * c.n).fill(-1);
      const count = cellDrawOrder(c.dir, c.viewerCell[0], c.viewerCell[1], c.n, out);
      expect(count).toBe(c.n * c.n);
      if (c.drawOrder) {
        expect(Array.from(out.subarray(0, count))).toEqual(c.drawOrder);
      } else {
        // The 8x8 corner case: hand-traced prefix of the generation order (nearest first = the END of the draw order) and the far end.
        const gen = Array.from(out.subarray(0, count)).reverse();
        expect(gen.slice(0, c.generationPrefix.length)).toEqual(c.generationPrefix);
        expect(out[0]).toBe(c.firstDrawn);
        expect(out[count - 1]).toBe(c.generationPrefix[0]);
        expect(new Set(out).size).toBe(c.size);
      }
    });
  }
});

describe('retailDrawOrder: block order (get_block_order)', () => {
  for (const c of GOLDEN.blockDrawOrder.cases as any[]) {
    it(c.name, () => {
      const out = new Int32Array(c.width * c.width).fill(-1);
      const count = blockDrawOrder(c.width, c.viewer[0], c.viewer[1], out);
      expect(count).toBe(c.width * c.width);
      expect(Array.from(out.subarray(0, count))).toEqual(c.drawOrder);
    });
  }
});

describe('retailDrawOrder: surface classification (DrawMesh branch structure)', () => {
  for (const c of GOLDEN.classifySurface.cases as any[]) {
    it(c.name, () => {
      const kind = classifySurface(c.mask, { alphaDelayMask: c.delayMask, multiPassAlpha: c.multiPass, immediateMode: c.immediateMode, detailSurfaceActive: c.detail, materialHasAlpha: c.material });
      expect(kind).toBe(c.kind === 'clip' ? SURFACE_CLIP : c.kind === 'alpha' ? SURFACE_ALPHA : SURFACE_IMMEDIATE);
    });
  }
});

describe('retailDrawOrder: hand-traced frames', () => {
  for (const sc of GOLDEN.scenarios as any[]) {
    it(sc.name, () => {
      const { plan, landscape } = run(sc);
      expect(tokens(plan)).toBe(sc.expected);
      expect(plan.droppedCount).toBe(0);
      if (sc.sortedInPlace && landscape) {
        // CShadowPart::insertion_sort works on the cell's own list, so the next frame starts from this order.
        const cell = landscape.blocks[0]!.cells[sc.sortedInPlace.cell]!;
        expect(cell.parts.map((p) => p.id)).toEqual(sc.sortedInPlace.ids);
      }
    });
  }

  it('cells-not-in-view with alwaysDrawObjects off draws only the in-view cell', () => {
    const sc = (GOLDEN.scenarios as any[]).find((s) => s.name === 'cells-not-in-view');
    expect(tokens(run(sc, { alwaysDrawObjects: false }).plan)).toBe(sc.expectedAlwaysDrawObjectsOff);
  });
});

describe('retailDrawOrder: flush threshold and capacity', () => {
  for (const c of GOLDEN.capacityScenarios.cases as any[]) {
    it(c.name, () => {
      // Scenario cell k is the k-th cell drawn: with n = 2 and the viewer in cell (0,0) the draw order is [3,2,1,0].
      const cells: (DrawCell | null)[] = [null, null, null, null];
      c.cells.forEach((spec: { alpha: number; clip: number }, k: number) => {
        const surf = 'a'.repeat(spec.alpha) + 'c'.repeat(spec.clip);
        cells[3 - k] = toCell({ landId: 3 - k, parts: spec.alpha + spec.clip === 0 ? [] : [{ id: 100 + k, key: 0, s: surf }] });
      });
      const landscape: Landscape = { width: 1, viewerBlockX: 0, viewerBlockY: 0, viewerCellX: 0, viewerCellY: 0, cellsPerSide: 2, blocks: [{ inView: true, cells }] };
      const plan = new DrawPlan();
      new RetailDrawPlanner().planOutdoor(landscape, plan);

      expect(plan.flushCount).toBe(c.flushes.length);
      expect(plan.droppedCount).toBe(c.dropped);
      if (c.droppedFirst) expect({ id: plan.droppedIds[0], surface: plan.droppedSurfaces[0] }).toEqual(c.droppedFirst);
      c.flushes.forEach((f: any, i: number) => {
        expect(plan.flushReason[i]).toBe(f.reason === 'T' ? FLUSH_CELL_THRESHOLD : FLUSH_FRAME_END);
        let clip = 0; let alpha = 0; let terrainBefore = 0;
        for (let e = plan.flushStart[i]; e < plan.flushEnd[i]; e++) { if (plan.kinds[e] === ENTRY_CLIP) clip++; else if (plan.kinds[e] === ENTRY_ALPHA) alpha++; }
        for (let e = 0; e < plan.flushStart[i]; e++) if (plan.kinds[e] === ENTRY_LAND) terrainBefore++;
        expect({ clip, alpha }).toEqual({ clip: f.clip, alpha: f.alpha });
        expect(terrainBefore).toBe(f.afterCell + 1);
        // Clip entries precede alpha entries inside a segment, and each list keeps its insertion order.
        let seenAlpha = false;
        for (let e = plan.flushStart[i]; e < plan.flushEnd[i]; e++) {
          if (plan.kinds[e] === ENTRY_ALPHA) seenAlpha = true; else expect(seenAlpha).toBe(false);
        }
      });
    });
  }
});

// ---- reuse, growth and the three-free guarantee ----------------------------------------------------------------------

function planScenario(planner: RetailDrawPlanner, plan: DrawPlan, sc: any): void {
  if (sc.input.kind === 'landscape') planner.planOutdoor(toLandscape(sc.input), plan);
  else planner.planIndoor(sc.input.landscape ? toLandscape(sc.input.landscape) : null, sc.input.cells.map(toIndoor), plan);
}

describe('retailDrawOrder: reuse and steady state', () => {
  it('one planner and one plan give the same tokens for every scenario, in any order, with nothing leaking between frames', () => {
    const planner = new RetailDrawPlanner();
    const plan = new DrawPlan();
    const scenarios = GOLDEN.scenarios as any[];
    const order = [...scenarios.keys()];
    for (const pass of [order, [...order].reverse(), [...order, ...order]]) {
      for (const i of pass) {
        planScenario(planner, plan, scenarios[i]);
        expect(tokens(plan), scenarios[i].name).toBe(scenarios[i].expected);
      }
    }
  });

  it('the same part draws again on the next frame (the stamp moves on)', () => {
    const landscape: Landscape = {
      width: 1, viewerBlockX: 0, viewerBlockY: 0, viewerCellX: 0, viewerCellY: 0, cellsPerSide: 1,
      blocks: [{ inView: true, cells: [toCell({ landId: 0, parts: [{ id: 3, key: 0, s: 'o' }] })] }],
    };
    const planner = new RetailDrawPlanner();
    const plan = new DrawPlan();
    planner.planOutdoor(landscape, plan);
    planner.planOutdoor(landscape, plan);
    expect(tokens(plan)).toBe('T0 o3.0');
  });

  it('keeps its arrays once warm (no growth, so no allocation, at steady state)', () => {
    const sc = (GOLDEN.scenarios as any[]).find((s) => s.name === 'building-hard-flush-before-its-draw');
    const planner = new RetailDrawPlanner();
    const plan = new DrawPlan();
    const landscape = toLandscape(sc.input);
    planner.planOutdoor(landscape, plan);
    const arrays = (): unknown[] => [plan.ids, plan.surfaces, plan.kinds, plan.flushStart, plan.flushEnd, plan.flushReason, plan.droppedIds, plan.droppedSurfaces];
    const held = arrays();
    for (let i = 0; i < 20; i++) planner.planOutdoor(landscape, plan);
    arrays().forEach((a, k) => expect(a).toBe(held[k]));
  });

  it('grows its id stamps for large part ids and still dedupes', () => {
    const landscape: Landscape = {
      width: 1, viewerBlockX: 0, viewerBlockY: 0, viewerCellX: 0, viewerCellY: 0, cellsPerSide: 2,
      blocks: [{ inView: true, cells: [null, null, toCell({ landId: 2, parts: [{ id: 900000, key: 0, s: 'o' }] }), toCell({ landId: 3, parts: [{ id: 900000, key: 0, s: 'o' }] })] }],
    };
    const plan = new DrawPlan();
    new RetailDrawPlanner().planOutdoor(landscape, plan);
    expect(tokens(plan)).toBe('T3 o900000.0 T2');
  });

  it('starts a clean frame after one that threw part-way', () => {
    const planner = new RetailDrawPlanner();
    const plan = new DrawPlan();
    const poisoned: DrawPart = { id: 1, sortKey: 0, get surfaces(): number[] { throw new Error('boom'); } };
    const aborted: Landscape = {
      width: 1, viewerBlockX: 0, viewerBlockY: 0, viewerCellX: 0, viewerCellY: 0, cellsPerSide: 2,
      blocks: [{ inView: true, cells: [null, null, toCell({ landId: 2, parts: [] }), toCell({ landId: 3, parts: [{ id: 5, key: 0, s: 'ac' }] })] }],
    };
    aborted.blocks[0]!.cells[2]!.parts.push(poisoned);
    expect(() => planner.planOutdoor(aborted, plan)).toThrow('boom');
    const sc = (GOLDEN.scenarios as any[]).find((s) => s.name === 'frame-end-flush-clip-then-alpha');
    planScenario(planner, plan, sc);
    expect(tokens(plan)).toBe(sc.expected);
  });

  it('a viewer block outside the grid orders nothing', () => {
    expect(blockDrawOrder(3, 3, 0, new Int32Array(9))).toBe(0);
    expect(blockDrawOrder(3, 0, -1, new Int32Array(9))).toBe(0);
  });
});

describe('retailDrawOrder: ring walk properties (derived from the traced rule, over every start)', () => {
  it('every cell order is a permutation that ends at the closest cell and never moves back toward it', () => {
    for (const n of [1, 2, 4, 8]) {
      for (let dir = 0; dir <= 8; dir++) {
        for (let vx = 0; vx < 8; vx++) {
          for (let vy = 0; vy < 8; vy++) {
            const out = new Int32Array(n * n);
            expect(cellDrawOrder(dir, vx, vy, n, out)).toBe(n * n);
            expect(new Set(out).size).toBe(n * n);
            const closest = closestCellIndex(dir, vx, vy, n);
            expect(out[n * n - 1]).toBe(closest);
            let prev = Infinity;
            for (let k = 0; k < n * n; k++) {
              const d = Math.max(Math.abs(Math.trunc(out[k] / n) - Math.trunc(closest / n)), Math.abs((out[k] % n) - (closest % n)));
              expect(d).toBeLessThanOrEqual(prev);
              prev = d;
            }
          }
        }
      }
    }
  });

  it('every block order is a permutation that ends at the viewer block', () => {
    for (let w = 1; w <= 9; w++) {
      for (let x = 0; x < w; x++) {
        for (let y = 0; y < w; y++) {
          const out = new Int32Array(w * w);
          expect(blockDrawOrder(w, x, y, out)).toBe(w * w);
          expect(new Set(out).size).toBe(w * w);
          expect(out[w * w - 1]).toBe(w * x + y);
        }
      }
    }
  });
});

describe('retailDrawOrder: IndoorCell.withLandscape (the indoor frame\'s other buildings)', () => {
  // One landscape cell with terrain land id 7 and a part 100 that has an opaque and an alpha surface; cell 1 is the viewer's (structure 'o', part 201), cell 2 another building's
  // (structure 'o', part 202 with an alpha surface). Expected by hand from the rule: the withLandscape cell is planned after the landscape and BEFORE the landscape flush
  // (so its alpha entry is flushed with the landscape's), the viewer's cell after it, and `cellStart` is the entry index where the viewer's cells begin.
  const land = (): Landscape => toLandscape({
    width: 1, viewerBlock: [0, 0], viewerCell: [0, 0], cellsPerSide: 1,
    blocks: [{ inView: true, cells: [{ landId: 7, parts: [{ id: 100, key: 0, s: 'oa' }] }] }],
  });
  const cell = (id: number, partId: number, parts: string, withLandscape?: boolean): IndoorCell => ({ id, hasStructure: true, envSurfaces: surfaces('o'), parts: [toPart({ id: partId, key: 0, s: parts })], ...(withLandscape === undefined ? {} : { withLandscape }) });

  it('with a landscape: landscape, the withLandscape cell, the landscape flush, then the viewer\'s cell; cellStart is where the viewer\'s begin', () => {
    const planner = new RetailDrawPlanner(), plan = new DrawPlan();
    planner.planIndoor(land(), [cell(1, 201, 'o'), cell(2, 202, 'oa', true)], plan);
    // each phase walks its cells' structures, then their parts; the alpha entry of the other building's part is flushed WITH the landscape's, before the viewer's cell is planned
    expect(tokens(plan)).toBe('T7 o100.0 o2.0 o202.0 [L a100.1 a202.1 ] o1.0 o201.0');
    expect(plan.cellStart).toBe(6); // T7, o100.0, o2.0, o202.0, then the flush's a100.1 and a202.1: the viewer's cell starts at entry 6
  });

  it('without a landscape the flag is ignored: every cell is a viewer cell and cellStart is 0', () => {
    const planner = new RetailDrawPlanner(), plan = new DrawPlan();
    planner.planIndoor(null, [cell(1, 201, 'o'), cell(2, 202, 'oa', true)], plan);
    expect(plan.cellStart).toBe(0);
    expect(tokens(plan)).toBe('o2.0 o1.0 o202.0 o201.0 [F a202.1 ]'); // all structures (list end first), then all parts
  });

  it('no flagged cell: the plan is what it was before the flag existed', () => {
    const planner = new RetailDrawPlanner(), plan = new DrawPlan();
    planner.planIndoor(land(), [cell(1, 201, 'o'), cell(2, 202, 'oa')], plan);
    expect(tokens(plan)).toBe('T7 o100.0 [L a100.1 ] o2.0 o1.0 o202.0 o201.0 [F a202.1 ]');
  });
});

describe('retailDrawOrder: three-free', () => {
  it('the world-geom package declares no three dependency', () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '..', 'packages/world-geom/package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      expect(Object.keys(pkg[field] ?? {})).not.toContain('three');
    }
  });

  it('plans a frame with three mocked to throw', () => {
    // The module was imported at the top of this file under a mock of `three` that throws.
    const sc = (GOLDEN.scenarios as any[])[0];
    expect(tokens(run(sc).plan)).toBe(sc.expected);
  });
});

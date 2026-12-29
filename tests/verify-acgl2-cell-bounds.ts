/**
 * `World.cellBounds` on a small built world (no dats): the bounds follow parts that move, shrink after a removal, start from what is already filed, and are cleared
 * with their block; the draw lists stay the lists without bounds.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, REC_INTS, type World } from '../packages/acgl2/src/index.js';
import { BOUND_LISTS_PER_BLOCK, BOUND_MARGIN, BOUND_TIDY_FRAMES } from '../packages/acgl2/src/world/CellBounds.js';
import { World as WorldClass } from '../packages/acgl2/src/world/World.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { CELL_BOUNDS_DREAMWEAVE_DEFAULT, cellBoundsOn, setCellBoundsOverride } from '../packages/renderer/src/dreamweave/perf/cellBounds.js';

const BX = 0x0a, BY = 0x0b, OX = BX * 192, OZ = BY * 192;
/** The middle of the block's first cell, and its list on slot 0. */
const X = OX + 12, Z = OZ + 12;

function build(): { r: Rig; w: World; rec: ReturnType<typeof makeRec>; chain: number } {
  const r = rig();
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE])]); // sphere radius 1 about the part origin
  const w = r.w;
  expect(w.addBlock(blockId(BX, BY))).toBe(0);
  return { r, w, chain, rec: makeRec(0x02000001, [chain]) };
}
const drawn = (w: World): number[] => Array.from({ length: w.opaqueCount }, (_, k) => w.opaqueList[k * REC_INTS + 2]).sort((a, b) => a - b);
const boxOf = (w: World, h: number): number[] => { const b = new Float64Array(6); expect(w.cellBoundsOf(h, b)).toBe(true); return Array.from(b); };
/** Looking level along +z from ten metres in front of (X, y, Z): the ground of the cell is far below the view when y is large. */
const facing = (y: number): ReturnType<typeof frame> => frame([X, y, Z - 10]);

describe('acgl2 cell bounds', () => {
  it('keeps the two list counts equal', () => {
    expect(BOUND_LISTS_PER_BLOCK).toBe(WorldClass.CELLS_PER_BLOCK);
  });

  it.each([['re-filed', false], ['kept by the padded filing', true]])('follows a part that moves out of its cell bound and stays in the cell (%s)', (_name, padded) => {
    const { w, rec } = build();
    w.cellBounds = true;
    w.dyn!.paddedFiling = padded;
    const h = w.dyn!.addObject(rec);
    w.dyn!.setObjectPose(h, matrix(X, 1, Z));
    w.cull(facing(1));
    expect(drawn(w)).toHaveLength(1);
    w.dyn!.setObjectPose(h, matrix(X, 90, Z)); // straight up: the same cell list, far outside the box it had
    w.cull(facing(90));
    expect(drawn(w)).toHaveLength(1);
    expect(boxOf(w, 0)[4]).toBeGreaterThanOrEqual(91);
  });

  it('shrinks a bound after a removal, within the tidy interval', () => {
    const { w, rec } = build();
    w.cellBounds = true;
    const low = w.dyn!.addObject(rec), high = w.dyn!.addObject(rec);
    w.dyn!.setObjectPose(low, matrix(X, 1, Z));
    w.dyn!.setObjectPose(high, matrix(X, 90, Z));
    expect(boxOf(w, 0)[4]).toBeCloseTo(91 + BOUND_MARGIN, 3);
    w.dyn!.removeObject(high);
    for (let k = 0; k < BOUND_TIDY_FRAMES; k++) w.cull(facing(1));
    const after = boxOf(w, 0);
    expect(after[4]).toBeCloseTo(2 + BOUND_MARGIN, 3);
    expect(drawn(w)).toHaveLength(1);
    const block = new Float64Array(6);
    w.blockBoundsOf(0, block);
    expect(block[4]).toBeCloseTo(2 + BOUND_MARGIN, 3);
  });

  it('skips a cell and a whole block whose parts are off screen, and keeps them when the switch is off', () => {
    const { w, chain } = build();
    w.addPart(0, chain, matrix(X, 1, Z), X, 1, Z);
    const up = facing(90); // the padded sphere reaches this view, the part does not
    w.cull(up);
    expect(w.stats.cellsWalked).toBe(1);
    expect(w.stats.partsTested).toBe(1);
    w.cellBounds = true; // fitted from what is already filed
    w.cull(up);
    expect(w.stats.cellsWalked).toBe(0);
    expect(w.stats.partsTested).toBe(0);
    w.cull(facing(1));
    expect(drawn(w)).toHaveLength(1);
    w.cellBounds = false;
    expect(w.cellBoundsOf(0, new Float64Array(6))).toBe(false);
    w.cull(up);
    expect(w.stats.partsTested).toBe(1);
  });

  it('fits the bounds again from the lists when the switch comes back after moves made while it was off', () => {
    const { w, rec } = build();
    w.cellBounds = true;
    const h = w.dyn!.addObject(rec);
    w.dyn!.setObjectPose(h, matrix(X, 1, Z));
    w.cellBounds = false;
    w.dyn!.setObjectPose(h, matrix(X, 90, Z));
    w.cellBounds = true;
    expect(boxOf(w, 0)[4]).toBeCloseTo(91 + BOUND_MARGIN, 3);
    w.cull(facing(90));
    expect(drawn(w)).toHaveLength(1);
  });

  it('forgets a removed block: the next block on the slot starts with empty bounds', () => {
    const { w, chain } = build();
    w.cellBounds = true;
    w.addPart(0, chain, matrix(X, 50, Z), X, 50, Z);
    w.removeBlock(blockId(BX, BY));
    expect(w.addBlock(blockId(BX + 4, BY))).toBe(0);
    const box = boxOf(w, 0);
    expect(box[0]).toBe(Infinity);
    expect(box[3]).toBe(-Infinity);
  });

  it('gives a sphere that is not finite bounds that hold everything, so the part is still tested by its own sphere', () => {
    const { w, chain } = build();
    w.cellBounds = true;
    w.addPart(0, chain, matrix(X, NaN, Z), X, 1, Z);
    expect(boxOf(w, 0)).toEqual([-Infinity, -Infinity, -Infinity, Infinity, Infinity, Infinity]);
    w.cull(facing(1));
    const withBounds = drawn(w);
    w.cellBounds = false;
    w.cull(facing(1));
    expect(withBounds).toEqual(drawn(w));
    expect(withBounds).toHaveLength(1);
  });

  it('Acgl2.setCellBounds, what the host calls, turns the world bounds on and off', () => {
    const r = rig();
    expect(r.w.cellBounds).toBe(false);
    r.a.setCellBounds(true);
    expect(r.w.cellBounds).toBe(true);
    r.a.setCellBounds(false);
    expect(r.w.cellBounds).toBe(false);
  });

  it('page switch: a live override decides, and null hands it back', () => {
    expect(CELL_BOUNDS_DREAMWEAVE_DEFAULT).toBe(true);
    const page = cellBoundsOn();
    setCellBoundsOverride(!page);
    expect(cellBoundsOn()).toBe(!page);
    setCellBoundsOverride(null);
    expect(cellBoundsOn()).toBe(page);
  });
});

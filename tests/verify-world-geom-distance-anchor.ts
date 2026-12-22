/**
 * The distance anchor (world-geom/distanceAnchor.ts): the block anchor's Schmitt trigger, the teleport reset, the two band helpers, and the host's frame input carrying the anchor.
 */
import { describe, expect, it } from 'vitest';
import { BlockAnchor, band, levelWithBand, distanceAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';

const B = 192;

describe('BlockAnchor: the per-axis Schmitt trigger', () => {
  it('the first update places the anchor on the character block (epoch 1) and puts the position at the block centre', () => {
    const a = new BlockAnchor();
    expect(a.placed).toBe(false);
    a.update(5 * B + 10, 7 * B + 20);
    expect(a.placed).toBe(true);
    expect([a.bx, a.by, a.epoch]).toEqual([5, 7, 1]);
    expect(Array.from(a.pos)).toEqual([5.5 * B, 0, 7.5 * B]);
    expect(Array.from(a.block)).toEqual([5, 7]);
  });

  it('oscillating +/-(H-1) m across a block line gives 0 anchor moves after the first placement, on both axes', () => {
    const a = new BlockAnchor(); // H = 48
    a.update(5 * B - 1, 9 * B - 1); // the end of block (4, 8)
    const e = a.epoch;
    for (let i = 0; i < 200; i++) {
      const o = i % 2 === 0 ? 47 : -47;
      a.update(5 * B + o, 9 * B + o);
    }
    expect(a.moves).toBe(0);
    expect([a.bx, a.by, a.epoch]).toEqual([4, 8, e]);
  });

  it('H+1 m past the line moves the anchor exactly once, and coming back by the same distance does not move it again until H+1 the other way', () => {
    const a = new BlockAnchor();
    a.update(5 * B - 1, 3 * B + 96);
    a.update(5 * B + 49, 3 * B + 96);
    expect([a.bx, a.by, a.moves]).toEqual([5, 3, 1]);
    for (let i = 0; i < 50; i++) { a.update(5 * B - 47, 3 * B + 96); a.update(5 * B + 60, 3 * B + 96); }
    expect(a.moves).toBe(1);
    a.update(5 * B - 49, 3 * B + 96); // H+1 back inside block 4
    expect([a.bx, a.moves]).toEqual([4, 2]);
  });

  it('exactly H m past the line does not move (the depth must exceed H); the y axis works the same', () => {
    const a = new BlockAnchor();
    a.update(10, 10);
    a.update(10, B + 48);
    expect([a.by, a.moves]).toEqual([0, 0]);
    a.update(10, B + 48.5);
    expect([a.by, a.moves]).toEqual([1, 1]);
  });

  it('a 2-block step follows at once without an epoch bump; a 3-block jump resets and bumps the epoch', () => {
    const a = new BlockAnchor();
    a.update(10 * B + 96, 10 * B + 96);
    const e = a.epoch;
    a.update(12 * B + 5, 10 * B + 96); // two blocks, 5 m in: the character crossed a whole block
    expect([a.bx, a.epoch]).toEqual([12, e]);
    a.update(15 * B + 5, 10 * B + 96); // three blocks
    expect([a.bx, a.by, a.epoch]).toEqual([15, 10, e + 1]);
    a.update(15 * B + 5, 4 * B + 5); // six blocks on y alone
    expect([a.by, a.epoch]).toEqual([4, e + 2]);
  });

  it('a non-finite position is ignored', () => {
    const a = new BlockAnchor();
    a.update(NaN, 0);
    expect(a.placed).toBe(false);
    a.update(5, 5);
    a.update(Infinity, 5);
    expect([a.bx, a.by, a.epoch]).toEqual([0, 0, 1]);
  });
});

describe('band', () => {
  it('is in at rIn exactly, out just past rOut, and keeps the previous state between', () => {
    expect(band(false, 10, 10, 14)).toBe(true);
    expect(band(true, 14, 10, 14)).toBe(true);
    expect(band(true, 14.0001, 10, 14)).toBe(false);
    expect(band(false, 12, 10, 14)).toBe(false);
    expect(band(true, 12, 10, 14)).toBe(true);
    expect(band(false, 10.0001, 10, 14)).toBe(false);
    expect(band(false, 0, 10, 14)).toBe(true);
  });
});

describe('levelWithBand', () => {
  const T = [100, 200, 300]; // levels 0..3
  it('keeps the previous level until d is MORE than h past the boundary', () => {
    expect(levelWithBand(0, 100, T, 5)).toBe(0);
    expect(levelWithBand(0, 105, T, 5)).toBe(0);
    expect(levelWithBand(0, 105.5, T, 5)).toBe(1);
    expect(levelWithBand(1, 95, T, 5)).toBe(1);
    expect(levelWithBand(1, 94.5, T, 5)).toBe(0);
  });
  it('takes several levels at once when d is far past, in either direction, and clamps at level 0 and the last level', () => {
    expect(levelWithBand(0, 1000, T, 5)).toBe(3);
    expect(levelWithBand(3, 0, T, 5)).toBe(0);
    expect(levelWithBand(3, 10000, T, 5)).toBe(3);
    expect(levelWithBand(0, -5, T, 5)).toBe(0);
    expect(levelWithBand(-4, 150, T, 0)).toBe(1);
    expect(levelWithBand(9, 150, T, 0)).toBe(1);
  });
  it('with h 0 it is the plain threshold rule; no thresholds is one level; NaN keeps the level', () => {
    expect(levelWithBand(0, 100, T, 0)).toBe(0);
    expect(levelWithBand(0, 100.01, T, 0)).toBe(1);
    expect(levelWithBand(0, 50, [], 5)).toBe(0);
    expect(levelWithBand(2, NaN, T, 5)).toBe(2);
  });
  it('a jittering distance inside the band never flips the level', () => {
    let lvl = 1;
    for (let i = 0; i < 100; i++) lvl = levelWithBand(lvl, 200 + (i % 2 === 0 ? 4 : -4), T, 5);
    expect(lvl).toBe(1);
  });
});

describe('the frame input carries the anchor', () => {
  const mk = (anchor?: BlockAnchor) => new FrameInputBuilder({ camera: cameraRecordOf(), ...(anchor ? { anchor } : {}), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
  it('writes anchorPos and anchorBlock each frame once the anchor is placed, follows it when it moves, and carries none before', () => {
    const a = new BlockAnchor();
    const b = mk(a);
    const f0 = b.build(true);
    expect(f0.anchorPos).toBeUndefined();
    expect(f0.anchorBlock).toBeUndefined();
    a.update(5 * B + 10, 6 * B + 10);
    const f1 = b.build(true);
    expect(Array.from(f1.anchorPos!)).toEqual([5.5 * B, 0, 6.5 * B]);
    expect(Array.from(f1.anchorBlock!)).toEqual([5, 6]);
    a.update(9 * B + 10, 6 * B + 10);
    const f2 = b.build(true);
    expect(f2).toBe(f1); // the same reused object and arrays
    expect(Array.from(f2.anchorPos!)).toEqual([9.5 * B, 0, 6.5 * B]);
    expect(Array.from(f2.anchorBlock!)).toEqual([9, 6]);
    expect(f2.anchorPos).not.toBe(a.pos); // a copy: acgl2 cannot write the anchor
  });
  it('without a given anchor it reads the shared one the host writes', () => {
    const b = mk();
    distanceAnchor.update(3 * B + 1, 4 * B + 1);
    const f = b.build(true);
    expect(Array.from(f.anchorBlock!)).toEqual([distanceAnchor.bx, distanceAnchor.by]);
  });
});

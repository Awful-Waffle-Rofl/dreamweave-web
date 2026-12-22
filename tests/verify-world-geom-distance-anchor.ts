/**
 * The distance anchor (world-geom/distanceAnchor.ts): the block anchor's Schmitt trigger, the teleport reset, the two band helpers, and the host's frame input carrying the anchor.
 */
import { describe, expect, it } from 'vitest';
import { BlockAnchor, band, levelWithBand, distanceAnchor, stepDistanceAnchor } from '../packages/world-geom/src/distanceAnchor.js';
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

describe('the character position', () => {
  it('anchorChar is exact every update while the anchor block has not moved, and the frame input copies it', () => {
    const a = new BlockAnchor();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), anchor: a, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    expect(b.build(true).anchorChar).toBeUndefined();
    a.update(5 * B - 1, 3 * B + 96, 12.5);
    a.update(5 * B + 20.25, 3 * B + 96.5, 13.75); // over the line but inside the hysteresis
    expect([a.bx, a.by, a.moves]).toEqual([4, 3, 0]);
    const f = b.build(true);
    expect(Array.from(f.anchorChar!)).toEqual([5 * B + 20.25, 13.75, 3 * B + 96.5]);
    expect(Array.from(f.anchorBlock!)).toEqual([4, 3]);
    expect(f.anchorChar).not.toBe(a.char);
  });
});

describe('reset', () => {
  it('unplaces the anchor, bumps the epoch once, and the frame input carries none; a relogin places it in a new epoch', () => {
    const a = new BlockAnchor();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), anchor: a, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    a.update(100, 100);
    const e = a.epoch;
    a.reset(); a.reset();
    expect([a.placed, a.epoch]).toEqual([false, e + 1]);
    const f = b.build(true);
    expect([f.anchorPos, f.anchorBlock, f.anchorChar]).toEqual([undefined, undefined, undefined]);
    a.update(100, 100);
    expect([a.placed, a.epoch]).toEqual([true, e + 2]);
  });
});

describe('stepDistanceAnchor (the host step)', () => {
  const on = { gameStarted: true, mapView: false, x: 5 * B + 10, feetY: 7, z: 2 * B + 10 };
  const mk = (a: BlockAnchor) => new FrameInputBuilder({ camera: cameraRecordOf(), anchor: a, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
  it('feeds the anchor from the character, feet y included', () => {
    const a = new BlockAnchor();
    stepDistanceAnchor(a, on);
    expect([a.bx, a.by]).toEqual([5, 2]);
    expect(Array.from(a.char)).toEqual([5 * B + 10, 7, 2 * B + 10]);
  });
  it('with the world down it resets once (a relogin is a new epoch); with it up again it places', () => {
    const a = new BlockAnchor();
    stepDistanceAnchor(a, on);
    const e = a.epoch;
    stepDistanceAnchor(a, { ...on, gameStarted: false });
    stepDistanceAnchor(a, { ...on, gameStarted: false });
    expect([a.placed, a.epoch]).toEqual([false, e + 1]);
    stepDistanceAnchor(a, on);
    expect([a.placed, a.epoch]).toEqual([true, e + 2]);
  });
  it('Map View hides the anchor from the frame input; closing it restores it with no epoch bump while the character stayed near', () => {
    const a = new BlockAnchor(); const b = mk(a);
    stepDistanceAnchor(a, on);
    const e = a.epoch;
    stepDistanceAnchor(a, { ...on, mapView: true, x: on.x + 30 });
    const hidden = b.build(true);
    expect([hidden.anchorPos, hidden.anchorBlock, hidden.anchorChar]).toEqual([undefined, undefined, undefined]);
    stepDistanceAnchor(a, { ...on, x: on.x + 30 });
    const back = b.build(true);
    expect(Array.from(back.anchorBlock!)).toEqual([5, 2]);
    expect(a.epoch).toBe(e);
  });
  it('a Map View session in which the character moved more than 2 blocks restores the anchor in a new epoch', () => {
    const a = new BlockAnchor();
    stepDistanceAnchor(a, on);
    const e = a.epoch;
    stepDistanceAnchor(a, { ...on, mapView: true });
    stepDistanceAnchor(a, { ...on, mapView: true, x: 20 * B + 5 });
    stepDistanceAnchor(a, { ...on, x: 20 * B + 5 });
    expect([a.bx, a.epoch]).toEqual([20, e + 1]);
  });
});

describe('BlockAnchor: edge geometry table', () => {
  // [start x, start z, then x, z, expected block after, expected moves]
  const rows: Array<[string, number, number, number, number, number, number, number]> = [
    ['negative coordinates are block -1, and 47 m back over the line to block 0 does not move', -10, 10, 47, 10, -1, 0, 0],
    ['negative coordinates: 49 m into block 0 moves', -10, 10, 49, 10, 0, 0, 1],
    ['block 0 at the origin', 0, 0, 5, 5, 0, 0, 0],
    ['the diagonal corner: 47 m past on both axes does not move', B - 1, B - 1, B + 47, B + 47, 0, 0, 0],
    ['the diagonal corner: 49 m past on both axes moves both axes in one move', B - 1, B - 1, B + 49, B + 49, 1, 1, 1],
    ['the diagonal corner: only one axis past the hysteresis moves only that axis', B - 1, B - 1, B + 49, B + 10, 1, 0, 1],
    ['a 2-block step on x with y inside the hysteresis: x follows at once, y stays', 10, B - 1, 2 * B + 5, B + 20, 2, 0, 1],
    ['the high edge: block 255 to 256 needs the hysteresis too', 255 * B + 190, 10, 256 * B + 30, 10, 255, 0, 0],
    ['the high edge: 49 m into block 256 moves', 255 * B + 190, 10, 256 * B + 49, 10, 256, 0, 1],
  ];
  for (const [name, x0, z0, x1, z1, bx, by, moves] of rows) {
    it(name, () => {
      const a = new BlockAnchor();
      a.update(x0, z0);
      a.update(x1, z1);
      expect([a.bx, a.by, a.moves]).toEqual([bx, by, moves]);
    });
  }
});

describe('BlockAnchor: the character is never more than one block from the anchor block', () => {
  /** mulberry32: a small seeded stream, so a failure replays. */
  const rng = (seed: number): (() => number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (const seed of [1, 7, 2026]) {
    it(`seed ${seed}: 50000 random-walk steps of at most 15 m with teleports (1 to 5 blocks) keep the character's block within +/-1 of the anchor block per axis`, () => {
      const r = rng(seed);
      const a = new BlockAnchor();
      let x = 5 * B + 100, z = -3 * B + 40; // negative blocks too
      a.update(x, z);
      let teleports = 0, apart = 0, worst = 0;
      for (let i = 0; i < 50_000; i++) {
        if (r() < 0.004) { // a teleport: 1..5 blocks away on each axis (some of them within the 2-block rule, some past it), either direction
          x += (r() < 0.5 ? -1 : 1) * (1 + r() * 4) * B; z += (r() < 0.5 ? -1 : 1) * (1 + r() * 4) * B; teleports++;
        } else {
          const ang = r() * 2 * Math.PI, len = r() * 15;
          x += Math.cos(ang) * len; z += Math.sin(ang) * len;
        }
        a.update(x, z);
        const dx = Math.abs(Math.floor(x / B) - a.bx), dz = Math.abs(Math.floor(z / B) - a.by);
        if (dx > worst) worst = dx;
        if (dz > worst) worst = dz;
        if (dx + dz > 0) apart++;
        expect(dx <= 1 && dz <= 1, `step ${i} at (${x.toFixed(1)}, ${z.toFixed(1)}): character block off the anchor by (${dx}, ${dz})`).toBe(true);
      }
      // the walk really used the hysteresis, the moves and the resets (so the bound is not satisfied by a walk that never leaves a block)
      expect(apart, 'the character spent steps in a block next to the anchor block').toBeGreaterThan(500);
      expect(worst).toBe(1);
      expect(a.moves).toBeGreaterThan(5);
      expect(teleports).toBeGreaterThan(100);
      expect(a.epoch).toBeGreaterThan(1);
    });
  }
});

describe('levelWithBand: odd previous levels', () => {
  const T = [100, 200, 300];
  it('NaN previous level takes the plain level for d, a fractional one is clamped and rounded', () => {
    expect(levelWithBand(NaN, 250, T, 5)).toBe(2);
    expect(levelWithBand(NaN, 50, T, 5)).toBe(0);
    expect(levelWithBand(NaN, 999, T, 5)).toBe(3);
    expect(levelWithBand(1.4, 150, T, 5)).toBe(1);
    expect(levelWithBand(1.6, 250, T, 5)).toBe(2);
    expect(levelWithBand(2.6, 250, T, 100)).toBe(3);
    expect(levelWithBand(-0.4, 50, T, 5)).toBe(0);
  });
});

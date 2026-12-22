/**
 * Distance rule P7, glow lights: the nearest-8 pick measures from the CHARACTER (not the camera), with a band on the 96 m sphere edge and membership hysteresis on the ranking.
 *
 * The trigger was the owner's rule: turning in place must not change what is drawn, and the chase camera sits on a boom up to 10 m behind the character. Every test drives the real
 * `GlowIndex.fill` into a real `LightTable` (positions read back in world coordinates) with the anchor the host writes (`FrameInput.anchorChar`).
 *
 *   1. a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom: the pick is the same set at every yaw (with the anchor); without it the pick moves (positive control);
 *   2. the 96 m edge walk: a light comes in exactly where the plain rule says (not later) and goes out only 5 m further; jitter inside the gap changes nothing;
 *   3. the ranking: an incumbent keeps its slot against a challenger less than 5 m closer, loses it to one more than 5 m closer; jitter around the 8th place does not churn the set;
 *   4. no anchor (Map View, before login) is the camera rule exactly, and an index rebuild (a block loading) keeps the lights' memory.
 */
import { describe, expect, it } from 'vitest';
import { GLOW_OFFSET, LightTable } from '../packages/acgl2/src/gl/Lights.js';
import { GLOW_FLOATS, GlowIndex, MAX_EDGE_DISTANCE } from '../packages/acgl2/src/world/GlowLights.js';
import { FX_GAP_M } from '../packages/world-geom/src/fxDistance.js';

const lamp = (x: number, y: number, z: number, range = 8): number[] => [x, y, z, 1, 0.5, 0.25, range];
const rec = (...lamps: number[][]): Float64Array => Float64Array.from(lamps.flat());

/** Pick once; the x of every picked light (the table's camera is the origin, so positions are the world's), in pick order. */
function pick(ix: GlowIndex, cam: readonly number[], anchor?: readonly number[]): number[] {
  const t = new LightTable();
  t.reset([0, 0, 0]);
  const n = ix.fill(t, cam, 1, anchor);
  const f = new Float32Array(t.bytes.buffer);
  return Array.from({ length: n }, (_, i) => f[(GLOW_OFFSET >> 2) + i * 8]);
}

const C = [1000, 3, 1000];
/** The camera `boom` m behind the character at `yawDeg`, 1.5 m up. */
const camAt = (yawDeg: number, boom: number, char = C): number[] => { const y = (yawDeg * Math.PI) / 180; return [char[0] - Math.sin(y) * boom, char[1] + 1.5, char[2] - Math.cos(y) * boom]; };

/** Lamps on rings around the character: three rings of lights, so which 8 are nearest depends on where the measuring point is. */
const RING: number[][] = Array.from({ length: 24 }, (_, k) => {
  const a = (k / 24) * Math.PI * 2, r = 12 + ((k * 7) % 24) * 0.9;
  return lamp(C[0] + Math.cos(a) * r, C[1] + 2, C[2] + Math.sin(a) * r, 4 + (k % 4));
});
function ring(): GlowIndex {
  const ix = new GlowIndex();
  ix.setBlock(1, rec(...RING));
  return ix;
}
/** The plain rule worked out directly: the 8 lights with the smallest sphere edge from `cam` (then centre distance, then x), within MAX_EDGE_DISTANCE. */
function brute(lamps: number[][], cam: readonly number[]): number[] {
  const r = lamps.filter((l) => l[6] > 0).map((l) => { const d = Math.hypot(l[0] - cam[0], l[1] - cam[1], l[2] - cam[2]); return { x: l[0], d, e: d > l[6] ? d - l[6] : 0 }; }).filter((l) => l.e <= MAX_EDGE_DISTANCE);
  return r.sort((a, b) => a.e - b.e || a.d - b.d || a.x - b.x).slice(0, 8).map((l) => l.x);
}

describe('glow lights: a yaw sweep at a fixed character position', () => {
  for (const boom of [2.9, 10]) {
    it(`camera on a ${boom} m boom: the same 8 lights at every yaw (anchored); the camera rule picks different ones (positive control)`, () => {
      const ix = ring();
      const sets = new Set<string>(), ctl = new Set<string>();
      for (let yaw = 0; yaw < 360; yaw += 5) {
        sets.add(pick(ix, camAt(yaw, boom), C).join(','));
        ctl.add(pick(ix, camAt(yaw, boom)).join(','));
      }
      expect(sets.size, 'anchored').toBe(1);
      expect(ctl.size, 'control: the camera measures').toBeGreaterThan(1);
      expect(pick(ix, camAt(0, boom), C)).toHaveLength(8);
    });
  }
});

describe('glow lights: the 96 m edge', () => {
  const R = 8; // range: the sphere edge is the centre distance less 8
  /** One lamp at x = 0 .. the character `edge` m from its sphere along +x; true when it is picked. */
  const picked = (ix: GlowIndex, edge: number, anchored: boolean): boolean => {
    const ch = [-(edge + R), 0, 0];
    const cam = [ch[0] - 10, 1.5, 0];
    return pick(ix, anchored ? cam : ch, anchored ? ch : undefined).length === 1;
  };
  const one = (): GlowIndex => { const ix = new GlowIndex(); ix.setBlock(1, rec(lamp(0, 0, 0, R))); return ix; };

  it('coming in: picked at exactly the plain rule (edge <= 96), never later; going out: only past 96 + 5', () => {
    const ix = one(), ctl = one();
    for (let e = 120; e >= 80; e -= 0.25) expect(picked(ix, e, true), `coming in at ${e}`).toBe(picked(ctl, e, false)); // the first, plain, arrival
    expect(picked(ix, MAX_EDGE_DISTANCE, true)).toBe(true);
    expect(picked(ix, MAX_EDGE_DISTANCE + 0.25, true), 'held in the band').toBe(true);
    expect(picked(ix, MAX_EDGE_DISTANCE + FX_GAP_M, true), 'still in at the gap itself').toBe(true);
    expect(picked(ix, MAX_EDGE_DISTANCE + FX_GAP_M + 0.25, true), 'out past it').toBe(false);
    expect(picked(ix, MAX_EDGE_DISTANCE + 0.25, true), 'out stays out until the plain edge').toBe(false);
    expect(picked(ix, MAX_EDGE_DISTANCE, true), 'in again exactly at the plain edge').toBe(true);
  });
  it('a light first seen inside the band is out, as today', () => {
    const ix = one();
    expect(picked(ix, MAX_EDGE_DISTANCE + 3, true)).toBe(false);
  });
  it('jitter inside the gap: no change (anchored); the plain rule flips every frame (control)', () => {
    const ix = one(), ctl = one();
    picked(ix, MAX_EDGE_DISTANCE - 1, true);
    let flips = 0, cflips = 0, last = true, clast = true;
    for (let i = 0; i < 100; i++) {
      const e = i % 2 ? MAX_EDGE_DISTANCE - 1 : MAX_EDGE_DISTANCE + 3;
      const a = picked(ix, e, true), c = picked(ctl, e, false);
      if (a !== last) flips++; if (c !== clast) cflips++;
      last = a; clast = c;
    }
    expect(flips).toBe(0);
    expect(cflips).toBeGreaterThan(90);
  });
});

describe('glow lights: the ranking has membership hysteresis', () => {
  /** 8 lights on a line at x = 10, 20, .. 80 (range 1) and a challenger in a second block; the character on the line, so distances are plain differences. */
  const has = (xs: number[], x: number): boolean => xs.includes(x);

  it('an incumbent (80 m) keeps its slot against a challenger less than 5 m closer, loses it to one more than 5 m closer', () => {
    const ix2 = new GlowIndex();
    ix2.setBlock(1, rec(...[10, 20, 30, 40, 50, 60, 70, 80].map((x) => lamp(x, 0, 0, 1))));
    pick(ix2, [0, 0, 0], [0, 0, 0]); // 10..80 held
    ix2.setBlock(2, rec(lamp(76, 0, 0, 1))); // a challenger 4 m closer than the farthest incumbent
    expect(has(pick(ix2, [0, 0, 0], [0, 0, 0]), 80), '4 m closer: the incumbent stays').toBe(true);
    ix2.setBlock(2, rec(lamp(74, 0, 0, 1))); // 6 m closer
    const p = pick(ix2, [0, 0, 0], [0, 0, 0]);
    expect(has(p, 74), '6 m closer: the challenger takes the slot').toBe(true);
    expect(has(p, 80)).toBe(false);
  });
  it('the plain rule (no anchor) takes the 4 m closer challenger at once', () => {
    const ix = new GlowIndex();
    ix.setBlock(1, rec(...[10, 20, 30, 40, 50, 60, 70, 80].map((x) => lamp(x, 0, 0, 1)), lamp(76, 0, 0, 1)));
    const p = pick(ix, [0, 0, 0]);
    expect(has(p, 76)).toBe(true); expect(has(p, 80)).toBe(false);
  });
  it('jitter of the character around the 8th place never changes the set; the plain rule changes it every frame (control)', () => {
    const mk = (): GlowIndex => { const ix = new GlowIndex(); ix.setBlock(1, rec(...[10, 20, 30, 40, 50, 60, 70].map((x) => lamp(x, 0, 0, 1)), lamp(80, 0, 0, 1), lamp(-80.5, 0, 0, 1))); return ix; };
    // two lights equally far on opposite sides: stepping the character 1 m either way swaps which is the 8th
    const ix = mk(), ctl = mk();
    const sets = new Set<string>(), csets = new Set<string>();
    const first = pick(ix, [0, 0, 0], [0, 0, 0]).slice().sort((a, b) => a - b).join(',');
    for (let i = 0; i < 60; i++) {
      const ch = [i % 2 ? 0.8 : -0.8, 0, 0];
      sets.add(pick(ix, ch, ch).slice().sort((a, b) => a - b).join(','));
      csets.add(pick(ctl, ch).slice().sort((a, b) => a - b).join(','));
    }
    sets.add(first);
    expect(sets.size).toBe(1);
    expect(csets.size).toBeGreaterThan(1);
  });
});

describe('glow lights: no anchor is the camera rule, and the memory survives a rebuild', () => {
  it('no anchor argument = an undefined anchor = the camera rule: the sorted nearest 8 by sphere edge from the camera', () => {
    const ix = ring();
    for (const cam of [camAt(0, 10), camAt(130, 2.9), [C[0] + 7, C[1], C[2] - 3]]) {
      const got = pick(ix, cam), same = pick(ix, cam, undefined);
      expect(got).toEqual(same);
      expect(got).toEqual(brute(RING, cam).map(Math.fround)); // the table keeps f32
      expect(got).toHaveLength(8);
    }
  });
  it('an anchored frame leaves no trace in a later camera frame (Map View): the pick is the plain camera pick again', () => {
    const ix = ring(), fresh = ring();
    pick(ix, camAt(0, 10), C); pick(ix, camAt(90, 10), C);
    expect(pick(ix, camAt(200, 10))).toEqual(pick(fresh, camAt(200, 10)));
  });
  it('a block that loads (an index rebuild) keeps the other lights\' band and incumbents', () => {
    const R = 8;
    const ix = new GlowIndex();
    ix.setBlock(1, rec(lamp(0, 0, 0, R)));
    const at = (edge: number): number[] => { const ch = [-(edge + R), 0, 0]; return pick(ix, [ch[0] - 10, 1.5, 0], ch); };
    expect(at(MAX_EDGE_DISTANCE - 1)).toHaveLength(1);
    ix.setBlock(2, rec(lamp(5000, 0, 0, R))); // a far block arrives: dirty -> rebuild
    expect(at(MAX_EDGE_DISTANCE + 3), 'still held in the band after the rebuild').toHaveLength(1);
    ix.dropBlock(2);
    expect(at(MAX_EDGE_DISTANCE + 3), 'and after a block leaves').toHaveLength(1);
    expect(at(MAX_EDGE_DISTANCE + FX_GAP_M + 1)).toHaveLength(0);
  });
  it('the record layout the index reads is unchanged: GLOW_FLOATS = 7', () => { expect(GLOW_FLOATS).toBe(7); });
});

describe('glow lights: the memory follows its block through a rebuild', () => {
  const R = 8;
  // The light b is at x = 0 in block 2; blocks 1 and 3 hold far lamps and one lamp (c) as far from the SECOND character spot as b is, on the other side of it.
  const CH1 = [-(MAX_EDGE_DISTANCE - 1 + R), 0, 0];
  const CH2 = [-(MAX_EDGE_DISTANCE + 3 + R), 0, 0];
  const C_X = CH2[0] - (MAX_EDGE_DISTANCE + 3 + R);
  const FAR = (n: number): Float64Array => rec(...Array.from({ length: n }, (_, k) => lamp(5000 + k * 100, 0, 0, R)));
  const spot = (ix: GlowIndex, ch: number[]): number[] => pick(ix, [ch[0] - 10, 1.5, 0], ch);
  const world = (): GlowIndex => {
    const ix = new GlowIndex();
    ix.setBlock(1, FAR(2)); ix.setBlock(2, rec(lamp(0, 0, 0, R))); ix.setBlock(3, rec(lamp(C_X, 0, 0, R)));
    return ix;
  };

  it('control: b is in at the first spot, and at the second (in the band) b is held in while c, first seen there, is out', () => {
    const ix = world();
    expect(spot(ix, CH1)).toEqual([0]);
    expect(spot(ix, CH2)).toEqual([0]);
    expect(spot(world(), CH2), 'no memory: both first sights, both out').toEqual([]);
  });
  it('block 1 unloads (block 2\'s lights shift down the array): b keeps its memory and c does not inherit it', () => {
    const ix = world();
    expect(spot(ix, CH1)).toEqual([0]);
    ix.dropBlock(1);
    expect(spot(ix, CH2)).toEqual([0]);
  });
  it('block 1 reloads with a different count (block 2 shifts the other way): b keeps its memory and c does not inherit it', () => {
    const ix = world();
    expect(spot(ix, CH1)).toEqual([0]);
    ix.setBlock(1, FAR(5));
    expect(spot(ix, CH2)).toEqual([0]);
  });
  it('a block whose own count changes loses its memory (its lights are first sights again), the others keep theirs', () => {
    const ix = new GlowIndex();
    ix.setBlock(1, rec(lamp(0, 0, 0, R))); ix.setBlock(2, rec(lamp(C_X, 0, 0, R)));
    expect(spot(ix, CH1)).toEqual([0]);
    ix.setBlock(1, rec(lamp(0, 0, 0, R), lamp(9000, 0, 0, R)));
    expect(spot(ix, CH2), 'block 1\'s light is a first sight in the band: out').toEqual([]);
  });
});

describe('glow lights: the memory does not outlive an anchored run', () => {
  const R = 8;
  const IN = [-(MAX_EDGE_DISTANCE - 1 + R), 0, 0], BAND = [-(MAX_EDGE_DISTANCE + 3 + R), 0, 0];
  const one = (): GlowIndex => { const ix = new GlowIndex(); ix.setBlock(1, rec(lamp(0, 0, 0, R))); return ix; };
  const run = (ix: GlowIndex, ch: number[], anchored: boolean, gain = 1): number => {
    const t = new LightTable();
    t.reset([0, 0, 0]);
    return ix.fill(t, anchored ? [ch[0] - 10, 1.5, 0] : ch, gain, anchored ? ch : undefined);
  };
  it('control: in, then in the band, the light is held in', () => {
    const ix = one();
    expect(run(ix, IN, true)).toBe(1);
    expect(run(ix, BAND, true)).toBe(1);
  });
  it('one unanchored frame (Map View) between: back in the band, the light is a first sight and is out', () => {
    const ix = one();
    expect(run(ix, IN, true)).toBe(1);
    expect(run(ix, IN, false)).toBe(1); // the camera rule picks it (positive control that the frame ran)
    expect(run(ix, BAND, true)).toBe(0);
  });
  it('one frame with the statics off (gain 0) between: the same', () => {
    const ix = one();
    expect(run(ix, IN, true)).toBe(1);
    expect(run(ix, IN, true, 0)).toBe(0);
    expect(run(ix, BAND, true)).toBe(0);
  });
  it('the memory is rebuilt by an anchored run after the clear: in, Map View, in again, in the band is held in', () => {
    const ix = one();
    run(ix, IN, true); run(ix, IN, false);
    expect(run(ix, IN, true)).toBe(1);
    expect(run(ix, BAND, true)).toBe(1);
  });
});

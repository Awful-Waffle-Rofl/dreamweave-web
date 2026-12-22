/**
 * Distance rule P8, the caster half: a sun-shadow caster is decided by the CHARACTER, not by where the camera or the map happens to sit (draw/ShadowPass.ts `build` on a frame that carries `anchorChar`):
 * an object casts when its bounds are within 64 m of the character (in at 64, out only past 69) and it is on screen, or the shadow it throws is.
 * Every test runs the real caster pass (`Acgl2.drawShadowCasters` over the fake GL, no dats) with the map a real `NearCascadeFit` makes for the same frame.
 *
 *   1. a yaw sweep, character fixed, camera on a 2.9 m and a 10 m boom, 0..355 degrees in 5 degree steps: every object that is clearly on screen and within the band casts at EVERY yaw; none beyond the out distance ever does;
 *      the control: the same sweep with no anchor (the camera slice and the map-containment rule of before) loses the shadow of an object that stays on screen at some yaw;
 *   2. no anchor (Map View, before login): the caster set equals the old whole-object rule's, object for object, at every yaw;
 *   3. a walk toward and away from an object: it comes in exactly where the 64 m rule says (not later), jitter inside the 5 m band changes nothing, and it goes out only past 69 m;
 *   4. an object out of frame casts only when its shadow falls into frame;
 *   4b. a BIG object (radius 20) is decided by its nearest point like any other: on screen at nearest 40 m and 63 m it casts at every yaw (its far edge is past 69 m and that does not matter), and its band and yaw invariance hold;
 *   4c. a held item is decided with its holder (the decision row), through the character's jitter in the band, for a small and for a big (radius 20) holder;
 *   5. no allocation per frame in the anchored pass (and the pass notices the rows it reuses).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, SURF_OPAQUE, partCasterBits, type FrameInput } from '../packages/acgl2/src/index.js';
import { SHADOW_CASTER_IN_M, SHADOW_CASTER_OUT_M, shadowWholeInMap } from '../packages/acgl2/src/draw/ShadowCoverage.js';
import type { ShadowPass } from '../packages/acgl2/src/draw/ShadowPass.js';
import { REC_INTS } from '../packages/acgl2/src/draw/Executor.js';
import { NearCascadeFit } from '@ac/world-geom/shadowFit.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, describeAlloc, positiveControl } from './_harness/allocProbe.ts';
import { chaseCam, clearlyOnScreen, type Cam } from './_harness/chaseCam.ts';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const CHAR = [96, 5, 96];
/** A low-ish sun (about 7 degrees up): long shadows, so the old whole-object rule has something to lose at the map's edge. */
const LOW_SUN = [0.8, 0.12, 0.58];
const HIGH_SUN = [0.3, 0.85, 0.2];
const MAP_SIDE = 1024;

interface Scene { r: Rig; rows: number[]; pos: number[][]; sp: ShadowPass; chain: number }

function scene(positions: number[][], meshRadius = 2): Scene {
  const r = rig();
  const st = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
  st.casterBits = (chain, character) => { const m = r.meshes[r.chains[chain].levelMesh[0]]; return partCasterBits(m.batchEnd - m.batchStart, () => SURF_OPAQUE, m.radius, character); };
  st.batchCaster = () => SURF_OPAQUE;
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: meshRadius })]);
  const slot = r.w.addBlock(blockId(0, 0));
  const rows: number[] = [];
  positions.forEach((p, k) => {
    expect(r.w.addObject(slot, makeRec(5000 + k, [chain]), matrix(p[0], p[1], p[2]))).toBe(1);
    for (let i = 0; i < r.w.alive.length; i++) if (r.w.alive[i] && r.w.objOf[i] === 5000 + k) rows.push(i);
  });
  expect(rows.length).toBe(positions.length);
  r.a.beginFrame(frame([0, 0, 0]));
  r.a.drawShadowCasters(MAP_SIDE, new NearCascadeFit({ size: MAP_SIDE }).map, true); // builds the pass
  return { r, rows, pos: positions, sp: (r.a as unknown as { shadowPass: ShadowPass }).shadowPass, chain };
}

/** The frame the host would make for this camera: the camera's own matrices, and (when `anchored`) the character as `anchorChar`. */
function frameOf(cam: Cam, char: number[], anchored: boolean): FrameInput {
  const f = frame([cam.pos[0], cam.pos[1], cam.pos[2]]);
  return { ...f, view: cam.view, proj: Float32Array.from(cam.proj), cameraPos: Float64Array.from(cam.pos), anchorChar: anchored ? Float64Array.from(char) : undefined };
}

/** One caster pass on a frame; the rows whose records were drawn. `fit` is kept by the caller across frames, as the host's is. */
function draw(s: Scene, fit: NearCascadeFit, cam: Cam, char: number[], sun: number[], anchored: boolean): Set<number> {
  expect(fit.fit(cam.view, cam.proj, cam.pos, sun, anchored ? char : null)).toBe(true);
  expect(fit.anchored).toBe(anchored);
  const f = frameOf(cam, char, anchored);
  s.r.a.beginFrame(f);
  const n = s.r.a.drawShadowCasters(fit.size, fit.map, true, anchored);
  expect(n).toBeGreaterThanOrEqual(0);
  const list = s.sp.list, out = new Set<number>();
  for (let k = 0; k < s.sp.count; k++) out.add(list[k * REC_INTS + 2]);
  return out;
}

/** Objects on rings around the character: bearings every 30 degrees, centre distances 15, 35, 55 and 62 m (their nearest points 13..60 m away), and rings at 85..135 m (never in; the far ones are where the camera slice's sphere ends, so the old rule draws them only near the middle of the screen). */
function ringPositions(): { pos: number[][]; ring: number[] } {
  const pos: number[][] = [], ring: number[] = [];
  for (const d of [15, 35, 55, 62, 85, 100, 115, 125, 135]) {
    for (let b = 0; b < 360; b += 30) {
      const a = (b * Math.PI) / 180;
      pos.push([CHAR[0] + Math.sin(a) * d, CHAR[1], CHAR[2] + Math.cos(a) * d]); ring.push(d);
    }
  }
  return { pos, ring };
}

describe('a yaw sweep at a fixed character position', () => {
  const { pos, ring } = ringPositions();
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m: an object that is clearly on screen and within the band casts at every yaw, and nothing past the out distance ever does`, () => {
      const s = scene(pos);
      const fit = new NearCascadeFit({ size: MAP_SIDE });
      let checked = 0, outDrawn = 0;
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const cam = chaseCam(CHAR, yaw, boom);
        const drawn = draw(s, fit, cam, CHAR, LOW_SUN, true);
        s.rows.forEach((row, k) => {
          const radius = s.r.w.objRad[row];
          const nearest = Math.hypot(pos[k][0] - CHAR[0], pos[k][1] - CHAR[1], pos[k][2] - CHAR[2]) - radius;
          if (nearest > SHADOW_CASTER_OUT_M) { if (drawn.has(row)) outDrawn++; return; }
          if (nearest <= SHADOW_CASTER_IN_M && clearlyOnScreen(cam, pos[k])) { checked++; expect(drawn.has(row), `yaw ${yaw}: object ${k} at ${ring[k]} m (nearest ${nearest.toFixed(1)}) is on screen and in`).toBe(true); }
        });
      }
      expect(outDrawn, 'objects past the out distance drawn').toBe(0);
      expect(checked, 'the sweep looked at a real number of on-screen objects').toBeGreaterThan(300);
    });
  }

  /** The owner's rule as a predicate: per object, the decisions it got over the yaws where it was clearly on screen. One decision for every object = turning in place changed nothing about what stays on screen. */
  function decisionsWhileOnScreen(anchored: boolean): Map<number, Set<boolean>> {
    const s = scene(pos);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const seen = new Map<number, Set<boolean>>();
    for (const boom of [2.9, 10]) {
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const cam = chaseCam(CHAR, yaw, boom);
        const drawn = draw(s, fit, cam, CHAR, LOW_SUN, anchored);
        s.rows.forEach((row, k) => {
          if (!clearlyOnScreen(cam, pos[k])) return;
          let d = seen.get(k); if (!d) seen.set(k, d = new Set<boolean>());
          d.add(drawn.has(row));
        });
      }
    }
    return seen;
  }

  it('with the anchor, every object has ONE decision over all the yaws where it is on screen (the rings out to 135 m, both booms)', () => {
    const seen = decisionsWhileOnScreen(true);
    expect(seen.size, 'every object was on screen at some yaw').toBe(pos.length);
    const varied = [...seen].filter(([, d]) => d.size > 1).map(([k]) => k);
    expect(varied, 'objects whose shadow came and went while they stayed on screen').toEqual([]);
  });

  it('control: with no anchor (the camera slice and the old whole-object rule) the same sweep finds objects that change decision while they stay on screen', () => {
    const seen = decisionsWhileOnScreen(false);
    const varied = [...seen].filter(([, d]) => d.size > 1).map(([k]) => k);
    expect(varied.length, `of ${seen.size} objects`).toBeGreaterThan(0);
  });
});

describe('no anchor: the old rule, object for object', () => {
  it('the caster set of a frame without anchorChar equals the whole-object test on the camera-slice map, at every yaw and both booms', () => {
    const { pos } = ringPositions();
    const s = scene(pos);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    let drawnTotal = 0, leftOut = 0;
    for (const boom of [2.9, 10]) {
      for (let yaw = 0; yaw < 360; yaw += 15) {
        const cam = chaseCam(CHAR, yaw, boom);
        const drawn = draw(s, fit, cam, CHAR, LOW_SUN, false);
        s.rows.forEach((row, k) => {
          const want = shadowWholeInMap(fit.map, pos[k][0], pos[k][1], pos[k][2], s.r.w.objRad[row], s.r.w.objH[row]);
          expect(drawn.has(row), `yaw ${yaw}, object ${k}`).toBe(want);
          if (want) drawnTotal++; else leftOut++;
        });
      }
    }
    expect(drawnTotal).toBeGreaterThan(100);
    expect(leftOut).toBeGreaterThan(100);
  });

  it('whole-object mode off (the legacy A/B arm) ignores the anchor too: the per-part box test', () => {
    const { pos } = ringPositions();
    const s = scene(pos);
    const fit = new NearCascadeFit({ size: MAP_SIDE, wholeObjects: false });
    const cam = chaseCam(CHAR, 40, 10);
    expect(fit.fit(cam.view, cam.proj, cam.pos, LOW_SUN, null)).toBe(true);
    s.r.a.beginFrame(frameOf(cam, CHAR, true));
    s.r.a.drawShadowCasters(fit.size, fit.map, false);
    const st = s.r.a.shadowStats!;
    expect(st.offScreen, 'no anchored accounting in the legacy pass').toBe(0);
    expect(st.inBox).toBeGreaterThan(0);
  });
});

describe('the host says which rule: a frame that carries anchorChar but is not told "anchored" keeps the old one', () => {
  it('the debug switch off (anchored false, anchorChar present) gives the old whole-object set, object for object', () => {
    const { pos } = ringPositions();
    const s = scene(pos);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const cam = chaseCam(CHAR, 70, 10);
    expect(fit.fit(cam.view, cam.proj, cam.pos, LOW_SUN, null)).toBe(true);
    s.r.a.beginFrame(frameOf(cam, CHAR, true)); // the frame HAS anchorChar
    s.r.a.drawShadowCasters(fit.size, fit.map, true, false);
    expect(s.r.a.shadowStats!.offScreen).toBe(0);
    const drawn = new Set<number>();
    for (let k = 0; k < s.sp.count; k++) drawn.add(s.sp.list[k * REC_INTS + 2]);
    s.rows.forEach((row, k) => { expect(drawn.has(row), `object ${k}`).toBe(shadowWholeInMap(fit.map, pos[k][0], pos[k][1], pos[k][2], s.r.w.objRad[row], s.r.w.objH[row])); });
  });
});

describe('a walk toward and away from an object, camera on a 10 m boom looking along the walk', () => {
  const OBJ = [CHAR[0] + 200, CHAR[1], CHAR[2]]; // fixed; the character walks along x
  function walk(distances: number[]): boolean[] {
    const s = scene([OBJ]);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const rad = s.r.w.objRad[s.rows[0]];
    expect(rad).toBeGreaterThan(0);
    return distances.map((d) => {
      // The character stands `d` metres (to the object's centre) short of it, on its -x side; the camera is behind the character on the same line, looking at it, so the object is dead ahead.
      const char = [OBJ[0] - d, CHAR[1], OBJ[2]];
      const cam = chaseCam(char, 90, 10); // yaw 90: the boom points to -x, the view to +x
      return draw(s, fit, cam, char, HIGH_SUN, true).has(s.rows[0]);
    });
  }
  const steps = (from: number, to: number, by: number): number[] => { const o: number[] = []; for (let d = from; by < 0 ? d >= to : d <= to; d += by) o.push(Math.round(d * 100) / 100); return o; };

  it('walking in: out until the nearest point is within 64 m, in from the first step that is (not later than the plain rule); walking out: in until the nearest point is past 69 m', () => {
    const s = scene([OBJ]); const rad = s.r.w.objRad[s.rows[0]];
    const rIn = SHADOW_CASTER_IN_M + rad, rOut = SHADOW_CASTER_OUT_M + rad;
    const inD = steps(rOut + 12, rIn - 12, -0.25), outD = steps(rIn - 12, rOut + 12, 0.25);
    const goingIn = walk(inD);
    const firstIn = goingIn.findIndex((v) => v);
    expect(firstIn, 'comes in').toBeGreaterThan(0);
    expect(inD[firstIn], 'the first step drawn is the first one within the in distance').toBeLessThanOrEqual(rIn);
    expect(inD[firstIn - 1], 'the step before it was beyond it').toBeGreaterThan(rIn);
    expect(goingIn.slice(firstIn).every((v) => v), 'once in, stays in while walking in').toBe(true);
    expect(goingIn.slice(0, firstIn).every((v) => !v)).toBe(true);
    // Walk in and then out in ONE pass of the same object, so the band's memory carries.
    const both = walk([...inD, ...outD]);
    const lastIn = both.length - 1 - [...both].reverse().findIndex((v) => v);
    const dists = [...inD, ...outD];
    expect(dists[lastIn], 'the last step drawn is within the out distance').toBeLessThanOrEqual(rOut);
    expect(dists[lastIn + 1], 'the step after it is past it').toBeGreaterThan(rOut);
    const cameIn = both.findIndex((v) => v);
    expect(both.slice(cameIn, lastIn + 1).every((v) => v), 'no gap between coming in and going out').toBe(true);
  });

  it('jitter inside the band changes nothing: an object that has been in stays in, and one that was never in stays out', () => {
    const s = scene([OBJ]); const rad = s.r.w.objRad[s.rows[0]];
    const rIn = SHADOW_CASTER_IN_M + rad, rOut = SHADOW_CASTER_OUT_M + rad;
    const jitter: number[] = [];
    for (let i = 0; i < 40; i++) jitter.push(i % 2 === 0 ? rIn + 0.5 : rOut - 0.5);
    const never = walk([rOut + 10, ...jitter]);
    expect(never.every((v) => !v), 'never in: the jitter does not bring it in').toBe(true);
    const was = walk([rIn - 5, ...jitter]);
    expect(was.every((v) => v), 'was in: the jitter does not take it out').toBe(true);
    const flips = (a: boolean[]): number => a.reduce((n, v, i) => n + (i > 0 && v !== a[i - 1] ? 1 : 0), 0);
    expect(flips(was) + flips(never)).toBe(0);
  });
});

describe('a row that is freed and made again', () => {
  it('does not inherit the band memory of the object that had it: a new object in the band, never in, stays out', () => {
    const s = scene([[CHAR[0] - 50, CHAR[1], CHAR[2]]]);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const cam = chaseCam(CHAR, 270, 10); // the camera east of the character, looking west: the objects stand dead ahead
    expect(draw(s, fit, cam, CHAR, HIGH_SUN, true).has(s.rows[0]), 'the first object is in').toBe(true);
    const row0 = s.rows[0], rad = s.r.w.objRad[row0];
    s.r.w.removeBlock(blockId(0, 0));
    const slot = s.r.w.addBlock(blockId(0, 0));
    expect(s.r.w.addObject(slot, makeRec(6001, [s.chain]), matrix(CHAR[0] - (SHADOW_CASTER_IN_M + 2 + rad), CHAR[1], CHAR[2]))).toBe(1); // nearest point 2 m inside the band
    let row1 = -1; for (let i = 0; i < s.r.w.alive.length; i++) if (s.r.w.alive[i] && s.r.w.objOf[i] === 6001) row1 = i;
    expect(row1, 'the new object took the freed row (or the check is vacuous)').toBe(row0);
    expect(draw(s, fit, cam, CHAR, HIGH_SUN, true).has(row1), 'the new object was never in: the band does not hold it').toBe(false);
  });
});

describe('an object out of frame', () => {
  it('casts only when the shadow it throws falls into the frame: an object 30 m behind the camera, a sun in front of it (shadow runs away) is left out, a sun behind it (shadow runs toward the view) is drawn', () => {
    // Camera yaw 0: looking +z. The object is 36 m behind the character (26 m behind the camera). A sun low in the SOUTH (toward the sun = -z) throws shadows toward +z, into the view.
    const behind = [CHAR[0], CHAR[1], CHAR[2] - 36];
    const s = scene([behind]);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const cam = chaseCam(CHAR, 0, 10);
    expect(clearlyOnScreen(cam, behind)).toBe(false);
    const sunBehind = [0, 0.07, -1], sunAhead = [0, 0.07, 1];
    const into = draw(s, fit, cam, CHAR, sunBehind, true).has(s.rows[0]);
    const away = draw(s, fit, cam, CHAR, sunAhead, true).has(s.rows[0]);
    expect([into, away]).toEqual([true, false]);
  });
});

describe('allocation', () => {
  it('ShadowPass.build on an anchored frame (some objects in, some out of the band, some off screen) reads 0 bytes a frame', () => {
    const { pos } = ringPositions();
    const s = scene(pos);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const cam = chaseCam(CHAR, 123, 10);
    const f = frameOf(cam, CHAR, true);
    expect(fit.fit(cam.view, cam.proj, cam.pos, LOW_SUN, CHAR)).toBe(true);
    s.r.a.beginFrame(f);
    const camPos = Float64Array.from(cam.pos);
    s.sp.build(s.r.w, fit.map, camPos, true, f);
    const st = { ...s.sp.stats };
    expect(st.inBox, 'some drawn').toBeGreaterThan(10);
    expect(st.excluded, 'some past the band').toBeGreaterThan(10);
    expect(st.offScreen, 'some off screen').toBeGreaterThan(10);
    const step = (): void => { s.sp.build(s.r.w, fit.map, camPos, true, f); };
    const res = allocPerFrame(step, { frames: 500 });
    const ctl = positiveControl({ frames: 500 });
    expect(ctl.bytesPerFrame, 'the probe must see a real allocation').toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(Math.abs(res.bytesPerFrame), describeAlloc(res)).toBeLessThan(1);
  });
});

describe('a big object is decided by its nearest point like every other object', () => {
  const BIG = 20;
  const OBJ = [CHAR[0] + 300, CHAR[1], CHAR[2]];
  /** Which of `ringNearest` (nearest-point distances, 12 bearings each, centre at nearest + the object's radius) are drawn at each yaw where they are clearly on screen. */
  function sweepRings(ringNearest: number[], sun: number[]): { seen: Map<number, Set<boolean>>; nearestOf: number[]; rad: number } {
    const probe = scene([OBJ], BIG);
    const rad = probe.r.w.objRad[probe.rows[0]];
    expect(rad, 'the object is a big one (radius 20)').toBeGreaterThanOrEqual(BIG - 0.01);
    const pos: number[][] = [], nearestOf: number[] = [];
    for (const n of ringNearest) for (let b = 0; b < 360; b += 30) { const a = (b * Math.PI) / 180, d = n + rad; pos.push([CHAR[0] + Math.sin(a) * d, CHAR[1], CHAR[2] + Math.cos(a) * d]); nearestOf.push(n); }
    const s = scene(pos, BIG);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const seen = new Map<number, Set<boolean>>();
    for (const boom of [2.9, 10]) {
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const cam = chaseCam(CHAR, yaw, boom);
        const drawn = draw(s, fit, cam, CHAR, sun, true);
        s.rows.forEach((row, k) => { if (!clearlyOnScreen(cam, pos[k], 0.7, 3)) return; let d = seen.get(k); if (!d) seen.set(k, d = new Set<boolean>()); d.add(drawn.has(row)); });
      }
    }
    return { seen, nearestOf, rad };
  }
  /** The records the pass drew for the object at each nearest-point distance `n`, the character walking along x with the camera behind it. */
  function walk(nearest: number[]): { drawn: boolean[]; records: number[] } {
    const s = scene([OBJ], BIG);
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const rad = s.r.w.objRad[s.rows[0]];
    const drawn: boolean[] = [], records: number[] = [];
    for (const n of nearest) {
      const char = [OBJ[0] - (n + rad), CHAR[1], OBJ[2]];
      drawn.push(draw(s, fit, chaseCam(char, 90, 10), char, HIGH_SUN, true).has(s.rows[0]));
      records.push(s.sp.count);
    }
    return { drawn, records };
  }
  const steps = (from: number, to: number, by: number): number[] => { const o: number[] = []; for (let d = from; by < 0 ? d >= to : d <= to; d += by) o.push(Math.round(d * 100) / 100); return o; };

  it('a radius-20 object on screen with its nearest point at 40 m and at 63 m is drawn at EVERY yaw, on both booms (its far edge is 80 m and 103 m out: the farthest point is not what counts)', () => {
    const { seen, nearestOf, rad } = sweepRings([40, 63], LOW_SUN);
    const counts = { 40: 0, 63: 0 } as Record<number, number>;
    for (const [k, d] of seen) { expect([...d], `object ${k} at nearest ${nearestOf[k]} m`).toEqual([true]); counts[nearestOf[k]]++; }
    expect(counts[40], 'positions of the 40 m ring seen on screen').toBeGreaterThan(4);
    expect(counts[63], 'positions of the 63 m ring seen on screen').toBeGreaterThan(4);
    expect(40 + 2 * rad, 'its far edge is well past the out distance').toBeGreaterThan(SHADOW_CASTER_OUT_M);
  });

  it('the band holds for a big object and its decision does not depend on the yaw: nearest 60 m in at every yaw, 75 m out at every yaw, 66.5 m (inside the band, never been in) out at every yaw', () => {
    const { seen, nearestOf } = sweepRings([60, 66.5, 75], LOW_SUN);
    const want: Record<number, boolean> = { 60: true, 66.5: false, 75: false };
    const per = { 60: 0, 66.5: 0, 75: 0 } as Record<number, number>;
    for (const [k, d] of seen) { expect([...d], `object ${k} at nearest ${nearestOf[k]} m`).toEqual([want[nearestOf[k]]]); per[nearestOf[k]]++; }
    for (const n of [60, 66.5, 75]) expect(per[n], `positions of the ${n} m ring seen on screen`).toBeGreaterThan(3);
  });

  it('walked in from 100 m (nearest point) it comes in at 64 and no later, whole shadow from then on, and walked out it stays until past 69; jitter inside the band flips nothing', () => {
    const inN = steps(100, 30, -0.25);
    const goingIn = walk(inN);
    const first = goingIn.drawn.findIndex((v) => v);
    expect(first, 'comes in').toBeGreaterThan(0);
    expect(inN[first], 'the first drawn step is at or inside 64 m').toBeLessThanOrEqual(SHADOW_CASTER_IN_M);
    expect(inN[first - 1], 'the step before it was past 64 m').toBeGreaterThan(SHADOW_CASTER_IN_M);
    expect(goingIn.drawn.slice(first).every((v) => v)).toBe(true);
    const full = goingIn.records[first];
    expect(full, 'drawn in full').toBeGreaterThan(0);
    goingIn.records.forEach((n, i) => expect(n, `step ${i}: all or none`).toBe(goingIn.drawn[i] ? full : 0));
    const outN = steps(30, 100, 0.25);
    const both = walk([...inN, ...outN]);
    const all = [...inN, ...outN];
    const last = both.drawn.lastIndexOf(true);
    expect(all[last], 'the last drawn step is within 69 m').toBeLessThanOrEqual(SHADOW_CASTER_OUT_M);
    expect(all[last + 1], 'the next step is past it').toBeGreaterThan(SHADOW_CASTER_OUT_M);
    const jitter: number[] = [];
    for (let i = 0; i < 40; i++) jitter.push(i % 2 === 0 ? SHADOW_CASTER_IN_M + 0.5 : SHADOW_CASTER_OUT_M - 0.5);
    expect(walk([SHADOW_CASTER_OUT_M + 10, ...jitter]).drawn.every((v) => !v), 'never in').toBe(true);
    expect(walk([SHADOW_CASTER_IN_M - 5, ...jitter]).drawn.every((v) => v), 'was in').toBe(true);
  });
});

describe('a held item is decided with its holder', () => {
  for (const [label, meshR] of [['small', 2], ['big (radius 20)', 20]] as const) it(`${label} holder: holder and item stand 5 m apart across the band; the item\'s decision row is the holder\'s; through the character\'s jitter both are always drawn together`, () => {
    const HOLD = [CHAR[0] + 300, CHAR[1], CHAR[2]];
    const ITEM = [HOLD[0] + 5, HOLD[1], HOLD[2]]; // 5 m farther from a character who stands west of both
    const s = scene([HOLD, ITEM], meshR);
    const [hRow, iRow] = s.rows;
    s.r.w.objRow[iRow] = hRow; // what DynamicParts.setObjectShadowAnchor does for a held item
    const fit = new NearCascadeFit({ size: MAP_SIDE });
    const rad = s.r.w.objRad[hRow];
    // Holder's nearest point: 60 (in), then jitter between 62 and 68 (inside the band). The item's own nearest point would be 5 m more: 65..73, never in on its own.
    const nearest = [60, 60, ...Array.from({ length: 40 }, (_, i) => (i % 2 === 0 ? 62 : 68))];
    const marks = nearest.map((n) => {
      const char = [HOLD[0] - (n + rad), CHAR[1], HOLD[2]];
      const drawn = draw(s, fit, chaseCam(char, 90, 10), char, HIGH_SUN, true);
      return [drawn.has(hRow), drawn.has(iRow)];
    });
    marks.forEach(([h, i], k) => expect([h, i], `step ${k} (holder nearest ${nearest[k]})`).toEqual([true, true]));
  });
});

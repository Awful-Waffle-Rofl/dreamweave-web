/**
 * Shadows are ALL OR NOTHING per object (owner rule 2026-12-21): an object whose shadow does not fit the map whole casts none of it, and one that fits is drawn in full. Pinned two ways:
 *  - `shadowWholeInMap` on known inputs from a real fit (centre, edge, low sun, the depth range, a swept object that flips exactly once at each edge);
 *  - the caster pass itself (`Acgl2.drawShadowCasters` over the fake GL): an object of three parts is walked across the map's edge in small steps, and the number of caster records it draws is ALWAYS 0 or all of its
 *    parts, never between. The control: the same walk with `whole` false (the old per-part box test) draws a partial object at the edge, so the check can see the failure it guards.
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, SURF_OPAQUE, partCasterBits } from '../packages/acgl2/src/index.js';
import { shadowWholeInMap } from '../packages/acgl2/src/draw/ShadowCoverage.js';
import { NearCascadeFit } from '@ac/world-geom/shadowFit.js';
import { allocPerFrame, describeAlloc, positiveControl, CONTROL_MIN_BYTES_PER_FRAME } from './_harness/allocProbe.ts';
import type { ShadowPass } from '../packages/acgl2/src/draw/ShadowPass.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig } from './_harness/acgl2WorldRig.ts';

/** A real fit for a camera at the origin looking down -z (the frame the rig's casters sit in), a 30 degree-ish sun. */
function fitFor(sun: number[]): NearCascadeFit {
  const fit = new NearCascadeFit({ size: 1024 });
  const t = Math.tan((60 * Math.PI) / 360), asp = 1.5, n = 0.5, f = 2000;
  const proj = new Float64Array(16); proj[0] = 1 / (asp * t); proj[5] = 1 / t; proj[10] = -(f + n) / (f - n); proj[11] = -1; proj[14] = (-2 * f * n) / (f - n);
  const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  expect(fit.fit(view, proj, [0, 0, 0], sun)).toBe(true);
  return fit;
}

const SUN = [0.5, 0.6, 0.3];

describe('shadowWholeInMap: known inputs', () => {
  it('an object at the map centre is whole; one past the edge is not; the answer flips once on each side of the centre', () => {
    const fit = fitFor(SUN);
    const c = fit.center, r = fit.r;
    const at = (t: number, R: number): boolean => shadowWholeInMap(fit.map, c[0] + r[0] * t, c[1] + r[1] * t, c[2] + r[2] * t, R);
    expect(at(0, 3)).toBe(true);
    expect(at(fit.radius * 1.1, 3)).toBe(false);
    for (const dir of [1, -1]) {
      let flips = 0, last = at(0, 3);
      for (let t = 0; t <= fit.radius * 1.2; t += 0.05) { const w = at(dir * t, 3); if (w !== last) flips++; last = w; }
      expect(flips, `direction ${dir}`).toBe(1);
    }
  });

  it('a bigger object needs more room: the edge it flips at moves in by its radius', () => {
    const fit = fitFor(SUN);
    const c = fit.center, r = fit.r;
    const edge = (R: number): number => { let t = 0; while (t < fit.radius * 2 && shadowWholeInMap(fit.map, c[0] + r[0] * t, c[1] + r[1] * t, c[2] + r[2] * t, R)) t += 0.01; return t; };
    const e3 = edge(3), e12 = edge(12);
    expect(e3 - e12).toBeCloseTo(9, 1);
  });

  it('a low sun makes the shadow long: the same object that fits at a high sun is left out whole at a low one', () => {
    const high = fitFor([0.3, 0.9, 0.1]), low = fitFor([0.97, 0.08, 0.2]);
    // A 100 m tall object (a tower): its shadow is 113 m long at the high sun and 1275 m at the low one, past even the grown depth range (2 * half + 2 * pullback, about 880 m at the pullback cap).
    const near = (f: NearCascadeFit): boolean => shadowWholeInMap(f.map, f.center[0], f.center[1], f.center[2], 12, 100);
    expect(near(high)).toBe(true);
    expect(near(low)).toBe(false);
  });

  it('an object whose sunward side is past the depth range is left out whole', () => {
    const fit = fitFor(SUN);
    const c = fit.center, z = fit.z;
    const inRange = shadowWholeInMap(fit.map, c[0], c[1], c[2], 3);
    const far = shadowWholeInMap(fit.map, c[0] + z[0] * (fit.pullback + fit.radius + 50), c[1] + z[1] * (fit.pullback + fit.radius + 50), c[2] + z[2] * (fit.pullback + fit.radius + 50), 3);
    expect([inRange, far]).toEqual([true, false]);
  });

  it('a map that is not a map (all zero) takes nothing', () => {
    expect(shadowWholeInMap(new Float64Array(16), 0, 0, 0, 1)).toBe(false);
  });
});

function buildRig() {
  const r = rig();
  const st = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
  st.casterBits = (chain, character) => { const m = r.meshes[r.chains[chain].levelMesh[0]]; return partCasterBits(m.batchEnd - m.batchStart, () => SURF_OPAQUE, m.radius, character); };
  st.batchCaster = () => SURF_OPAQUE;
  const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]);
  return { r, chain };
}

describe('the caster pass: a straddling object casts all of itself or none', () => {
  const PARTS = 3, BATCHES = 2;
  function build() {
    const r = rig();
    const st = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
    st.casterBits = (chain, character) => { const m = r.meshes[r.chains[chain].levelMesh[0]]; return partCasterBits(m.batchEnd - m.batchStart, () => SURF_OPAQUE, m.radius, character); };
    st.batchCaster = () => SURF_OPAQUE;
    const chain = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]);
    return { r, chain };
  }
  /** Walk an object (three parts spread 6 m apart) along the fit's right axis in 5 cm steps across the edge; the record count drawn at each step. */
  function walk(whole: boolean): number[] {
    const fit = fitFor(SUN);
    const { r, chain } = build();
    const counts: number[] = [];
    const f = frame([0, 0, 0]);
    const rec = makeRec(900, [chain, chain, chain], { offsets: [[0, 0, 0], [6, 0, 0], [0, 0, 6]] });
    const c = fit.center, ax = fit.r;
    for (let t = fit.radius - 12; t <= fit.radius + 4; t += 0.05) {
      const entry = matrix(c[0] + ax[0] * t, c[1] + ax[1] * t, c[2] + ax[2] * t);
      const slot = r.w.addBlock(blockId(0, 0));
      const first = r.w.addObject(slot, rec, entry);
      expect(first).toBe(PARTS);
      r.a.beginFrame(f);
      r.a.drawShadowCasters(fit.size, fit.map, whole);
      counts.push(r.a.shadowStats!.records);
      r.w.removeBlock(blockId(0, 0)); // a fresh object per step
    }
    return counts;
  }

  it('whole-object mode: every step draws 0 records or all of them, and the walk really crosses the edge (it starts drawn and ends not)', () => {
    const counts = walk(true);
    const full = PARTS * BATCHES;
    expect(counts[0]).toBe(full);
    expect(counts[counts.length - 1]).toBe(0);
    for (const n of counts) expect([0, full], `a step drew ${n} of ${full} records`).toContain(n);
  });

  it('control: the old per-part box test draws a partial object at the edge, so the check above can see the failure', () => {
    const counts = walk(false);
    const full = PARTS * BATCHES;
    expect(counts.some((n) => n > 0 && n < full)).toBe(true);
  });
});

describe('shadowWholeInMap: the object height sets the reach along the light', () => {
  it('a wide, low object (a house: radius 19, height 9) is whole where the same radius taken as its height would leave it out', () => {
    const fit = fitFor([0.5, 0.35, 0.3]); // a 20 degree sun: a long shadow per metre of height
    const c = fit.center, z = fit.z;
    // Slide the object along the light AWAY from the sun (toward the depth range's far end) until the full-radius reach no longer fits but the true one still does.
    let found = false;
    for (let t = 0; t > -fit.depthRange && !found; t -= 0.5) {
      const o = [c[0] + z[0] * t, c[1] + z[1] * t, c[2] + z[2] * t];
      const low = shadowWholeInMap(fit.map, o[0], o[1], o[2], 19, 9), tall = shadowWholeInMap(fit.map, o[0], o[1], o[2], 19);
      if (low && !tall) found = true;
      expect(tall && !low, 'a taller object cannot fit where a lower one does not').toBe(false);
    }
    expect(found).toBe(true);
  });
});

describe('shadowWholeInMap: the depth end is the ground, not the end sphere', () => {
  /** An object on the map's centre line (so only the depth can decide) whose shadow tip sits `gap` metres short of the far end of the depth range along the light. */
  function onCentreLine(fit: NearCascadeFit, R: number, gap: number): boolean {
    const len = (R + 2) / fit.z[1];
    const d1 = fit.depthRange - gap, d0 = d1 - len; // distances from the eye along the light, toward the ground
    const o = [fit.eye[0] - fit.z[0] * d0, fit.eye[1] - fit.z[1] * d0, fit.eye[2] - fit.z[2] * d0];
    return shadowWholeInMap(fit.map, o[0], o[1], o[2], R);
  }
  it('a tip 3 m short of the far end is whole (a full sphere at the tip would stick out past it, but half of it is underground); a tip 1 m short is left out', () => {
    const fit = fitFor(SUN);
    expect(onCentreLine(fit, 15, 3)).toBe(true);
    expect(onCentreLine(fit, 15, 1)).toBe(false);
  });
});

describe('F2: the caster pass allocates nothing per frame in whole-object mode', () => {
  it('ShadowPass.build(whole) over a few hundred one-part objects, some in the map and some past its edge, reads 0 bytes a frame (the loose-number form boxed about 80 B a call)', () => {
    const { r, chain } = buildRig();
    const fit = fitFor(SUN);
    const c = fit.center, ax = fit.r, up = fit.u;
    const N = 320;
    const slot = r.w.addBlock(blockId(0, 0));
    for (let k = 0; k < N; k++) {
      const a = ((k % 20) - 9.5) / 9.5, b = (Math.floor(k / 20) - 7.5) / 7.5; // -1..1 across the map, so the outer ring is past the edge
      const t = a * fit.radius * 1.25, v = b * fit.radius * 1.25;
      r.w.addObject(slot, makeRec(2000 + k, [chain]), matrix(c[0] + ax[0] * t + up[0] * v, c[1] + ax[1] * t + up[1] * v, c[2] + ax[2] * t + up[2] * v));
    }
    const sp = (r.a as unknown as { shadowPass: ShadowPass }).shadowPass;
    const cam = [0, 0, 0];
    sp.build(r.w, fit.map, cam, true);
    const st = { ...sp.stats };
    expect(st.casters).toBe(N);
    expect(st.excluded, 'some objects must be left out, or the exclusion branch is not exercised').toBeGreaterThan(0);
    expect(st.inBox, 'and some drawn').toBeGreaterThan(100);
    const step = (): void => { sp.build(r.w, fit.map, cam, true); };
    const res = allocPerFrame(step, { frames: 500 });
    const ctl = positiveControl({ frames: 500 });
    expect(ctl.bytesPerFrame, 'the probe must see a real allocation').toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    expect(Math.abs(res.bytesPerFrame), describeAlloc(res)).toBeLessThan(1);
    // The per-frame caster-part counts the PR reports.
    expect({ casterParts: st.casters, drawnParts: st.inBox, leftOutParts: st.excluded }).toEqual({ casterParts: N, drawnParts: st.inBox, leftOutParts: N - st.inBox });
  });
});

describe('F6: a held item is decided with its holder', () => {
  /** The caster pass for a holder (3 parts, 6 m apart) and a one-part item 3 m past its origin, walked across the map edge; the item's decision row is the holder's when `anchored`. */
  function walkHeld(anchored: boolean): number[] {
    const fit = fitFor(SUN);
    const { r, chain } = buildRig();
    const counts: number[] = [];
    const f = frame([0, 0, 0]);
    const holder = makeRec(950, [chain, chain, chain], { offsets: [[0, 0, 0], [6, 0, 0], [0, 0, 6]] });
    const item = makeRec(951, [chain]);
    const c = fit.center, ax = fit.r;
    const rowsOf = (id: number): number[] => { const o: number[] = []; for (let i = 0; i < r.w.alive.length; i++) if (r.w.alive[i] && r.w.objOf[i] === id) o.push(i); return o; };
    for (let t = fit.radius - 12; t <= fit.radius + 4; t += 0.05) {
      const slot = r.w.addBlock(blockId(0, 0));
      r.w.addObject(slot, holder, matrix(c[0] + ax[0] * t, c[1] + ax[1] * t, c[2] + ax[2] * t));
      r.w.addObject(slot, item, matrix(c[0] + ax[0] * (t - 3), c[1] + ax[1] * (t - 3), c[2] + ax[2] * (t - 3))); // a held item sits inboard of its holder here: its own sphere fits where the holder's does not
      if (anchored) { const hr = Math.min(...rowsOf(950)); for (const i of rowsOf(951)) r.w.objRow[i] = hr; }
      r.a.beginFrame(f);
      r.a.drawShadowCasters(fit.size, fit.map, true);
      counts.push(r.a.shadowStats!.records);
      r.w.removeBlock(blockId(0, 0));
    }
    return counts;
  }

  it('anchored to its holder, the item draws exactly when the holder does: every step is 0 or all 8 records', () => {
    const counts = walkHeld(true);
    expect(counts[0]).toBe(8);
    expect(counts[counts.length - 1]).toBe(0);
    for (const n of counts) expect([0, 8], `a step drew ${n} of 8 records`).toContain(n);
  });

  it('control: the same item with its own decision survives past the holder, so the pair is split (the failure the anchor prevents)', () => {
    expect(walkHeld(false).some((n) => n > 0 && n < 8)).toBe(true);
  });
});

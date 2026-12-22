/**
 * Distance rule P6: acgl2's object detail decisions measure from the CHARACTER (`FrameInput.anchorChar`), with a band, not from the camera.
 *
 * The trigger: the chase camera sits on a boom up to 10 m behind the character, so turning in place moves the camera and every detail level keyed to it (a tree's, a building's,
 * the level that hides a part, the billboard level) changed with the yaw. Every test runs the real World (the fake-GL rig, no dats) through `cull` with the frame input the host's
 * `FrameInputBuilder` writes (`anchorChar`), and a camera that really looks at the character from its boom (a look-at view matrix), so the frustum differs with the yaw too: the
 * levels are read from the parts the frame visited (`bandLevelOf`, history cleared before each frame), which controls for frustum-only differences.
 *
 *   1. a yaw sweep at a fixed character position, camera on a 2.9 m and a 10 m boom: every visited part keeps the level the plain rule gives from the CHARACTER, and what draws follows it;
 *      the same sweep with no anchor moves levels (positive control);
 *   2. a walk: finer exactly where today's rule is, coarser only a band (max 2 m, 10%) past it; jitter inside the band changes nothing, jitter with no anchor flips every step;
 *   3. what stays the camera's: the draw-sort key, the billboard heading; and with no anchor everything is today's rule (the Map View case).
 *
 * The expected levels are worked out by hand from the rule (level i holds while the distance is under its threshold), and tied to `World.pickLevel` (retail's plain pick) at the
 * character's position as the oracle for the 3-D / cell-centre distance choice.
 */
import { describe, expect, it } from 'vitest';
import type { FrameInput } from '../packages/acgl2/src/index.js';
import { PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE } from '../packages/acgl2/src/index.js';
import { PART_BUILDING } from '../packages/acgl2/src/world/PartFlags.js';
import { addChain, addMesh, blockId, frame, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';

const lod = (g: number, mode: number, min: number, ideal: number, max: number): never => ({ gfxObjId: g, degradeMode: mode, minDist: min, idealDist: ideal, maxDist: max }) as never;
const TAU = Math.PI * 2;
const CH = { x: 96, y: 0, z: 96 }; // the character (feet height 0)

type V3 = readonly [number, number, number];

/** A frame whose camera is at `cam`, looking at `target`, with the world's perspective; degrade distance 0, deg_mul 0, and `anchor` as the character (absent: no anchor). */
function lookFrame(cam: V3, target: V3, anchor: V3 | null, extra: Partial<FrameInput> = {}): FrameInput {
  const f = frame([cam[0], cam[1], cam[2]]);
  let fx = target[0] - cam[0], fy = target[1] - cam[1], fz = target[2] - cam[2];
  let n = Math.hypot(fx, fy, fz); fx /= n; fy /= n; fz /= n;
  let sx = fy * 0 - fz * 1, sy = fz * 0 - fx * 0, sz = fx * 1 - fy * 0; // f x up(0, 1, 0)
  n = Math.hypot(sx, sy, sz); sx /= n; sy /= n; sz /= n;
  const ux = sy * fz - sz * fy, uy = sz * fx - sx * fz, uz = sx * fy - sy * fx;
  f.view = new Float64Array([sx, ux, -fx, 0, sy, uy, -fy, 0, sz, uz, -fz, 0, -(sx * cam[0] + sy * cam[1] + sz * cam[2]), -(ux * cam[0] + uy * cam[1] + uz * cam[2]), fx * cam[0] + fy * cam[1] + fz * cam[2], 1]);
  const g = f as FrameInput & { degradeDistance: number };
  g.degradeDistance = 0;
  if (anchor) f.anchorChar = Float64Array.from(anchor);
  return Object.assign(f, extra);
}

/** The camera `boom` metres behind the character at heading `yawDeg`, 3 m above the feet. */
const boomCam = (yawDeg: number, boom: number, c = CH): V3 => [c.x - Math.sin((yawDeg * Math.PI) / 180) * boom, c.y + 3, c.z - Math.cos((yawDeg * Math.PI) / 180) * boom];
const look = (c = CH): V3 => [c.x, c.y + 1.5, c.z];

interface World6 { r: Rig; slot: number; near: number; mid: number; chains: { near: number; far: number; bill: number } }
/** Chain `near`: levels at 6 and 12 m (h 2 each), level 2 draws nothing. `far`: 40 and 100 m (h 4 and 10), level 2 draws nothing. `bill`: level 0 plain < 6 m, level 1 a billboard (mode 5) < 12 m, level 2 nothing. */
function world(): World6 {
  const r = rig({ dynamicParts: 16 });
  const slot = r.w.addBlock(blockId(0, 0));
  const near = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
  const mid = addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.5 });
  const nearChain = addChain(r, [near, mid, -1], [lod(1, 1, 0, 6, 6), lod(2, 1, 6, 12, 12), lod(3, 1, 12, 1e9, 1e9)]);
  const farChain = addChain(r, [near, mid, -1], [lod(1, 1, 0, 40, 40), lod(2, 1, 40, 100, 100), lod(3, 1, 100, 1e9, 1e9)]);
  const billChain = addChain(r, [near, mid, -1], [lod(1, 1, 0, 6, 6), lod(2, 5, 6, 12, 12), lod(3, 1, 12, 1e9, 1e9)]);
  return { r, slot, near, mid, chains: { near: nearChain, far: farChain, bill: billChain } };
}

/** Add a part at (x, z) (y 0) with the matrix at its own position; returns its row. */
function put(w: World6, chain: number, x: number, z: number, flags = 0): number {
  const i = w.r.w.addPart(w.slot, chain, matrix(x, 0, z), x, 0, z, flags);
  expect(i).toBeGreaterThanOrEqual(0);
  return i;
}

/** Hand rule for the near chain, scale 1, degrade distance 0, bias 0, band-free: the plain level at distance d. */
const plainNear = (d: number): number => (d < 6 ? 0 : d < 12 ? 1 : 2);
const plainFar = (d: number): number => (d < 40 ? 0 : d < 100 ? 1 : 2);

/** Cull one frame with every part's history cleared first; the rows the frame visited (history set) and their levels. */
function cullFresh(w: World6, f: FrameInput, rows: readonly number[]): Map<number, number> {
  for (const i of rows) w.r.w.resetFadeState(i);
  w.r.w.cull(f);
  const out = new Map<number, number>();
  for (const i of rows) { const l = w.r.w.bandLevelOf(i); if (l !== 255) out.set(i, l); }
  return out;
}

/** A ring population around the character: near-chain parts at 3..20 m in every direction, far-chain parts 55..88 m out (the land-cell centre distance rule), a building part and a part scaled by nothing. */
function population(w: World6): { rows: number[]; chainOf: Map<number, number> } {
  const rows: number[] = [], chainOf = new Map<number, number>();
  const add = (chain: number, x: number, z: number, flags = 0): void => { const i = put(w, chain, x, z, flags); rows.push(i); chainOf.set(i, chain); };
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * TAU;
    for (const r of [3, 5.5, 7, 9.5, 11.5, 13, 16, 20]) add(w.chains.near, CH.x + Math.cos(a + r) * r, CH.z + Math.sin(a + r) * r);
  }
  for (let k = 0; k < 9; k++) {
    const a = (k / 9) * TAU + 0.3;
    for (const r of [55, 70, 88]) add(w.chains.far, CH.x + Math.cos(a) * r * 0.9, CH.z + Math.sin(a) * r * 0.9);
  }
  for (let k = 0; k < 6; k++) { const a = (k / 6) * TAU; add(w.chains.near, CH.x + Math.cos(a) * 10, CH.z + Math.sin(a) * 10, PART_BUILDING); }
  return { rows, chainOf };
}

describe('detail levels measure from the character: a yaw sweep at a fixed position', () => {
  for (const boom of [2.9, 10]) {
    it(`boom ${boom} m, 0..360 deg in 5 deg steps: each visited part has the level of its distance from the CHARACTER and the draw count follows; with no anchor the levels move (positive control)`, () => {
      const w = world();
      const { rows } = population(w);
      const oracle = new Map<number, number>();
      for (const i of rows) oracle.set(i, w.r.w.pickLevel(i, CH.x, CH.y, CH.z, 0, 625, 0)); // retail's plain pick, viewer = the character
      expect(new Set(oracle.values()), 'the population covers all three levels').toEqual(new Set([0, 1, 2]));
      const seenEver = new Set<number>();
      let moved = 0;
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const got = cullFresh(w, lookFrame(boomCam(yaw, boom), look(), [CH.x, CH.y, CH.z]), rows);
        expect(got.size, `yaw ${yaw}: something is in view`).toBeGreaterThan(10);
        for (const [i, l] of got) { expect(l, `yaw ${yaw} part ${i}`).toBe(oracle.get(i)); seenEver.add(i); }
        // what is drawn is the same decision: a part draws iff its level has a mesh (levels 0 and 1)
        expect(w.r.w.stats.partsDrawn, `yaw ${yaw}`).toBe([...got.values()].filter((l) => l < 2).length);
      }
      expect(seenEver.size, 'every part was in view at some yaw').toBe(rows.length);
      // positive control: the same sweep with no anchor measures from the camera, which moves with the yaw
      const ctl = world();
      const cr = population(ctl).rows;
      for (let yaw = 0; yaw < 360; yaw += 5) {
        const cam = boomCam(yaw, boom);
        const got = cullFresh(ctl, lookFrame(cam, look(), null), cr);
        for (const [i, l] of got) if (l !== oracle.get(i)) moved++;
        for (const [i, l] of got) expect(l, 'no anchor: today\'s rule from the camera').toBe(ctl.r.w.pickLevel(i, cam[0], cam[1], cam[2], 0, 625, 0));
      }
      expect(moved, 'control: without the anchor some levels follow the camera').toBeGreaterThan(boom === 10 ? 200 : 20);
    });
  }

  it('a part at 2.9 m / 10 m boom: the near-chain golden by hand (distances 3, 5.5, 7, 9.5 ... from the character give 0, 0, 1, 1, 1, 2, 2, 2)', () => {
    const w = world();
    const rows = [3, 5.5, 7, 9.5, 11.5, 13, 16, 20].map((d) => put(w, w.chains.near, CH.x + d, CH.z));
    for (const boom of [2.9, 10]) {
      // the camera behind the character along -x looking toward +x: every part in front of it and in view at any distance
      const f = lookFrame([CH.x - boom, 3, CH.z], [CH.x + 5, 1, CH.z], [CH.x, CH.y, CH.z]);
      const got = cullFresh(w, f, rows);
      expect(rows.map((i) => got.get(i))).toEqual([0, 0, 1, 1, 1, 2, 2, 2]);
    }
  });

  it('with reuseStatic on (the host default) a character that walks while the camera stands still still re-picks: the reuse key carries the character', () => {
    const w = world();
    w.r.w.reuseStatic = true;
    const p = put(w, w.chains.near, 100, 96);
    const cam: V3 = [100, 3, 70]; // fixed, looking at the part
    const at = (d: number): number => {
      const f = lookFrame(cam, [100, 0, 96], [100 - d, 0, 96]);
      w.r.w.cull(f);
      return w.r.w.bandLevelOf(p);
    };
    expect(at(4)).toBe(0);
    expect(at(4)).toBe(0); // an identical frame: a reuse hit
    expect(w.r.w.reuseHits).toBeGreaterThan(0);
    expect(at(7)).toBe(0); // still inside the band (held), but visited: the history is the same
    expect(at(9)).toBe(1);
    expect(at(13)).toBe(1);
    expect(at(15)).toBe(2);
    expect(at(5)).toBe(0); // all the way back in one step
  });
});

describe('the band: a walk and a jitter, through World.cull', () => {
  /** A part at the centre of a land cell (so the beyond-50 m rule measures to the same point) with `chain`; the camera fixed, looking at it from the side. */
  function rig1(chain: 'near' | 'far'): { w: World6; p: number; step: (d: number, anchored?: boolean) => { level: number; drawn: number } } {
    const w = world();
    const px = 180, pz = 60; // the centre of land cell (7, 2)
    const p = put(w, w.chains[chain], px, pz);
    const cam: V3 = [px, 3, pz - 30];
    const step = (d: number, anchored = true): { level: number; drawn: number } => {
      // the character d metres west of the part (anchored) or the camera standing there (not anchored)
      const c: V3 = [px - d, 0, pz];
      const f = anchored ? lookFrame(cam, [px, 0, pz], c) : lookFrame([c[0], 2, c[2] - 1], [px, 0, pz], null);
      w.r.w.cull(f);
      return { level: w.r.w.bandLevelOf(p), drawn: w.r.w.stats.partsDrawn };
    };
    return { w, p, step };
  }

  for (const [chain, thr, h, plain] of [['near', [6, 12], [2, 2], plainNear], ['far', [40, 100], [4, 10], plainFar]] as const) {
    it(`${chain} chain: walking in, the level is today's at every 0.25 m step; walking out it holds until threshold + h (${thr[0] + h[0]} m, ${thr[1] + h[1]} m); what draws follows`, () => {
      const { step } = rig1(chain);
      const top = thr[1] + h[1] + 5;
      // in
      let drawnIn = -1;
      for (let d = top; d >= 1; d -= 0.25) {
        const s = step(d);
        expect(s.level, `in at ${d} m`).toBe(plain(d));
        drawnIn = s.drawn;
      }
      expect(drawnIn).toBe(1);
      // out, from the near end: the flips
      const flips: Array<[number, number]> = [];
      let prev = step(1).level;
      for (let d = 1.25; d <= top; d += 0.25) {
        const s = step(d);
        expect(s.level, `out at ${d} m is never coarser than today`).toBeLessThanOrEqual(plain(d));
        expect(s.drawn, `drawn at ${d}`).toBe(s.level < 2 ? 1 : 0);
        if (s.level !== prev) flips.push([d, s.level]);
        prev = s.level;
      }
      expect(flips).toEqual([[thr[0] + h[0], 1], [thr[1] + h[1], 2]]);
      // back in: the first step below each threshold turns finer (not later than today)
      const back: Array<[number, number]> = [];
      for (let d = top; d >= 1; d -= 0.25) { const s = step(d); if (s.level !== prev) back.push([d, s.level]); prev = s.level; }
      expect(back).toEqual([[thr[1] - 0.25, 1], [thr[0] - 0.25, 0]]);
    });

    it(`${chain} chain: a character jittering +/- (h - 0.5) m about its first threshold ${thr[0]} m changes the level 0 times in 200 steps; the same camera jitter with no anchor flips every step (control)`, () => {
      const a = rig1(chain);
      const j = h[0] - 0.5;
      const levels: number[] = [];
      for (let k = 0; k < 200; k++) levels.push(a.step(thr[0] + (k % 2 === 0 ? -j : j)).level);
      expect(levels.filter((l, k) => k > 0 && l !== levels[k - 1]).length).toBe(0);
      expect(levels[0]).toBe(0);
      const c = rig1(chain);
      const ctl: number[] = [];
      for (let k = 0; k < 200; k++) ctl.push(c.step(thr[0] + (k % 2 === 0 ? -j : j), false).level);
      expect(ctl.filter((l, k) => k > 0 && l !== ctl[k - 1]).length, 'no anchor: every step flips').toBe(199);
    });
  }

  it('the part that hides at level 2 comes back exactly where today\'s rule does, and the jitter about the hide threshold changes nothing', () => {
    const { step } = rig1('near');
    expect(step(20).drawn).toBe(0);
    expect(step(12.1).drawn).toBe(0);
    expect(step(11.9).level).toBe(1);
    expect(step(11.9).drawn).toBe(1);
    const seq: number[] = [];
    for (let k = 0; k < 40; k++) seq.push(step(12 + (k % 2 === 0 ? -1.5 : 1.5)).drawn);
    expect(new Set(seq)).toEqual(new Set([1]));
  });
});

describe('what stays the camera\'s', () => {
  it('the draw-sort key (CYpt) of an alpha part is its distance from the CAMERA, with or without the anchor', () => {
    const w = world();
    const a = addMesh(w.r, [PIPE_MESH_ALPHA], { radius: 0.5 });
    const chain = addChain(w.r, [a], [lod(1, 1, 0, 1e9, 1e9)]);
    put(w, chain, 100, 60);
    const cam: V3 = [100, 0, 30]; // 30 m from the part (its origin: past the 25 m object sort distance)
    const view = (anchor: V3 | null): number => { w.r.w.cull(lookFrame(cam, [100, 0, 60], anchor)); expect(w.r.w.alphaCount).toBe(1); return w.r.w.alphaKey[0]; };
    const plain = view(null);
    expect(plain).toBe(30);
    expect(view([100, 0, 50]), 'the character 10 m from the part: the key is still the camera\'s 30').toBe(30);
    expect(view([100, 0, 90]), 'the character 30 m past it on the far side').toBe(30);
  });

  it('a billboard part: its level follows the character at every yaw (oriented or not), the heading toward the camera is still the camera\'s; no anchor flips it with the camera (control)', () => {
    const w = world();
    const p1 = put(w, w.chains.bill, CH.x + 4, CH.z); // 4 m from the character: level 0 (plain)
    const p2 = put(w, w.chains.bill, CH.x - 9, CH.z + 1); // 9.06 m: level 1, the billboard level
    const rows = [p1, p2];
    expect(w.r.w.isBillboardPart(p1) && w.r.w.isBillboardPart(p2)).toBe(true);
    const visits = [0, 0];
    for (let yaw = 0; yaw < 360; yaw += 5) {
      const got = cullFresh(w, lookFrame(boomCam(yaw, 10), look(), [CH.x, CH.y, CH.z]), rows);
      if (got.has(p1)) { visits[0]++; expect(got.get(p1)).toBe(0); expect(w.r.w.isBillboardOriented(p1), `yaw ${yaw}`).toBe(false); }
      if (got.has(p2)) { visits[1]++; expect(got.get(p2)).toBe(1); expect(w.r.w.isBillboardOriented(p2), `yaw ${yaw}`).toBe(true); }
    }
    expect(visits[0]).toBeGreaterThan(20);
    expect(visits[1]).toBeGreaterThan(20);
    const ctl = world();
    const c1 = put(ctl, ctl.chains.bill, CH.x + 4, CH.z);
    const levels = new Set<number>();
    for (let yaw = 0; yaw < 360; yaw += 5) { const got = cullFresh(ctl, lookFrame(boomCam(yaw, 10), look(), null), [c1]); if (got.has(c1)) levels.add(got.get(c1)!); }
    expect(levels.size, 'control: from the camera the same part takes several levels').toBeGreaterThan(1);
  });

  it('a billboard part\'s facing is the camera\'s: its pose row changes with the camera position (the heading) while its level, from the character, does not', () => {
    const w = world();
    const p = put(w, w.chains.bill, CH.x - 1, CH.z + 8); // 8.06 m ahead of the character (the camera looks that way): level 1, in view at yaw 0 and 25
    const rowOf = (): number[] => Array.from(w.r.a.parts!.tex.shadow.subarray(p * 16, p * 16 + 12));
    const at = (yaw: number): number[] => {
      w.r.w.resetFadeState(p);
      w.r.w.cull(lookFrame(boomCam(yaw, 10), look(), [CH.x, CH.y, CH.z]));
      expect(w.r.w.bandLevelOf(p), `the part is in view at yaw ${yaw}`).toBe(1); // visited (a part out of view keeps its old row, and no history)
      expect(w.r.w.isBillboardOriented(p)).toBe(true);
      return rowOf();
    };
    const a = at(0), b = at(25);
    expect(b, 'turned to face the camera at its new place').not.toEqual(a);
    expect(at(0), 'and back again, exactly').toEqual(a);
  });
});

describe('no anchor: today\'s rule (before login, Map View, logout)', () => {
  it('every part\'s level is retail\'s plain pick from the camera, over random cameras; the anchor coming and going continues from the level the part has', () => {
    const w = world();
    const { rows } = population(w);
    let seed = 12345;
    const rnd = (): number => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    for (let n = 0; n < 60; n++) {
      const cam: V3 = [CH.x + (rnd() - 0.5) * 60, 1 + rnd() * 4, CH.z + (rnd() - 0.5) * 60];
      const got = cullFresh(w, lookFrame(cam, look(), null), rows);
      for (const [i, l] of got) expect(l).toBe(w.r.w.pickLevel(i, cam[0], cam[1], cam[2], 0, 625, 0));
    }
    // a part at 7 m: plain from the camera at 4 m -> level 0; then Map View closes with the character 7 m away: held (band), where a fresh part would say level 1
    const w2 = world();
    const p = put(w2, w2.chains.near, 100, 96);
    const seeIt = (cam: V3, anchor: V3 | null): number => { w2.r.w.cull(lookFrame(cam, [100, 0, 96], anchor)); return w2.r.w.bandLevelOf(p); };
    expect(seeIt([97, 2, 94], null)).toBe(0); // the camera 4.1 m away
    expect(seeIt([60, 2, 96], [93, 0, 96])).toBe(0); // the character 7 m away: level 1 today, held at 0 by the band
    expect(seeIt([60, 2, 96], null)).toBe(2); // Map View again: the camera 40 m away, today's rule at once (no band)
    expect(seeIt([60, 2, 96], [93, 0, 96])).toBe(1); // the anchor is back: the character is 7 m away, finer exactly where today is: level 1 (7 < 12)
  });
});

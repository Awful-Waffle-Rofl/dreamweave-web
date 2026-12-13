/**
 * H4: `DynamicParts.skipUnchanged` (the host's `?acgl2dynfeed=1`). The knob changes WHEN a part's matrix is composed, never what the band holds, so every test here runs the
 * SAME poses through two worlds, one with the knob off (the loop as it was) and one with it on, and compares what the band, the part-matrix rows and the upload counters
 * received. The skip itself is pinned by a probe that makes a skipped compose observable (a rest pose edited between two poses).
 */
import { describe, expect, it } from 'vitest';
import { PIPE_MESH_OPAQUE, type PoseFrame } from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import type { ObjectRec } from '../packages/acgl2/src/index.js';

import { objectKnobsFromSearch } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const CAP = 64;
const CELL_A = (blockId(0, 0) | 0x0105) >>> 0, CELL_B = (blockId(0, 0) | 0x0106) >>> 0;

interface Pair { off: Rig; on: Rig; chain: number; chainOn: number }

function pair(): Pair {
  const mk = (): { r: Rig; chain: number } => {
    const r = rig({ dynamicParts: CAP });
    r.w.addBlock(blockId(0, 0));
    return { r, chain: addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]) };
  };
  const a = mk(), b = mk();
  b.r.w.dyn!.skipUnchanged = true;
  return { off: a.r, on: b.r, chain: a.chain, chainOn: b.chain };
}

/** A deterministic stream (mulberry32): the same numbers for both worlds, from a seed. */
function stream(seed: number): () => number {
  let s = seed | 0;
  return () => { s = (s + 0x6d2b79f5) | 0; let t = s; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

function quat(rnd: () => number): { x: number; y: number; z: number; w: number } {
  const x = rnd() - 0.5, y = rnd() - 0.5, z = rnd() - 0.5, w = rnd() + 0.5, n = Math.hypot(x, y, z, w);
  return { x: x / n, y: y / n, z: z / n, w: w / n };
}

function frameOf(rnd: () => number, k = 1): PoseFrame {
  return { origin: { x: rnd() * 2 * k, y: rnd() * 2 * k, z: rnd() * 2 * k }, orientation: quat(rnd) };
}

const frameOnce = (r: Rig): void => { r.a.beginFrame(frame([96, 30, -250])); r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET); };

/** Everything the two worlds must agree on, bit for bit: the f64 world matrix of every part, the part-matrix texture shadow, the band's per-frame counters and the upload counters. */
function expectSame(p: Pair, handles: number[], what: string): void {
  const a = new Float64Array(16), b = new Float64Array(16);
  for (const h of handles) {
    const o = { first: 0, count: 0 };
    expect(p.off.w.dyn!.rowsOf(h, o), `${what}: handle ${h} live`).toBe(p.on.w.dyn!.rowsOf(h, { first: 0, count: 0 }));
    for (let k = 0; k < o.count; k++) {
      const x = p.off.w.dyn!.partWorldInto(h, k, a), y = p.on.w.dyn!.partWorldInto(h, k, b);
      expect(y, `${what}: handle ${h} part ${k} posed`).toBe(x);
      if (x) expect(Array.from(b), `${what}: handle ${h} part ${k} matrix`).toEqual(Array.from(a));
    }
  }
  expect(Array.from(p.on.a.parts!.tex.shadow.subarray(0, CAP * 16)), `${what}: texture shadow`).toEqual(Array.from(p.off.a.parts!.tex.shadow.subarray(0, CAP * 16)));
  const so = p.off.w.dyn!.stats, sn = p.on.w.dyn!.stats;
  expect({ posed: sn.posed, skipped: sn.skipped, refiles: sn.refiles, filedNodes: sn.filedNodes }, `${what}: band counters`).toEqual({ posed: so.posed, skipped: so.skipped, refiles: so.refiles, filedNodes: so.filedNodes });
  expect(p.on.a.uploadStats, `${what}: upload counters`).toEqual(p.off.a.uploadStats);
}

describe('H4 skipUnchanged: the band holds the same matrices with the knob on and off', () => {
  it('a still creature and a moving one give identical part matrices, counters and uploads, step after step', () => {
    const p = pair();
    const parts = 5;
    const recFor = (r: Rig, chain: number, id: number): ObjectRec => makeRec(id, new Array<number>(parts).fill(chain), { offsets: [[0, 0, 0], [0, 1, 0], [0, 2, 0], [1, 0, 0], [-1, 0, 0]] });
    const still = [p.off, p.on].map((r, k) => r.w.dyn!.addObject(recFor(r, k === 0 ? p.chain : p.chainOn, 100)));
    const moving = [p.off, p.on].map((r, k) => r.w.dyn!.addObject(recFor(r, k === 0 ? p.chain : p.chainOn, 101)));
    expect(still[0]).toBe(still[1]); expect(moving[0]).toBe(moving[1]);
    const rnd = stream(7);
    const stillFrames: PoseFrame[] = Array.from({ length: parts }, () => frameOf(rnd));
    const movingFrames: PoseFrame[] = Array.from({ length: parts }, () => frameOf(rnd));
    const stillEntry = matrix(40, 0, 60), movingEntry = matrix(80, 0, 90);
    for (let t = 0; t < 12; t++) {
      // The moving creature's frames are rewritten IN PLACE, as the animation player does: a copy kept by reference would see no change.
      for (const f of movingFrames) { const n = frameOf(rnd); (f as { origin: unknown }).origin = n.origin; (f as { orientation: unknown }).orientation = n.orientation; }
      movingEntry[12] = 80 + t; // and it walks
      for (const r of [p.off, p.on]) {
        expect(r.w.dyn!.setObjectPose(still[0], stillEntry, stillFrames)).toBe(true);
        expect(r.w.dyn!.setObjectPose(moving[0], movingEntry, movingFrames)).toBe(true);
        frameOnce(r);
      }
      expectSame(p, [still[0], moving[0]], `step ${t}`);
    }
    // After the first step the still creature costs nothing and the moving one everything, in both worlds alike.
    expect(p.on.w.dyn!.stats).toMatchObject({ posed: parts, skipped: parts });
    expect(p.on.a.uploadStats.partRuns).toBe(p.off.a.uploadStats.partRuns);
  });

  it('every kind of change is seen: one part\'s frame, the entry, a frame going missing and coming back, a hide, the env cells; unchanged parts of a changed object stay skipped', () => {
    const p = pair();
    const parts = 4;
    const rec = (r: Rig, chain: number): ObjectRec => makeRec(200, new Array<number>(parts).fill(chain), { offsets: [[0, 0, 0], [1, 0, 0], [2, 0, 0], [3, 0, 0]] });
    const h = p.off.w.dyn!.addObject(rec(p.off, p.chain));
    expect(p.on.w.dyn!.addObject(rec(p.on, p.chainOn))).toBe(h);
    const rnd = stream(11);
    const fr: PoseFrame[] = Array.from({ length: parts }, () => frameOf(rnd));
    const entry = matrix(30, 0, 40);
    const poseBoth = (frames: PoseFrame[] | null, cells: number[] | null = null): void => {
      for (const r of [p.off, p.on]) { expect(r.w.dyn!.setObjectPose(h, entry, frames, cells, cells ? cells.length : 0)).toBe(true); frameOnce(r); }
    };
    poseBoth(fr); expectSame(p, [h], 'first pose');
    poseBoth(fr); expectSame(p, [h], 'same pose');
    expect(p.on.w.dyn!.stats).toMatchObject({ posed: 0, skipped: parts });
    // one part's orientation changes (a single component), in place
    (fr[2].orientation as { x: number }).x += 1e-9;
    poseBoth(fr); expectSame(p, [h], 'one component of one frame');
    expect(p.on.w.dyn!.stats.posed).toBe(1);
    // the entry changes
    entry[14] += 0.25;
    poseBoth(fr); expectSame(p, [h], 'entry');
    expect(p.on.w.dyn!.stats.posed).toBe(parts);
    // a frame goes missing (rest pose), then comes back
    poseBoth([fr[0], fr[1]]); expectSame(p, [h], 'two frames missing');
    poseBoth([fr[0], fr[1]]); expectSame(p, [h], 'two frames missing, again');
    poseBoth(fr); expectSame(p, [h], 'frames back');
    poseBoth(null); expectSame(p, [h], 'no frames');
    poseBoth(null); expectSame(p, [h], 'no frames, again');
    poseBoth(fr); expectSame(p, [h], 'frames back again');
    // hide: the next pose must compose and file the object afresh, with the very same inputs as before the hide
    for (const r of [p.off, p.on]) r.w.dyn!.hideObject(h);
    poseBoth(fr); expectSame(p, [h], 'after a hide');
    expect(p.on.w.dyn!.isFiled(h)).toBe(true);
    // env cells: the same matrix with a new cell set is a re-file without a new matrix
    poseBoth(fr, [CELL_A]); expectSame(p, [h], 'cells named');
    poseBoth(fr, [CELL_A]); expectSame(p, [h], 'same cells');
    poseBoth(fr, [CELL_B]); expectSame(p, [h], 'another cell');
    poseBoth(fr); expectSame(p, [h], 'cells dropped');
  });

  it('a pose made while the knob was off is never taken for the last one when it goes on, and a slot freed and re-taken starts clean', () => {
    const p = pair();
    const rnd = stream(23);
    const chains = (r: Rig, c: number): number[] => [c, c, c];
    const r1 = (r: Rig, c: number): ObjectRec => makeRec(300, chains(r, c));
    const r2 = (r: Rig, c: number): ObjectRec => makeRec(301, chains(r, c), { offsets: [[5, 0, 0], [6, 0, 0], [7, 0, 0]] });
    const h = p.off.w.dyn!.addObject(r1(p.off, p.chain));
    p.on.w.dyn!.addObject(r1(p.on, p.chainOn));
    const fa: PoseFrame[] = [frameOf(rnd), frameOf(rnd), frameOf(rnd)], fb: PoseFrame[] = [frameOf(rnd), frameOf(rnd), frameOf(rnd)];
    const entry = matrix(20, 0, 25);
    const poseBoth = (frames: PoseFrame[]): void => { for (const r of [p.off, p.on]) { r.w.dyn!.setObjectPose(h, entry, frames); frameOnce(r); } };
    poseBoth(fa); expectSame(p, [h], 'on, pose A');
    p.on.w.dyn!.skipUnchanged = false;
    poseBoth(fb); expectSame(p, [h], 'knob off, pose B');
    p.on.w.dyn!.skipUnchanged = true; // the signature recorded for A is gone; B is not A
    poseBoth(fa); expectSame(p, [h], 'knob on again, pose A');
    // the object goes and another takes its slot with a different rest pose, posed with the SAME entry and frames
    for (const r of [p.off, p.on]) expect(r.w.dyn!.removeObject(h)).toBe(true);
    const h2 = p.off.w.dyn!.addObject(r2(p.off, p.chain));
    expect(p.on.w.dyn!.addObject(r2(p.on, p.chainOn))).toBe(h2);
    poseBoth2(p, h2, entry, null); expectSame(p, [h2], 'a new object in the slot');
    function poseBoth2(pp: Pair, hh: number, e: Float64Array, f: PoseFrame[] | null): void { for (const r of [pp.off, pp.on]) { r.w.dyn!.setObjectPose(hh, e, f); frameOnce(r); } }
  });

  it('the compose really is skipped: a rest pose edited behind its back stays unseen while its inputs are unchanged, and is seen the moment an input changes', () => {
    const p = pair();
    const rec = (_r: Rig, c: number): ObjectRec => makeRec(400, [c]);
    const rOff = rec(p.off, p.chain), rOn = rec(p.on, p.chainOn);
    const h = p.off.w.dyn!.addObject(rOff);
    p.on.w.dyn!.addObject(rOn);
    const entry = matrix(10, 0, 10);
    const a = new Float64Array(16);
    for (const r of [p.off, p.on]) r.w.dyn!.setObjectPose(h, entry);
    // The probe: change the part's rest pose (what compose would read) between two poses with identical inputs.
    for (const rc of [rOff, rOn]) rc.parts[0].local[12] = 99;
    for (const r of [p.off, p.on]) r.w.dyn!.setObjectPose(h, entry);
    p.off.w.dyn!.partWorldInto(h, 0, a);
    expect(a[12], 'knob off recomposes every pose').toBe(10 + 99);
    p.on.w.dyn!.partWorldInto(h, 0, a);
    expect(a[12], 'knob on composed nothing: the inputs had not changed').toBe(10);
    // An input changes: the on world composes again and catches up.
    entry[12] = 11;
    for (const r of [p.off, p.on]) r.w.dyn!.setObjectPose(h, entry);
    p.on.w.dyn!.partWorldInto(h, 0, a);
    expect(a[12]).toBe(11 + 99);
  });
});

describe('H4 paddedFiling: an animating part is not re-filed while it stays inside the circle it was filed with, and the cull finds what it found', () => {
  it('a creature walking over cell lines with jittering limbs: same matrices, same parts drawn, every list the exact filing has is also in the padded one, and fewer re-files', () => {
    const p = pair();
    p.on.w.dyn!.paddedFiling = true;
    const parts = 6;
    const rec = (c: number): ObjectRec => makeRec(500, new Array<number>(parts).fill(c), { offsets: [[0, 0, 0], [0.5, 0, 0], [-0.5, 0, 0], [0, 0, 0.5], [0, 0, -0.5], [0, 1, 0]] });
    const h = p.off.w.dyn!.addObject(rec(p.chain));
    expect(p.on.w.dyn!.addObject(rec(p.chainOn))).toBe(h);
    const rnd = stream(31);
    const fr: PoseFrame[] = Array.from({ length: parts }, () => frameOf(rnd));
    const entry = matrix(8, 0, 20);
    const o = { first: 0, count: 0 };
    p.off.w.dyn!.rowsOf(h, o);
    const listsOf = (r: Rig, i: number): Set<number> => {
      const out = new Set<number>();
      for (let s = 0; s < r.w.blockCount; s++) for (let c = 0; c < 64; c++) if (r.w.blockKey[s] >= 0 && r.w.cellParts(s, c).includes(i)) out.add(s * 64 + c);
      return out;
    };
    let padded = 0;
    const calls = { off: 0, on: 0 }; // the cell-set computations: what a re-file costs and a kept filing saves
    for (const [k, r] of [['off', p.off], ['on', p.on]] as const) { const f = r.w.dynTouchedCells.bind(r.w); r.w.dynTouchedCells = (...a: Parameters<typeof f>) => { calls[k]++; return f(...a); }; }
    for (let t = 0; t < 300; t++) {
      for (const f of fr) { const n = frameOf(rnd, 0.2); (f as { origin: unknown }).origin = n.origin; (f as { orientation: unknown }).orientation = n.orientation; }
      entry[12] = 8 + t * 0.25; // 8 .. 83 m at a walking pace: crosses three 24 m cell lines
      for (const r of [p.off, p.on]) { expect(r.w.dyn!.setObjectPose(h, entry, fr)).toBe(true); frameOnce(r); }
      for (let k = 0; k < parts; k++) {
        const i = o.first + k;
        expect(p.on.w.dyn!.drawnLevelAt(i), `step ${t} part ${k} drawn`).toBe(p.off.w.dyn!.drawnLevelAt(i));
        const exact = listsOf(p.off, i), wide = listsOf(p.on, i);
        for (const l of exact) expect(wide.has(l), `step ${t} part ${k}: list ${l} of the exact filing`).toBe(true);
        if (wide.size > exact.size) padded++;
      }
      const a = new Float64Array(16), b = new Float64Array(16);
      for (let k = 0; k < parts; k++) {
        p.off.w.dyn!.partWorldInto(h, k, a); p.on.w.dyn!.partWorldInto(h, k, b);
        expect(Array.from(b)).toEqual(Array.from(a));
      }
      expect(Array.from(p.on.a.parts!.tex.shadow.subarray(0, CAP * 16))).toEqual(Array.from(p.off.a.parts!.tex.shadow.subarray(0, CAP * 16)));
    }
    expect(padded, 'the padding does file parts in lists their sphere does not touch').toBeGreaterThan(0);
    expect(calls.on, 'cell sets computed with padding, against the exact filing').toBeLessThan(calls.off / 2);
  });

  it('turning it off re-files every part in exactly the lists its sphere touches at the next cull, and a pose that leaves the circle re-files at once', () => {
    const p = pair();
    const dyn = p.on.w.dyn!;
    dyn.paddedFiling = true;
    const rec = (c: number): ObjectRec => makeRec(501, [c, c]);
    const h = p.off.w.dyn!.addObject(rec(p.chain));
    dyn.addObject(rec(p.chainOn));
    const entry = matrix(20, 0, 30);
    for (const r of [p.off, p.on]) { r.w.dyn!.setObjectPose(h, entry); frameOnce(r); }
    const listsOf = (r: Rig, i: number): number[] => {
      const out: number[] = [];
      for (let s = 0; s < r.w.blockCount; s++) for (let c = 0; c < 64; c++) if (r.w.blockKey[s] >= 0 && r.w.cellParts(s, c).includes(i)) out.push(s * 64 + c);
      return out.sort((x, y) => x - y);
    };
    expect(listsOf(p.on, 0).length).toBeGreaterThan(listsOf(p.off, 0).length);
    dyn.paddedFiling = false;
    frameOnce(p.on); // the next cull re-files
    expect(listsOf(p.on, 0)).toEqual(listsOf(p.off, 0));
    expect(listsOf(p.on, 1)).toEqual(listsOf(p.off, 1));
    // padded again, then a jump far outside the circle: the filing follows at once
    dyn.paddedFiling = true; frameOnce(p.on);
    const before = listsOf(p.on, 0);
    entry[12] = 150;
    for (const r of [p.off, p.on]) { r.w.dyn!.setObjectPose(h, entry); frameOnce(r); }
    for (const l of listsOf(p.off, 0)) expect(listsOf(p.on, 0)).toContain(l);
    for (const l of before) expect(listsOf(p.on, 0), 'the cells it left are gone').not.toContain(l);
  });
});


describe('H4 host knob: ?acgl2dynfeed', () => {
  it('reads 1 / 2 / on as the levels, anything else (absent, 0, 3, off, junk) as 0', () => {
    const level = (q: string): number | undefined => objectKnobsFromSearch(q).dynFeed;
    expect(level('')).toBe(0);
    expect(level('?acgl2dynfeed=1')).toBe(1);
    expect(level('?acgl2dynfeed=2')).toBe(2);
    expect(level('?acgl2dynfeed=on')).toBe(1);
    expect(level('?acgl2dynfeed=true')).toBe(1);
    expect(level('?acgl2dynfeed= 2 ')).toBe(2);
    expect(level('?acgl2dynfeed=0')).toBe(0);
    expect(level('?acgl2dynfeed=3')).toBe(0);
    expect(level('?acgl2dynfeed=off')).toBe(0);
    expect(level('?acgl2dynfeed=')).toBe(0);
    expect(level('?acgl2dynfeed=1x')).toBe(0);
  });
});

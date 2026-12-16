/**
 * The cell-visibility record (packages/world-geom/src/records/cellVisibility.ts: CellIdSet, CellRects, the camera arrays) and the host feed built on it
 * (dreamweave/acgl2/cellFeed.ts). C2-0 moved the sets out of cellFeed.ts WITHOUT changing behaviour, so the expected values below were captured by running
 * this same scenario against the code as it stood BEFORE the move (origin/acgl2 af58efe9), not against the new code. A change to the sets' member order,
 * membership, slot reuse or forget semantics, or to the frame the hub builds, changes a hash or a literal here.
 */
import { describe, expect, it } from 'vitest';
import { CellIdSet, CellRects, type CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import {
  Acgl2CellFeedHub, type Acgl2CellFeed, type CellFrame, type CellFrameSources, type IndoorViewLike, type SurfaceBlockLike,
} from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';

/** mulberry32: a fixed random stream. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a over a list of numbers (as their decimal text). */
function fnv(parts: number[]): number {
  let h = 0x811c9dc5;
  for (const p of parts) {
    const s = String(p) + ',';
    for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h >>> 0;
}

/** A pool of ids that includes ones above 2^31 (full ids of high landblocks) and repeats across blocks. */
const POOL = [0x0101, 0x0102, 0x0103, 0x5a400100, 0x5a400101, 0xa9b40100, 0xfffe0105, 0xffff0100, 0x0000ffff, 7, 8, 9];

function setTrace(seed: number): number {
  const r = rng(seed);
  const s = new CellIdSet();
  const trace: number[] = [];
  for (let step = 0; step < 4000; step++) {
    const roll = r();
    const id = POOL[Math.floor(r() * POOL.length)] >>> 0;
    if (roll < 0.55) s.add(id);
    else if (roll < 0.7) s.has(id) ? trace.push(1) : trace.push(0);
    else if (roll < 0.85) s.forget(id);
    else if (roll < 0.9) s.reset();
    else s.add((id + step) >>> 0); // many distinct ids: grows the typed array past its first 64 slots
    if (step % 7 === 0) {
      trace.push(s.count);
      for (let i = 0; i < s.count; i++) trace.push(s.ids[i]);
      for (const p of POOL) trace.push(s.has(p >>> 0) ? 1 : 0);
    }
  }
  return fnv(trace);
}

function rectTrace(seed: number): number {
  const r = rng(seed);
  const rc = new CellRects();
  const trace: number[] = [];
  for (let step = 0; step < 3000; step++) {
    const roll = r();
    const id = (POOL[Math.floor(r() * POOL.length)] + (r() < 0.2 ? step : 0)) >>> 0;
    if (roll < 0.6) rc.set(id, Math.fround(r() * 2 - 1), Math.fround(r() * 2 - 1), Math.fround(r()), Math.fround(r()));
    else if (roll < 0.75) trace.push(rc.indexOf(id));
    else if (roll < 0.9) rc.forget(id);
    else rc.reset();
    if (step % 11 === 0) {
      trace.push(rc.count);
      for (let i = 0; i < rc.count; i++) { trace.push(rc.ids[i]); for (let k = 0; k < 4; k++) trace.push(rc.vals[i * 4 + k]); }
      for (const p of POOL) trace.push(rc.indexOf(p >>> 0));
    }
  }
  return fnv(trace);
}

/** Frames of one scripted walk (outdoors -> indoor view -> dungeon -> outdoors), copied on receipt: the host reuses the frame. */
function hubWalk(): string {
  const frames: unknown[] = [];
  const list = (set: { ids: Uint32Array; count: number }): number[] => Array.from(set.ids.subarray(0, set.count));
  const target: Acgl2CellFeed = {
    loadCell: () => true,
    unloadCell: () => {},
    setCellFrame: (f: CellFrame) => {
      const rects: number[][] = [];
      for (let i = 0; i < f.rects.count; i++) rects.push([f.rects.ids[i], f.rects.vals[i * 4], f.rects.vals[i * 4 + 1], f.rects.vals[i * 4 + 2], f.rects.vals[i * 4 + 3]]);
      frames.push({ mode: f.mode, no: f.frameNo, land: f.landscape, drawn: list(f.drawn), open: list(f.openGate), pool: list(f.pool), rects });
    },
  };
  const registry = new Map<number, { meshes: Map<number, { visible: boolean }>; stabSet: Set<number> }>();
  registry.set(0x5a40, { meshes: new Map([[0x101, { visible: true }], [0x102, { visible: false }], [0x103, { visible: true }]]), stabSet: new Set([0x103]) });
  registry.set(0xa9b4, { meshes: new Map([[0x100, { visible: true }]]), stabSet: new Set<number>() });
  let indoor: IndoorViewLike | null = null;
  let clip: ReadonlyMap<number, { x0: number; y0: number; x1: number; y1: number }> | null = null;
  let inDungeon = false;
  let landscape = true;
  const dungeon = new Map<number, { visible: boolean }>([[0x59500100, { visible: true }], [0x59500101, { visible: false }], [0x59500102, { visible: true }]]);
  let drawn: ReadonlySet<number> | null = null;
  let pool: ReadonlySet<number> | null = null;
  const sources: CellFrameSources = {
    surface: () => registry as unknown as ReadonlyMap<number, SurfaceBlockLike>,
    indoorView: () => indoor,
    indoorClip: () => clip,
    landscape: () => landscape,
    dungeon: { active: () => inDungeon, cells: () => dungeon, drawnCells: () => drawn, pool: () => pool },
  };
  const cam: CellCamera = { view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array(3) };
  const hub = new Acgl2CellFeedHub();
  hub.attach(target);
  hub.update(sources, cam, 1);
  indoor = { blockKey: 0x5a40, cells: new Set([0x101, 0x102]) };
  clip = new Map([[0x101, { x0: -0.5, y0: -0.25, x1: 0.5, y1: 0.75 }], [0x102, { x0: 0, y0: 0, x1: 1, y1: 1 }]]);
  landscape = false;
  hub.update(sources, cam, 2);
  clip = new Map([[0x102, { x0: -1, y0: -1, x1: 0.25, y1: 0.5 }]]);
  registry.get(0x5a40)!.meshes.get(0x102)!.visible = true;
  hub.update(sources, cam, 3);
  indoor = null; clip = null; landscape = true; inDungeon = true;
  drawn = new Set([0x0100, 0x0102]);
  hub.update(sources, cam, 4);
  drawn = new Set([0x0105]);                       // no streamed group in the set: the black-frame guard, the groups' own visibility rules
  pool = new Set([0x0101]);
  hub.update(sources, cam, 5);
  inDungeon = false; drawn = null; pool = null;
  hub.update(sources, cam, 6);
  registry.delete(0xa9b4);                         // a block leaves: its cell's stamps are forgotten
  hub.update(sources, cam, 7);
  return JSON.stringify(frames);
}

// Captured from the pre-move code (see the header).
const GOLDEN_SET = [2150821195, 1691897583, 1215249849];
const GOLDEN_RECT = [2336887433, 2245786398, 3017404911];
// GOLDEN_WALK was captured from the pre-move code, then the `pool` of every surface-mode frame (1, 2, 3, 6, 7) was RE-DERIVED BY HAND at BUG.light-threshold: the pool is now every
// streamed surface cell whoever looks (drawn or not), plus the indoor viewer's cells, so it is the registry's cells in order (the viewer's cells add nothing new). The drawn, open, rect
// and dungeon (frames 4, 5) values are still the captured ones; the pool values are not an old-code pin.
const GOLDEN_WALK = '[{"mode":0,"no":1,"land":true,"drawn":[1514144001,1514144003,2847146240],"open":[1514144003],"pool":[1514144001,1514144002,1514144003,2847146240],"rects":[]},{"mode":1,"no":2,"land":false,"drawn":[1514144001,1514144003,2847146240],"open":[1514144003],"pool":[1514144001,1514144002,1514144003,2847146240],"rects":[[1514144001,-0.5,-0.25,0.5,0.75],[1514144002,0,0,1,1]]},{"mode":1,"no":3,"land":false,"drawn":[1514144001,1514144002,1514144003,2847146240],"open":[1514144003],"pool":[1514144001,1514144002,1514144003,2847146240],"rects":[[1514144002,-1,-1,0.25,0.5]]},{"mode":2,"no":4,"land":false,"drawn":[1498415360,1498415362],"open":[],"pool":[1498415360,1498415361,1498415362],"rects":[]},{"mode":2,"no":5,"land":false,"drawn":[1498415360,1498415362],"open":[],"pool":[1498415361],"rects":[]},{"mode":0,"no":6,"land":true,"drawn":[1514144001,1514144002,1514144003,2847146240],"open":[1514144003],"pool":[1514144001,1514144002,1514144003,2847146240],"rects":[]},{"mode":0,"no":7,"land":true,"drawn":[1514144001,1514144002,1514144003],"open":[1514144003],"pool":[1514144001,1514144002,1514144003],"rects":[]}]';

describe('cell-visibility record: values pinned from the pre-move code', () => {
  it('CellIdSet: a 4000-step random scenario equals the old implementation', () => {
    expect([setTrace(1), setTrace(2), setTrace(3)]).toEqual(GOLDEN_SET);
  });
  it('CellRects: a 3000-step random scenario equals the old implementation', () => {
    expect([rectTrace(1), rectTrace(2), rectTrace(3)]).toEqual(GOLDEN_RECT);
  });
  it('the hub builds the same frames over a walk outdoors, indoors, through a dungeon and out', () => {
    expect(hubWalk()).toBe(GOLDEN_WALK);
  });
  it('CellIdSet keeps insertion order, ignores a repeat, and a reset empties without forgetting capacity', () => {
    const s = new CellIdSet();
    s.add(0xa9b40100); s.add(5); s.add(0xa9b40100);
    expect(Array.from(s.ids.subarray(0, s.count))).toEqual([0xa9b40100, 5]);
    expect(s.has(0xa9b40100)).toBe(true);
    s.reset();
    expect(s.count).toBe(0);
    expect(s.has(5)).toBe(false);
    s.add(5);
    expect(s.count).toBe(1);
  });
  it('CellRects reuses a slot for a repeated id and answers -1 for a cell with no rect', () => {
    const r = new CellRects();
    r.set(0x5a400101, 0, 0, 1, 1);
    r.set(0x5a400101, -1, -1, 0.5, 0.5);
    expect(r.count).toBe(1);
    expect(Array.from(r.vals.subarray(0, 4))).toEqual([-1, -1, 0.5, 0.5]);
    expect(r.indexOf(0x5a400101)).toBe(0);
    expect(r.indexOf(9)).toBe(-1);
    r.forget(0x5a400101);
    expect(r.indexOf(0x5a400101)).toBe(-1);
  });
});

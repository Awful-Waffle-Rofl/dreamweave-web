/**
 * The acgl2 host's env-cell feed (dreamweave/acgl2/cellFeed.ts, M2 A2.4): `Acgl2CellFeedHub` keeps acgl2's cell model equal to the cells the host
 * has loaded (surface cells in the streamer's registry, a dungeon's streamed groups) and hands acgl2 one CellFrame per frame, built from the SAME
 * objects three draws from. Pinned here, against a recording fake of the acgl2 side (the interface a later acgl2 change implements):
 *
 *   - load / unload pair up over a scripted walk in and out of buildings and through a dungeon portal (nothing leaks, nothing unloads twice);
 *   - the census: per frame, the cells acgl2 is told to draw are exactly the cell groups three's own visibility rules left visible (the REAL
 *     applySurfaceCellVisibility and the REAL DungeonCellFlood, not copies of them);
 *   - the view rectangles of the indoor flood arrive as full ids and copies; the pool and open-gate cells follow their sources;
 *   - no per-frame allocation (identity of the frame, its sets and its rects; no Set or Map constructed), with a naive builder as positive control;
 *   - a refusing, throwing or late-attached target.
 *
 * The last block walks the real dungeon 0x5950 through the real cell flood (dats; skipped without them).
 */
import { TestCamera } from './_harness/testNode.js';
import { cameraRecordOf, recordOfCamera } from './_harness/cameraRecordOf.js';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as v8 from 'node:v8';
import * as vm from 'node:vm';
import {
  Acgl2CellFeedHub, CELL_MODE_DUNGEON, CELL_MODE_INDOOR_VIEW, CELL_MODE_OUTDOORS, CELL_REFUSED_RETRY_FRAMES, CELL_RETRIES_PER_FRAME,
  type Acgl2CellFeed, type CellFrame, type CellFrameSources, type IndoorViewLike, type SurfaceBlockLike,
} from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import type { CellCamera, CellViewRect } from '@ac/world-geom/records/cellVisibility.js';
import { cellPortalGraph, type CellPortalData, type ClipRect } from '@ac/world-geom/portalFlood.js';
import { floodIndoorClips } from '@ac/world-geom/records/cellVisibility.js';
import { allocPerFrame, CONTROL_MIN_BYTES_PER_FRAME, positiveControl } from './_harness/allocProbe.ts';
import { cellArraysOf, floodFromCamera } from './_harness/indoorFlood.js';
import { applySurfaceCellVisibility } from '../packages/renderer/src/world/buildingCells.js';
import { DungeonViewRecord } from '@ac/world-geom/records/cellVisibility.js';
import { CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import { DungeonCellFlood, setDungeonCellFloodOverride } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { UnreachedFlood } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { DOOR_TRIS, LB as LB_SC, POSES as POSES_SC, ROOMS as ROOMS_SC, cellDataOf, viewProjOf } from './_harness/doorwayCullScenarios.js';

/** A gc function for this process: the runner is not started with --expose-gc, so switch it on at runtime and take it from a fresh context. */
function gcFn(): () => void {
  v8.setFlagsFromString('--expose-gc');
  return vm.runInNewContext('gc') as () => void;
}

const camArrays = new CellCameraArrays();
const CAMERA: CellCamera = { view: new Float64Array(16), proj: new Float32Array(16), cameraPos: new Float64Array(3) };
const BLOCK_A = 0x5a40;   // blockKey (bx << 8) | by
const BLOCK_B = 0x5a41;
const full = (blockKey: number, idx: number): number => (((blockKey & 0xffff) << 16) | idx) >>> 0;
const DUNGEON_LB = 0x5950;

/** An acgl2 side that records nothing (the recording fake copies every frame, which would be the allocation measured). */
class NullFeed implements Acgl2CellFeed {
  frames = 0;
  loadCell(): boolean { return true; }
  unloadCell(): void { /* none */ }
  setCellFrame(): void { this.frames++; }
}

/** An acgl2 side that refuses the given cells for a non-streaming reason and records nothing but a count. */
class RefusingFeed implements Acgl2CellFeed {
  asks = 0;
  constructor(private readonly refuse: Set<number>) {}
  loadCell(id: number): boolean { if (!this.refuse.has(id)) return true; this.asks++; return false; }
  lastRefusalWasMiss(): boolean { return false; }
  unloadCell(): void { /* none */ }
  setCellFrame(): void { /* none */ }
}

/** The acgl2 side: records the calls and keeps the loaded set; a frame is copied on receipt (the host reuses it). */
class FakeAcgl2 implements Acgl2CellFeed {
  readonly loaded = new Set<number>();
  readonly log: string[] = [];
  readonly frames: Array<{ mode: number; frameNo: number; landscape: boolean; drawn: number[]; open: number[]; pool: number[]; rects: Array<[number, number, number, number, number]> }> = [];
  refuse = new Set<number>();
  /** What `lastRefusalWasMiss` answers after a refusal. */
  refusalIsMiss = true;
  lastRefusalWasMiss(): boolean { return this.refusalIsMiss; }
  throwFor = new Set<number>();
  throwOn: 'load' | 'unload' | 'frame' | null = null;
  doubleLoads = 0;
  doubleUnloads = 0;
  loadCell(id: number): boolean {
    if (this.throwOn === 'load') throw new Error('load boom');
    this.log.push(`+${id.toString(16)}`);
    if (this.throwFor.has(id)) throw new Error('load boom');
    if (this.refuse.has(id)) return false;
    if (this.loaded.has(id)) this.doubleLoads++;
    this.loaded.add(id);
    return true;
  }
  unloadCell(id: number): void {
    if (this.throwOn === 'unload') throw new Error('unload boom');
    this.log.push(`-${id.toString(16)}`);
    if (!this.loaded.delete(id)) this.doubleUnloads++;
  }
  setCellFrame(f: CellFrame): void {
    if (this.throwOn === 'frame') throw new Error('frame boom');
    this.judge = f.doorway ?? null;
    const list = (set: { ids: Uint32Array; count: number }): number[] => Array.from(set.ids.subarray(0, set.count)).sort((x, y) => x - y);
    const rects: Array<[number, number, number, number, number]> = [];
    for (let i = 0; i < f.rects.count; i++) rects.push([f.rects.ids[i], f.rects.vals[i * 4], f.rects.vals[i * 4 + 1], f.rects.vals[i * 4 + 2], f.rects.vals[i * 4 + 3]]);
    this.frames.push({ mode: f.mode, frameNo: f.frameNo, landscape: f.landscape, drawn: list(f.drawn), open: list(f.openGate), pool: list(f.pool), rects: rects.sort((x, y) => x[0] - y[0]) });
  }
  /** The doorway judge the latest frame carried (CellFrame.doorway), by reference: the host reuses it. */
  judge: CellFrame['doorway'] = null;
  get last() { return this.frames[this.frames.length - 1]; }
}

interface Mesh { visible: boolean }
/** The page's three-side state the feed reads: the streamer's registry, the indoor view, the dungeon's groups. */
class World {
  readonly registry = new Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>();
  indoor: IndoorViewLike | null = null;
  clip: ReadonlyMap<number, CellViewRect> | null = null;
  /** The dungeon view record (C2-dg): `groups` are its streamed-cell slots (`visible` = the player's-PVS answer). */
  readonly record = new DungeonViewRecord();
  readonly groups = this.record.cells;
  inDungeon = false;
  landscape = true;
  rule: DungeonCellFlood | null = null;
  floodCells: ReadonlySet<number> | null = null;
  player = 0;

  block(key: number, stab: number[], cells: number[]): void {
    this.registry.set(key, { meshes: new Map(cells.map((c) => [c, { visible: false }])), stabSet: new Set(stab) });
  }
  setGroups(ids: number[]): void {
    for (const id of [...this.groups.keys()]) if (!ids.includes(id)) this.groups.delete(id);
    for (const id of ids) if (!this.groups.has(id)) this.groups.set(id, { visible: true });
  }
  sources(): CellFrameSources {
    return {
      surface: () => this.registry as unknown as ReadonlyMap<number, SurfaceBlockLike>,
      indoorView: () => this.indoor,
      indoorClip: () => this.clip,
      landscape: () => this.landscape,
      dungeon: {
        active: () => this.inDungeon,
        cells: () => this.groups,
        drawnCells: (cam) => this.rule?.drawnCells(cam) ?? null,
      },
    };
  }
  makeRule(): DungeonCellFlood {
    this.rule = new DungeonCellFlood({
      record: this.record,
      reached: () => this.floodCells,
      active: () => this.inDungeon,
      playerCell: () => this.player,
      spill: () => null,
    });
    return this.rule;
  }
}

/** The three-side visibility scan the census compares against: what is visible, independently of the feed's own traversal. */
function threeVisible(w: World): number[] {
  const out: number[] = [];
  for (const [bk, b] of w.registry) for (const [idx, m] of b.meshes) if (m.visible) out.push(full(bk, idx));
  if (w.inDungeon) {
    // The rule's outcome restated: the cells whose index is in the drawn set when any streamed cell is (else it stands down), otherwise the PVS slots.
    const r = w.record;
    const byRule = r.valid && r.drawn.size > 0 && [...w.groups.keys()].some((id) => r.drawn.has(id & 0xffff));
    for (const [id, g] of w.groups) if (byRule ? r.drawn.has(id & 0xffff) : g.visible) out.push(id >>> 0);
  }
  return out.sort((a, b) => a - b);
}

beforeEach(() => { setDungeonCellFloodOverride(true); });
afterEach(() => { setDungeonCellFloodOverride(null); });

describe('Acgl2CellFeedHub: load / unload pairing over a walk', () => {
  it('a walk into a building, out, through a dungeon portal and back leaves nothing loaded, with each cell loaded once per life', () => {
    const w = new World();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    let n = 0;
    const tick = (): void => hub.update(w.sources(), CAMERA, ++n);
    const seenEver = new Set<number>();
    const check = (): void => {
      tick();
      const host = new Set<number>();
      for (const [bk, b] of w.registry) for (const idx of b.meshes.keys()) host.add(full(bk, idx));
      if (w.inDungeon) for (const id of w.groups.keys()) host.add(id >>> 0);
      expect([...fake.loaded].sort()).toEqual([...host].sort());
      host.forEach((id) => seenEver.add(id));
    };

    check();                                                          // outdoors, nothing built
    w.block(BLOCK_A, [0x100], [0x100]); check();                     // stab cell of building A built
    w.registry.get(BLOCK_A)!.meshes.set(0x101, { visible: false });  // the player steps in: PVS cells built on demand
    w.registry.get(BLOCK_A)!.meshes.set(0x102, { visible: false }); check();
    w.block(BLOCK_B, [0x100], [0x100]); check();                     // a second building streams in
    w.registry.delete(BLOCK_A); check();                              // the player left A: its cells retire
    w.registry.delete(BLOCK_B); check();
    w.inDungeon = true; w.setGroups([full(DUNGEON_LB, 0x100), full(DUNGEON_LB, 0x101)]); check();      // portal into a dungeon
    w.setGroups([full(DUNGEON_LB, 0x101), full(DUNGEON_LB, 0x102), full(DUNGEON_LB, 0x103)]); check(); // streaming along
    w.setGroups([full(DUNGEON_LB, 0x103)]); check();
    w.inDungeon = false; w.setGroups([]); check();                    // back out
    w.block(BLOCK_A, [0x100], [0x100, 0x101]); check();               // re-entry: the same cells load AGAIN (a new life)
    w.registry.clear(); check();

    expect(fake.loaded.size).toBe(0);
    expect(fake.doubleLoads).toBe(0);
    expect(fake.doubleUnloads).toBe(0);
    expect(hub.counts).toMatchObject({ loaded: 0, refused: 0 });
    expect(hub.counts.loads).toBe(hub.counts.unloads);
    expect(seenEver.size).toBeGreaterThanOrEqual(8);
    // Re-entry loaded the re-built cells a second time, each time paired by an unload.
    expect(fake.log.filter((l) => l === `+${full(BLOCK_A, 0x100).toString(16)}`).length).toBe(2);
    expect(fake.log.filter((l) => l === `-${full(BLOCK_A, 0x100).toString(16)}`).length).toBe(2);
  });

  it('attach starts fresh books: nothing is loaded until the next update, which loads what the host has THEN (a cell dropped while detached is never loaded); a second attach reloads the whole set into the new target only', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const hub = new Acgl2CellFeedHub();
    hub.update(w.sources(), CAMERA, 1);                    // detached: reads nothing, tells nothing
    const a = new FakeAcgl2();
    hub.attach(a);
    expect(a.log).toEqual([]);
    hub.update(w.sources(), CAMERA, 2);
    expect([...a.loaded].sort()).toEqual([full(BLOCK_A, 0x100), full(BLOCK_A, 0x101)]);
    const b = new FakeAcgl2();
    hub.attach(b);                                         // acgl2 rebuilt
    expect(b.log).toEqual([]);
    hub.update(w.sources(), CAMERA, 3);
    expect([...b.loaded].sort()).toEqual([full(BLOCK_A, 0x100), full(BLOCK_A, 0x101)]);
    expect(b.doubleLoads).toBe(0);
    // F6 ghost: detach, the host drops the cell, re-attach: the dead cell is never asked for.
    hub.detach();
    expect(hub.attached).toBe(false);
    w.registry.delete(BLOCK_A);
    const c = new FakeAcgl2();
    hub.attach(c);
    hub.update(w.sources(), CAMERA, 4);
    expect(c.log).toEqual([]);
    expect(b.loaded.size).toBe(2);                         // the detached target is not told anything
    expect(hub.counts).toMatchObject({ loaded: 0, refused: 0 });
  });

  it('a detached hub does not keep the old target alive', async () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100]);
    const hub = new Acgl2CellFeedHub();
    let target: FakeAcgl2 | null = new FakeAcgl2();
    const ref = new WeakRef(target);
    hub.attach(target);
    hub.update(w.sources(), CAMERA, 1);
    hub.detach();
    target = null;
    await new Promise((r) => setTimeout(r, 0));          // a WeakRef target stays alive until the creating job ends
    const gc = gcFn();
    gc();
    expect(ref.deref()).toBeUndefined();
  });

  it('PIN: a cell that is refused for good is asked about a handful of times over 1000 frames (30, then 300, then 1800 frames apart), not every 30', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x100));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    for (let i = 1; i <= 1000; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts.loadCalls).toBe(3);                                  // ticks 1, 31, 331
    for (let i = 1001; i <= 4000; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts.loadCalls).toBe(5);                                  // 2131, 3931
  });

  it('an arrival resets the backoff (the cell is asked again within 30 frames)', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const asks = (): number => fake.log.filter((l) => l === `+${full(BLOCK_A, 0x101).toString(16)}`).length;
    for (let i = 1; i <= 400; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks()).toBe(3);                                                // ticks 1, 31, 331: now 1800 apart
    fake.refuse.clear();
    for (let i = 401; i <= 500; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks()).toBe(3);                                                // nothing told it
    hub.noteArrival();
    for (let i = 501; i <= 540; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks()).toBe(4);
    expect(hub.counts.refused).toBe(0);
  });

  it('PIN: a refusal that is NOT a streaming miss (capacity, no data) keeps the 30-frame retry for good: nothing signals when room appears', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));
    fake.refusalIsMiss = false;
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const asks = (): number => fake.log.filter((l) => l === `+${full(BLOCK_A, 0x101).toString(16)}`).length;
    for (let i = 1; i <= 400; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks()).toBe(14);                                               // ticks 1, 31, ..., 391
    fake.refuse.clear();
    for (let i = 401; i <= 430; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts.refused).toBe(0);                                    // taken within 30 frames of the room appearing, with no arrival and no unload
  });

  it('PIN: every arrival is honoured at once: a cell refused twice (next retry due at 331) whose file arrives at tick 100 is asked again within 30 frames of the arrival', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    for (let i = 1; i <= 5; i++) { if (i === 5) hub.noteArrival(); hub.update(w.sources(), CAMERA, i); }   // an earlier arrival, as on a cold entry
    for (let i = 6; i <= 99; i++) hub.update(w.sources(), CAMERA, i);
    fake.refuse.clear();                                                   // the file arrives at tick 100
    hub.noteArrival();
    for (let i = 100; i <= 100 + CELL_REFUSED_RETRY_FRAMES; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts.refused).toBe(0);
  });

  it('PIN: the retry work is paced: with 6 refused cells due at once only CELL_RETRIES_PER_FRAME are asked per frame, oldest attempt first', () => {
    const w = new World();
    const idx = [0x101, 0x102, 0x103, 0x104, 0x105, 0x106];
    w.block(BLOCK_A, [0x100], [0x100, ...idx]);
    const fake = new FakeAcgl2();
    for (const i of idx) fake.refuse.add(full(BLOCK_A, i));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);                                    // first asks: not paced
    expect(hub.counts.refused).toBe(6);
    const mark = fake.log.length;
    for (let i = 2; i <= 30; i++) hub.update(w.sources(), CAMERA, i);
    expect(fake.log.length).toBe(mark);
    hub.update(w.sources(), CAMERA, 31);
    expect(fake.log.slice(mark)).toEqual([0x101, 0x102].map((i) => `+${full(BLOCK_A, i).toString(16)}`));
    hub.update(w.sources(), CAMERA, 32);
    expect(fake.log.slice(mark + 2)).toEqual([0x103, 0x104].map((i) => `+${full(BLOCK_A, i).toString(16)}`));
    hub.noteArrival();                                                     // an arrival does not lift the pacing either
    const before = fake.log.length;
    hub.update(w.sources(), CAMERA, 33);
    expect(fake.log.length - before).toBe(CELL_RETRIES_PER_FRAME);
  });

  it('a load that THROWS is not a streaming miss, whatever the last refusal said: it keeps the 30-frame retry', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));                                 // refusal 1: a miss (the flag stays true)
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);                                    // asked at 1: refused as a miss (tries 1)
    fake.refuse.clear(); fake.throwFor.add(full(BLOCK_A, 0x101));          // from now on it throws
    for (let i = 2; i <= 100; i++) hub.update(w.sources(), CAMERA, i);
    const asks = fake.log.filter((l) => l === `+${full(BLOCK_A, 0x101).toString(16)}`).length;
    expect(asks).toBeGreaterThanOrEqual(4);                                // 1, 31, 61, 91 (a miss-style backoff after the 31 would have waited to 331)
  });

  it('a refused cell is not counted as loaded, is retried 30 frames after ITS OWN last attempt, and is never unloaded if acgl2 never took it', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const asks = (id: number): number => fake.log.filter((l) => l === `+${id.toString(16)}`).length;
    const refusedId = full(BLOCK_A, 0x101);
    for (let i = 1; i <= 10; i++) hub.update(w.sources(), CAMERA, i);     // refused on tick 1
    expect(hub.counts).toMatchObject({ loaded: 1, refused: 1, loads: 1 });
    w.registry.get(BLOCK_A)!.meshes.set(0x102, { visible: false });       // a second cell, refused LATER (tick 11)
    fake.refuse.add(full(BLOCK_A, 0x102));
    hub.update(w.sources(), CAMERA, 11);
    for (let i = 12; i <= CELL_REFUSED_RETRY_FRAMES; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks(refusedId)).toBe(1);                                       // tick 30: 29 frames after its attempt, not yet
    hub.update(w.sources(), CAMERA, 31);                                   // tick 31: 30 after tick 1
    expect(asks(refusedId)).toBe(2);
    expect(asks(full(BLOCK_A, 0x102))).toBe(1);                            // the later cell keeps its own clock (due at tick 41)
    for (let i = 32; i <= 41; i++) hub.update(w.sources(), CAMERA, i);
    expect(asks(full(BLOCK_A, 0x102))).toBe(2);
    fake.refuse.clear();
    for (let i = 42; i <= 80; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts).toMatchObject({ loaded: 1, refused: 2 }); // the second retry of each waits CELL_REFUSED_BACKOFF_FRAMES[1] frames: the cause is gone but nothing says so
    hub.noteArrival();                                                     // ... a streamed file arrived: the backoff starts over, each is due 30 frames after its last attempt (31, 41)
    for (let i = 81; i <= 120; i++) hub.update(w.sources(), CAMERA, i);
    expect(hub.counts).toMatchObject({ loaded: 3, refused: 0 });
    expect(hub.counts.loadCalls).toBeGreaterThan(hub.counts.loads);       // loads = accepted only
    // A refused cell the host drops meanwhile is forgotten without an unload.
    const w2 = new World();
    w2.block(BLOCK_A, [0x100], [0x100]);
    const f2 = new FakeAcgl2();
    f2.refuse.add(full(BLOCK_A, 0x100));
    const h2 = new Acgl2CellFeedHub();
    h2.attach(f2);
    h2.update(w2.sources(), CAMERA, 1);
    w2.registry.clear();
    h2.update(w2.sources(), CAMERA, 2);
    expect(f2.log.filter((l) => l.startsWith('-'))).toEqual([]);
    expect(h2.counts).toMatchObject({ loaded: 0, refused: 0 });
  });

  it('F2: one throwing loadCell is a refusal, never starving the other cells or the unloads; it is retried on the retry clock', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101, 0x102]);
    w.block(BLOCK_B, [0x100], [0x100]);
    const errs: string[] = [];
    const fake = new FakeAcgl2();
    fake.throwFor.add(full(BLOCK_A, 0x100));
    const hub = new Acgl2CellFeedHub((where) => errs.push(where));
    hub.attach(fake);
    for (let i = 1; i <= 5; i++) hub.update(w.sources(), CAMERA, i);
    expect([...fake.loaded].sort()).toEqual([full(BLOCK_A, 0x101), full(BLOCK_A, 0x102), full(BLOCK_B, 0x100)]);
    expect(hub.counts).toMatchObject({ loaded: 3, refused: 1 });
    expect(errs).toEqual(['loadCell']);                    // once, not every frame
    w.registry.delete(BLOCK_B);                            // an unload still happens while the poisoned cell sits in the registry
    hub.update(w.sources(), CAMERA, 6);
    expect(fake.loaded.has(full(BLOCK_B, 0x100))).toBe(false);
    fake.throwFor.clear();
    for (let i = 7; i <= 40; i++) hub.update(w.sources(), CAMERA, i);
    expect(fake.loaded.has(full(BLOCK_A, 0x100))).toBe(true);
    w.registry.clear();
    hub.update(w.sources(), CAMERA, 41);
    expect(fake.loaded.size).toBe(0);
    expect(fake.doubleUnloads).toBe(0);
  });

  it('a throwing unloadCell is reported and forgotten (no retry, no double unload); a throwing setCellFrame is reported and never reaches the caller', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const errs: string[] = [];
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub((where) => errs.push(where));
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    fake.throwOn = 'unload';
    w.registry.clear();
    expect(() => hub.update(w.sources(), CAMERA, 2)).not.toThrow();
    expect(errs).toEqual(['unloadCell', 'unloadCell']);
    fake.throwOn = null;
    hub.update(w.sources(), CAMERA, 3);
    expect(hub.counts).toMatchObject({ loaded: 0, refused: 0 });
    fake.throwOn = 'frame';
    expect(() => hub.update(w.sources(), CAMERA, 4)).not.toThrow();
    expect(errs).toContain('setCellFrame');
  });

  it('F3: a throw while BUILDING the frame skips setCellFrame (acgl2 keeps its last good frame) and the next good frame is delivered whole', () => {
    const w = new World();
    w.inDungeon = true;
    const A = full(DUNGEON_LB, 0x100);
    w.setGroups([A]);
    let boom = false;
    const errs: string[] = [];
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub((where) => errs.push(where));
    hub.attach(fake);
    const src = w.sources();
    src.dungeon.drawnCells = () => { if (boom) throw new Error('flood boom'); return new Set([0x100]); };
    hub.update(src, CAMERA, 1);
    expect(fake.frames.length).toBe(1);
    expect(fake.last.drawn).toEqual([A]);
    boom = true;
    hub.update(src, CAMERA, 2);
    expect(errs).toEqual(['build']);
    expect(fake.frames.length).toBe(1);                    // nothing half-built was sent
    boom = false;
    hub.update(src, CAMERA, 3);
    expect(fake.frames.length).toBe(2);
    expect(fake.last.drawn).toEqual([A]);
  });
});

describe('Acgl2CellFeedHub: the frame equals what three draws (census)', () => {
  it('surface cells: per frame over a walk, drawnCells == the cell meshes the REAL applySurfaceCellVisibility left visible, split into open-gate cells', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100, 0x101], [0x100, 0x101, 0x102, 0x103]);
    w.block(BLOCK_B, [0x100], [0x100, 0x104]);
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    // Outdoors, then into A's cell 0x102 (its PVS 0x102 + 0x103), then into B's 0x104, then out.
    const walk: Array<{ player: number; pvs: number[] }> = [
      { player: -1, pvs: [] }, { player: BLOCK_A, pvs: [0x102, 0x103] }, { player: BLOCK_A, pvs: [0x103] },
      { player: BLOCK_B, pvs: [0x104] }, { player: -1, pvs: [] },
    ];
    walk.forEach((step, i) => {
      applySurfaceCellVisibility(w.registry as unknown as Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>, step.player, new Set(step.pvs));
      hub.update(w.sources(), CAMERA, i + 1);
      expect(fake.last.drawn).toEqual(threeVisible(w));
      expect(fake.last.mode).toBe(CELL_MODE_OUTDOORS);
      // openGateCells: the drawn cells in their block's stab set.
      const open = fake.last.drawn.filter((id) => w.registry.get(id >>> 16)!.stabSet.has(id & 0xffff));
      expect(fake.last.open).toEqual(open);
    });
    // The walk exercised both a non-empty and a PVS-only frame (a census over nothing proves nothing).
    expect(fake.frames.map((f) => f.drawn.length)).toEqual([3, 5, 4, 4, 3]);
  });

  it('dungeon: per frame the groups the REAL DungeonCellFlood shows, including a stood-down frame (no streamed cell in its set) and the player-cell exemption', () => {
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const ids = [0x100, 0x101, 0x102, 0x103].map((i) => full(DUNGEON_LB, i));
    w.setGroups(ids);
    const frames: Array<{ reached: number[] | null; player: number; pvsHidden: number[] }> = [
      { reached: [0x100, 0x101], player: full(DUNGEON_LB, 0x100), pvsHidden: [] },
      { reached: [0x100], player: full(DUNGEON_LB, 0x103), pvsHidden: [] },                  // the player's own cell always draws
      { reached: [0x101, 0x102], player: full(DUNGEON_LB, 0x100), pvsHidden: [0x102] },      // reached but PVS-hidden: shown for the frame
      { reached: null, player: full(DUNGEON_LB, 0x100), pvsHidden: [0x103] },                // no flood answer: the PVS rule stays
      { reached: [0x500], player: 0, pvsHidden: [] },                                        // nothing streamed is in the set: stand down, all draw
    ];
    frames.forEach((fr, i) => {
      for (const id of ids) w.groups.get(id)!.visible = !fr.pvsHidden.includes(id & 0xffff);
      w.floodCells = fr.reached ? new Set(fr.reached) : null;
      w.player = fr.player;
      rule.beginFrame();
      rule.settle(CAMERA);                  // the page's order: settle, then the feed reads
      hub.update(w.sources(), CAMERA, i + 1);
      expect(fake.last.mode).toBe(CELL_MODE_DUNGEON);
      expect(fake.last.landscape).toBe(false);
      expect(fake.last.drawn).toEqual(threeVisible(w));
    });
    expect(fake.frames.map((f) => f.drawn.map((id) => id & 0xffff))).toEqual([
      [0x100, 0x101], [0x100, 0x103], [0x100, 0x101, 0x102], [0x100, 0x101, 0x102], [0x100, 0x101, 0x102, 0x103],
    ]);
  });

  it('dungeon: a cell the rule leaves out is not drawn but its lamps still count: the pool is every streamed cell, not the flood\'s drawn set', () => {
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const A = full(DUNGEON_LB, 0x100), B = full(DUNGEON_LB, 0x101), C = full(DUNGEON_LB, 0x102);
    w.setGroups([A, B, C]);
    w.floodCells = new Set([0x100]);
    w.player = A;
    rule.beginFrame();
    rule.settle(CAMERA);
    hub.update(w.sources(), CAMERA, 1);
    expect(fake.last.drawn).toEqual([A]);
    // F4: B is NOT drawn but its lamp still counts: the pool is every streamed cell, not the flood's drawn set.
    expect(fake.last.pool).toEqual([A, B, C]);
  });

  it('F4: a pool() source narrows the dungeon pool to its cells (low 16 bits)', () => {
    const w = new World();
    w.inDungeon = true;
    const A = full(DUNGEON_LB, 0x100), B = full(DUNGEON_LB, 0x101), C = full(DUNGEON_LB, 0x102);
    w.setGroups([A, B, C]);
    const src = w.sources();
    src.dungeon.pool = () => new Set([0x101, 0x102]);
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(src, CAMERA, 1);
    expect(fake.last.pool).toEqual([B, C]);
  });

  it('F1 indoor view through the REAL path: the clip rectangles are the CURRENT frame flood of the real indoor view context (no cellClip on it), arrive as full ids, and are what the portal flood answers', () => {
    // A real cell graph (cellPortalGraph over synthetic cell data) and the real portal flood, from a real camera. The record is shaped like
    // the indoor-view record: blockKey, cells, viewerCell, portalGraph - and NO cellClip.
    const quad = (x: number): { x: number; y: number; z: number }[] => [{ x, y: -1, z: 0 }, { x, y: 1, z: 0 }, { x, y: 1, z: 2 }, { x, y: -1, z: 2 }];
    const PORTALS: Record<number, { x: number; flags: number; other: number }[]> = {
      0x101: [{ x: 10, flags: 0, other: 0x102 }], 0x102: [{ x: 10, flags: 2, other: 0x101 }, { x: 20, flags: 0, other: 0x103 }], 0x103: [{ x: 20, flags: 2, other: 0x102 }],
    };
    const cellData = (cellId: number): CellPortalData | null => {
      const ps = PORTALS[cellId & 0xffff];
      if (!ps) return null;
      const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
      const polygons = new Map<number, { vertexIndices: number[] }>();
      const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
      let vi = 0;
      ps.forEach((p, i) => {
        const idx: number[] = [];
        for (const v of quad(p.x)) { vertices.set(vi, { origin: v }); idx.push(vi++); }
        polygons.set(i, { vertexIndices: idx });
        cellPortals.push({ flags: p.flags, polygonId: i, otherCellId: p.other });
      });
      return { cellStruct: { vertexArray: { vertices }, polygons }, position: { origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals } as unknown as CellPortalData;
    };
    const graph = cellPortalGraph([0x101, 0x102, 0x103], cellData)!;
    expect(graph).toBeTruthy();
    const cam = new TestCamera(65, 16 / 9, 0.1, 500);
    cam.position.set(5, 1, 0);
    cam.lookAt(50, 1, 0);
    cam.updateMatrixWorld();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();

    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101, 0x102, 0x103]);
    applySurfaceCellVisibility(w.registry as unknown as Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>, BLOCK_A, new Set([0x101, 0x102, 0x103]));
    const ctx = { blockKey: BLOCK_A, cells: new Set([0x101, 0x102, 0x103]), viewerCell: 0x101, portalGraph: graph };
    expect('cellClip' in ctx).toBe(false);
    w.indoor = ctx;
    const own = new Map<number, ClipRect>();
    const src = w.sources();
    src.indoorClip = () => floodIndoorClips(ctx, cellArraysOf(cam), own);          // the host's source: the flood on the camera arrays, now

    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(src, CAMERA, 1);
    const want = floodFromCamera(0x101, graph, cam, new Map());
    expect(want.size).toBe(3);                                       // the flood reaches all three cells from here
    expect(fake.last.mode).toBe(CELL_MODE_INDOOR_VIEW);
    expect(fake.last.rects.map((r) => r[0])).toEqual([full(BLOCK_A, 0x101), full(BLOCK_A, 0x102), full(BLOCK_A, 0x103)]);
    for (const [id, x0, y0, x1, y1] of fake.last.rects) {
      const r = want.get(id & 0xffff)!;
      expect([x0, y0, x1, y1]).toEqual([r.x0, r.y0, r.x1, r.y1]);
    }
    // The CURRENT frame: turn the camera away and the very next update shows the new flood (cells 0x102/0x103 drop out), not last frame's.
    cam.lookAt(-50, 1, 0);
    cam.updateMatrixWorld();
    cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
    hub.update(src, CAMERA, 2);
    expect(fake.last.rects.map((r) => r[0])).toEqual([full(BLOCK_A, 0x101)]);
    expect(hub.lastFrame.rects.indexOf(full(BLOCK_A, 0x103))).toBe(-1);
    // Unplugged source (the old wiring: nothing on the context): no rects at all - the check above would fail.
    src.indoorClip = () => null;
    hub.update(src, CAMERA, 3);
    expect(fake.last.rects).toEqual([]);
    // The pool is every streamed surface cell (BUG.light-threshold): 0x100 draws but is not in the view's PVS, and its lamps count.
    expect([...fake.last.pool].sort((x, y) => x - y)).toEqual([0x100, 0x101, 0x102, 0x103].map((i) => full(BLOCK_A, i)));
    expect(fake.last.drawn).toEqual(threeVisible(w));
    // No portal data: the helper answers null and leaves `out` alone.
    expect(floodIndoorClips({ portalGraph: null, viewerCell: 0x101 }, cellArraysOf(cam), own)).toBeNull();
    // A frame with no indoor view drops the rects; the landscape flag follows the host. The pool does not follow the viewer: every streamed surface cell stays in it (see the
    // 'light pool' describe below), here the same cells as the indoor frame.
    w.indoor = null; w.landscape = false;
    hub.update(w.sources(), CAMERA, 4);
    expect([fake.last.mode, fake.last.landscape, fake.last.rects]).toEqual([CELL_MODE_OUTDOORS, false, []]);
    expect([...fake.last.pool].sort((x, y) => x - y)).toEqual([0x100, 0x101, 0x102, 0x103].map((i) => full(BLOCK_A, i)));
  });

  it('rect values are copied into the frame (the host flood rewrites its own rects in place the next frame)', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const clip = new Map<number, CellViewRect>([[0x101, { x0: -0.5, y0: -0.25, x1: 0.5, y1: 0.75 }]]);
    w.indoor = { blockKey: BLOCK_A, cells: new Set([0x101]) };
    w.clip = clip;
    const hub = new Acgl2CellFeedHub();
    hub.attach(new FakeAcgl2());
    hub.update(w.sources(), CAMERA, 1);
    const f = hub.lastFrame;
    const i = f.rects.indexOf(full(BLOCK_A, 0x101));
    clip.get(0x101)!.x0 = 99;
    expect([f.rects.vals[i * 4], f.rects.vals[i * 4 + 1], f.rects.vals[i * 4 + 2], f.rects.vals[i * 4 + 3]]).toEqual([-0.5, -0.25, 0.5, 0.75]);
  });
});

describe('Acgl2CellFeedHub: no per-frame allocation', () => {
  /** Bytes of young-generation growth per call of `fn`, measured with the shared probe (tests/_harness/allocProbe.ts): windows that scavenged are discarded, an empty-body control is subtracted, warm-up is adaptive. The call counter stays a small integer. */
  function heapGrowthPerCall(fn: (i: number) => void, n: number): number {
    let i = 0;
    return allocPerFrame(() => { fn(i); i = (i + 1) & 0xfffff; }, { frames: n / 2 }).bytesPerFrame;
  }

  function busyWorld(cells: number): World {
    const w = new World();
    const idx = Array.from({ length: cells }, (_, i) => 0x100 + i);
    w.block(BLOCK_A, [0x100, 0x101], idx);
    applySurfaceCellVisibility(w.registry as unknown as Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>, BLOCK_A, new Set(idx.slice(1)));
    w.indoor = { blockKey: BLOCK_A, cells: new Set(idx.slice(1)) };
    w.clip = new Map(idx.slice(1).map((c) => [c, { x0: -1, y0: -1, x1: 1, y1: 1 }]));
    return w;
  }

  it('a 50-cell indoor frame grows the heap by under 512 bytes per update (fixed arrays, never-cleared stamp maps), and the frame object and its collections never change', () => {
    const w = busyWorld(50);
    const hub = new Acgl2CellFeedHub();
    hub.attach(new NullFeed());
    const src = w.sources();
    hub.update(src, CAMERA, 1);
    const f = hub.lastFrame;
    const parts = [f.drawn, f.rects, f.openGate, f.pool];
    const perFrame = heapGrowthPerCall((i) => hub.update(src, CAMERA, i + 2), 4000);
    expect(perFrame).toBeLessThan(512);
    expect(hub.lastFrame).toBe(f);
    expect([f.drawn, f.rects, f.openGate, f.pool]).toEqual(parts);
    parts.forEach((p, i) => expect([hub.lastFrame.drawn, hub.lastFrame.rects, hub.lastFrame.openGate, hub.lastFrame.pool][i]).toBe(p));
    expect(f.drawn.count).toBe(50);
  });

  it('PIN: a permanently refused cell (a whole-file session with a missing cell, a stuck stream) costs under 512 bytes per update, retries included, and the refused map is never iterated with an iterator', () => {
    const w = busyWorld(50);
    const feed = new RefusingFeed(new Set([full(BLOCK_A, 0x110), full(BLOCK_A, 0x111), full(BLOCK_A, 0x112)]));
    const hub = new Acgl2CellFeedHub();
    hub.attach(feed);
    const src = w.sources();
    hub.update(src, CAMERA, 1);
    expect(hub.counts.refused).toBe(3);
    const perFrame = heapGrowthPerCall((i) => hub.update(src, CAMERA, i + 2), 4000);
    expect(perFrame).toBeLessThan(512);
    expect(hub.counts.refused).toBe(3);
    expect(feed.asks).toBeGreaterThan(100);                                // the retries really ran (every 30 frames each)
    // The heap figure depends on the JIT (a warmed-up for...of can be escape-analysed away, as it is when the whole file runs), so pin the form itself: no iterator is made from the map.
    const refused = (hub as unknown as { refused: Map<number, number> }).refused;
    let iterators = 0;
    for (const k of [Symbol.iterator, 'entries', 'keys', 'values'] as const) {
      const orig = (refused as unknown as Record<string | symbol, () => unknown>)[k];
      Object.defineProperty(refused, k, { value: function (this: unknown) { iterators++; return orig.call(this); }, configurable: true });
    }
    for (let i = 0; i < 200; i++) hub.update(src, CAMERA, i + 5000);
    expect(iterators).toBe(0);
  });

  it('a dungeon frame is allocation-free too (the real DungeonCellFlood in the loop)', () => {
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const ids = Array.from({ length: 40 }, (_, i) => full(DUNGEON_LB, 0x100 + i));
    w.setGroups(ids);
    w.floodCells = new Set(ids.slice(0, 25).map((x) => x & 0xffff));
    w.player = ids[0];
    const hub = new Acgl2CellFeedHub();
    hub.attach(new NullFeed());
    const src = w.sources();
    const one = (i: number): void => { rule.beginFrame(); rule.settle(CAMERA); hub.update(src, CAMERA, i + 1); };
    const baseline = heapGrowthPerCall((i) => { rule.beginFrame(); rule.settle(CAMERA); }, 2000);   // the rule's own cost, not the feed's
    const withFeed = heapGrowthPerCall(one, 4000);
    expect(withFeed - baseline).toBeLessThan(512);
    expect(hub.lastFrame.drawn.count).toBe(25);
  });

  it('positive control: the probe is sighted - a body that allocates one typed array per frame reads far above the 512 B bound, and so does a hub update with one array added per frame', () => {
    expect(positiveControl().bytesPerFrame).toBeGreaterThan(CONTROL_MIN_BYTES_PER_FRAME);
    const w = busyWorld(50);
    const hub = new Acgl2CellFeedHub();
    hub.attach(new NullFeed());
    const src = w.sources();
    hub.update(src, CAMERA, 1);
    const sink: unknown[] = [null];
    let n = 0;
    const leaky = (): void => { hub.update(src, CAMERA, (n++ & 0xfffff) + 2); sink[0] = new Array<number>(128).fill(n); };
    expect(allocPerFrame(leaky, { frames: 300 }).bytesPerFrame).toBeGreaterThan(512);   // small windows: a leaky body in a warmed worker fits no 2000-frame window without a scavenge
  });
});

// ---------------------------------------------------------------------------------------------------------------
// A scripted walk through the REAL dungeon 0x5950 (The Tower, end-of-retail dats): the camera at every 12th cell's centre, the real portal flood,
// the real DungeonCellFlood over the PVS cells as streamed groups. The streamed set changes with each stop, so loads and unloads pair too.

const haveDat = existsSync(DAT_PATHS.cell) && existsSync(DAT_PATHS.portal);
describe.skipIf(!haveDat)('Acgl2CellFeedHub on the real dungeon 0x5950', () => {
  type Ecr = import('../packages/renderer/src/world/EnvCellRenderer').EnvCellRenderer;
  let ecr: Ecr;
  let ids: number[];

  beforeAll(async () => {
    const { EnvCellRenderer } = await import('../packages/renderer/src/world/EnvCellRenderer.js');
    const { SetupModelRenderer } = await import('../packages/renderer/src/models/SetupModelRenderer.js');
    const { ModelRenderer } = await import('../packages/renderer/src/models/ModelRenderer.js');
    const { MaterialFactory } = await import('../packages/renderer/src/models/MaterialFactory.js');
    const { TextureManager } = await import('../packages/renderer/src/models/TextureManager.js');
    const { DungeonRenderer } = await import('../packages/renderer/src/world/DungeonRenderer.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    const dr = new DungeonRenderer(cellDb, ecr);
    const geo = ((DUNGEON_LB << 16) | 0xffff) >>> 0;
    dr.initStream(geo);
    ids = dr.findInteriorCells(geo);
  }, 300_000);

  it('per frame acgl2\'s drawn cells equal the visible cell groups, every stop is inside the camera cell\'s PVS, and the walk in and out pairs every load with an unload', () => {
    const rotate = (q: { w: number; x: number; y: number; z: number }, p: { x: number; y: number; z: number }) => {
      const { w, x, y, z } = q;
      const ix = w * p.x + y * p.z - z * p.y, iy = w * p.y + z * p.x - x * p.z, iz = w * p.z + x * p.y - y * p.x, iw = -x * p.x - y * p.y - z * p.z;
      return { x: ix * w - iw * x - iy * z + iz * y, y: iy * w - iw * y - iz * x + ix * z, z: iz * w - iw * z - ix * y + iy * x };
    };
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const bad: string[] = [];
    let frameNo = 0, nonTrivial = 0, culled = 0;
    for (const id of ids.filter((_, i) => i % 12 === 0)) {
      const d = ecr.getCellCollisionData(id);
      const env = ecr.loadEnvCell(id);
      if (!d || !env) continue;
      const lo = { x: Infinity, y: Infinity, z: Infinity }, hi = { x: -Infinity, y: -Infinity, z: -Infinity };
      for (const v of (d.cellStruct.vertexArray.vertices as Map<number, { origin: { x: number; y: number; z: number } }>).values()) {
        const r = rotate(d.position.orientation, v.origin);
        const p = { x: d.position.origin.x + r.x, y: d.position.origin.y + r.y, z: d.position.origin.z + r.z };
        lo.x = Math.min(lo.x, p.x); lo.y = Math.min(lo.y, p.y); lo.z = Math.min(lo.z, p.z);
        hi.x = Math.max(hi.x, p.x); hi.y = Math.max(hi.y, p.y); hi.z = Math.max(hi.z, p.z);
      }
      const ax = 0x59 * 192 + (lo.x + hi.x) / 2, ay = 0x50 * 192 + (lo.y + hi.y) / 2, az = lo.z + 1.5;
      const pvs = new Set<number>([id & 0xffff, ...env.visibleCells]);
      // The streamed groups this stop: its PVS cells.
      w.setGroups([...pvs].map((c) => ((id & 0xffff0000) | c) >>> 0));
      w.player = id;
      for (const yaw of [0, Math.PI / 2, Math.PI, 3 * Math.PI / 2]) {
        const cam = new TestCamera(65, 16 / 9, 0.1, 500);
        cam.position.set(ax, az, ay);
        cam.lookAt(ax + Math.cos(yaw) * 20, az, ay + Math.sin(yaw) * 20);
        cam.updateMatrixWorld();
        const flood = new UnreachedFlood({ cameraCell: () => id, visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), enabled: () => true });
        const camA = camArrays.write(recordOfCamera(cam));
        w.floodCells = flood.reachedCells(camA);
        for (const g of w.groups.values()) g.visible = true;
        rule.beginFrame();
        rule.settle(camA);
        hub.update(w.sources(), camA, ++frameNo);
        const want = threeVisible(w);
        if (JSON.stringify(fake.last.drawn) !== JSON.stringify(want)) bad.push(`${id.toString(16)} yaw ${yaw}: feed ${fake.last.drawn.length} cells vs three ${want.length}`);
        if (!fake.last.drawn.includes(id)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not drawn`);
        if (fake.last.drawn.length < pvs.size) culled++;
        if (fake.last.drawn.length > 1) nonTrivial++;
      }
    }
    // Out of the dungeon: everything unloads.
    w.inDungeon = false; w.setGroups([]);
    hub.update(w.sources(), CAMERA, ++frameNo);
    expect(bad.slice(0, 10)).toEqual([]);
    expect(frameNo).toBeGreaterThan(150);
    expect(nonTrivial).toBeGreaterThan(50);   // a census over one-cell frames would prove little
    expect(culled).toBeGreaterThan(20);       // the flood really cut some PVS: drawn != all streamed
    expect(fake.loaded.size).toBe(0);
    expect(fake.doubleLoads + fake.doubleUnloads).toBe(0);
    expect(hub.counts.loads).toBe(hub.counts.unloads);
  }, 300_000);
});

describe('Acgl2CellFeedHub: the outdoor doorway cull (CellFrameSources.doorway)', () => {
  // A camera at the origin looking down -Z with a plain 90 degree projection (view = identity, so proj * view = proj).
  const cam = (): CellCamera => ({
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1.0002, -1, 0, 0, -0.20002, 0]),
    cameraPos: new Float64Array([0, 0, 0]),
  });
  // The doorway: a 2 x 4 m quad at depth 10 (two triangles), NDC [-0.1, 0.1] x [-0.2, 0.2].
  const TRIS = Float64Array.of(-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10);
  function setup(opts: { complete?: boolean; shown?: boolean } = {}) {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const reg = w.registry.get(BLOCK_A) as unknown as { meshes: Map<number, Mesh>; gates: unknown[] };
    for (const m of reg.meshes.values()) m.visible = true;
    reg.gates = [{ cells: [0x100], punch: { visible: opts.shown !== false, tris: TRIS }, punchComplete: opts.complete !== false }];
    const calls = { cellData: 0 };
    let on = true;
    const sources = (): CellFrameSources => ({
      ...w.sources(),
      doorway: { enabled: () => on, planes: () => true, cellData: () => { calls.cellData++; return null; }, generation: () => 1 },
    });
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    return { w, fake, hub, sources, calls, off: () => { on = false; } };
  }

  it('outdoors with a shown complete punch: the frame carries the judge, the held cell is clipped to a rectangle, an unreached cell is not', () => {
    const t = setup();
    t.hub.update(t.sources(), cam(), 1);
    expect(t.fake.last.mode).toBe(CELL_MODE_OUTDOORS);
    expect(t.fake.judge).not.toBeNull();
    const held = full(BLOCK_A, 0x100);
    expect(t.fake.judge!.cellClipped(BLOCK_A, 0x100)).toBe(true);
    expect(t.fake.judge!.cellClipped(BLOCK_A, 0x101)).toBe(false);
    // The doorway cell has no cell data (a load in progress), so its room falls back to the union: no rectangle of its own, and parts over the doorway stay.
    expect(t.fake.judge!.cullSphere(BLOCK_A, 0x100, true, Float64Array.of(0, 0, -10, 0.3))).toBe(false);
    expect(t.fake.judge!.cullSphere(BLOCK_A, 0x100, true, Float64Array.of(30, 0, -10, 0.3))).toBe(true);
    expect(t.calls.cellData).toBeGreaterThan(0);
    expect(held).toBe(full(BLOCK_A, 0x100));
  });

  it('a closed gate (punch not shown), an incomplete punch, the source switched off, an indoor view and a frame without the landscape give no judge', () => {
    for (const mk of [() => setup({ shown: false }), () => setup({ complete: false })]) {
      const t = mk();
      t.hub.update(t.sources(), cam(), 1);
      // The judge is handed over (the cull ran) but holds nothing.
      expect(t.fake.judge?.cellClipped(BLOCK_A, 0x100) ?? false).toBe(false);
    }
    const off = setup(); off.off();
    off.hub.update(off.sources(), cam(), 1);
    expect(off.fake.judge).toBeNull();
    const nolandscape = setup(); nolandscape.w.landscape = false;
    nolandscape.hub.update(nolandscape.sources(), cam(), 1);
    expect(nolandscape.fake.judge).toBeNull();
    const indoor = setup();
    indoor.w.indoor = { blockKey: BLOCK_A, cells: new Set([0x100]) } as unknown as IndoorViewLike;
    indoor.hub.update(indoor.sources(), cam(), 1);
    expect(indoor.fake.last.mode).toBe(CELL_MODE_INDOOR_VIEW);
    expect(indoor.fake.judge).toBeNull();
    // A host without the source at all (the field absent) draws as before.
    const none = setup();
    none.hub.update({ ...none.sources(), doorway: undefined }, cam(), 1);
    expect(none.fake.judge).toBeNull();
  });

  it('the judge is not left over: a later frame that stands the cull down clears it', () => {
    const t = setup();
    t.hub.update(t.sources(), cam(), 1);
    expect(t.fake.judge).not.toBeNull();
    t.off();
    t.hub.update(t.sources(), cam(), 2);
    expect(t.fake.judge).toBeNull();
  });

  it('a throw inside the cull costs only the cull: the frame is still handed over, without a judge, and the error is reported', () => {
    const t = setup();
    const errors: string[] = [];
    const hub = new Acgl2CellFeedHub((where) => { errors.push(where); });
    hub.attach(t.fake);
    const src = { ...t.sources(), doorway: { enabled: () => true, planes: () => true, cellData: () => { throw new Error('boom'); }, generation: () => 1 } };
    hub.update(src, cam(), 1);
    expect(errors).toEqual(['doorway']);
    expect(t.fake.judge).toBeNull();
    expect(t.fake.last.drawn.length).toBe(2);
  });

  it('the held rooms\' rectangles are published in CellFrame.rects: the flood\'s answer per reached room, none for a room it does not reach or a cell no gate holds', () => {
    const w = new World();
    w.block(LB_SC, [0x100], [...ROOMS_SC]);
    const reg = w.registry.get(LB_SC) as unknown as { meshes: Map<number, Mesh>; gates: unknown[] };
    for (const m of reg.meshes.values()) m.visible = true;
    reg.gates = [{ cells: [...ROOMS_SC], punch: { visible: true, tris: Float64Array.from(DOOR_TRIS) }, punchComplete: true }];
    const pose = POSES_SC[0];
    const camera: CellCamera = { view: viewProjOf(pose), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), cameraPos: Float64Array.from(pose.pos) };
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update({ ...w.sources(), doorway: { enabled: () => true, planes: () => true, cellData: cellDataOf, generation: () => 1 } }, camera, 1);
    const byCell = new Map(fake.last.rects.map((r) => [r[0] & 0xffff, r.slice(1)]));
    // The doorway room 0x100 is seeded with the punch's rectangle (NDC [-0.1, 0.1] x [-0.2, 0.2]); B (0x101) is seen through a portal inside it; C, D and H are not reached.
    expect([...byCell.keys()].sort((a, b) => a - b)).toEqual([0x100, 0x101]);
    const a = byCell.get(0x100)!, b = byCell.get(0x101)!;
    [-0.1, -0.2, 0.1, 0.2].forEach((v, i) => expect(a[i]).toBeCloseTo(v, 9));
    expect(b[0]).toBeGreaterThanOrEqual(a[0]); expect(b[1]).toBeGreaterThanOrEqual(a[1]); expect(b[2]).toBeLessThanOrEqual(a[2]); expect(b[3]).toBeLessThanOrEqual(a[3]);
    expect(b[2] - b[0]).toBeLessThan(a[2] - a[0]);
    // The judge agrees: held cells are the gate's, and a wall far outside the doorway rectangle is hidden.
    expect(fake.judge!.cellClipped(LB_SC, 0x105)).toBe(true);
    expect(fake.judge!.cullSphere(LB_SC, 0x102, false, Float64Array.of(0, 0, -14, 0.2))).toBe(true);
    expect(fake.judge!.cullSphere(LB_SC, 0x100, false, Float64Array.of(0, 0, -14, 0.2))).toBe(false);
  });
});

describe('Acgl2CellFeedHub: the light pool does not depend on where the viewer stands (BUG.light-threshold)', () => {
  /** A block with a building of three cells (0x100 is the doorway cell, in the block's stab set; all three draw) and one cell of another building that does not draw. */
  function building(): World {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101, 0x102, 0x200]);
    const b = w.registry.get(BLOCK_A)!;
    for (const c of [0x100, 0x101, 0x102]) b.meshes.get(c)!.visible = true;
    return w;
  }
  const ids = (a: readonly number[]): number[] => [...a].sort((x, y) => x - y);
  const interior = [0x100, 0x101, 0x102].map((i) => full(BLOCK_A, i));
  const streamed = [...interior, full(BLOCK_A, 0x200)];

  it('viewer OUTDOORS: the pool is every streamed building cell (retail visible_cell_table), drawn or not; only the cells that draw are drawn', () => {
    const w = building();
    w.landscape = true;
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    expect(fake.last.mode).toBe(CELL_MODE_OUTDOORS);
    expect(ids(fake.last.drawn)).toEqual(interior);
    expect(ids(fake.last.pool)).toEqual(streamed);
  });

  it('the pool is the same cells outdoors and from the indoor view: stepping across the threshold does not change which cells\' lamps count', () => {
    const w = building();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    const outdoors = ids(fake.last.pool);
    w.indoor = { blockKey: BLOCK_A, cells: new Set([0x100, 0x101, 0x102]) };
    hub.update(w.sources(), CAMERA, 2);
    expect(fake.last.mode).toBe(CELL_MODE_INDOOR_VIEW);
    expect(ids(fake.last.pool)).toEqual(outdoors);
  });

  it('a building turning in and out of view does not change the pool (the pooled count keys every rebake, so it must not step with the camera)', () => {
    const w = building();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    const before = ids(fake.last.pool);
    for (const c of [0x100, 0x101, 0x102]) w.registry.get(BLOCK_A)!.meshes.get(c)!.visible = false;
    hub.update(w.sources(), CAMERA, 2);
    expect(fake.last.drawn).toEqual([]);
    expect(ids(fake.last.pool)).toEqual(before);
  });

  it('the indoor viewer rule is kept: a PVS cell that is not among the surface meshes still counts', () => {
    const w = building();
    w.indoor = { blockKey: BLOCK_A, cells: new Set([0x100, 0x300]) };
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    expect(ids(fake.last.pool)).toEqual([...streamed, full(BLOCK_A, 0x300)]);
  });

  it('a block that unloads leaves the pool the next frame (no stale ids from the last frame)', () => {
    const w = building();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    w.registry.delete(BLOCK_A);
    hub.update(w.sources(), CAMERA, 2);
    expect(ids(fake.last.pool)).toEqual([]);
  });
});

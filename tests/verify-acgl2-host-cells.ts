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
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { existsSync } from 'node:fs';
import * as THREE from 'three';
import {
  Acgl2CellFeedHub, CELL_MODE_DUNGEON, CELL_MODE_INDOOR_VIEW, CELL_MODE_OUTDOORS, CELL_REFUSED_RETRY_FRAMES,
  type Acgl2CellFeed, type CellFrame, type CellFrameSources, type CellViewRect, type IndoorViewLike, type SurfaceBlockLike,
} from '../packages/renderer/src/dreamweave/acgl2/cellFeed.js';
import { applySurfaceCellVisibility } from '../packages/renderer/src/world/buildingCells.js';
import { DungeonCellFlood, setDungeonCellFloodOverride } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { UnreachedFlood } from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';

const CAMERA = new THREE.PerspectiveCamera();
const BLOCK_A = 0x5a40;   // blockKey (bx << 8) | by
const BLOCK_B = 0x5a41;
const full = (blockKey: number, idx: number): number => (((blockKey & 0xffff) << 16) | idx) >>> 0;
const DUNGEON_LB = 0x5950;

/** The acgl2 side: records the calls and keeps the loaded set; a frame is copied on receipt (the host reuses it). */
class FakeAcgl2 implements Acgl2CellFeed {
  readonly loaded = new Set<number>();
  readonly log: string[] = [];
  readonly frames: Array<{ mode: number; frameNo: number; landscape: boolean; drawn: number[]; open: number[]; pool: number[]; rects: Array<[number, number, number, number, number]> }> = [];
  refuse = new Set<number>();
  throwOn: 'load' | 'unload' | 'frame' | null = null;
  doubleLoads = 0;
  doubleUnloads = 0;
  loadCell(id: number): boolean {
    if (this.throwOn === 'load') throw new Error('load boom');
    this.log.push(`+${id.toString(16)}`);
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
    this.frames.push({
      mode: f.mode, frameNo: f.frameNo, landscape: f.landscape,
      drawn: [...f.drawnCells].sort((a, b) => a - b), open: [...f.openGateCells].sort((a, b) => a - b), pool: [...f.pool].sort((a, b) => a - b),
      rects: [...f.viewRects].map(([id, r]) => [id, r.x0, r.y0, r.x1, r.y1] as [number, number, number, number, number]).sort((a, b) => a[0] - b[0]),
    });
  }
  get last() { return this.frames[this.frames.length - 1]; }
}

interface Mesh { visible: boolean }
/** The page's three-side state the feed reads: the streamer's registry, the indoor view, the dungeon's groups. */
class World {
  readonly registry = new Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>();
  indoor: (IndoorViewLike & { cellClip?: Map<number, CellViewRect> }) | null = null;
  groups = new Map<number, THREE.Group>();
  inDungeon = false;
  landscape = true;
  rule: DungeonCellFlood | null = null;
  floodCells: ReadonlySet<number> | null = null;
  player = 0;

  block(key: number, stab: number[], cells: number[]): void {
    this.registry.set(key, { meshes: new Map(cells.map((c) => [c, { visible: false }])), stabSet: new Set(stab) });
  }
  setGroups(ids: number[]): void {
    const next = new Map<number, THREE.Group>();
    for (const id of ids) next.set(id, this.groups.get(id) ?? new THREE.Group());
    this.groups = next;
  }
  sources(): CellFrameSources {
    return {
      surface: () => this.registry as unknown as ReadonlyMap<number, SurfaceBlockLike>,
      indoorView: () => this.indoor,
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
      cells: () => this.groups as unknown as ReadonlyMap<number, THREE.Object3D>,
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
  if (w.inDungeon) for (const [id, g] of w.groups) if (g.visible) out.push(id >>> 0);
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

  it('a late attach replays every cell the host already has, once; a second attach replays into the new target only', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const hub = new Acgl2CellFeedHub();
    hub.update(w.sources(), CAMERA, 1);                    // detached: reads nothing, tells nothing
    const a = new FakeAcgl2();
    hub.attach(a);
    expect(a.log).toEqual([]);                             // nothing was seen while detached
    hub.update(w.sources(), CAMERA, 2);
    expect([...a.loaded].sort()).toEqual([full(BLOCK_A, 0x100), full(BLOCK_A, 0x101)]);
    const b = new FakeAcgl2();
    hub.attach(b);                                         // acgl2 rebuilt: the new target gets the whole set
    expect([...b.loaded].sort()).toEqual([full(BLOCK_A, 0x100), full(BLOCK_A, 0x101)]);
    w.registry.delete(BLOCK_A);
    hub.update(w.sources(), CAMERA, 3);
    expect(b.loaded.size).toBe(0);
    expect(a.loaded.size).toBe(2);                         // the old target is not told
    hub.detach();
    expect(hub.attached).toBe(false);
  });

  it('a refused cell is not counted as loaded, is retried on the retry interval, and is never unloaded if acgl2 never took it', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101]);
    const fake = new FakeAcgl2();
    fake.refuse.add(full(BLOCK_A, 0x101));
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    expect(hub.counts).toMatchObject({ loaded: 1, refused: 1 });
    for (let i = 2; i <= CELL_REFUSED_RETRY_FRAMES - 1; i++) hub.update(w.sources(), CAMERA, i);
    expect(fake.log.filter((l) => l === `+${full(BLOCK_A, 0x101).toString(16)}`).length).toBe(1);
    fake.refuse.clear();
    hub.update(w.sources(), CAMERA, CELL_REFUSED_RETRY_FRAMES);
    expect(hub.counts).toMatchObject({ loaded: 2, refused: 0 });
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

  it('a throwing target is reported through onError and never reaches the caller; the other calls of that frame still happen', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100]);
    const errs: string[] = [];
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub((where) => errs.push(where));
    hub.attach(fake);
    fake.throwOn = 'load';
    expect(() => hub.update(w.sources(), CAMERA, 1)).not.toThrow();
    expect(errs).toEqual(['sync']);
    expect(fake.frames.length).toBe(1);        // the frame was still delivered
    fake.throwOn = 'frame';
    expect(() => hub.update(w.sources(), CAMERA, 2)).not.toThrow();
    expect(errs).toContain('setCellFrame');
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
      rule.apply(CAMERA);                  // the page's order: apply, then the feed reads, then restore
      hub.update(w.sources(), CAMERA, i + 1);
      expect(fake.last.mode).toBe(CELL_MODE_DUNGEON);
      expect(fake.last.landscape).toBe(false);
      expect(fake.last.drawn).toEqual(threeVisible(w));
      rule.restore();
    });
    expect(fake.frames.map((f) => f.drawn.map((id) => id & 0xffff))).toEqual([
      [0x100, 0x101], [0x100, 0x103], [0x100, 0x101, 0x102], [0x100, 0x101, 0x102], [0x100, 0x101, 0x102, 0x103],
    ]);
  });

  it('dungeon: a lit cell the rule hides keeps its GROUP visible (its lamps still light the frame) but its drawables are hidden, and acgl2 is told not to draw it', () => {
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const A = full(DUNGEON_LB, 0x100), B = full(DUNGEON_LB, 0x101), C = full(DUNGEON_LB, 0x102);
    w.setGroups([A, B, C]);
    const litMesh = new THREE.Mesh();
    w.groups.get(B)!.add(new THREE.PointLight(), litMesh);       // B carries a lamp
    w.floodCells = new Set([0x100]);
    w.player = A;
    rule.beginFrame();
    rule.apply(CAMERA);
    rule.hideLitDrawables();
    hub.update(w.sources(), CAMERA, 1);
    // Three: B's group is visible (lamp kept) but its mesh is hidden; C's whole group is hidden. So three draws only A's geometry.
    expect([w.groups.get(A)!.visible, w.groups.get(B)!.visible, litMesh.visible, w.groups.get(C)!.visible]).toEqual([true, true, false, false]);
    expect(fake.last.drawn).toEqual([A]);
    rule.restore();
  });

  it('indoor view: the flood rectangles arrive as full ids and COPIES, the pool is the viewer PVS, the landscape flag follows the host', () => {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101, 0x102]);
    applySurfaceCellVisibility(w.registry as unknown as Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>, BLOCK_A, new Set([0x101, 0x102]));
    const clip = new Map<number, CellViewRect>([[0x101, { x0: -1, y0: -1, x1: 1, y1: 1 }], [0x102, { x0: -0.5, y0: -0.25, x1: 0.5, y1: 0.75 }]]);
    w.indoor = { blockKey: BLOCK_A, cells: new Set([0x101, 0x102]), cellClip: clip };
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);
    expect(fake.last.mode).toBe(CELL_MODE_INDOOR_VIEW);
    expect(fake.last.landscape).toBe(true);
    expect(fake.last.pool).toEqual([full(BLOCK_A, 0x101), full(BLOCK_A, 0x102)]);
    expect(fake.last.rects).toEqual([[full(BLOCK_A, 0x101), -1, -1, 1, 1], [full(BLOCK_A, 0x102), -0.5, -0.25, 0.5, 0.75]]);
    expect(fake.last.drawn).toEqual(threeVisible(w));
    // A copy: the host's flood rewrites its own rects in place the next frame.
    const delivered = hub.lastFrame.viewRects.get(full(BLOCK_A, 0x102))!;
    clip.get(0x102)!.x0 = 99;
    expect(delivered.x0).toBe(-0.5);
    // A frame with no indoor view drops the rects and the pool.
    w.indoor = null; w.landscape = false;
    hub.update(w.sources(), CAMERA, 2);
    expect([fake.last.mode, fake.last.landscape, fake.last.rects, fake.last.pool]).toEqual([CELL_MODE_OUTDOORS, false, [], []]);
  });
});

describe('Acgl2CellFeedHub: no per-frame allocation', () => {
  /** Counts Set and Map constructions while `fn` runs (new Set()/new Map() in the code under test resolve the globals at call time). */
  function collectionsMadeBy(fn: () => void): number {
    const RealSet = globalThis.Set, RealMap = globalThis.Map;
    let made = 0;
    class CountingSet<T> extends RealSet<T> { constructor(it?: Iterable<T> | null) { super(it); made++; } }
    class CountingMap<K, V> extends RealMap<K, V> { constructor(it?: Iterable<readonly [K, V]> | null) { super(it); made++; } }
    (globalThis as { Set: unknown }).Set = CountingSet;
    (globalThis as { Map: unknown }).Map = CountingMap;
    try { fn(); } finally { (globalThis as { Set: unknown }).Set = RealSet; (globalThis as { Map: unknown }).Map = RealMap; }
    return made;
  }

  function busyWorld(): World {
    const w = new World();
    w.block(BLOCK_A, [0x100], [0x100, 0x101, 0x102]);
    applySurfaceCellVisibility(w.registry as unknown as Map<number, { meshes: Map<number, Mesh>; stabSet: Set<number> }>, BLOCK_A, new Set([0x101, 0x102]));
    w.indoor = { blockKey: BLOCK_A, cells: new Set([0x101, 0x102]), cellClip: new Map([[0x101, { x0: -1, y0: -1, x1: 1, y1: 1 }], [0x102, { x0: 0, y0: 0, x1: 0.5, y1: 0.5 }]]) };
    return w;
  }

  it('the frame, its sets, its map and its rect objects are the same objects every frame, and a steady-state update constructs no Set or Map', () => {
    const w = busyWorld();
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    hub.update(w.sources(), CAMERA, 1);                    // warm-up
    const f = hub.lastFrame;
    const parts = [f.drawnCells, f.viewRects, f.openGateCells, f.pool];
    const rect = f.viewRects.get(full(BLOCK_A, 0x102));
    const src = w.sources();
    const made = collectionsMadeBy(() => { for (let i = 2; i < 200; i++) hub.update(src, CAMERA, i); });
    expect(made).toBe(0);
    expect(hub.lastFrame).toBe(f);
    expect([hub.lastFrame.drawnCells, hub.lastFrame.viewRects, hub.lastFrame.openGateCells, hub.lastFrame.pool]).toEqual(parts);
    parts.forEach((p, i) => expect([f.drawnCells, f.viewRects, f.openGateCells, f.pool][i]).toBe(p));
    expect(hub.lastFrame.viewRects.get(full(BLOCK_A, 0x102))).toBe(rect);
    expect(hub.lastFrame.drawnCells.size).toBe(3);
  });

  it('a dungeon frame is allocation-free too, and the same holds with a cell streamed in and out (only the bookkeeping grows)', () => {
    const w = new World();
    w.inDungeon = true;
    const rule = w.makeRule();
    const ids = [0x100, 0x101, 0x102].map((i) => full(DUNGEON_LB, i));
    w.setGroups(ids);
    w.floodCells = new Set([0x100, 0x101]);
    w.player = ids[0];
    const fake = new FakeAcgl2();
    const hub = new Acgl2CellFeedHub();
    hub.attach(fake);
    const src = w.sources();
    for (let i = 1; i <= 3; i++) { rule.beginFrame(); rule.apply(CAMERA); hub.update(src, CAMERA, i); rule.restore(); }
    const f = hub.lastFrame;
    const made = collectionsMadeBy(() => {
      for (let i = 4; i < 100; i++) { rule.beginFrame(); rule.apply(CAMERA); hub.update(src, CAMERA, i); rule.restore(); }
    });
    expect(made).toBe(0);
    expect(hub.lastFrame).toBe(f);
    expect(hub.lastFrame.drawnCells.size).toBe(2);
  });

  it('positive control: a builder that makes fresh sets each frame IS caught by the same measurement', () => {
    const naive = (): CellFrame => ({ mode: 0, frameNo: 1, landscape: true, drawnCells: new Set<number>(), viewRects: new Map<number, CellViewRect>(), openGateCells: new Set<number>(), pool: new Set<number>() });
    const made = collectionsMadeBy(() => { for (let i = 0; i < 10; i++) naive(); });
    expect(made).toBe(40);
    // ...and the identity check separates it from the hub.
    expect(naive().drawnCells).not.toBe(naive().drawnCells);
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
    const { SceneryInstancer } = await import('../packages/renderer/src/terrain/SceneryInstancer.js');
    const { DungeonRenderer } = await import('../packages/renderer/src/world/DungeonRenderer.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const mf = new MaterialFactory(portalDb, new TextureManager(portalDb));
    const mr = new ModelRenderer(portalDb, mf);
    const sr = new SetupModelRenderer(portalDb, mr);
    ecr = new EnvCellRenderer(portalDb, cellDb, mf, sr, mr);
    ecr.setInstancer(new SceneryInstancer(mr, sr));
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
        const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
        cam.position.set(ax, az, ay);
        cam.lookAt(ax + Math.cos(yaw) * 20, az, ay + Math.sin(yaw) * 20);
        cam.updateMatrixWorld();
        const flood = new UnreachedFlood({ cameraCell: () => id, visibleCells: (c) => ecr.loadEnvCell(c)?.visibleCells ?? null, cellData: (c) => ecr.getCellCollisionData(c), enabled: () => true });
        w.floodCells = flood.reachedCells(cam);
        for (const g of w.groups.values()) g.visible = true;
        rule.beginFrame();
        rule.apply(cam);
        hub.update(w.sources(), cam, ++frameNo);
        const want = threeVisible(w);
        if (JSON.stringify(fake.last.drawn) !== JSON.stringify(want)) bad.push(`${id.toString(16)} yaw ${yaw}: feed ${fake.last.drawn.length} cells vs three ${want.length}`);
        if (!fake.last.drawn.includes(id)) bad.push(`${id.toString(16)} yaw ${yaw}: camera cell not drawn`);
        if (fake.last.drawn.length < pvs.size) culled++;
        if (fake.last.drawn.length > 1) nonTrivial++;
        rule.restore();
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

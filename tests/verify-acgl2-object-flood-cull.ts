/**
 * C2-ob: the dungeon flood's cull of server objects, as the object feed receives it.
 *
 * Three era (perf/indoor-unreached-hide, default on): a server object standing in an env cell the portal flood from the CAMERA's cell does not reach was hidden for the world draw
 * (offscreenObjects.decide through the root's `visible`), though the PVS-only dungeon draw keeps its cell. Since C1a-1 the object feed reads the object's record (`drawn`) and
 * `_culledByCell`, never `visible`, so the cull moved to those: `ServerObjectManager.applyFloodCull`, run once per frame after the camera is final.
 *
 * What is pinned is what the consumer receives: the record the feed reads, and the feed's own verdict (filed in acgl2's layer or not) for plain-object roots, no three.
 * The exemptions the three era kept are pinned too: the player's own cell, a root already hidden, a root not parented to the scene (a held item). An object that carries Setup lights is NOT exempt
 * (C1b-3f-4): it is culled like any other, and the object feed keeps its lights in the cell undrawn (`keepLit`), pinned below.
 */
import { describe, expect, it } from 'vitest';
import { ItemType, PhysicsState } from '@ac/shared';
import { Acgl2ObjectFeed, type Acgl2ObjectTarget, type FeedObject, type ObjectFeedSources } from '../packages/renderer/src/dreamweave/acgl2/objectFeed.ts';
import type { Acgl2ObjectKnobs } from '../packages/renderer/src/dreamweave/acgl2/switch.ts';
import { CellFloodFrame, cullObjectsByFlood, objectFloodCell, playerCellForFlood } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.ts';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';
import { addObject, makeSom, newFrame } from './_harness/floodCullFixture.ts';

const LB = 0x00070000;
const A = 0x100, B = 0x101, C = 0x102;
const cellId = (idx: number): number => (LB | idx) >>> 0;

describe('ServerObjectManager.applyFloodCull: what the record holds after the frame\'s cull', () => {
  function rig() {
    const { som, scene } = makeSom();
    const inA = addObject(som, scene, 1, cellId(A));
    const inB = addObject(som, scene, 2, cellId(B));
    const inC = addObject(som, scene, 3, cellId(C));
    const outdoors = addObject(som, scene, 4, 0x00070021);
    const noCell = addObject(som, scene, 5, 0);
    return { som, scene, inA, inB, inC, outdoors, noCell };
  }
  const drawn = (...os: { record?: { drawn: boolean } }[]): boolean[] => os.map((o) => o.record!.drawn);

  it('an object in a cell the flood does not reach is not drawn (record and _culledByCell); reached, land-cell and no-cell objects are', () => {
    const r = rig();
    r.som.applyFloodCull(new Set([A]), 0);
    expect(drawn(r.inA, r.inB, r.inC, r.outdoors, r.noCell)).toEqual([true, false, false, true, true]);
    expect([r.inA, r.inB, r.inC, r.outdoors].map((o) => o._culledByCell === true)).toEqual([false, true, true, false]);
    // `visible` is not the verdict: it stays true (the next updateInteriorVisibility recomputes the record, so the cull holds for one frame).
    expect([r.inA, r.inB].map((o) => o.mesh!.visible)).toEqual([true, true]);
  });

  it('no flood answer (null) judges nothing: every object stays drawn', () => {
    const r = rig();
    r.som.applyFloodCull(null, 0);
    expect(drawn(r.inA, r.inB, r.inC, r.outdoors, r.noCell)).toEqual([true, true, true, true, true]);
  });

  it('the player\'s own cell is never judged, an object in another unreached cell is', () => {
    const r = rig();
    r.som.applyFloodCull(new Set([A]), playerCellForFlood(true, cellId(B)));
    expect(drawn(r.inA, r.inB, r.inC)).toEqual([true, true, false]);
    // not in a dungeon: the helper hands 0 and nothing is exempt
    const s = rig();
    s.som.applyFloodCull(new Set([A]), playerCellForFlood(false, cellId(B)));
    expect(drawn(s.inA, s.inB, s.inC)).toEqual([true, false, false]);
    expect(objectFloodCell(B, cellId(B))).toBe(0);
  });

  it('an object whose Setup has lights and LightingOn is culled in an unreached cell like any other (no light exemption: the feed keeps its lights, `keepLit`)', () => {
    const r = rig();
    const lit = (o: { physicsState: number; setupHasLights?: boolean }, state: number, has: boolean): void => { o.physicsState = state; o.setupHasLights = has; };
    lit(r.inB, PhysicsState.LightingOn | PhysicsState.Static, true);
    lit(r.inC, PhysicsState.Static, true);
    r.som.applyFloodCull(new Set([A]), 0);
    expect(drawn(r.inB, r.inC)).toEqual([false, false]);
    expect([r.inB, r.inC].map((o) => o._culledByCell === true)).toEqual([true, true]);
  });

  it('the PVS pass (updateInteriorVisibility) culls a lit object in a cell that is not drawn like any other', () => {
    const r = rig();
    r.inB.physicsState = PhysicsState.LightingOn | PhysicsState.Static; r.inB.setupHasLights = true;
    r.inC.physicsState = PhysicsState.Static; r.inC.setupHasLights = true;
    r.som.updateInteriorVisibility((cell) => (cell & 0xffff) === A);
    expect([r.inA, r.inB, r.inC].map((o) => o._culledByCell === true)).toEqual([false, true, true]);
    expect(drawn(r.inA, r.inB, r.inC)).toEqual([true, false, false]);
  });

  it('a root that is already hidden, or hangs under something other than the scene (a held item), is left alone', () => {
    const r = rig();
    r.inB.mesh!.visible = false;
    (r.inC.mesh as unknown as { parent: unknown }).parent = {};
    r.som.applyFloodCull(new Set([A]), 0);
    expect(drawn(r.inB, r.inC)).toEqual([true, true]);
    expect([r.inB, r.inC].map((o) => o._culledByCell === true)).toEqual([false, false]);
  });

  it('the cull follows the flood frame to frame: a cell reached again draws again after the frame reset', () => {
    const r = rig();
    r.som.applyFloodCull(new Set([A]), 0);
    expect(drawn(r.inB)).toEqual([false]);
    newFrame(r.som);
    r.som.applyFloodCull(new Set([A, B]), 0);
    expect(drawn(r.inB)).toEqual([true]);
  });
});

// ---------------------------------------------------------------------------------------------------------------- the feed's verdict

/** A layer that only files what the feed poses: `isFiled` is the verdict "acgl2 draws this object". */
class Layer implements Acgl2ObjectTarget {
  next = 1;
  readonly posed = new Set<number>();
  /** Undrawn objects (`setDrawn(h, false)`) and the cells each was last posed into: filed for their lights only. */
  readonly undrawn = new Set<number>();
  readonly cells = new Map<number, number[]>();
  create(): number { return this.next++; }
  setPose(h: number, _e?: unknown, _f?: unknown, cells?: ArrayLike<number> | null, n?: number): boolean { this.posed.add(h); this.cells.set(h, cells ? Array.from(cells).slice(0, n ?? cells.length) : []); return true; }
  setDrawn(h: number, drawn: boolean): boolean { if (drawn) this.undrawn.delete(h); else this.undrawn.add(h); return true; }
  attach(): boolean { return true; }
  detach(): boolean { return false; }
  hide(h: number): boolean { this.posed.delete(h); return true; }
  remove(h: number): boolean { this.posed.delete(h); return true; }
  isFiled(h: number): boolean { return this.posed.has(h) && !this.undrawn.has(h); }
  setScale(): boolean { return true; }
  setPhysicsState(): boolean { return true; }
  setTranslucency(): boolean { return true; }
  setLuminosity(): boolean { return true; }
  setDiffuse(): boolean { return true; }
}

const KNOBS: Acgl2ObjectKnobs = { off: false, skipPlayer: false, skipCreature: false, skipItem: false, skipHeld: false, skipSelf: false, recolour: true };

describe('the object feed files exactly the objects the cull leaves drawn', () => {
  it('a frame with the cull: the reached and land-cell objects are filed in acgl2, the unreached ones are not; the same frame without it files all', () => {
    const { som, scene } = makeSom();
    const inA = addObject(som, scene, 11, cellId(A));
    const inB = addObject(som, scene, 12, cellId(B));
    const outdoors = addObject(som, scene, 13, 0x00070021);
    for (const o of [inA, inB, outdoors]) {
      (o as { setupId: number }).setupId = 0x02000001;
      (o as { itemType: number }).itemType = ItemType.Creature;
      (o.mesh as unknown as { name: string; children: unknown[]; position: unknown; quaternion: unknown; scale: unknown }).name = `server_${o.guid.toString(16)}`;
      (o.mesh as unknown as { children: unknown[] }).children = [];
    }
    const sources: ObjectFeedSources = { objects: () => som.getAllObjects() as unknown as ReadonlyMap<number, FeedObject>, frames: () => null };
    const feed = new Acgl2ObjectFeed(sources);
    const layer = new Layer();
    feed.attach(layer);
    let frame = 0;
    const filed = (): number[] => [inA, inB, outdoors].filter((o) => layer.isFiled(feed.handleOf(o.guid))).map((o) => o.guid).sort();

    newFrame(som);
    feed.update(++frame, KNOBS);
    expect(filed()).toEqual([11, 12, 13]); // control: with no cull the feed draws all three, so the next assertion can only come from the cull

    newFrame(som);
    som.applyFloodCull(new Set([A]), 0);
    feed.update(++frame, KNOBS);
    expect(filed()).toEqual([11, 13]);

    newFrame(som);
    som.applyFloodCull(new Set([A, B]), 0);
    feed.update(++frame, KNOBS);
    expect(filed()).toEqual([11, 12, 13]); // drawn again once its cell is reached
  });
});

describe('a lit object in a culled cell: not drawn, still lit (the feed\'s keepLit)', () => {
  it('the flood cull leaves a lamp in an unreached cell undrawn but posed in its cell (its lights stay, as in retail); an unlit object there is not in acgl2 at all; the cell reached again draws the lamp', () => {
    const { som, scene } = makeSom();
    const lamp = addObject(som, scene, 31, cellId(B));
    const plain = addObject(som, scene, 32, cellId(B));
    for (const o of [lamp, plain]) {
      (o as { setupId: number }).setupId = 0x02000001;
      (o as { itemType: number }).itemType = ItemType.Misc;
      (o.mesh as unknown as { name: string; children: unknown[] }).name = `server_${o.guid.toString(16)}`;
      (o.mesh as unknown as { children: unknown[] }).children = [];
    }
    (lamp as { physicsState: number }).physicsState = PhysicsState.LightingOn | PhysicsState.Static;
    (lamp as { setupHasLights?: boolean }).setupHasLights = true;
    (plain as { physicsState: number }).physicsState = PhysicsState.Static;
    (plain as { setupHasLights?: boolean }).setupHasLights = true; // lights in the Setup, lamp off
    const sources: ObjectFeedSources = { objects: () => som.getAllObjects() as unknown as ReadonlyMap<number, FeedObject>, frames: () => null };
    const feed = new Acgl2ObjectFeed(sources);
    const layer = new Layer();
    feed.attach(layer);
    let frame = 0;
    const step = (cells: ReadonlySet<number>): void => { newFrame(som); som.updateInteriorVisibility(() => true); som.applyFloodCull(cells, 0); feed.update(++frame, KNOBS); };

    step(new Set([A, B]));
    expect([lamp, plain].map((o) => layer.isFiled(feed.handleOf(o.guid)))).toEqual([true, true]); // control: reached, both drawn

    step(new Set([A]));
    const h = feed.handleOf(lamp.guid);
    expect(lamp.record!.drawn).toBe(false);
    expect(layer.isFiled(h)).toBe(false); // not drawn
    expect(layer.undrawn.has(h)).toBe(true);
    expect(layer.posed.has(h)).toBe(true); // posed into its cell: its lights are in the pool
    expect(layer.cells.get(h)).toEqual([cellId(B) | 0]);
    expect(layer.isFiled(feed.handleOf(plain.guid))).toBe(false); // an unlit object in the same cell is not drawn and has no lights to keep

    step(new Set([A, B]));
    expect(layer.isFiled(h)).toBe(true);
    expect(layer.undrawn.has(h)).toBe(false);
  });
});

// ---------------------------------------------------------------------------------------------------------------- the per-frame step main.ts runs

describe('cullObjectsByFlood: the frame step over two frames (a real CellFloodFrame, the real updateInteriorVisibility)', () => {
  const camera = {} as CellCamera;
  function rig() {
    const { som, scene } = makeSom();
    const inA = addObject(som, scene, 21, cellId(A));
    const inB = addObject(som, scene, 22, cellId(B));
    const inC = addObject(som, scene, 23, cellId(C));
    // The flood answer for the frame being run (what unreachedFlood.reachedCells returns for this frame's camera); a new set per frame.
    const answer: { cells: ReadonlySet<number> | null; asked: number } = { cells: null, asked: 0 };
    const frame = new CellFloodFrame(() => { answer.asked++; return answer.cells; });
    /** One game frame in main.ts order: the PVS pass (updateInteriorVisibility, every cell drawn), then the flood cull. */
    const run = (cells: ReadonlySet<number> | null, inDungeon: boolean, playerCell: number): boolean[] => {
      answer.cells = cells;
      som.updateInteriorVisibility(() => true);
      cullObjectsByFlood(frame, camera, som, inDungeon, playerCell);
      return [inA, inB, inC].map((o) => o.record!.drawn);
    };
    return { som, inA, inB, inC, answer, frame, run };
  }

  it('each frame is judged by THAT frame\'s flood (a stale answer from the last frame fails) and last frame\'s cull does not stick', () => {
    const r = rig();
    expect(r.run(new Set([A]), false, 0)).toEqual([true, false, false]);
    expect(r.run(new Set([A, C]), false, 0)).toEqual([true, false, true]);
    expect(r.run(new Set([A, B, C]), false, 0)).toEqual([true, true, true]);
    expect(r.answer.asked).toBe(3); // the flood is taken once per frame
    expect(r.inC._culledByCell).toBe(false);
  });

  it('the player\'s cell goes in as the exemption while in a dungeon, and as nothing when not', () => {
    const r = rig();
    expect(r.run(new Set([A]), true, cellId(B))).toEqual([true, true, false]);
    expect(r.run(new Set([A]), false, cellId(B))).toEqual([true, false, false]); // a stale dungeon cell id exempts nothing outside one
  });

  it('a frame with no flood answer judges nothing, and a missing object manager still starts the frame', () => {
    const r = rig();
    expect(r.run(null, false, 0)).toEqual([true, true, true]);
    r.answer.cells = new Set([A]);
    cullObjectsByFlood(r.frame, camera, undefined, false, 0);
    expect(r.answer.asked).toBe(1); // nothing asked for it: the cull has no target
    r.som.updateInteriorVisibility(() => true);
    cullObjectsByFlood(r.frame, camera, r.som, false, 0);
    expect(r.inB.record!.drawn).toBe(false); // the frame the missing-manager call started is a new frame, so this one is answered fresh
  });

  it('the cull has to run AFTER updateInteriorVisibility: run before it, the reset erases it', () => {
    const r = rig();
    r.answer.cells = new Set([A]);
    cullObjectsByFlood(r.frame, camera, r.som, false, 0);
    expect(r.inB.record!.drawn).toBe(false);
    r.som.updateInteriorVisibility(() => true);
    expect(r.inB.record!.drawn).toBe(true);
  });
});

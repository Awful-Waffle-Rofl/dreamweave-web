/**
 * Owner distance rule P2 (world-geom/distanceStreaming.ts): the terrain grid is centred on the character's distance anchor, in coarse
 * chunks with hysteresis, never on the camera; Map View streams around the raw player position as before. Driven with the real BlockAnchor and a real
 * TerrainManager (fake cell DB), counting the loads and unloads the terrain really does and the centre block of each streaming.
 *
 * The object ring is NOT centred on the anchor (loading must not come later than before); its hiding hysteresis is walked in verify-landblock-object-streamer.ts ("distance rule P2").
 */
import { describe, expect, it } from 'vitest';
import { BlockAnchor, stepDistanceAnchor } from '../packages/world-geom/src/distanceAnchor.js';
import { StreamingStep } from '../packages/world-geom/src/distanceStreaming.js';
import { TerrainManager } from '../packages/world-geom/src/TerrainManager.js';

const B = 192;
const R = 3;
const GRID = (2 * R + 1) ** 2;
const COLUMN = 2 * R + 1;
const Z = 40 * B + 96;

/** The host's stepping, minus the world: the anchor, a real terrain manager, and the counters. */
function rig(opts: { mapView?: boolean } = {}) {
  const tm = new TerrainManager({ loadRadius: R, landHeightTable: new Float32Array(256) });
  tm.init(
    { hasFile: () => true, getReader: (id) => id },
    { read: () => ({ heights: Array(81).fill(1), terrain: Array(81).fill(0) }) },
  );
  const anchor = new BlockAnchor();
  const log = { loaded: 0, unloaded: 0, terrainCalls: 0, gridBlocks: [] as Array<[number, number]>, terrainAt: [] as Array<[number, number]> };
  const step = new StreamingStep({
    terrain: (x, z) => {
      const r = tm.update(x, z);
      log.loaded += r.loaded.length; log.unloaded += r.unloaded.length; log.terrainCalls++; log.terrainAt.push([x, z]);
      log.gridBlocks.push([step.centre.bx, step.centre.by]); // the centre block the grid was streamed on (the step resolves it before it streams)
    },
  });
  let mapView = opts.mapView ?? false;
  /** One host frame at (x, z): the anchor step, then the streaming step (main.ts order). */
  const frame = (x: number, z: number): boolean => {
    stepDistanceAnchor(anchor, { gameStarted: true, mapView, x, feetY: 0, z });
    return step.frame(anchor, x, z);
  };
  const clear = () => { log.loaded = 0; log.unloaded = 0; log.terrainCalls = 0; log.gridBlocks.length = 0; log.terrainAt.length = 0; };
  return { tm, anchor, step, log, frame, clear, setMapView: (v: boolean) => { mapView = v; } };
}

/** The pre-anchor behaviour on the same frames (the raw player block every time it changes), for a positive control: the walk below DOES churn without the anchor. */
function rawChurn(positions: ReadonlyArray<readonly [number, number]>): { loaded: number; unloaded: number } {
  const tm = new TerrainManager({ loadRadius: R, landHeightTable: new Float32Array(256) });
  tm.init({ hasFile: () => true, getReader: (id) => id }, { read: () => ({ heights: Array(81).fill(1), terrain: Array(81).fill(0) }) });
  let loaded = 0, unloaded = 0, first = true;
  for (const [x, z] of positions) {
    const r = tm.update(x, z);
    if (first) { first = false; continue; }
    loaded += r.loaded.length; unloaded += r.unloaded.length;
  }
  return { loaded, unloaded };
}

describe('distance rule P2: the terrain grid follows the character anchor', () => {
  const LINE = 100 * B; // the block line between blocks 99 and 100 (x axis)

  it('the first frame streams the grid around the character block', () => {
    const r = rig();
    expect(r.frame(LINE - 10, Z)).toBe(true);
    expect(r.log.loaded).toBe(GRID);
    expect(r.log.gridBlocks).toEqual([[99, 40]]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 99, blockY: 40 });
    expect(r.step.centre).toMatchObject({ bx: 99, by: 40, anchored: true });
  });

  it('walking back and forth across a block line within 47 m loads and unloads nothing and re-centres nothing, once settled (positive control: the raw block churns on the same walk)', () => {
    const r = rig();
    r.frame(LINE - 10, Z);
    r.clear();
    const walk: Array<[number, number]> = [];
    for (let i = 0; i < 400; i++) walk.push([LINE + (i % 2 === 0 ? 47 : -47), Z]);
    for (const [x, z] of walk) r.frame(x, z);
    expect(r.log.loaded).toBe(0);
    expect(r.log.unloaded).toBe(0);
    expect(r.log.terrainCalls).toBe(0);
    expect(r.log.gridBlocks).toEqual([]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 99, blockY: 40 });
    const churn = rawChurn(walk);
    expect(churn.loaded).toBeGreaterThan(0); // control: without the anchor every crossing reloads and unloads an edge column
    expect(churn.unloaded).toBeGreaterThan(0);
    expect(churn.loaded).toBe(COLUMN * (walk.length - 1));
  });

  it('49 m past the line streams exactly once (one column in, one column out); coming back to 47 m past does nothing, and 49 m back streams once more', () => {
    const r = rig();
    r.frame(LINE - 10, Z);
    r.clear();
    for (let i = 0; i < 20; i++) r.frame(LINE + (i % 2 === 0 ? 47 : -47), Z);
    expect(r.log.terrainCalls).toBe(0);
    r.frame(LINE + 49, Z);
    expect([r.log.loaded, r.log.unloaded, r.log.terrainCalls]).toEqual([COLUMN, COLUMN, 1]);
    expect(r.log.gridBlocks).toEqual([[100, 40]]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 100, blockY: 40 });
    r.clear();
    for (let i = 0; i < 400; i++) r.frame(LINE + (i % 2 === 0 ? 47 : -47), Z); // the same oscillation, now from the far side: still nothing
    expect([r.log.loaded, r.log.unloaded, r.log.terrainCalls, r.log.gridBlocks.length]).toEqual([0, 0, 0, 0]);
    r.frame(LINE - 49, Z);
    expect([r.log.loaded, r.log.unloaded, r.log.terrainCalls]).toEqual([COLUMN, COLUMN, 1]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 99, blockY: 40 });
  });

  it('a corner crossing on both axes within 47 m is quiet, and past 49 m on both streams once', () => {
    const r = rig();
    const cz = 41 * B;
    r.frame(LINE - 1, cz - 1);
    r.clear();
    for (let i = 0; i < 100; i++) { const o = i % 2 === 0 ? 47 : -47; r.frame(LINE + o, cz + o); }
    expect(r.log.terrainCalls).toBe(0);
    r.frame(LINE + 49, cz + 49);
    expect([r.log.terrainCalls, r.log.loaded]).toEqual([1, GRID - (COLUMN - 1) * (COLUMN - 1)]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 100, blockY: 41 });
  });

  it('a steady walk across several blocks streams once per block, 49 m after each line, and the grid always contains the character block', () => {
    const r = rig();
    r.frame(LINE - 100, Z);
    r.clear();
    let moves = 0;
    let x = LINE - 100;
    for (let i = 0; i < 300; i++) { // 1 m a frame, 300 m: crosses the line at +100 and the next at +292 (not reached)
      x += 1;
      if (r.frame(x, Z)) moves++;
      expect(r.tm.getMesh(TerrainManager.blockToFileId(Math.floor(x / B), 40))).toBeDefined();
    }
    expect(moves).toBe(1);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 100, blockY: 40 });
  });
});

describe('distance rule P2: a teleport resets the anchor and streams once', () => {
  it('a jump of more than 2 blocks re-centres the grid in one step, then the destination is quiet', () => {
    const r = rig();
    r.frame(50 * B + 96, 60 * B + 96);
    const epoch = r.anchor.epoch;
    r.clear();
    expect(r.frame(10 * B + 96, 20 * B + 96)).toBe(true);
    expect(r.anchor.epoch).toBe(epoch + 1);
    expect([r.log.loaded, r.log.unloaded, r.log.terrainCalls]).toEqual([GRID, GRID, 1]);
    expect(r.log.gridBlocks).toEqual([[10, 20]]);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 10, blockY: 20 });
    r.clear();
    for (let i = 0; i < 100; i++) r.frame(10 * B + 96 + (i % 2 === 0 ? 30 : -30), 20 * B + 96);
    expect([r.log.loaded, r.log.unloaded, r.log.terrainCalls, r.log.gridBlocks.length]).toEqual([0, 0, 0, 0]);
  });

  it('an arrival that streams itself (centreNow, as the host does at world entry and teleport) is not streamed a second time by the next frame', () => {
    const r = rig();
    r.frame(50 * B + 96, 60 * B + 96);
    r.clear();
    // The host's arrival path: place the anchor at the destination, then stream the centre it returns.
    r.anchor.update(10 * B + 96, 20 * B + 96);
    const c = r.step.centreNow(r.anchor, 10 * B + 96, 20 * B + 96);
    expect([c.bx, c.by, c.anchored]).toEqual([10, 20, true]);
    r.tm.update(c.x, c.z);
    expect(r.tm.getLoadedCentre()).toEqual({ blockX: 10, blockY: 20 });
    expect(r.frame(10 * B + 96, 20 * B + 96)).toBe(false);
    expect(r.log.terrainCalls).toBe(0);
    expect(r.log.gridBlocks).toEqual([]);
  });

  it('a short teleport inside the hysteresis keeps the anchor block (the arrival centre is the anchor, not the raw block)', () => {
    const r = rig();
    r.frame(100 * B - 5, 40 * B + 96);
    r.anchor.update(100 * B + 20, 40 * B + 96); // one block east, 20 m in: under H
    const c = r.step.centreNow(r.anchor, 100 * B + 20, 40 * B + 96);
    expect([c.bx, c.by]).toEqual([99, 40]);
  });

  it('a logout (anchor reset) falls back to the raw player block, streamed once', () => {
    const r = rig();
    r.frame(50 * B + 96, 60 * B + 96);
    r.clear();
    r.anchor.reset(); // the host resets it every frame the world is down and does not run the streaming step then; the step reads the unplaced anchor
    expect(r.step.frame(r.anchor, 50 * B + 96, 60 * B + 96)).toBe(true);
    expect(r.step.centre.anchored).toBe(false);
    expect(r.log.terrainAt).toEqual([[50 * B + 96, 60 * B + 96]]);
  });
});

describe('distance rule P2: Map View follows the raw player position as before', () => {
  it('with the anchor suspended, streaming fires on the old cadence (first frame, every 96 m, every block crossing) at the raw position and block', () => {
    const r = rig({ mapView: true });
    const fired: number[] = [];
    const x0 = 100 * B + 5;
    for (let i = 0; i < 60; i++) {
      if (r.frame(x0 + 10 * i, Z)) fired.push(i);
    }
    // x = 19205 + 10 i: due at the first frame; at 19305 (100 m, > 96); at 19395 (block 101 entered); at 19495 (100 m); at 19585 (block 102 entered); at 19685 (100 m) ...
    expect(fired.slice(0, 5)).toEqual([0, 10, 19, 29, 38]);
    expect(r.log.terrainAt[2]).toEqual([x0 + 190, Z]); // the raw position, not an anchor block centre
    expect(r.log.gridBlocks[2]).toEqual([101, 40]); // the raw block
    expect(r.step.centre.anchored).toBe(false);
  });

  it('the raw block is the resolved centre on every frame, streamed or not, in Map View', () => {
    const r = rig({ mapView: true });
    r.frame(100 * B + 5, Z);
    r.frame(100 * B + 191, Z);
    expect(r.step.centre.bx).toBe(100);
    r.frame(101 * B + 1, Z); // crossed: due anyway, but check the centre moved with the raw position
    expect(r.step.centre.bx).toBe(101);
  });

  it('toggling Map View streams once on each switch: the raw centre while it is on, the anchor block again when it closes', () => {
    const r = rig();
    r.frame(100 * B - 20, Z); // anchored on block 99
    r.clear();
    r.setMapView(true);
    expect(r.frame(100 * B + 20, Z)).toBe(true); // raw block 100
    expect(r.log.gridBlocks).toEqual([[100, 40]]);
    expect(r.step.centre.anchored).toBe(false);
    r.clear();
    r.setMapView(false);
    expect(r.frame(100 * B + 20, Z)).toBe(true); // back on the anchor: block 99 (20 m is under H)
    expect(r.log.gridBlocks).toEqual([[99, 40]]);
    expect(r.step.centre.anchored).toBe(true);
    r.clear();
    expect(r.frame(100 * B + 21, Z)).toBe(false);
  });

  it('an unplaced anchor (before the first update) streams around the raw position', () => {
    const r = rig();
    expect(r.anchor.placed).toBe(false);
    const got = r.step.frame(r.anchor, 77 * B + 10, 12 * B + 10);
    expect(got).toBe(true);
    expect(r.step.centre).toMatchObject({ bx: 77, by: 12, anchored: false });
  });
});

describe('distance rule P2: the centre block is masked to 8 bits as TerrainManager.worldToBlock does', () => {
  it('an anchor at block (300, -5) (a dungeon stream-offset frame) gives centre block (300 & 0xff, -5 & 0xff), and the terrain is asked for that same block', () => {
    const asked: Array<[number, number]> = [];
    const step = new StreamingStep({ terrain: (x, z) => { asked.push([x, z]); } });
    const anchor = new BlockAnchor();
    anchor.update(300 * B + 96, -5 * B + 96);
    expect([anchor.bx, anchor.by]).toEqual([300, -5]);
    step.frame(anchor, 300 * B + 96, -5 * B + 96);
    expect([step.centre.bx, step.centre.by]).toEqual([300 & 0xff, -5 & 0xff]);
    expect([step.centre.bx, step.centre.by]).toEqual([44, 251]);
    const c = step.centreNow(anchor, 300 * B + 96, -5 * B + 96);
    expect([c.bx, c.by]).toEqual([44, 251]);
    // The world position it streams maps to the same masked block TerrainManager derives.
    const tb = TerrainManager.worldToBlock(asked[0][0], asked[0][1]);
    expect([tb.blockX, tb.blockY]).toEqual([step.centre.bx, step.centre.by]);
  });

  it('the raw (Map View) centre is masked the same way', () => {
    const step = new StreamingStep({ terrain: () => {} });
    const anchor = new BlockAnchor();
    anchor.suspended = true;
    step.frame(anchor, 300 * B + 10, -5 * B + 10);
    expect([step.centre.bx, step.centre.by, step.centre.anchored]).toEqual([44, 251, false]);
  });
});

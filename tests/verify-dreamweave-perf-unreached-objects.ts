/**
 * DreamWeave perf (perf/indoor-unreached-hide, `?unreachedobjects=`, dreamweave/perf/unreachedCells.ts + offscreenObjects.ts floodCells): in a dungeon, a
 * server object standing in an env cell the portal flood from the CAMERA's cell does not reach is hidden for the world draw, though the PVS-only dungeon
 * draw keeps its cell. Plain graphs, no dats.
 *
 * Three layers, each pinned on what its consumer receives:
 *   - UnreachedFlood: the set of cells handed to the suppressor, from synthetic portal data (cellPortalGraph is the real builder): which cells a camera
 *     reaches facing a doorway and facing away, the graph built once per camera cell, the flood re-run only when the view changed, and every missing
 *     input (switch off, camera outside the cells, data not loaded) answering null (= the frustum alone, the old behaviour).
 *   - OffscreenObjects.decide / draw: what the world draw SEES (the visible chain at render time): an unreached root inside the frustum is not drawn and is
 *     drawn again after; a reached one, an outdoor one (cell 0) and one with no flood answer are drawn; the old exemptions (light, shadow) still keep it;
 *     it wakes with fresh matrices once its cell is reached.
 *   - The page wiring (createOffscreenWiring) passes the two inputs through.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { installHiddenSubtreeMatrixSkip, refreshSubtree, setVisibleQuiet } from '../packages/renderer/src/scene/HiddenSubtreeMatrixSkip.js';
import { OffscreenObjects, isOffscreenSuppressed, setOffscreenObjectsOverride } from '../packages/renderer/src/dreamweave/perf/offscreenObjects.js';
import { createOffscreenWiring } from '../packages/renderer/src/dreamweave/perf/offscreenWiring.js';
import { offscreenHoldsLight } from '../packages/renderer/src/dreamweave/perf/offscreenLightKeep.js';
import {
  GRAPH_CACHE_MAX, HOLD_CAMERA_CELL_FRAMES, RETRY_FRAMES, UnreachedFlood, createDungeonCameraCell, envCellOf, setUnreachedObjectsOverride, unreachedObjectsOn,
} from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import { objectFloodCell } from '../packages/renderer/src/dreamweave/perf/dungeonCellFlood.js';
import { nearCasterHook, nearCasterRecord, shadowPassGate, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import type { CellPortalData } from '../packages/renderer/src/scene/IndoorView.js';
import { CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';

/** The camera arrays of a three camera (the conversion the page uses); one shared instance, overwritten by each call. */
const camArrays = new CellCameraArrays();
const arr = (c: THREE.Camera): CellCamera => camArrays.write(c);

const HOOKS = { setVisibleQuiet, refreshSubtree };

// ---------------------------------------------------------------------------------------------------------------
// Fixture: three cells in a row along AC +x, each portal a 2 x 2 quad (y -1..1, z 0..2): A (0x100) | x=10 | B (0x101) | x=20 | C (0x102).

const A = 0x100, B = 0x101, C = 0x102;
const quad = (x: number): { x: number; y: number; z: number }[] => [{ x, y: -1, z: 0 }, { x, y: 1, z: 0 }, { x, y: 1, z: 2 }, { x, y: -1, z: 2 }];
/** The Newell normal of `quad` is +x: open from the -x side with flags 0, from the +x side with flags 2 (PORTAL requirePositive). */
const PORTALS: Record<number, { x: number; flags: number; other: number }[]> = {
  [A]: [{ x: 10, flags: 0, other: B }],
  [B]: [{ x: 10, flags: 2, other: A }, { x: 20, flags: 0, other: C }],
  [C]: [{ x: 20, flags: 2, other: B }],
};

function cellData(loaded: () => boolean = () => true): (cellId: number) => CellPortalData | null {
  return (cellId) => {
    if (!loaded()) return null;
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
}

/** A camera in cell A (AC x = 5, z = 1, y = 0 -> three (5, 1, 0)), looking along three +X (toward the doorways) or -X (away). */
function cameraIn(look: 'toward' | 'away'): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(5, 1, 0);
  cam.lookAt(look === 'toward' ? 50 : -50, 1, 0);
  cam.updateMatrixWorld();
  return cam;
}

function flood(over: Partial<{ cell: number; loaded: () => boolean }> = {}): UnreachedFlood {
  return new UnreachedFlood({
    cameraCell: () => over.cell ?? A,
    visibleCells: () => [B, C],
    cellData: cellData(over.loaded),
  });
}

describe('UnreachedFlood', () => {
  // The page switch is off outside the DreamWeave edition (these tests run in neither): force it on, as the live toggle does.
  beforeEach(() => { setUnreachedObjectsOverride(true); });
  afterEach(() => { setUnreachedObjectsOverride(null); });

  it('facing the doorways the flood reaches every cell in line, facing away only the camera cell', () => {
    const f = flood();
    expect([...f.reachedCells(arr(cameraIn('toward')))!].sort()).toEqual([A, B, C]);
    expect([...f.reachedCells(arr(cameraIn('away')))!].sort()).toEqual([A]);
  });

  it('builds the portal graph once per camera cell and re-runs the flood only when the view changed', () => {
    const f = flood();
    const cam = cameraIn('toward');
    for (let i = 0; i < 6; i++) f.reachedCells(arr(cam));
    expect(f.graphBuilds).toBe(1);
    expect(f.floods).toBe(1);
    f.reachedCells(arr(cameraIn('away')));
    expect(f.floods).toBe(2);
    expect(f.graphBuilds).toBe(1);
    f.reachedCells(arr(cam));
    expect(f.floods).toBe(3);
  });

  it('answers null (the frustum alone) when an input is missing, and never caches the miss', () => {
    let loaded = false;
    const f = flood({ loaded: () => loaded });
    const cam = cameraIn('toward');
    expect(f.reachedCells(arr(cam))).toBeNull(); // data not loaded
    expect(f.graphBuilds).toBe(0);
    loaded = true;
    for (let i = 1; i < RETRY_FRAMES; i++) expect(f.reachedCells(arr(cam))).toBeNull(); // not retried before its turn (see the throttle test)
    expect(f.reachedCells(arr(cam))).not.toBeNull(); // loaded now and its turn came: answers
    expect(flood({ cell: 0 }).reachedCells(arr(cam))).toBeNull(); // the camera is in no cell
    // an outdoor land cell (index < 0x100): even with portal data on hand for every id it is never flooded from
    const everyId = new UnreachedFlood({ cameraCell: () => 0x3f, visibleCells: () => [B, C], cellData: (id) => cellData()((id & 0xffff0000) | A) });
    expect(everyId.reachedCells(arr(cam))).toBeNull();
    expect(everyId.graphBuilds).toBe(0);
    setUnreachedObjectsOverride(false);
    expect(unreachedObjectsOn()).toBe(false);
    expect(f.reachedCells(arr(cam))).toBeNull(); // the switch
    setUnreachedObjectsOverride(true);
    expect(f.reachedCells(arr(cam))).not.toBeNull();
  });

  it('a cell whose data never loads is not rebuilt every frame: one attempt per RETRY_FRAMES', () => {
    let dataCalls = 0;
    const f = new UnreachedFlood({ cameraCell: () => A, visibleCells: () => [B, C], cellData: () => { dataCalls++; return null; } });
    const cam = cameraIn('toward');
    for (let i = 0; i < RETRY_FRAMES * 2; i++) expect(f.reachedCells(arr(cam))).toBeNull();
    expect(dataCalls).toBe(2); // the first cell's data is asked for once per attempt (the build stops at the first missing cell): 2 attempts in 2 x RETRY_FRAMES frames
    expect(f.graphBuilds).toBe(0);
  });

  it('the flood fills one reused Set; a graph build is timed', () => {
    const f = flood();
    const first = f.reachedCells(arr(cameraIn('toward')))!;
    const second = f.reachedCells(arr(cameraIn('away')))!;
    expect(second).toBe(first); // no per-run allocation
    expect([...second]).toEqual([A]);
    expect(f.graphBuilds).toBe(1);
    expect(f.lastPvsCells).toBe(3);
    expect(f.portalVerts).toBe(4 * 4); // A: 1 portal, B: 2, C: 1, 4 vertices each
    expect(f.buildMs).toBeGreaterThanOrEqual(0);
    expect(f.maxBuildMs).toBe(f.buildMs);
  });

  it('keeps the most recent GRAPH_CACHE_MAX graphs, dropping the oldest one at a time', () => {
    let cell = 0x00070100;
    const f = new UnreachedFlood({ cameraCell: () => cell, visibleCells: () => [], cellData: (id) => cellData()((id & 0xffff0000) | A) });
    const cam = cameraIn('toward');
    for (let i = 0; i < GRAPH_CACHE_MAX + 1; i++) { cell = 0x00070100 + i; f.reachedCells(arr(cam)); }
    expect(f.graphBuilds).toBe(GRAPH_CACHE_MAX + 1);
    cell = 0x00070100 + GRAPH_CACHE_MAX; f.reachedCells(arr(cameraIn('away'))); // the newest is still cached
    cell = 0x00070101; f.reachedCells(arr(cameraIn('away'))); // the second oldest too
    expect(f.graphBuilds).toBe(GRAPH_CACHE_MAX + 1);
    cell = 0x00070100; f.reachedCells(arr(cameraIn('toward'))); // the oldest was dropped: rebuilt
    expect(f.graphBuilds).toBe(GRAPH_CACHE_MAX + 2);
  });

  it('forgets its graphs when the camera is in no cell (left the dungeon) and when it enters another landblock', () => {
    let cell = 0x00070100;
    const f = new UnreachedFlood({ cameraCell: () => cell, visibleCells: () => [], cellData: (id) => cellData()((id & 0xffff0000) | A) });
    const cam = cameraIn('toward');
    f.reachedCells(arr(cam)); f.reachedCells(arr(cam));
    expect(f.graphBuilds).toBe(1);
    cell = 0; expect(f.reachedCells(arr(cam))).toBeNull(); // outside: freed
    cell = 0x00070100; f.reachedCells(arr(cam));
    expect(f.graphBuilds).toBe(2);
    cell = 0x00080100; f.reachedCells(arr(cam)); // another landblock
    cell = 0x00070100; f.reachedCells(arr(cam));
    expect(f.graphBuilds).toBe(4);
  });
});

describe('the camera cell and the object cell the page hands the flood', () => {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(3, 5, 7); // three (x, y, z) = AC (x = 3, y = 7, z = 5)
  cam.updateMatrixWorld();

  function rig(over: { inDungeon?: boolean; landblock?: number } = {}): { calls: number[][]; answer: { cell: number }; inDungeon: { on: boolean }; lb: { id: number }; at: (c: CellCamera) => number } {
    const calls: number[][] = [];
    const answer = { cell: 0x00070133 };
    const inDungeon = { on: over.inDungeon ?? true };
    const lb = { id: over.landblock ?? 0x00070000 };
    const at = createDungeonCameraCell({
      inDungeon: () => inDungeon.on,
      findCell: (a, b, c, l) => { calls.push([a, b, c, l]); return answer.cell; },
      landblockId: () => lb.id,
    });
    return { calls, answer, inDungeon, lb, at };
  }

  it('looks the camera up (not the player), with the lookup\'s axis order: AC x, three z, three y', () => {
    const r = rig();
    expect(r.at(arr(cam))).toBe(0x00070133);
    expect(r.calls).toEqual([[3, 7, 5, 0x00070000]]);
  });

  it('is 0 outside a dungeon, and never asks the collision then', () => {
    const r = rig({ inDungeon: false });
    expect(r.at(arr(cam))).toBe(0);
    expect(r.calls).toEqual([]);
  });

  it('holds the last resolved cell for HOLD_CAMERA_CELL_FRAMES while the camera stands in no cell, then answers 0', () => {
    const r = rig();
    r.at(arr(cam));
    r.answer.cell = 0;
    for (let i = 0; i < HOLD_CAMERA_CELL_FRAMES; i++) expect(r.at(arr(cam))).toBe(0x00070133);
    expect(r.at(arr(cam))).toBe(0);
    r.answer.cell = 0x00070134; // resolves again: the hold budget is back
    expect(r.at(arr(cam))).toBe(0x00070134);
    r.answer.cell = 0;
    expect(r.at(arr(cam))).toBe(0x00070134);
  });

  it('keeps the hold across a player cell change inside the landblock (landblockId is the live cell id), and still hands findCell the full id', () => {
    const r = rig({ landblock: 0x00070133 });
    r.at(arr(cam));
    r.answer.cell = 0;
    r.lb.id = 0x00070134; // the player stepped into the next cell: same landblock
    expect(r.at(arr(cam))).toBe(0x00070133);
    expect(r.calls[r.calls.length - 1][3]).toBe(0x00070134);
    r.lb.id = 0x00080100; // another landblock
    expect(r.at(arr(cam))).toBe(0);
  });

  it('forgets the held cell on leaving the dungeon and on another landblock', () => {
    const r = rig();
    r.at(arr(cam));
    r.answer.cell = 0;
    r.lb.id = 0x00080000;
    expect(r.at(arr(cam))).toBe(0); // another landblock: nothing to hold
    r.answer.cell = 0x00080100; r.at(arr(cam)); r.answer.cell = 0;
    r.inDungeon.on = false; expect(r.at(arr(cam))).toBe(0);
    r.inDungeon.on = true; expect(r.at(arr(cam))).toBe(0); // the hold did not survive the exit
  });

  it('envCellOf is the object\'s own cell index (low 16 bits of the stamped objCellId), 0 when unstamped', () => {
    expect(envCellOf({ userData: { objCellId: 0x00070133 } })).toBe(0x133);
    expect(envCellOf({ userData: { objCellId: 0xa9b40105 } })).toBe(0x105);
    expect(envCellOf({ userData: {} })).toBe(0);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The suppressor: what the world draw sees.

function standIn(scene: THREE.Scene, x: number, z: number): THREE.Group {
  const root = new THREE.Group();
  root.position.set(x, 0, z);
  for (let i = 0; i < 2; i++) {
    const part = new THREE.Group();
    part.name = `part_${i}`;
    part.position.set(0, 0.5 + i * 0.8, 0);
    part.add(new THREE.Mesh(new THREE.BoxGeometry(0.4, 0.8, 0.4), new THREE.MeshBasicMaterial()));
    root.add(part);
  }
  scene.add(root);
  return root;
}

/** Camera at the origin, 1.5 m up, looking down -Z. */
function frontCamera(): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
  cam.position.set(0, 1.5, 0);
  cam.lookAt(0, 1.5, -1);
  cam.updateMatrixWorld();
  return cam;
}

describe('offscreen objects with a dungeon flood', () => {
  afterEach(() => { setOffscreenObjectsOverride(null); });

  /** Every root stands 10 m in front of the camera (inside the frustum), `cell` is the env cell it stands in. */
  function rig(reached: () => ReadonlySet<number> | null, cellOf: (root: THREE.Object3D) => number = envCellOf) {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const cam = frontCamera();
    const list: { mesh: THREE.Object3D; itemType: number }[] = [];
    const add = (cell: number, x = 0, itemType = 0x10): THREE.Group => {
      const r = standIn(scene, x, -10);
      r.userData.objCellId = cell === 0 ? 0 : (0x00070000 | cell) >>> 0;
      list.push({ mesh: r, itemType });
      return r;
    };
    const off = new OffscreenObjects({
      scene, objects: () => list, hooks: HOOKS, holdsLight: offscreenHoldsLight,
      floodCells: reached, cellOf,
    });
    return { scene, cam, list, add, off };
  }

  /** The roots the world draw would submit: the visible chain at render time. */
  function drawn(off: OffscreenObjects, cam: THREE.Camera, roots: THREE.Object3D[]): THREE.Object3D[] {
    let seen: THREE.Object3D[] = [];
    off.draw(cam, false, () => { seen = roots.filter((r) => r.visible); });
    return seen;
  }

  it('an unreached root inside the frustum is not drawn and is drawn again after; reached, outdoor and unknown-cell roots are drawn', () => {
    const r = rig(() => new Set([A]));
    const reached = r.add(A, -3), unreached = r.add(B, 0), outdoor = r.add(0, 3);
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(unreached)).toBe(true);
    expect(isOffscreenSuppressed(reached)).toBe(false);
    expect(isOffscreenSuppressed(outdoor)).toBe(false);
    const seen = drawn(r.off, r.cam, [reached, unreached, outdoor]);
    expect(seen).toEqual([reached, outdoor]);
    expect(unreached.visible).toBe(true); // hidden for the draw only: every reader outside the draw still sees visible
    const stats = r.off.readStats();
    expect(stats.unreached).toBe(1);
    expect(stats.skipped).toBe(1);
  });

  it('the player\'s own cell is never judged by the flood: an object in it draws although the camera flood does not reach it, an object in another unreached cell does not', () => {
    const playerCell = 0x00070000 | B; // the page's live cell id carries the landblock; the helper compares the cell index
    const r = rig(() => new Set([A]), (root) => objectFloodCell(envCellOf(root), playerCell));
    const reached = r.add(A, -3), own = r.add(B, 0), other = r.add(C, 3);
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(own)).toBe(false);
    expect(isOffscreenSuppressed(other)).toBe(true);
    expect(drawn(r.off, r.cam, [reached, own, other])).toEqual([reached, own]);
    expect(r.off.readStats().unreached).toBe(1);
  });

  it('objectFloodCell: the player\'s cell (full id or index) becomes 0, any other cell and the not-in-a-dungeon case (0) keep their value', () => {
    expect(objectFloodCell(B, 0x00070000 | B)).toBe(0);
    expect(objectFloodCell(0x00070000 | B, B)).toBe(0);
    expect(objectFloodCell(C, 0x00070000 | B)).toBe(C);
    expect(objectFloodCell(B, 0)).toBe(B);
    expect(objectFloodCell(0, 0x00070000 | B)).toBe(0);
  });

  it('no flood answer (null) leaves the frustum rule alone: the in-view unreached root is drawn', () => {
    const r = rig(() => null);
    const inView = r.add(B);
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(inView)).toBe(false);
    expect(drawn(r.off, r.cam, [inView])).toEqual([inView]);
    expect(r.off.readStats().unreached).toBe(0);
  });

  it('an unreached root outside the frustum is suppressed by the old rule and not counted as unreached', () => {
    const r = rig(() => new Set([A]));
    const behind = r.add(B, 0);
    behind.position.set(0, 0, 40); // behind the camera
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(behind)).toBe(true);
    expect(r.off.readStats().unreached).toBe(0);
  });

  it('wakes with fresh matrices when its cell becomes reached, and goes back to suppressed when it is not', () => {
    let set: ReadonlySet<number> = new Set([A]);
    const r = rig(() => set);
    const npc = r.add(B);
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(npc)).toBe(true);
    npc.children[0].position.y += 1; // moves while suppressed: its matrices go stale
    r.off.beforeDraw(r.cam, false); r.scene.updateMatrixWorld(); r.off.afterDraw();
    set = new Set([A, B]);
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(npc)).toBe(false);
    expect(npc.children[0].matrixWorld.elements[13]).toBeCloseTo(0.5 + 1 + 0, 9); // woken: the walk caught up with the move
    expect(drawn(r.off, r.cam, [npc])).toEqual([npc]);
    set = new Set([A]);
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(npc)).toBe(true);
  });

  it('keeps the old exemptions: a light carrier and (sun shadows live) a non-creature stay drawn in an unreached cell', () => {
    const r = rig(() => new Set([A]));
    const lamp = r.add(B, -2);
    lamp.add(new THREE.PointLight(0xffffff, 1, 5)); // a light under the root: three gathers it in projectObject
    const plain = r.add(B, 2);
    r.scene.updateMatrixWorld();
    r.off.decide(r.cam);
    expect(isOffscreenSuppressed(lamp)).toBe(false);
    expect(isOffscreenSuppressed(plain)).toBe(true);
    // Sun shadows expected: a non-creature may cast in the far cascade, so it is kept.
    const s = rig(() => new Set([A]));
    const item = s.add(B, 0, 0x80);
    s.scene.updateMatrixWorld();
    const off = new OffscreenObjects({ scene: s.scene, objects: () => [{ mesh: item, itemType: 0x80 }], hooks: HOOKS, sunShadows: () => true, floodCells: () => new Set([A]), cellOf: () => B });
    off.decide(s.cam);
    expect(isOffscreenSuppressed(item)).toBe(false);
  });

  it('end to end: UnreachedFlood feeds decide - facing away from the doorways the in-view neighbour cell is suppressed, facing them it is drawn', () => {
    setUnreachedObjectsOverride(true);
    try {
      setOffscreenObjectsOverride(true);
      const scene = new THREE.Scene();
      installHiddenSubtreeMatrixSkip(scene);
      const mk = (x: number, cell: number): THREE.Group => { const r = standIn(scene, x, 0); r.userData.objCellId = (0x00070000 | cell) >>> 0; return r; };
      const own = mk(1, A), inB = mk(15, B), inC = mk(25, C);
      const list = [own, inB, inC].map((mesh) => ({ mesh, itemType: 0x10 }));
      scene.updateMatrixWorld();
      const f = flood();
      const off = new OffscreenObjects({
        scene, objects: () => list, hooks: HOOKS, floodCells: (c) => f.reachedCells(arr(c)),
        cellOf: envCellOf,
      });
      const toward = cameraIn('toward');
      off.decide(toward);
      expect([own, inB, inC].map(isOffscreenSuppressed)).toEqual([true, false, false]); // own is behind the camera (the old rule); B and C are reached through the doorways
      const away = cameraIn('away');
      off.decide(away);
      expect([own, inB, inC].map(isOffscreenSuppressed)).toEqual([false, true, true]); // own is in view and in the camera cell; B and C are behind the camera: the old rule
      // The case the old rule cannot decide: B in view but unreached. Camera in A looking +x with B's doorway turned off screen is a wall:
      const wall = new THREE.PerspectiveCamera(65, 16 / 9, 0.1, 500);
      wall.position.set(5, 1, 0); wall.lookAt(5, 1, 50); wall.updateMatrixWorld(); // looking along +z (three), the doorways are to the side
      const side = mk(5, B); side.position.set(5, 0, 20); scene.updateMatrixWorld();
      list.push({ mesh: side, itemType: 0x10 });
      off.decide(wall);
      expect(isOffscreenSuppressed(side)).toBe(true); // in view, but its cell is not reached
      setUnreachedObjectsOverride(false);
      off.decide(wall);
      expect(isOffscreenSuppressed(side)).toBe(false); // the switch off: the frustum alone, as before
    } finally { setUnreachedObjectsOverride(null); setOffscreenObjectsOverride(null); }
  });

  it('the page wiring passes floodCells and cellOf through to decide', () => {
    setOffscreenObjectsOverride(true);
    const scene = new THREE.Scene();
    installHiddenSubtreeMatrixSkip(scene);
    const cam = frontCamera();
    const root = standIn(scene, 0, -10);
    root.userData.objCellId = 0x00070000 | B;
    const list = [{ mesh: root, itemType: 0x10 }];
    scene.updateMatrixWorld();
    let asked = 0;
    const off = createOffscreenWiring({
      scene, objects: () => list, hooks: HOOKS, sunShadowsLive, shadowPassGate, nearCasterRecord, nearCasterHook,
      floodCells: () => { asked++; return new Set([A]); },
      cellOf: envCellOf,
    });
    off.decide(cam);
    expect(asked).toBe(1);
    expect(isOffscreenSuppressed(root)).toBe(true);
  });
});

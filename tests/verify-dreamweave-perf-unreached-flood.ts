/**
 * DreamWeave perf (perf/indoor-unreached-hide, dreamweave/perf/unreachedCells.ts): the portal flood from the CAMERA's cell, which the dungeon cell groups, the objects' cull
 * (tests/verify-acgl2-object-flood-cull.ts) and the emitters' gate share. Plain graphs, no dats.
 *
 *   - UnreachedFlood: the set of cells handed to its consumers, from synthetic portal data (cellPortalGraph is the real builder): which cells a camera
 *     reaches facing a doorway and facing away, the graph built once per camera cell, the flood re-run only when the view changed, and every missing
 *     input (camera outside the cells, data not loaded) answering null (= no flood answer, the PVS rule alone).
 *   - createDungeonCameraCell: the camera's cell, held for a few frames while the boom stands in a wall's thickness.
 */
import { recordOfCamera } from './_harness/cameraRecordOf.js';
import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  GRAPH_CACHE_MAX, HOLD_CAMERA_CELL_FRAMES, RETRY_FRAMES, UnreachedFlood, createDungeonCameraCell,
} from '../packages/renderer/src/dreamweave/perf/unreachedCells.js';
import type { CellPortalData } from '../packages/renderer/src/scene/IndoorView.js';
import { CellCameraArrays } from '../packages/renderer/src/dreamweave/acgl2/frameInput.js';
import type { CellCamera } from '@ac/world-geom/records/cellVisibility.js';

/** The camera arrays of a three camera (the conversion the page uses); one shared instance, overwritten by each call. */
const camArrays = new CellCameraArrays();
const arr = (c: THREE.Camera): CellCamera => camArrays.write(recordOfCamera(c as THREE.PerspectiveCamera));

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

  it('answers null (no flood answer) when an input is missing, and never caches the miss', () => {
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
    let on = false;
    const gated = new UnreachedFlood({ cameraCell: () => A, visibleCells: () => [B, C], cellData: cellData(), enabled: () => on });
    expect(gated.reachedCells(arr(cam))).toBeNull(); // the page's enabled() says no consumer wants the flood
    on = true;
    expect(gated.reachedCells(arr(cam))).not.toBeNull();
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
});

/**
 * DungeonRenderer streamed-cell lifecycle (C3-cl: the cell holds no geometry or material any more, acgl2 draws it). Pins what a streamed cell
 * still owns: the group of its statics' script anchors. Each anchor is linked to a StaticAnchorRecords record as the cell streams in, and
 * when the cell unloads (a distant cell, a new dungeon, clear()) its scripts are detached and its records handed back.
 *
 * Drives the real DungeonRenderer with a stub EnvCellRenderer.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DungeonRenderer } from '@ac/renderer/world/DungeonRenderer.js';
import type { EnvCellRenderer } from '@ac/renderer/world/EnvCellRenderer.js';

interface CellSpec {
  cellId: number;
  x: number;
  y: number;
}

/** Build a DungeonRenderer over stub cells; each cell has one script anchor, and every link / unlink / detach is recorded. */
function makeStreamedDungeon(cells: CellSpec[]) {
  const linked = new Set<THREE.Object3D>();
  const unlinked: THREE.Object3D[] = [];
  const detached: THREE.Object3D[] = [];
  const groups = new Map<number, THREE.Group>();

  const stubEnvCellRenderer = {
    loadEnvCell(cellId: number) {
      const spec = cells.find(c => c.cellId === cellId);
      if (!spec) return null;
      return {
        position: { origin: { x: spec.x, y: spec.y, z: 0 } },
        cellPortals: [],
      };
    },
    createCellAnchors(cellId: number, onAnchor?: (a: THREE.Object3D, setup: never) => void): THREE.Group {
      const group = new THREE.Group();
      const anchor = new THREE.Object3D();
      group.add(anchor);
      onAnchor?.(anchor, {} as never);
      groups.set(cellId, group);
      return group;
    },
  } as unknown as EnvCellRenderer;

  const stubCellDb = {
    getFileData: () => null,
    hasFile: () => false,
  } as unknown as DatDatabase;

  const dr = new DungeonRenderer(stubCellDb, stubEnvCellRenderer);
  dr.anchorRecords = {
    link: (a: THREE.Object3D) => { linked.add(a); return undefined as never; },
    unlink: (a: object) => { unlinked.push(a as THREE.Object3D); return true; },
  };
  dr.staticScripts = { attach: () => {}, detach: (root: THREE.Object3D) => { detached.push(root); } };
  // findInteriorCells normally walks LandblockInfo from cell.dat - pin the
  // cell list directly so initStream/updateStream run their real logic.
  dr.findInteriorCells = () => cells.map(c => c.cellId);

  return { dr, linked, unlinked, detached, groups };
}

describe('DungeonRenderer streamed-cell lifecycle', () => {
  it('a cell\'s anchors are linked as it streams in; unloading a distant cell detaches its scripts and unlinks its anchors', () => {
    const { dr, linked, unlinked, detached, groups } = makeStreamedDungeon([
      { cellId: 0x01010100, x: 0, y: 0 },
      { cellId: 0x01010101, x: 500, y: 0 },
    ]);
    const group = dr.initStream(0x0101FFFF);
    expect(group).not.toBeNull();

    // Player at origin: only cell 1 is in LOAD_RADIUS (80)
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(1);
    expect(linked.size).toBe(1);
    expect(group!.children).toContain(groups.get(0x01010100));

    // Player moves to the far cell: cell 1 is beyond UNLOAD_RADIUS (120) and unloads, cell 2 loads
    dr.updateStream(500, 0);
    expect(dr.streamCellCount).toBe(1);
    expect(detached).toEqual([groups.get(0x01010100)]);
    expect(unlinked).toEqual(groups.get(0x01010100)!.children);
    expect(group!.children).not.toContain(groups.get(0x01010100));
    expect(linked.size).toBe(2);
  });

  it('initStream over a previous dungeon releases its leftover loaded cells', () => {
    const { dr, unlinked, detached, groups } = makeStreamedDungeon([{ cellId: 0x01010100, x: 0, y: 0 }]);
    dr.initStream(0x0101FFFF);
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(1);

    // switching dungeons re-inits the stream: the old cells' scripts stop and their records go back
    dr.initStream(0x0101FFFF);
    expect(dr.streamCellCount).toBe(0);
    expect(detached).toEqual([groups.get(0x01010100)]);
    expect(unlinked).toHaveLength(1);
  });

  it('clear() releases loaded streamed cells', () => {
    const { dr, unlinked, detached } = makeStreamedDungeon([{ cellId: 0x01010100, x: 0, y: 0 }]);
    dr.initStream(0x0101FFFF);
    dr.updateStream(0, 0);
    dr.clear();
    expect(dr.streamCellCount).toBe(0);
    expect(detached).toHaveLength(1);
    expect(unlinked).toHaveLength(1);
  });

  it('nearby cells stay loaded and released-free across updates', () => {
    const { dr, unlinked, detached } = makeStreamedDungeon([
      { cellId: 0x01010100, x: 0, y: 0 },
      { cellId: 0x01010101, x: 30, y: 0 },
    ]);
    dr.initStream(0x0101FFFF);
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(2);
    dr.updateStream(10, 5);
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(2);
    expect(detached).toHaveLength(0);
    expect(unlinked).toHaveLength(0);
  });

  // PERF.dungeon-stream-lookup — the unload pass finds each loaded cell's
  // origin by id (a Map) instead of a linear find per cell per frame. Same
  // loads and unloads, step for step, as the radius rule computed here.
  it('streams the same cells as the radius rule over a long walk, and re-indexes on a new dungeon', () => {
    const cells: CellSpec[] = [];
    for (let i = 0; i < 24; i++) for (let j = 0; j < 24; j++) cells.push({ cellId: (0x01010100 + i * 24 + j) >>> 0, x: i * 20, y: j * 20 });
    const { dr } = makeStreamedDungeon(cells);
    dr.initStream(0x0101FFFF);
    const loaded = new Set<number>();
    const LOAD = DungeonRenderer.LOAD_RADIUS, UNLOAD = DungeonRenderer.UNLOAD_RADIUS;
    for (let step = 0; step <= 60; step++) {
      const px = step * 8, py = 230 + 120 * Math.sin(step / 6);
      for (const c of cells) {
        const d2 = (c.x - px) ** 2 + (c.y - py) ** 2;
        if (d2 <= LOAD * LOAD) loaded.add(c.cellId);
        else if (d2 > UNLOAD * UNLOAD) loaded.delete(c.cellId);
      }
      dr.updateStream(px, py);
      expect(dr.streamCellCount).toBe(loaded.size);
    }
    expect(loaded.size).toBeGreaterThan(20);
    // A new stream over a different layout of the same ids: the old origins must not answer.
    const moved = cells.map((c) => ({ ...c, x: c.x + 5000 }));
    cells.splice(0, cells.length, ...moved);
    dr.initStream(0x0101FFFF);
    dr.updateStream(5000, 0);
    const near = moved.filter((c) => (c.x - 5000) ** 2 + c.y ** 2 <= LOAD * LOAD).length;
    expect(dr.streamCellCount).toBe(near);
    // Walking away unloads them by their new origins.
    dr.updateStream(9000, 0);
    expect(dr.streamCellCount).toBe(0);
  });
});

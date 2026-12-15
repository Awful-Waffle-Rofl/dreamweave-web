/**
 * DungeonRenderer streamed-cell lifecycle (C3-cl: the cell holds no geometry or material any more, acgl2 draws it). Pins what a streamed cell
 * still owns: the group of its statics' script anchors. Each anchor is a StaticAnchorRecords record made as the cell streams in (C13c: no three group),
 * and when the cell unloads (a distant cell, a new dungeon, clear()) its scripts are detached and its records handed back.
 *
 * Drives the real DungeonRenderer with a stub EnvCellRenderer.
 */
import { describe, it, expect } from 'vitest';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import { DungeonRenderer } from '@ac/renderer/world/DungeonRenderer.js';
import type { EnvCellRenderer } from '@ac/renderer/world/EnvCellRenderer.js';
import type { AnchorGroup, StaticAnchor, StaticAnchorSpec } from '@ac/renderer/world/StaticAnchorRecords.js';

interface CellSpec {
  cellId: number;
  x: number;
  y: number;
}

/** Build a DungeonRenderer over stub cells; each cell has one script anchor, and every make / release / detach is recorded. */
function makeStreamedDungeon(cells: CellSpec[]) {
  const made = new Set<StaticAnchor>();
  const released: StaticAnchor[] = [];
  const detached: AnchorGroup[] = [];
  const groups = new Map<number, AnchorGroup>();

  const stubEnvCellRenderer = {
    loadEnvCell(cellId: number) {
      const spec = cells.find(c => c.cellId === cellId);
      if (!spec) return null;
      return {
        position: { origin: { x: spec.x, y: spec.y, z: 0 } },
        cellPortals: [],
      };
    },
    createCellAnchors(cellId: number, make: ((spec: StaticAnchorSpec) => StaticAnchor) | null): AnchorGroup {
      const group: AnchorGroup = { visible: true, cellId, anchors: [] };
      const anchor = make!({ name: 'a', setupId: 1, scriptId: 2, setup: null, pose: [0, 0, 0, 0, 0, 0, 1, 1] });
      anchor.group = group;
      group.anchors.push(anchor);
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
    make: (spec: StaticAnchorSpec) => { const a = { name: spec.name, rec: {}, live: true, visible: true, group: null } as unknown as StaticAnchor; made.add(a); return a; },
    release: (a: StaticAnchor) => { released.push(a); return true; },
  };
  dr.staticScripts = { attach: () => {}, detach: (root: AnchorGroup) => { detached.push(root); } };
  // findInteriorCells normally walks LandblockInfo from cell.dat - pin the
  // cell list directly so initStream/updateStream run their real logic.
  dr.findInteriorCells = () => cells.map(c => c.cellId);

  return { dr, made, released, detached, groups };
}

describe('DungeonRenderer streamed-cell lifecycle', () => {
  it('a cell\'s anchors are made as it streams in; unloading a distant cell detaches its scripts and releases its anchors', () => {
    const { dr, made, released, detached, groups } = makeStreamedDungeon([
      { cellId: 0x01010100, x: 0, y: 0 },
      { cellId: 0x01010101, x: 500, y: 0 },
    ]);
    expect(dr.initStream(0x0101FFFF)).toBe(true);

    // Player at origin: only cell 1 is in LOAD_RADIUS (80)
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(1);
    expect(made.size).toBe(1);
    expect(groups.has(0x01010100)).toBe(true);

    // Player moves to the far cell: cell 1 is beyond UNLOAD_RADIUS (120) and unloads, cell 2 loads
    dr.updateStream(500, 0);
    expect(dr.streamCellCount).toBe(1);
    expect(detached).toEqual([groups.get(0x01010100)]);
    expect(released).toEqual(groups.get(0x01010100)!.anchors);
    expect(made.size).toBe(2);
  });

  it('initStream over a previous dungeon releases its leftover loaded cells', () => {
    const { dr, released, detached, groups } = makeStreamedDungeon([{ cellId: 0x01010100, x: 0, y: 0 }]);
    dr.initStream(0x0101FFFF);
    dr.updateStream(0, 0);
    expect(dr.streamCellCount).toBe(1);

    // switching dungeons re-inits the stream: the old cells' scripts stop and their records go back
    dr.initStream(0x0101FFFF);
    expect(dr.streamCellCount).toBe(0);
    expect(detached).toEqual([groups.get(0x01010100)]);
    expect(released).toHaveLength(1);
  });

  it('clear() releases loaded streamed cells', () => {
    const { dr, released, detached } = makeStreamedDungeon([{ cellId: 0x01010100, x: 0, y: 0 }]);
    dr.initStream(0x0101FFFF);
    dr.updateStream(0, 0);
    dr.clear();
    expect(dr.streamCellCount).toBe(0);
    expect(detached).toHaveLength(1);
    expect(released).toHaveLength(1);
  });

  it('nearby cells stay loaded and released-free across updates', () => {
    const { dr, released, detached } = makeStreamedDungeon([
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
    expect(released).toHaveLength(0);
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

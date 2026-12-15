/**
 * The dungeon stream always holds the cell the player stands in (DungeonRenderer.includeCell), whatever the landblock's stated cell count says.
 *
 * Real case (milestone rehearsal, Drift interior 0x0007021e / 0x0007026e): the dat's LandblockInfo of landblock 0x0007 says 205 cells, so `findInteriorCells` stopped at
 * 0x01cc while the rooms the server stands players in run to 0x02c5. The cell was never streamed, acgl2 never held it, and the object feed left every object filed in it
 * out (FeedWhy.CellNotHeld): the player was absent, and the frame was one flat colour. The reference (three) drew the player there because its model did not depend on a cell.
 *
 * No `three` import: the real DungeonRenderer and EnvCellRenderer over a stubbed cell reader, read back through the stream's record.
 *
 * Mutation proof (a `cp -a` copy, killed by the first three tests): the `includeCell` call at the top of `updateStream` removed.
 */
import { describe, expect, it } from 'vitest';
import { COLLISION_CELL, collisionGroupKey } from '@ac/world-geom/records/collisionParts.js';
import { DungeonRenderer } from '../packages/renderer/src/world/DungeonRenderer.js';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';

const BLOCK = 0x00070000;
const CELL = (i: number): number => (BLOCK | i) >>> 0;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };

/** The dat holds 0x100, 0x101 (inside the stated count of 2) and 0x180 (past it), all at the same spot; another landblock holds 0x0008_0100. */
const IN_DAT = new Set<number>([CELL(0x100), CELL(0x101), CELL(0x180), 0x00080100]);
const NOT_YET = new Set<number>(); // cells whose EnvCell is not resident yet (a streamed miss)

function dungeon(): { d: DungeonRenderer; recordIds: () => number[] } {
  const env = new EnvCellRenderer({} as never, {} as never, {} as never, undefined);
  env.loadEnvCell = ((id: number) => (IN_DAT.has(id >>> 0) && !NOT_YET.has(id >>> 0)
    ? { position: { origin: { x: 10, y: 10, z: 0 }, orientation: Q_ID }, visibleCells: [], staticObjects: [] } : null)) as never;
  env.getCellStruct = (() => ({})) as never;
  env.createCellCollisionParts = (() => ({ geometry: { part: true } })) as never; // every cell has render geometry for the camera ray
  const cellDb = { getFileData: () => null, hasFile: (id: number) => IN_DAT.has(id >>> 0) };
  const d = new DungeonRenderer(cellDb as never, env);
  // The landblock says 2 cells: ids 0x100 and 0x101 only.
  d.loadLandblockInfo = (() => ({ numCells: 2, buildings: [] })) as never;
  expect(d.initStream(BLOCK | 0xffff)).not.toBeNull();
  return { d, recordIds: () => [...d.record.cells.keys()].sort((a, b) => a - b) };
}

describe('DungeonRenderer.updateStream: the player\'s own cell is always streamed', () => {
  it('without the player\'s cell the stream stops at the stated count (the cell past it is not in the record)', () => {
    const { d, recordIds } = dungeon();
    d.updateStream(10, 10);
    expect(recordIds()).toEqual([CELL(0x100), CELL(0x101)]);
    expect(d.isCellDrawn(CELL(0x180))).toBeUndefined();
  });

  it('with the player\'s cell given, a cell past the stated count joins the stream and the record, in the same call', () => {
    const { d, recordIds } = dungeon();
    d.updateStream(10, 10, CELL(0x180));
    expect(recordIds()).toEqual([CELL(0x100), CELL(0x101), CELL(0x180)]);
    expect(d.isCellDrawn(CELL(0x180))).toBe(true);
    expect(d.streamCellCount).toBe(3);
    d.applyPortalVisibility(CELL(0x180)); // the player's own cell is always drawn
    expect(d.isCellDrawn(CELL(0x180))).toBe(true);
  });

  it('asking every frame adds the cell once (no duplicate origin rows, no second mesh)', () => {
    const { d } = dungeon();
    for (let i = 0; i < 5; i++) d.updateStream(10, 10, CELL(0x180));
    expect((d as unknown as { cellInfos: unknown[] }).cellInfos).toHaveLength(3);
    expect(d.streamCellCount).toBe(3);
  });

  it('a cell of another landblock, the unknown cell (0), a land cell, and a cell the dat does not hold are left alone', () => {
    const { d, recordIds } = dungeon();
    d.updateStream(10, 10, 0x00080100); // another landblock
    d.updateStream(10, 10, 0);
    d.updateStream(10, 10, CELL(0x0005)); // a land cell, not an interior cell
    d.updateStream(10, 10, CELL(0x1ff)); // not in the dat
    expect(recordIds()).toEqual([CELL(0x100), CELL(0x101)]);
  });

  it('a cell whose EnvCell is not resident yet joins once it is (the miss path every cell takes), and the cell leaves the stream when the player is far from it', () => {
    const { d, recordIds } = dungeon();
    NOT_YET.add(CELL(0x180));
    d.updateStream(10, 10, CELL(0x180));
    expect(recordIds()).toEqual([CELL(0x100), CELL(0x101)]);
    NOT_YET.delete(CELL(0x180));
    d.updateStream(10, 10, CELL(0x180));
    expect(recordIds()).toEqual([CELL(0x100), CELL(0x101), CELL(0x180)]);
    d.updateStream(1000, 1000);
    expect(d.streamCellCount).toBe(0);
  });

  it('pins the player\'s own cell: it loads whatever its distance, stays while the player is in it, and unloads by the usual distance rule once the player is in another', () => {
    const { d, recordIds } = dungeon();
    // 0x180 is 200 units from the player (past both the 80 load and the 120 unload radius): the usual rule would never load it.
    d.updateStream(210, 10);
    expect(recordIds()).toEqual([]);
    d.updateStream(210, 10, CELL(0x180));
    expect(recordIds()).toEqual([CELL(0x180)]); // pinned: loaded at 200 units
    d.updateStream(210, 10, CELL(0x180));
    d.updateStream(210, 10, CELL(0x180));
    expect(recordIds()).toEqual([CELL(0x180)]); // and kept, frame after frame, past the 120 unload radius
    // The player leaves for another cell: the pin goes, the old cell unloads by distance.
    d.updateStream(210, 10, CELL(0x101));
    expect(recordIds()).toEqual([CELL(0x101)]);
    d.updateStream(210, 10, 0);
    expect(recordIds()).toEqual([]);
  });

  it('a cell inside the stated count is pinned too (the pin is on the id, not on how the cell joined the stream)', () => {
    const { d, recordIds } = dungeon();
    d.updateStream(300, 10, CELL(0x100)); // origin (10,10): 290 away
    expect(recordIds()).toEqual([CELL(0x100)]);
    d.updateStream(300, 10);
    expect(recordIds()).toEqual([]);
  });

  it('the included room stops the camera: its render parts are filed with the camera-ray collision record like every streamed cell\'s, and dropped when it streams out', () => {
    const { d } = dungeon();
    const groups = new Map<number, unknown[]>();
    const rec = {
      clear: () => groups.clear(),
      setGroup: (_block: number, key: number, parts: unknown[]) => { groups.set(key, parts); },
      deleteGroup: (_block: number, key: number) => { groups.delete(key); },
    };
    d.attachCollisionParts(rec as never);
    d.updateStream(10, 10);
    const stated = groups.size;
    expect(stated).toBe(2); // 0x100 and 0x101
    d.updateStream(10, 10, CELL(0x180));
    expect(groups.size).toBe(3);
    expect(groups.has(collisionGroupKey(COLLISION_CELL, 7, 0x180))).toBe(true);
    for (const parts of groups.values()) expect(parts).toHaveLength(1);
    d.updateStream(1000, 1000, 0); // the player is far and elsewhere: the room is dropped from the record
    expect(groups.size).toBe(0);
  });
});

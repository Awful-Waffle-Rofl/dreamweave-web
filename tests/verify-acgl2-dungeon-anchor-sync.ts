/**
 * C3-an fold-in: a dungeon cell's script-anchor group follows the cell's PVS slot.
 *
 * Since C3-cl a streamed dungeon cell holds no mesh (C13c: and no three group either): what it keeps is the group of the script anchors of its statics (EnvCellRenderer.createCellAnchors), whose
 * `visible` the static script driver reads (`effectivelyVisible`) to show or hide the emitters riding them (torch flames, brazier fire). The surface rule's slots are synced
 * onto those groups by `LandblockObjectStreamer.syncCellAnchorVisibility`; the dungeon's slots are written by `DungeonRenderer.applyPortalVisibility`, which left the groups at
 * the `visible = true` they were born with, so the torches of every cell the player's PVS leaves out stayed drawn. Now `applyPortalVisibility` writes each group from its slot.
 *
 * No `three` import here: the groups are the real ones, made by a real `EnvCellRenderer` over a stubbed cell reader, read back by their `visible`.
 *
 * Mutation proof (a `cp -a` copy, restored by copy, killed by the first test): the two lines of `applyPortalVisibility` that write `group.visible` removed.
 */
import { describe, expect, it } from 'vitest';
import { DungeonRenderer } from '../packages/renderer/src/world/DungeonRenderer.js';
import { EnvCellRenderer } from '../packages/renderer/src/world/EnvCellRenderer.js';
import { StaticAnchorRecords } from '../packages/renderer/src/world/StaticAnchorRecords.js';

const BLOCK = 0x86020000;
const CELL = (i: number): number => (BLOCK | i) >>> 0;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };
const TORCH_SETUP = 0x020001eb;

/** A, B, C in a row 20 m apart (landblock-local x 0, 20, 40). A sees B; B sees A and C; C sees B. Each holds one scripted stab (a torch). */
const CELLS = new Map<number, { x: number; visible: number[] }>([
  [CELL(0x101), { x: 0, visible: [0x102] }],
  [CELL(0x102), { x: 20, visible: [0x101, 0x103] }],
  [CELL(0x103), { x: 40, visible: [0x102] }],
]);

function dungeon(): { d: DungeonRenderer; groups: () => Map<number, { visible: boolean; anchors: ArrayLike<unknown> }> } {
  const setupModelRenderer = { loadSetupModel: (id: number) => (id === TORCH_SETUP ? { parts: [], placementFrames: new Map(), defaultScale: [], parentIndex: [], defaultAnimation: 0, defaultScript: 0x3300000b } : null) };
  const env = new EnvCellRenderer({} as never, {} as never, {} as never, setupModelRenderer as never);
  env.loadEnvCell = ((id: number) => {
    const c = CELLS.get(id >>> 0);
    return c ? { position: { origin: { x: c.x, y: 0, z: 0 }, orientation: Q_ID }, visibleCells: c.visible, staticObjects: [{ id: TORCH_SETUP, frame: { origin: { x: c.x + 1, y: 1, z: 1 }, orientation: Q_ID } }] } : null;
  }) as never;
  env.getCellStruct = (() => ({})) as never;
  const cellDb = { getFileData: () => null, hasFile: (id: number) => CELLS.has(id >>> 0) };
  const d = new DungeonRenderer(cellDb as never, env);
  d.anchorRecords = new StaticAnchorRecords();
  expect(d.initStream(BLOCK | 0xffff)).toBe(true);
  d.updateStream(20, 0); // every cell is within the load radius of x = 20
  expect(d.streamCellCount).toBe(3);
  return { d, groups: () => (d as unknown as { loadedCellMeshes: Map<number, { visible: boolean; anchors: ArrayLike<unknown> }> }).loadedCellMeshes };
}

describe('DungeonRenderer.applyPortalVisibility: the cells\' script-anchor groups follow their PVS slots', () => {
  it('a cell the player\'s PVS leaves out has its anchor group hidden (so its torch emitters hide), a cell in it keeps it shown', () => {
    const { d, groups } = dungeon();
    for (const g of groups().values()) { expect(g.visible, 'born visible').toBe(true); expect(g.anchors).toHaveLength(1); }
    d.applyPortalVisibility(CELL(0x101)); // A sees B, not C
    const g = groups();
    expect(g.get(CELL(0x101))!.visible).toBe(true);
    expect(g.get(CELL(0x102))!.visible).toBe(true);
    expect(g.get(CELL(0x103))!.visible, 'C is outside A\'s PVS').toBe(false);
    // each group agrees with its slot, cell by cell
    for (const [id, group] of g) expect(group.visible).toBe(d.isCellDrawn(id));
  });

  it('the groups follow the slots as the player moves, and an unknown cell (0) shows every group again', () => {
    const { d, groups } = dungeon();
    d.applyPortalVisibility(CELL(0x103)); // C sees B, not A
    expect([...groups()].map(([id, g]) => `${(id & 0xffff).toString(16)}:${g.visible}`).sort()).toEqual(['101:false', '102:true', '103:true']);
    d.applyPortalVisibility(CELL(0x102)); // B sees A and C
    expect([...groups().values()].every((g) => g.visible)).toBe(true);
    d.applyPortalVisibility(CELL(0x101));
    expect(groups().get(CELL(0x103))!.visible).toBe(false);
    d.applyPortalVisibility(0); // mid-portal: the conservative fallback shows every cell
    expect([...groups().values()].every((g) => g.visible)).toBe(true);
    for (const [id, g] of groups()) expect(g.visible).toBe(d.isCellDrawn(id));
  });

  it('a cell streamed in after a PVS was applied is born consistent with its slot (visible: the slot is born visible)', () => {
    const { d, groups } = dungeon();
    d.applyPortalVisibility(CELL(0x101));
    expect(groups().get(CELL(0x103))!.visible).toBe(false);
    d.updateStream(1000, 0); // every cell is now beyond the unload radius
    expect(d.streamCellCount).toBe(0);
    d.updateStream(20, 0);
    expect(d.streamCellCount).toBe(3);
    for (const [id, g] of groups()) expect(g.visible, `0x${id.toString(16)} is born with its slot`).toBe(d.isCellDrawn(id));
  });
});

/**
 * The hidden-doorway rule at the building-GATE level (world-geom buildingGates.ts `applySurfaceCellVisibility`): a gate the rule hides drops the cells reached only through it,
 * another open gate reaching the same cell keeps it, and the rule is asked only for a gate that is already open by side and frustum and carries a key. It acts like the
 * far-interior rule (whole cells), never like the per-part doorway cull.
 */
import { describe, expect, it } from 'vitest';
import { buildingGateKey, gateQueryStats } from '@ac/world-geom';
import {
  applySurfaceCellVisibility, buildBuildingGates, makeGatePortalPoly, type BuildingGate, type SurfaceCellBlock, type SurfaceView,
} from '../packages/renderer/src/world/buildingCells.js';

const OPEN_FRUSTUM = Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 1, d: 1e9 }));
const view = (gateHidden?: (k: number) => boolean, extra: Partial<SurfaceView> = {}): SurfaceView => ({ viewpoints: [{ x: 10, y: 0, z: 0 }], frustum: OPEN_FRUSTUM, gateHidden, ...extra });

const A = 0x0100, B = 0x0101, C = 0x0102;
const keyA = buildingGateKey(0x0102, 0, 0), keyB = buildingGateKey(0x0102, 0, 1);

function block(gates: BuildingGate[]): { blocks: Map<number, SurfaceCellBlock>; visible: () => Record<number, boolean> } {
  const meshes = new Map<number, { visible: boolean }>([[A, { visible: false }], [B, { visible: false }], [C, { visible: false }]]);
  const blocks = new Map<number, SurfaceCellBlock>([[0x0102, { meshes, stabSet: new Set([A, B, C]), gates }]]);
  return { blocks, visible: () => ({ [A]: meshes.get(A)!.visible, [B]: meshes.get(B)!.visible, [C]: meshes.get(C)!.visible }) };
}

/** Two doorways of one building: gate 0 opens A and B, gate 1 opens B and C. No polygons: both always open by side and frustum. */
const gates = (): BuildingGate[] => [
  { cells: [A, B], polys: [], punch: { visible: false }, queryKey: keyA },
  { cells: [B, C], polys: [], punch: { visible: false }, queryKey: keyB },
];

describe('hidden-doorway rule at the gate: whole cells, shared cells', () => {
  it('no hook: every gate opens as before (the control: the rule is off)', () => {
    const b = block(gates());
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view());
    expect(b.visible()).toEqual({ [A]: true, [B]: true, [C]: true });
  });

  it('a hidden gate drops the cells reached only through it; a cell another open gate reaches stays', () => {
    const b = block(gates());
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => k === keyA));
    expect(b.visible()).toEqual({ [A]: false, [B]: true, [C]: true }); // B is reached through gate 1 as well
    expect(gateQueryStats).toEqual({ closedGates: 1, closedCells: 2 });
  });

  it('both gates hidden: every cell closes and each gate\'s punch record goes hidden with it', () => {
    const g = gates();
    const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view(() => true));
    expect(b.visible()).toEqual({ [A]: false, [B]: false, [C]: false });
    expect(g.map((x) => x.punch!.visible)).toEqual([false, false]);
    expect(gateQueryStats.closedGates).toBe(2);
    // the control: the same blocks with the hook answering "open" draw everything and show both punches
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view(() => false));
    expect(b.visible()).toEqual({ [A]: true, [B]: true, [C]: true });
    expect(g.map((x) => x.punch!.visible)).toEqual([true, true]);
    expect(gateQueryStats.closedGates).toBe(0);
  });

  it('a gate without a key is never judged, and the hook is never asked for it', () => {
    const g = gates(); delete g[0].queryKey;
    const asked: number[] = [];
    const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => { asked.push(k); return true; }));
    expect(asked).toEqual([keyB]);
    expect(b.visible()).toEqual({ [A]: true, [B]: true, [C]: false }); // gate 0 (keyless) keeps A and B; gate 1 hidden loses C
  });

  it('is asked only for a gate that is open by side and frustum: a doorway facing away is closed by the old rule and never reaches the hook', () => {
    // a doorway in the plane x = 5 whose enterable side is +x (requirePositive): the viewpoint at x = -10 is on the wrong side
    const poly = makeGatePortalPoly([{ x: 5, y: 0, z: 0 }, { x: 5, y: 1, z: 0 }, { x: 5, y: 1, z: 1 }, { x: 5, y: 0, z: 1 }], 0x2)!;
    const g: BuildingGate[] = [{ cells: [A], polys: [poly], punch: { visible: true }, queryKey: keyA }];
    const asked: number[] = [];
    const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), { viewpoints: [{ x: -10, y: 0.5, z: 0.5 }], frustum: OPEN_FRUSTUM, gateHidden: (k) => { asked.push(k); return true; } });
    expect(asked).toEqual([]);
    expect(b.visible()[A]).toBe(false);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), { viewpoints: [{ x: 10, y: 0.5, z: 0.5 }], frustum: OPEN_FRUSTUM, gateHidden: (k) => { asked.push(k); return false; } });
    expect(asked).toEqual([keyA]); // the control: from the enterable side it is asked, and answers open
    expect(b.visible()[A]).toBe(true);
  });

  it('a gate the far-interior rule closed is not asked either, and counts under that rule only', () => {
    const lod = { cx: 0, cy: 0, cz: 0, invScale: 1, levelHasPortals: [false], chain: {} as never };
    const g = gates(); g[0].interiorLod = lod as never;
    const asked: number[] = [];
    const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => { asked.push(k); return false; }, { interiorLevel: () => 0 }));
    expect(asked).toEqual([keyB]);
    expect(gateQueryStats.closedGates).toBe(0);
  });

  it('a player standing in the block still sees the cells of their own PVS whatever the rule hides', () => {
    const b = block(gates());
    applySurfaceCellVisibility(b.blocks, 0x0102, new Set([A]), view(() => true));
    expect(b.visible()).toEqual({ [A]: true, [B]: false, [C]: false });
  });
});

describe('buildBuildingGates carries the portal index the key needs', () => {
  it('a portal that opens no cell drops out of the list, but the gates keep their portal index (not their array index)', () => {
    const portals = [
      { flags: 0, otherCellId: 0xffff, stabList: [] }, // opens no interior cell: no gate
      { flags: 0, otherCellId: A, stabList: [B] },
      { flags: 0, otherCellId: C, stabList: [] },
    ];
    const out = buildBuildingGates(portals, new Map(), 3);
    expect(out.map((g) => g.portalIndex)).toEqual([1, 2]);
    expect(out.map((g) => g.cells)).toEqual([[A, B], [C]]);
  });
});

describe('composes with the closed-door rule (W3): either one closing a gate holds, neither reopens what the other closed', () => {
  /** Gate 0 (A, entry A) is hidden or closed-door blocked as each case says; gate 1 (B, C; entry B) is always open and un-blocked. */
  const twoGates = (): BuildingGate[] => [
    { cells: [A, B], entryCells: [A], polys: [], punch: { visible: false }, queryKey: keyA },
    { cells: [C], entryCells: [C], polys: [], punch: { visible: false }, queryKey: keyB },
  ];
  it('closed-door alone narrows gate 0 to its entry cell; hidden alone drops all of its cells', () => {
    const g = twoGates(); const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view(undefined, { closedDoorGates: new Set([g[0]]) }));
    expect(b.visible()).toEqual({ [A]: true, [B]: false, [C]: true });
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => k === keyA));
    expect(b.visible()).toEqual({ [A]: false, [B]: false, [C]: true });
  });
  it('a gate that is both hidden and closed-door blocked stays closed: the narrowing does not put its entry cell back', () => {
    const g = twoGates(); const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => k === keyA, { closedDoorGates: new Set([g[0]]) }));
    expect(b.visible()).toEqual({ [A]: false, [B]: false, [C]: true });
    expect(g[0].punch!.visible).toBe(false);
  });
  it('a hidden gate does not close another gate\'s closed-door entry, and a blocked gate stays open for the hidden test of its neighbour', () => {
    const g = twoGates(); const b = block(g);
    applySurfaceCellVisibility(b.blocks, -1, new Set(), view((k) => k === keyB, { closedDoorGates: new Set([g[0]]) }));
    expect(b.visible()).toEqual({ [A]: true, [B]: false, [C]: false });
  });
});

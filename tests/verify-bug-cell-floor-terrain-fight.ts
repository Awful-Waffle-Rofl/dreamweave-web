/**
 * BUG.cell-floor-terrain-fight - with the 0.05 m cell lift gone (BUG.feet-sunk-in-cell-floor), a building
 * floor coplanar with the terrain under it depth-fights it wherever both are drawn in one depth pass.
 *
 * Retail never lets that happen: an outdoor viewer sees a building's cells only through PView::DrawPortal
 * @ 005a5ab0 -> ConstructView -> DrawCells @ 005a4840, held to the doorway's clipped view, and the portal
 * pass has already erased the terrain's depth there (world/PortalPunch.ts); a viewer inside draws the
 * landscape, clears depth and then its cells. This client drew the outdoor-seen cells unclipped,
 * depth-tested against the terrain everywhere on screen.
 *
 * Now a cell seen through an open gate whose punch covers every doorway polygon is held to the punched
 * pixels; a cell seen through a door with no complete punch, or only through the viewer's own PVS, draws
 * unclipped as before.
 *
 * What stays here is the game logic: which doors count as complete (buildBuildingGates, resolveBuildingGatePolys).
 * C3-z deleted the three stencil passes this file also pinned (the indoor view's clear value, the cell pass
 * starting with the punch bit set): acgl2 draws the punch and the cells itself.
 */
import { describe, it, expect } from 'vitest';
import { buildBuildingGates } from '../packages/renderer/src/world/buildingCells.js';
import { buildingDoorGates, resolveBuildingGatePolys } from '../packages/renderer/src/world/LandblockObjectStreamer.js';

/** A doorway square in the plane x = 0 (AC coords), 2 m wide, 2 m tall. */
const DOOR = [{ x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 2 }, { x: 0, y: -1, z: 2 }];
/** A portal record: flags 0, leading to cell 0x100 with 0x101 in its stab list. */
const PORTAL = { flags: 0, otherCellId: 0x100, stabList: [0x101] };
const NUM_CELLS = 4;

describe('BUG.cell-floor-terrain-fight - which doors may clip their cells', () => {
  const punch = () => ({ visible: false });
  const polys = new Map([[0, [DOOR]]]);

  it('a door whose punch draws every doorway polygon is complete', () => {
    const [gate] = buildBuildingGates([PORTAL], polys, NUM_CELLS, punch, () => 1);
    expect(gate.punchComplete).toBe(true);
  });

  it('a polygon skipped by the edge guard, an unresolved door, or no punch leaves the door incomplete', () => {
    expect(buildBuildingGates([PORTAL], polys, NUM_CELLS, punch, () => 0)[0].punchComplete).toBe(false);
    expect(buildBuildingGates([PORTAL], new Map(), NUM_CELLS, punch, () => 0)[0].punchComplete).toBe(false);
    expect(buildBuildingGates([PORTAL], polys, NUM_CELLS, () => null, () => 1)[0].punchComplete).toBe(false);
    expect(buildBuildingGates([PORTAL], polys, NUM_CELLS, punch)[0].punchComplete).toBe(false);
  });
});

describe('BUG.cell-floor-terrain-fight - a door whose polygon walk lost a polygon never clips (resolveBuildingGatePolys)', () => {
  // One building (a bare GfxObj, 0x01 high byte) with one portal drawn by two polygons in its drawing BSP.
  const SQUARE = (x: number) => [{ x, y: -1, z: 0 }, { x, y: 1, z: 0 }, { x, y: 1, z: 2 }, { x, y: -1, z: 2 }];
  function building() {
    return {
      modelId: 0x01001234,
      frame: { origin: { x: 10, y: 10, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
      portals: [{ flags: 0, otherCellId: 0x100, stabList: [0x101] }],
    } as never;
  }
  function deps(polygons: number[]) {
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    const polygonMap = new Map<number, { vertexIndices: number[] }>();
    [...SQUARE(0), ...SQUARE(0.5)].forEach((v, i) => vertices.set(i, { origin: v }));
    if (polygons.includes(1)) polygonMap.set(1, { vertexIndices: [0, 1, 2, 3] });
    if (polygons.includes(2)) polygonMap.set(2, { vertexIndices: [4, 5, 6, 7] });
    const gfx = {
      drawingBSP: { rootNode: { inPortals: [{ portalIndex: 0, polygonId: 1 }, { portalIndex: 0, polygonId: 2 }] } },
      vertexArray: { vertices },
      polygonMap,
    };
    return { setupModels: { loadSetupModel: () => null }, models: { loadGfxObj: () => gfx }, warn: { warn: () => {} } } as never;
  }
  const gate = (polygons: number[]) => {
    const resolved = resolveBuildingGatePolys(building(), 0, 0, deps(polygons));
    return { resolved, gate: buildingDoorGates(building(), resolved, NUM_CELLS, () => ({ visible: false }))[0] };
  };

  it('both polygons resolved and punched: complete', () => {
    const { gate: g } = gate([1, 2]);
    expect(g.polys).toHaveLength(2);
    expect(g.punchComplete).toBe(true);
  });

  /**
   * A two-part Setup building: part 0x01000001 holds the door's first polygon and loads; part 0x01000002
   * holds its second, and `second` decides how that part fails. Without the matching branch the door
   * would resolve one polygon, punch it, and look complete.
   */
  function setupWalk(second: 'ok' | 'null' | 'throw' | 'noVertices' | 'twoVertices') {
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    [...SQUARE(0), ...SQUARE(0.5)].forEach((v, i) => vertices.set(i, { origin: v }));
    const partOne = {
      drawingBSP: { rootNode: { inPortals: [{ portalIndex: 0, polygonId: 1 }] } },
      vertexArray: { vertices },
      polygonMap: new Map([[1, { vertexIndices: [0, 1, 2, 3] }]]),
    };
    const partTwo = {
      drawingBSP: { rootNode: { inPortals: [{ portalIndex: 0, polygonId: 2 }] } },
      vertexArray: second === 'noVertices' ? undefined : { vertices },
      polygonMap: new Map([[2, { vertexIndices: second === 'twoVertices' ? [4, 5] : [4, 5, 6, 7] }]]),
    };
    const setup = { parts: [0x01000001, 0x01000002], placementFrames: new Map() };
    const deps = {
      setupModels: { loadSetupModel: () => setup },
      models: {
        loadGfxObj: (id: number) => {
          if (id === 0x01000001) return partOne;
          if (second === 'null') return null;
          if (second === 'throw') throw new Error('unreadable part');
          return partTwo;
        },
      },
      warn: { warn: () => {} },
    } as never;
    const b = { ...(building() as object), modelId: 0x02001234 } as never;
    const resolved = resolveBuildingGatePolys(b, 0, 0, deps);
    return { resolved, gate: buildingDoorGates(b, resolved, NUM_CELLS, () => ({ visible: false }))[0] };
  }

  it('control: both parts resolve, so the door is complete', () => {
    const { resolved, gate: g } = setupWalk('ok');
    expect(resolved.allIncomplete).toBe(false);
    expect(g.polys).toHaveLength(2);
    expect(g.punchComplete).toBe(true);
  });

  it('a part that does not load (loadGfxObj null) may hold any polygon: every door of the building is incomplete', () => {
    const { resolved, gate: g } = setupWalk('null');
    expect(resolved.gatePolys.get(0)).toHaveLength(1);
    expect(resolved.allIncomplete).toBe(true);
    expect(g.punchComplete).toBe(false);
  });

  it('a throw in the walk: every door of the building is incomplete', () => {
    const { resolved, gate: g } = setupWalk('throw');
    expect(resolved.gatePolys.get(0)).toHaveLength(1);
    expect(resolved.allIncomplete).toBe(true);
    expect(g.punchComplete).toBe(false);
  });

  it('a part with a drawing BSP but no vertices loses the polygons it lists: their doors are incomplete', () => {
    const { resolved, gate: g } = setupWalk('noVertices');
    expect(resolved.gatePolys.get(0)).toHaveLength(1);
    expect(resolved.incomplete.has(0)).toBe(true);
    expect(g.punchComplete).toBe(false);
  });

  it('a polygon with fewer than 3 vertices is lost: its door is incomplete', () => {
    const { resolved, gate: g } = setupWalk('twoVertices');
    expect(resolved.gatePolys.get(0)).toHaveLength(1);
    expect(resolved.incomplete.has(0)).toBe(true);
    expect(g.punchComplete).toBe(false);
  });

  it('one polygon missing from the part: the punch covers half the doorway, so the door is incomplete', () => {
    const { resolved, gate: g } = gate([1]);
    expect(resolved.gatePolys.get(0)).toHaveLength(1);
    expect(resolved.incomplete.has(0)).toBe(true);
    expect(g.punchComplete).toBe(false);
  });
});

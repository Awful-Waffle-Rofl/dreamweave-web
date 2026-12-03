/**
 * BUG.cell-floor-terrain-fight - with the 0.05 m cell lift gone (BUG.feet-sunk-in-cell-floor), a building
 * floor coplanar with the terrain under it depth-fights it wherever both are drawn in one depth pass.
 *
 * Retail never lets that happen: an outdoor viewer sees a building's cells only through PView::DrawPortal
 * @ 005a5ab0 -> ConstructView -> DrawCells @ 005a4840, held to the doorway's clipped view, and the portal
 * pass has already erased the terrain's depth there (world/PortalPunch.ts); a viewer inside draws the
 * landscape, clears depth and then its cells (scene/IndoorView.ts). This client drew the outdoor-seen
 * cells unclipped, depth-tested against the terrain everywhere on screen.
 *
 * Now a cell seen through an open gate whose punch covers every doorway polygon is held to the punched
 * pixels (an Equal stencil test on PORTAL_PUNCH_STENCIL_BIT); a cell seen through a door with no complete
 * punch, or only through the viewer's own PVS, draws unclipped as before; and the indoor view's cell pass
 * starts with the bit set on every pixel, so the viewer's own cells are never clipped.
 *
 * These pin what the GL draw receives, through a real three.js WebGLRenderer on the stub context.
 */
import { describe, it, expect } from 'vitest';
import * as THREE from 'three';
import {
  applySurfaceCellVisibility, buildBuildingGates, gateOpen, makeGatePortalPoly,
  type BuildingGate, type SurfaceCellBlock, type SurfaceCellClip, type SurfaceView,
} from '../packages/renderer/src/world/buildingCells.js';
import { PORTAL_PUNCH_STENCIL_BIT, cellStencilClipped, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { renderIndoorView, type IndoorViewContext, type PortalPolygon } from '../packages/renderer/src/scene/IndoorView.js';
import { createStubRenderer, GL_COLOR_BUFFER_BIT, GL_DEPTH_BUFFER_BIT, GL_STENCIL_BUFFER_BIT } from './_harness/stubGl.js';
import { buildingDoorGates, resolveBuildingGatePolys } from '../packages/renderer/src/world/LandblockObjectStreamer.js';

/** A doorway square in the plane x = 0 (AC coords), 2 m wide, 2 m tall. */
const DOOR = [{ x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: 1, z: 2 }, { x: 0, y: -1, z: 2 }];
/** A portal record: flags 0, leading to cell 0x100 with 0x101 in its stab list. */
const PORTAL = { flags: 0, otherCellId: 0x100, stabList: [0x101] };
const NUM_CELLS = 4;

/** A view that opens DOOR: a viewpoint on its enterable side, no frustum planes (every sphere touches). */
function openView(): SurfaceView {
  const poly = makeGatePortalPoly(DOOR, PORTAL.flags)!;
  const gate: BuildingGate = { cells: [0x100], polys: [poly] };
  for (const x of [5, -5]) {
    const view = { viewpoints: [{ x, y: 0, z: 1 }], frustum: [] } as unknown as SurfaceView;
    if (gateOpen(gate, view)) return view;
  }
  throw new Error('no side of the test doorway opens it');
}
/** The same doorway seen from the side it does not open to. */
function closedView(): SurfaceView {
  const open = openView();
  return { ...open, viewpoints: [{ x: -open.viewpoints[0].x, y: 0, z: 1 }] } as SurfaceView;
}

/** A cell group as EnvCellRenderer.createCellMesh builds it: one cellGeometry mesh with its own material. */
function cellGroup(name: string): { group: THREE.Group; material: THREE.MeshLambertMaterial } {
  const group = new THREE.Group();
  group.name = name;
  const material = new THREE.MeshLambertMaterial();
  const mesh = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), material);
  mesh.userData.cellGeometry = true;
  // A static in the cell (furniture): not cell structure, never clipped.
  const furniture = new THREE.Mesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new THREE.MeshLambertMaterial());
  furniture.name = `${name}_furniture`;
  group.add(mesh, furniture);
  return { group, material };
}

const clip: SurfaceCellClip<THREE.Object3D> = { enabled: true, set: (mesh, on) => { setCellStencilClip(mesh, on); } };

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

describe('BUG.cell-floor-terrain-fight - outdoor-seen cells are held to the punched doorway (real renderer)', () => {
  function block(gates: BuildingGate[]) {
    const a = cellGroup('envcell_a9b40100');
    const b = cellGroup('envcell_a9b40101');
    const reg = new Map<number, SurfaceCellBlock<THREE.Object3D>>([[0xa9b4, {
      meshes: new Map<number, THREE.Object3D>([[0x100, a.group], [0x101, b.group]]),
      stabSet: new Set([0x100, 0x101]),
      gates,
    }]]);
    return { reg, a, b };
  }
  const completeGate = (): BuildingGate => buildBuildingGates([PORTAL], new Map([[0, [DOOR]]]), NUM_CELLS, () => ({ visible: false }), () => 1)[0];
  const incompleteGate = (): BuildingGate => buildBuildingGates([PORTAL], new Map([[0, [DOOR]]]), NUM_CELLS, () => ({ visible: false }), () => 0)[0];

  /** Draw a terrain plane and the given cell groups once; the stencil state each draw ran with, by name. */
  function drawStencil(groups: THREE.Group[]) {
    const { renderer, stub } = createStubRenderer();
    const scene = new THREE.Scene();
    const terrain = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshLambertMaterial());
    terrain.name = 'terrain';
    scene.add(terrain, ...groups);
    for (const o of scene.children) o.position.set(0, 0, -5);
    const order: string[] = [];
    scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) o.onBeforeRender = () => { order.push(o.name || o.parent!.name); }; });
    const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 1000);
    renderer.render(scene, cam);
    const byName = new Map(order.map((n, i) => [n, stub.log.drawStencil[i]]));
    return { byName };
  }

  it('a cell seen only through a complete punched door draws with an Equal test on the punch bit; the terrain does not', () => {
    const { reg, a, b } = block([completeGate()]);
    applySurfaceCellVisibility(reg, -1, new Set(), openView(), clip);
    expect(a.group.visible && b.group.visible).toBe(true);
    expect(cellStencilClipped(a.group)).toBe(true);
    const { byName } = drawStencil([a.group, b.group]);
    for (const name of ['envcell_a9b40100', 'envcell_a9b40101']) {
      const s = byName.get(name)!;
      expect(s.test).toBe(true);
      expect(s.func).toBe(THREE.EqualStencilFunc); // three passes its own constant (GL EQUAL, 0x0202)
      expect(s.ref).toBe(PORTAL_PUNCH_STENCIL_BIT);
      expect(s.mask).toBe(PORTAL_PUNCH_STENCIL_BIT);
    }
    expect(byName.get('terrain')!.test).toBe(false);
    // The cell's furniture draws with no stencil test: only the structure is held to the doorway.
    expect(byName.get('envcell_a9b40100_furniture')!.test).toBe(false);
  });

  it('a cell of the player\'s own building (in its PVS) seen through its open complete doorway is clipped, as retail draws it for an outdoor viewer', () => {
    const { reg, a } = block([completeGate()]);
    applySurfaceCellVisibility(reg, 0xa9b4, new Set([0x100]), openView(), clip);
    expect(a.group.visible).toBe(true);
    expect(cellStencilClipped(a.group)).toBe(true);
  });

  it('the same cell also opened by a door with no complete punch draws unclipped (it must not vanish)', () => {
    const { reg, a } = block([completeGate(), incompleteGate()]);
    applySurfaceCellVisibility(reg, -1, new Set(), openView(), clip);
    expect(a.group.visible).toBe(true);
    expect(cellStencilClipped(a.group)).toBe(false);
    expect(drawStencil([a.group]).byName.get('envcell_a9b40100')!.test).toBe(false);
  });

  it('a cell shown only by the viewer\'s own PVS (its gate closed) draws unclipped', () => {
    const { reg, a } = block([completeGate()]);
    applySurfaceCellVisibility(reg, 0xa9b4, new Set([0x100]), closedView(), clip);
    expect(a.group.visible).toBe(true);
    expect(cellStencilClipped(a.group)).toBe(false);
  });

  it('clip disabled (no landscape, so no punch) and the ungated rule clip nothing; a clip is released when it no longer holds', () => {
    const { reg, a } = block([completeGate()]);
    applySurfaceCellVisibility(reg, -1, new Set(), openView(), clip);
    expect(cellStencilClipped(a.group)).toBe(true);
    applySurfaceCellVisibility(reg, -1, new Set(), openView(), { ...clip, enabled: false });
    expect(cellStencilClipped(a.group)).toBe(false);
    expect(drawStencil([a.group]).byName.get('envcell_a9b40100')!.test).toBe(false);
    applySurfaceCellVisibility(reg, -1, new Set(), openView(), clip);
    applySurfaceCellVisibility(reg, -1, new Set(), undefined, clip);
    expect(cellStencilClipped(a.group)).toBe(false);
  });
});

describe('BUG.cell-floor-terrain-fight - the indoor view\'s cell pass is never clipped (real renderer)', () => {
  const doorway = (z: number): PortalPolygon => [
    new THREE.Vector3(-1, -1, z), new THREE.Vector3(1, -1, z), new THREE.Vector3(1, 2, z), new THREE.Vector3(-1, 2, z),
  ];
  function scene() {
    const s = new THREE.Scene();
    s.background = new THREE.Color(0.5, 0.6, 0.7);
    const terrain = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), new THREE.MeshLambertMaterial());
    const { group: cell } = cellGroup('envcell_7d640105');
    cell.userData.envCellId = 0x7d640105;
    setCellStencilClip(cell, true); // as if a gate had clipped it the frame before
    s.add(terrain, cell);
    for (const o of s.children) o.position.set(0, 0, -5);
    return { s, cell };
  }
  const ctx = (outsidePortals: PortalPolygon[]): IndoorViewContext => ({
    // The near plane stands in the viewer's cell, so a doorway behind the camera draws no backdrop (backdropVisible).
    blockKey: 0x7d64, cells: new Set([0x105]), playerCellId: 0x7d640105, cellAt: () => 0x7d640105, outsidePortals,
  });
  const cam = () => { const c = new THREE.PerspectiveCamera(60, 1, 0.1, 1000); c.updateMatrixWorld(); return c; };

  it('with the backdrop: Clear(4) clears the stencil to the punch bit before the cells draw, then the clear value is 0 again', () => {
    const { renderer, stub } = createStubRenderer();
    const { s } = scene();
    renderIndoorView(renderer, s, cam(), ctx([doorway(-4)]));
    expect(stub.log.clears[0] & GL_COLOR_BUFFER_BIT).not.toBe(0);
    expect(stub.log.clears.slice(1)).toEqual([GL_DEPTH_BUFFER_BIT | GL_STENCIL_BUFFER_BIT]);
    expect(stub.log.clearStencilValues[1]).toBe(PORTAL_PUNCH_STENCIL_BIT);
    stub.reset();
    renderer.render(new THREE.Scene(), cam());
    expect(stub.log.clearStencilValues[0]).toBe(0);
  });

  it('without the backdrop: the cell pass\'s own clear sets the punch bit', () => {
    const { renderer, stub } = createStubRenderer();
    const { s } = scene();
    renderIndoorView(renderer, s, cam(), ctx([doorway(4)]));
    expect(stub.log.clears).toHaveLength(1);
    expect(stub.log.clears[0] & GL_STENCIL_BUFFER_BIT).not.toBe(0);
    expect(stub.log.clearStencilValues[0]).toBe(PORTAL_PUNCH_STENCIL_BIT);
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

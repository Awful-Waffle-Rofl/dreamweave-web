/**
 * DreamWeave perf - the outdoor doorway walk (packages/renderer/src/dreamweave/world/doorwayFlood.ts, wired into
 * dreamweave/world/doorwayRectCull.ts): each open doorway is walked through its own rooms, and a wall, a furniture mesh
 * or an object part is tested against its own room's rectangles instead of the union of every punch.
 *
 * Synthetic cases pin each rule (and prove it matters by switching it off: FloodRules); the fixture cases drive the cull
 * with a graph and check per-room against union, the neighbour rule, the dry run, the fallback and the cache; the DAT case
 * builds the census world at Holtburg (classic, 0xA9B4) and checks the reached cells against the stab list and that each
 * rule changes what is reached there.
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  DOORWAY_FLOOD_OFF, DOORWAY_OCCLUSION_OFF, DOORWAY_WOULD_CULL_KEY, DoorwayRectCull, doorwayFloodMode, markWallDrawn, runDoorwayRectCull, type DoorwayCullBlock, type DoorwayFloodInputs, type DoorwayCullGate,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import {
  DoorwayFlood, floodGateCells, outsideFacesCamera, polygonNdcRect, portalOpenFrom, rectMeetsAny, roomRectsFor, type FloodRect, type FloodRules, type FloodView,
} from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';
import { cellPortalGraph, portalClipRect, type CellPortalData, type CellPortalView, type PortalGraph } from '../packages/renderer/src/scene/IndoorView.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { furnitureClipped, syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { cullHiddenCasters } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createStubRenderer } from './_harness/stubGl.js';

/** Camera at the origin looking down -Z, 90 degree fov, aspect 1: (x, y) at depth d is NDC (x/d, y/d). */
function cam(): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000); c.updateMatrixWorld(); return c; }
function viewOf(camera: THREE.Camera): FloodView {
  const vp = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const p = camera.matrixWorld.elements;
  return { e: vp.elements.slice(), eye: { x: p[12], y: p[14], z: p[13] } };
}

/** A portal in the plane z = `z` (three), spanning x0..x1 and y0..y1, wound so its AC plane normal is +y (n.p + d = -(AC y) + ... : dist = -z at the origin). */
function quad(z: number, x0: number, x1: number, y0: number, y1: number): THREE.Vector3[] {
  return [new THREE.Vector3(x0, y0, z), new THREE.Vector3(x0, y1, z), new THREE.Vector3(x1, y1, z), new THREE.Vector3(x1, y0, z)];
}
/** A CellPortalView at three z = `z`: seen through from the origin when `viewerPositive` (the eye is at dist -z, positive for z < 0). */
function portal(other: number, z: number, x0: number, x1: number, y0: number, y1: number, requirePositive: boolean): CellPortalView {
  return { other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive, verts: quad(z, x0, x1, y0, y1) };
}
const OUT = 0xffff;
const SEED: FloodRect = { x0: -0.25, y0: -0.375, x1: 0.25, y1: 0.375 }; // a doorway 2 x 3 m at 4 m

/**
 * The synthetic building: the doorway room A (0x100) has the front door at z -4 (its interior is farther than the door,
 * so a viewer inside is on the NEGATIVE side: requirePositive false) and a window on the near wall of its far end that
 * faces away; B (0x101) is seen through A's portal at z -8; C (0x102) is behind a portal off to the right (outside the seed);
 * D (0x103) has only a back door (outside portal at z -12 with the interior on the camera's side); E (0x104) is not in the
 * gate's stab list; F (0x105) is behind a portal seen from its closed side; G (0x106) is behind an edge-on portal.
 */
function building(): { graph: Map<number, CellPortalView[]>; cells: Set<number> } {
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [
      portal(OUT, -4, -1, 1, -1.5, 1.5, false),
      portal(0x101, -8, -1, 1, -1, 1, true),
      portal(0x102, -8, 3, 5, -1, 1, true),
      portal(0x104, -8, -0.5, 0.5, -0.5, 0.5, true),
      portal(0x105, -8, -0.5, 0.5, 0.5, 1, false),
      { other: 0x106, plane: { nx: 1, ny: 0, nz: 0, d: 0 }, requirePositive: true, verts: [new THREE.Vector3(0, -1, -6), new THREE.Vector3(0, 1, -6), new THREE.Vector3(0, 1, -9), new THREE.Vector3(0, -1, -9)] },
    ]],
    [0x101, [portal(0x100, -8, -1, 1, -1, 1, false)]],
    [0x102, []],
    [0x103, [portal(OUT, -12, -1, 1, -1, 1, true)]],
    [0x104, []],
    [0x105, []],
    [0x106, []],
  ]);
  return { graph, cells: new Set([0x100, 0x101, 0x102, 0x103, 0x105, 0x106]) };
}

const reached = (m: Map<number, FloodRect>): number[] => [...m.keys()].sort((a, b) => a - b);

describe('doorwayFlood: floodGateCells (synthetic building)', () => {
  const view = viewOf(cam());
  const walk = (rules: FloodRules = {}, seed = SEED): { seeded: number; out: Map<number, FloodRect> } => {
    const { graph, cells } = building();
    const out = new Map<number, FloodRect>();
    return { seeded: floodGateCells(graph, cells, seed, view, out, rules), out };
  };

  it('seeds the doorway room and walks through the portals in view, each room inside the rectangle it is seen in', () => {
    const { seeded, out } = walk();
    expect(seeded).toBe(1);
    expect(reached(out)).toEqual([0x100, 0x101, 0x106]);
    expect(out.get(0x100)).toEqual(SEED);
    const b = out.get(0x101)!;
    expect(b.x0).toBeGreaterThanOrEqual(SEED.x0); expect(b.x1).toBeLessThanOrEqual(SEED.x1);
    expect(b.y0).toBeGreaterThanOrEqual(SEED.y0); expect(b.y1).toBeLessThanOrEqual(SEED.y1);
    expect(b.x1 - b.x0).toBeLessThan(SEED.x1 - SEED.x0);
  });

  it('never walks into a cell outside the gate\'s own list, even through a portal in view', () => {
    expect(reached(walk().out)).not.toContain(0x104);
  });

  it('the seed side check matters: a back door (the camera is on its room\'s side) seeds nothing, with the rule off it seeds the room', () => {
    expect(walk().out.has(0x103)).toBe(false);
    const off = walk({ sideCheckSeeds: false });
    expect(off.seeded).toBe(2);
    expect(off.out.has(0x103)).toBe(true);
  });

  it('the walk side check matters: a portal seen from its closed side is not crossed, with the rule off it is', () => {
    expect(walk().out.has(0x105)).toBe(false);
    expect(walk({ sideCheckWalk: false }).out.has(0x105)).toBe(true);
  });

  it('the clip matters: a portal off to the side of the seed opens nothing, with the rule off it opens its room', () => {
    expect(walk().out.has(0x102)).toBe(false);
    expect(walk({ clip: false }).out.has(0x102)).toBe(true);
  });

  it('a portal seen edge-on is kept with a zero-area rectangle (portalClipRect would drop it)', () => {
    const { out } = walk();
    const g = out.get(0x106)!;
    expect(g.x0).toBeCloseTo(0, 9); expect(g.x1).toBeCloseTo(0, 9);
    expect(g.y1).toBeGreaterThan(g.y0);
    // The premise: the existing indoor clip rejects the same polygon.
    const edgeOn = building().graph.get(0x100)!.find((p) => p.other === 0x106)!;
    expect(portalClipRect(edgeOn.verts, new THREE.Matrix4().multiplyMatrices(cam().projectionMatrix, cam().matrixWorldInverse), { x0: SEED.x0, y0: SEED.y0, x1: SEED.x1, y1: SEED.y1 }, { x0: 0, y0: 0, x1: 0, y1: 0 })).toBe(false);
  });

  it('a gate with no outside opening facing the camera seeds nothing (the caller falls back to the union)', () => {
    const { graph } = building();
    const out = new Map<number, FloodRect>();
    expect(floodGateCells(graph, new Set([0x101, 0x102, 0x103]), SEED, view, out)).toBe(0);
    expect(out.size).toBe(0);
  });

  it('a cell reached two ways takes the union of both rectangles', () => {
    const graph = new Map<number, CellPortalView[]>([
      [0x100, [portal(OUT, -4, -1, 1, -1.5, 1.5, false), portal(0x101, -8, -1, -0.5, -1, 1, true), portal(0x102, -8, 0.5, 1, -1, 1, true)]],
      [0x101, [portal(0x103, -9, -1, 1, -1, 1, true)]],
      [0x102, [portal(0x103, -9, -1, 1, -1, 1, true)]],
      [0x103, []],
    ]);
    const out = new Map<number, FloodRect>();
    floodGateCells(graph, new Set([0x100, 0x101, 0x102, 0x103]), SEED, view, out);
    const left = out.get(0x101)!, right = out.get(0x102)!, d = out.get(0x103)!;
    // D's portal (z -9, x -1..1) is 1/9 wide each way: through the left room it is seen over [-1/9, left.x1], through the right over [right.x0, 1/9].
    expect(left.x1).toBeLessThan(right.x0);
    expect(d.x0).toBeCloseTo(-1 / 9, 9);
    expect(d.x1).toBeCloseTo(1 / 9, 9);
    expect(d.x1 - d.x0).toBeGreaterThan(left.x1 - (-1 / 9));
  });

  it('an unresolved portal polygon stays open with the whole rectangle of its cell', () => {
    const graph = new Map<number, CellPortalView[]>([
      [0x100, [portal(OUT, -4, -1, 1, -1.5, 1.5, false), { other: 0x101, plane: null, requirePositive: false, verts: [] }]],
      [0x101, []],
    ]);
    const out = new Map<number, FloodRect>();
    floodGateCells(graph, new Set([0x100, 0x101]), SEED, view, out);
    expect(out.get(0x101)).toEqual(SEED);
  });

  it('polygonNdcRect: a polygon wholly behind the eye has no rectangle, one crossing the eye has a finite rectangle that holds its visible part', () => {
    const e = view.e;
    const r: FloodRect = { x0: 0, y0: 0, x1: 0, y1: 0 };
    expect(polygonNdcRect(e, quad(4, -1, 1, -1, 1), r)).toBe(false);
    expect(polygonNdcRect(e, quad(-4, -1, 1, -1, 1), r)).toBe(true);
    expect(r.x0).toBeCloseTo(-0.25, 9); expect(r.x1).toBeCloseTo(0.25, 9);
    const crossing = [new THREE.Vector3(-1, -1, -4), new THREE.Vector3(-1, 1, -4), new THREE.Vector3(1, 1, 4), new THREE.Vector3(1, -1, 4)];
    expect(polygonNdcRect(e, crossing, r)).toBe(true);
    expect(Number.isFinite(r.x0) && Number.isFinite(r.x1)).toBe(true);
    expect(r.x0).toBeLessThanOrEqual(-0.25 + 1e-9);
  });

  it('portalOpenFrom / outsideFacesCamera are mirror images on a portal, and an in-plane eye passes both', () => {
    const eye = { x: 0, y: 0, z: 0 };
    const p = portal(0x101, -8, -1, 1, -1, 1, true);
    expect(portalOpenFrom(p, eye)).toBe(true);
    expect(outsideFacesCamera(p, eye)).toBe(false);
    const q = portal(0x101, -8, -1, 1, -1, 1, false);
    expect(portalOpenFrom(q, eye)).toBe(false);
    expect(outsideFacesCamera(q, eye)).toBe(true);
    const inPlane = portal(0x101, 0, -1, 1, -1, 1, true);
    expect(portalOpenFrom(inPlane, eye)).toBe(true);
    expect(outsideFacesCamera(inPlane, eye)).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// The cull with the flood: fixtures. Block 0xa9b4; the cells' portals come through cellPortalGraph (the real graph builder) from synthetic cell data.

const LB = 0xa9b4;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const shared = new THREE.MeshLambertMaterial();

/** Cell data cellPortalGraph reads, for a cell whose portals are the building's: vertices in AC, wound as the building's (+y AC normal), the block offset cancelled by the position. */
function cellDataFor(graph: ReadonlyMap<number, readonly CellPortalView[]>): (cellId: number) => CellPortalData | null {
  return (cellId) => {
    const portals = graph.get(cellId & 0xffff);
    if (!portals) return null;
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    const polygons = new Map<number, { vertexIndices: number[] }>();
    const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
    let vi = 0;
    portals.forEach((p, i) => {
      const idx: number[] = [];
      for (const v of p.verts) { vertices.set(vi, { origin: { x: v.x, y: v.z, z: v.y } }); idx.push(vi++); } // three (x, y, z) -> AC (x, z, y)
      polygons.set(i, { vertexIndices: idx });
      cellPortals.push({ flags: (p.requirePositive ? 2 : 0) | (p.other === OUT ? 4 : 0), polygonId: i, otherCellId: p.other });
    });
    return {
      cellStruct: { vertexArray: { vertices }, polygons },
      position: { origin: { x: -OX, y: -OY, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } },
      outsidePortalPolygonIds: [], cellPortals,
    } as CellPortalData;
  };
}

/** A punch over NDC [-0.1, 0.1] x [-0.2, 0.2] at depth 10 (three coordinates), as createPortalPunch builds one. */
function door(): THREE.Group {
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute([-1, -2, -10, 1, -2, -10, 1, 2, -10, -1, -2, -10, 1, 2, -10, -1, 2, -10], 3));
  const p = new THREE.Group();
  p.add(new THREE.Mesh(g, portalPunchMarkMaterial()));
  return p;
}

const box = (s: number): THREE.BufferGeometry => new THREE.BoxGeometry(s, s, s);

interface Room { idx: number; group: THREE.Group; wall: THREE.Mesh; furniture: THREE.Mesh }

/** A room: a clipped cell group with one wall and one furniture mesh at depth 14, both over the doorway on screen (so the union keeps them). */
function room(idx: number): Room {
  const group = new THREE.Group();
  group.name = `cell_${idx.toString(16)}`;
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -1, -14, 0.5, -1, -14, 0.5, 1, -14, -0.5, -1, -14, 0.5, 1, -14, -0.5, 1, -14], 3));
  const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
  wall.userData.cellGeometry = true;
  const furniture = new THREE.Mesh(box(0.2), shared);
  furniture.position.set(0, 0, -14);
  group.add(wall, furniture);
  group.updateMatrixWorld(true);
  setCellStencilClip(group, true);
  markWallDrawn(wall); markWallDrawn(furniture);
  return { idx, group, wall, furniture };
}

interface Rig {
  rooms: Map<number, Room>;
  reg: Map<number, DoorwayCullBlock>;
  graph: Map<number, CellPortalView[]>;
  gate: DoorwayCullGate & { cells: number[] };
  cull: DoorwayRectCull;
  /** A server object with one part standing in each given room. */
  parts: Map<number, THREE.Mesh>;
}

/**
 * The doorway room 0x100 with the punch above, B (0x101) through a portal in view, C (0x102) behind a portal off to the right,
 * D (0x103) behind B, and H (0x105) behind C. Adjacent pairs: 0x100-0x101, 0x100-0x102, 0x101-0x103, 0x102-0x105.
 */
function rig(opts: { generation?: number; data?: boolean; complete?: boolean } = {}): Rig {
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [portal(OUT, -10, -1, 1, -2, 2, false), portal(0x101, -12, -0.5, 0.5, -1, 1, true), portal(0x102, -12, 5, 6, -1, 1, true)]],
    [0x101, [portal(0x100, -12, -0.5, 0.5, -1, 1, false), portal(0x103, -13, 80, 81, -1, 1, true)]],
    [0x102, [portal(0x100, -12, 5, 6, -1, 1, false), portal(0x105, -13, 90, 91, -1, 1, true)]],
    [0x103, [portal(0x101, -13, 80, 81, -1, 1, false)]],
    [0x105, [portal(0x102, -13, 90, 91, -1, 1, false)]],
  ]);
  const rooms = new Map<number, Room>();
  for (const idx of [0x100, 0x101, 0x102, 0x103, 0x105]) rooms.set(idx, room(idx));
  const gate = { punch: door(), cells: [...rooms.keys()], punchComplete: opts.complete !== false };
  const reg = new Map<number, DoorwayCullBlock>([[LB, { meshes: new Map([...rooms].map(([i, r]) => [i, r.group])), gates: [gate] }]]);
  const cull = new DoorwayRectCull();
  cull.floodMode = 'on';
  cull.floodData = opts.data === false ? (() => null) : cellDataFor(graph);
  cull.floodGeneration = opts.generation ?? 1;
  // A server object with a part in each room.
  const parts = new Map<number, THREE.Mesh>();
  const objects: { guid: number; mesh: THREE.Group }[] = [];
  let guid = 1;
  for (const idx of rooms.keys()) {
    const root = new THREE.Group(); root.name = `server_${idx.toString(16)}`;
    const part = new THREE.Mesh(box(0.2), shared); part.name = `part_${idx.toString(16)}`;
    root.add(part); root.position.set(0, 0, -14);
    root.userData.objCellId = ((LB << 16) | idx) >>> 0;
    root.updateMatrixWorld(true);
    markWallDrawn(part);
    parts.set(idx, part);
    objects.push({ guid: guid++, mesh: root });
  }
  syncFurnitureClip(true, reg);
  syncObjectClip(true, objects, reg, []);
  return { rooms, reg, graph, gate, cull, parts };
}

const visibleRooms = (r: Rig, pick: (x: Room) => THREE.Mesh): number[] => [...r.rooms.values()].filter((x) => pick(x).visible).map((x) => x.idx);

describe('doorway flood in the cull (fixtures)', () => {
  it('flood off: the union keeps every wall, furniture mesh and object part that overlaps the doorway on screen', () => {
    const r = rig();
    r.cull.floodMode = 'off';
    r.cull.update(r.reg, cam());
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    expect(visibleRooms(r, (x) => x.furniture)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    expect([...r.parts.values()].every((p) => p.visible)).toBe(true);
    expect(r.cull.stats).toMatchObject({ culled: 0, furnitureCulled: 0, objectPartsCulled: 0, floodCulled: 0, floodGates: 0 });
  });

  it('flood on: a wall is tested against its own room only; furniture and object parts against their room and its neighbours', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    // Reached: A (seeded) and B (portal in view). C is behind a portal off to the right, D behind B (portal far off), H behind C.
    expect(r.cull.flood.result(LB)!.rooms.has(0x100)).toBe(true);
    expect([...r.cull.flood.result(LB)!.rooms.keys()].sort()).toEqual([0x100, 0x101]);
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101]);
    // Neighbours of a reached room keep theirs: C (next to A), D (next to B); H (next to the unreached C) goes.
    expect(visibleRooms(r, (x) => x.furniture)).toEqual([0x100, 0x101, 0x102, 0x103]);
    expect([...r.parts].filter(([, p]) => p.visible).map(([i]) => i)).toEqual([0x100, 0x101, 0x102, 0x103]);
    expect(r.cull.stats).toMatchObject({ culled: 3, furnitureCulled: 1, objectPartsCulled: 1, floodCulled: 5, floodGates: 1, floodFallbackGates: 0, floodRooms: 2 });
    r.cull.afterRender();
    expect(visibleRooms(r, (x) => x.furniture)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]); // one-draw hides
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101]); // walls stay hidden between updates
  });

  it('the union still hides what it hid before (the flood only adds), and floodCulled counts only what the union kept', () => {
    const r = rig();
    // Move room H's wall far from the doorway: the union hides it with or without the flood.
    const far = r.rooms.get(0x105)!;
    far.wall.geometry.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([5, -1, -14, 7, -1, -14, 7, 1, -14], 3));
    far.wall.geometry = g;
    r.cull.floodMode = 'off';
    r.cull.update(r.reg, cam());
    expect(far.wall.visible).toBe(false);
    expect(r.cull.stats.culled).toBe(1);
    r.cull.floodMode = 'on';
    r.cull.update(r.reg, cam());
    expect(far.wall.visible).toBe(false);
    expect(r.cull.stats.culled).toBe(3);
    expect(r.cull.stats.floodCulled).toBe(4); // C and D walls, H furniture and part: the H wall was the union's
  });

  it('dry run: nothing is hidden, every mesh the flood would hide is tagged for the census, and afterRender clears the tags', () => {
    const r = rig();
    r.cull.floodMode = 'dry';
    r.cull.update(r.reg, cam());
    expect(r.cull.stats).toMatchObject({ culled: 0, furnitureCulled: 0, objectPartsCulled: 0, floodCulled: 5, floodDry: true });
    const tagged = [...r.rooms.values()].flatMap((x) => [x.wall, x.furniture]).concat([...r.parts.values()]).filter((m) => m.userData[DOORWAY_WOULD_CULL_KEY] === true);
    expect(tagged.map((m) => m.name || (m.userData.cellGeometry ? 'wall' : 'furn')).length).toBe(5);
    expect(tagged.filter((m) => m.userData.cellGeometry).map((m) => m.parent!.name).sort()).toEqual(['cell_102', 'cell_103', 'cell_105']);
    expect([...r.rooms.values()].every((x) => x.wall.visible && x.furniture.visible)).toBe(true);
    expect([...r.parts.values()].every((p) => p.visible)).toBe(true);
    r.cull.afterRender();
    expect([...r.rooms.values()].flatMap((x) => [x.wall, x.furniture]).concat([...r.parts.values()]).some((m) => m.userData[DOORWAY_WOULD_CULL_KEY] !== undefined)).toBe(false);
  });

  it('a dry run after a real one shows the walls the real one hid', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    expect(r.rooms.get(0x102)!.wall.visible).toBe(false);
    r.cull.floodMode = 'dry';
    r.cull.update(r.reg, cam());
    expect(r.rooms.get(0x102)!.wall.visible).toBe(true);
  });

  it('release (an indoor-view frame, a failed frame) shows every hidden mesh and drops the tags', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    r.cull.frame(false, r.reg, cam());
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    r.cull.floodMode = 'dry';
    r.cull.update(r.reg, cam());
    r.cull.release();
    expect([...r.rooms.values()].some((x) => x.wall.userData[DOORWAY_WOULD_CULL_KEY] !== undefined)).toBe(false);
    expect(cullHiddenCasters.length).toBe(0);
  });

  it('keeps the first-draw guard: a mesh three has not drawn yet is kept, with the flood on too', () => {
    const r = rig();
    const fresh = new THREE.Mesh(box(0.2), shared);
    fresh.position.set(0, 0, -14);
    const c = r.rooms.get(0x105)!;
    c.group.add(fresh); c.group.updateMatrixWorld(true);
    syncFurnitureClip(true, r.reg);
    r.cull.update(r.reg, cam());
    expect(furnitureClipped(fresh)).toBe(true);
    expect(fresh.visible).toBe(true);
    expect(r.cull.stats.keptFirstDraw).toBeGreaterThan(0);
    markWallDrawn(fresh);
    r.cull.afterRender();
    r.cull.update(r.reg, cam());
    expect(fresh.visible).toBe(false);
  });

  it('a gate whose cell data is not loaded falls back to the union, then walks once the data is there (retried after 30 frames)', () => {
    const r = rig({ data: false });
    r.cull.update(r.reg, cam());
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    expect(r.cull.stats).toMatchObject({ floodCulled: 0, floodGates: 1, floodFallbackGates: 1 });
    r.cull.floodData = cellDataFor(r.graph);
    for (let i = 0; i < 40; i++) { r.cull.update(r.reg, cam()); r.cull.afterRender(); }
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101]);
  });

  it('a gate with no outside opening facing the camera falls back to the union for its cells', () => {
    const r = rig();
    r.graph.set(0x100, r.graph.get(0x100)!.map((p) => (p.other === OUT ? { ...p, requirePositive: true } : p))); // now a viewer inside is on the camera's side: it faces away
    r.cull.floodGeneration = 2;
    r.cull.update(r.reg, cam());
    expect(r.cull.stats).toMatchObject({ floodGates: 1, floodFallbackGates: 1, floodCulled: 0 });
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
  });

  it('a gate with an incomplete punch is not walked (its cells are not clipped anyway)', () => {
    const r = rig({ complete: false });
    r.cull.update(r.reg, cam());
    expect(r.cull.stats).toMatchObject({ floodGates: 0, floodCulled: 0 });
  });

  it('the portal graph is cached per block and rebuilt only when the surface-cell generation (or the block\'s gate list) changes', () => {
    const r = rig();
    for (let i = 0; i < 5; i++) { r.cull.update(r.reg, cam()); r.cull.afterRender(); }
    expect(r.cull.flood.builds).toBe(1);
    r.cull.floodGeneration = 2;
    r.cull.update(r.reg, cam());
    expect(r.cull.flood.builds).toBe(2);
    r.reg.get(LB)!.gates = [...r.reg.get(LB)!.gates!];
    r.cull.update(r.reg, cam());
    expect(r.cull.flood.builds).toBe(3);
    // A block that left the registry drops its graph.
    r.cull.update(new Map(), cam());
    r.cull.update(r.reg, cam());
    expect(r.cull.flood.builds).toBe(4);
  });

  it('the flood\'s rectangles are inside the punch rectangle: seed and every room', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    for (const list of r.cull.flood.result(LB)!.rooms.values()) {
      for (const rc of list) {
        expect(rc.x0).toBeGreaterThanOrEqual(-0.1 - 1e-9); expect(rc.x1).toBeLessThanOrEqual(0.1 + 1e-9);
        expect(rc.y0).toBeGreaterThanOrEqual(-0.2 - 1e-9); expect(rc.y1).toBeLessThanOrEqual(0.2 + 1e-9);
      }
    }
  });

  it('roomRectsFor: no answer (null) for a cell the flood does not know or that fell back, an empty list for an unreached known cell', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    const res = r.cull.flood.result(LB)!;
    const scratch: FloodRect[] = [];
    expect(roomRectsFor(res, 0x999, false, scratch)).toBeNull();
    expect(roomRectsFor(undefined, 0x100, false, scratch)).toBeNull();
    expect(roomRectsFor(res, 0x105, false, scratch)).toEqual([]);
    expect(roomRectsFor(res, 0x100, false, scratch)!.length).toBe(1);
    expect(rectMeetsAny({ x0: 5, y0: 5, x1: 6, y1: 6 }, [], 0.02)).toBe(false);
    res.fallback.add(0x101);
    expect(roomRectsFor(res, 0x100, true, scratch)).toBeNull(); // a neighbour that fell back cannot be bounded
  });

  it('doorwayFloodMode: the debug override wins over the page switch, null follows it, dry only changes an ON flood', () => {
    expect(doorwayFloodMode(false, null, false)).toBe('off');
    expect(doorwayFloodMode(true, null, false)).toBe('on');
    expect(doorwayFloodMode(false, true, false)).toBe('on');
    expect(doorwayFloodMode(true, false, false)).toBe('off');
    expect(doorwayFloodMode(false, true, true)).toBe('dry');
    expect(doorwayFloodMode(false, null, true)).toBe('off');
  });

  it('runDoorwayRectCull carries the flood inputs: the page switch off and no override is the union; an override on walks', () => {
    const { renderer } = createStubRenderer();
    const r = rig();
    const flood = (o: Partial<DoorwayFloodInputs>): DoorwayFloodInputs => ({ ...DOORWAY_FLOOD_OFF, cellData: cellDataFor(r.graph), generation: 1, ...o });
    const base = { pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer, cullCastersPage: true, cullCastersDebug: true, occlusion: DOORWAY_OCCLUSION_OFF };
    runDoorwayRectCull(r.cull, { ...base, flood: flood({}) }, r.reg, cam());
    expect(r.cull.stats.floodGates).toBe(0);
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    r.cull.afterRender();
    runDoorwayRectCull(r.cull, { ...base, flood: flood({ debugOverride: true }) }, r.reg, cam());
    expect(r.cull.stats.floodGates).toBe(1);
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101]);
    r.cull.afterRender();
    runDoorwayRectCull(r.cull, { ...base, flood: flood({ pageSwitch: true, debugOverride: false }) }, r.reg, cam());
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
  });

  it('cellPortalGraph on the fixture data reproduces the building (the fixture is the real graph builder\'s input)', () => {
    const r = rig();
    const g: PortalGraph = cellPortalGraph([...r.rooms.keys()].map((i) => ((LB << 16) | i) >>> 0), cellDataFor(r.graph))!;
    const a = g.get(0x100)!;
    expect(a.map((p) => p.other)).toEqual([OUT, 0x101, 0x102]);
    expect(a[0].plane!.ny).toBeGreaterThan(0.999);
    expect(a[0].requirePositive).toBe(false);
    expect(a[1].requirePositive).toBe(true);
  });
});

// ---------------------------------------------------------------------------------------------------------------
// DAT case: the census world at Holtburg (tools/draw-census.ts's park spot), classic.

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
const PARK = { x: 32532, z: 34567 };

describe.skipIf(!HAS_DATS)('doorway flood: Holtburg 0xA9B4 (DATs)', () => {
  interface Pose { heading: number; cull: DoorwayRectCull; reg: ReadonlyMap<number, DoorwayCullBlock>; camera: THREE.Camera; open: DoorwayCullGate[] }
  let run: (heading: number, rules?: FloodRules, mode?: 'off' | 'on' | 'dry') => Pose;
  /** The previous run's cull: released before the next run builds its own (a mesh it hid carries its epoch and would read as the next cull's). */
  let last: DoorwayRectCull | null = null;
  let world: Awaited<ReturnType<typeof import('../tools/lib/draw-census/world.js').assembleCensusWorld>>;

  beforeAll(async () => {
    const { RegionDesc } = await import('../packages/dat-parser/src/file-types/RegionDesc.js');
    const { DatReader } = await import('../packages/dat-parser/src/DatReader.js');
    const { TIER_ROWS } = await import('../packages/renderer/src/dreamweave/gfx/qualityTiers.js');
    const { tierConfigRows, headingYaw } = await import('../tools/lib/draw-census-lib.js');
    const { assembleCensusWorld } = await import('../tools/lib/draw-census/world.js');
    const { frameStep, placeCamera, streamSettled, terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
    const portalDb = openDat(DAT_PATHS.portal);
    const cellDb = openDat(DAT_PATHS.cell);
    const regionDesc = new RegionDesc(new DatReader(portalDb.getFileData(0x13000000)!));
    const config = tierConfigRows(TIER_ROWS.classic as Record<string, unknown>);
    world = assembleCensusWorld({ portalDb, cellDb, regionDesc }, {
      blockX: 0xa9, blockY: 0xb4, ldd: 3, degMul: 1, timeOfDay: 0.5, dayGroup: 0,
      degrade: { degradeDistance: config.degradeDistance, adaptiveDegrade: config.adaptiveDegrade, adaptiveDegradeBias: config.adaptiveDegradeBias },
      buildingDetailTextures: config.buildingDetailTextures,
    });
    streamSettled(world, PARK.x, PARK.z, 0);
    const feetY = terrainHeightAt(world, PARK.x, PARK.z);
    const registry = world.landblockObjects.surfaceCellRegistry;
    run = (heading, rules = {}, mode = 'on') => {
      placeCamera(world, { kind: 'rig', x: PARK.x, z: PARK.z, yaw: headingYaw(heading, 12) }, feetY);
      frameStep(world, { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: null, doorwayCull: false });
      last?.release();
      const cull = new DoorwayRectCull();
      last = cull;
      for (const b of registry.values()) for (const c of b.meshes.values()) c.traverse((o) => { if ((o as THREE.Mesh).isMesh) markWallDrawn(o); });
      cull.flood.rules = rules;
      cull.floodMode = mode;
      cull.floodData = (id) => world.envCellRenderer.getCellCollisionData(id);
      cull.floodGeneration = world.landblockObjects.surfaceCellGeneration;
      cull.update(registry, world.sceneManager.camera);
      const open = [...registry.values()].flatMap((b) => (b.gates ?? []).filter((g) => g.punch?.visible && g.punchComplete));
      return { heading, cull, reg: registry, camera: world.sceneManager.camera, open };
    };
  }, 240000);

  const roomsOf = (p: Pose): number[] => {
    const out = new Set<number>();
    for (const key of p.reg.keys()) for (const c of p.cull.flood.result(key)?.rooms.keys() ?? []) out.add(c);
    return [...out].sort((a, b) => a - b);
  };

  it('walks every open doorway of the park view, no gate falls back, and every reached cell is in the stab list of the gate that reached it', () => {
    const p = run(7);
    const st = p.cull.stats;
    expect(st.floodGates).toBeGreaterThan(5);
    expect(st.floodFallbackGates).toBe(0);
    expect(st.floodRooms).toBeGreaterThan(5);
    expect(st.floodCulled).toBeGreaterThan(5);
    const allGateCells = new Set<number>();
    for (const g of p.open) for (const c of g.cells!) allGateCells.add(c);
    const res = p.cull.flood.result(0xa9b4)!;
    expect(res.rooms.size).toBeGreaterThan(5);
    for (const cell of res.rooms.keys()) {
      expect(allGateCells.has(cell)).toBe(true);
      // The cell is in the stab list of at least one open gate, and the registry holds its mesh.
      expect(p.open.some((g) => g.cells!.includes(cell))).toBe(true);
      expect(p.reg.get(0xa9b4)!.meshes.has(cell)).toBe(true);
    }
  });

  it('a gate\'s walk reaches only cells of its OWN stab list', () => {
    const p = run(7);
    const block = p.reg.get(0xa9b4)!;
    const graph = p.cull.flood.graphFor(0xa9b4, block.gates!, p.cull.floodGeneration, p.cull.floodData!)!;
    const view = viewOf(p.camera);
    const out = new Map<number, FloodRect>();
    let walked = 0;
    for (const g of p.open) {
      const cells = new Set(g.cells!);
      const seeded = floodGateCells(graph.graph, cells, { x0: -1, y0: -1, x1: 1, y1: 1 }, view, out);
      if (seeded > 0) walked++;
      for (const c of out.keys()) expect(cells.has(c)).toBe(true);
    }
    expect(walked).toBeGreaterThan(5);
  });

  it('the seed side check matters here: switching it off reaches more rooms (a back door of a gate cell seeds it)', () => {
    for (const h of [6, 7]) {
      const on = roomsOf(run(h)), off = roomsOf(run(h, { sideCheckSeeds: false }));
      expect(off.length).toBeGreaterThan(on.length);
      expect(off).toEqual(expect.arrayContaining(on));
    }
  });

  it('the clip matters here: switching it off reaches more rooms (portals off the doorway\'s rectangle open rooms)', () => {
    for (const h of [6, 7]) {
      const on = roomsOf(run(h)), off = roomsOf(run(h, { clip: false }));
      expect(off.length).toBeGreaterThan(on.length);
      expect(off).toEqual(expect.arrayContaining(on));
    }
  });

  it('the walk side check matters here: switching it off reaches a room the portal is seen into from its closed side', () => {
    const on = roomsOf(run(5)), off = roomsOf(run(5, { sideCheckWalk: false }));
    expect(off.length).toBeGreaterThan(on.length);
  });

  it('the flood culls more than the union alone: every mesh the union hides is still hidden, and the flood hides more of them', () => {
    const offPose = run(7, {}, 'off');
    const hiddenOff = new Set<THREE.Object3D>();
    for (const b of offPose.reg.values()) for (const c of b.meshes.values()) c.traverse((o) => { if (offPose.cull.isCulled(o)) hiddenOff.add(o); });
    const hiddenOffSnapshot = [...hiddenOff];
    offPose.cull.release();
    const onPose = run(7, {}, 'on');
    for (const m of hiddenOffSnapshot) expect(onPose.cull.isCulled(m)).toBe(true);
    const hiddenOn = new Set<THREE.Object3D>();
    for (const b of onPose.reg.values()) for (const c of b.meshes.values()) c.traverse((o) => { if (onPose.cull.isCulled(o)) hiddenOn.add(o); });
    expect(hiddenOn.size).toBeGreaterThan(hiddenOffSnapshot.length);
    expect(hiddenOn.size - hiddenOffSnapshot.length).toBe(onPose.cull.stats.floodCulled);
    onPose.cull.release();
  });

  it('the dry run at Holtburg hides nothing and tags as many meshes as the real run hides beyond the union', () => {
    const dry = run(7, {}, 'dry');
    let tagged = 0, hidden = 0;
    for (const b of dry.reg.values()) for (const c of b.meshes.values()) c.traverse((o) => { if (o.userData[DOORWAY_WOULD_CULL_KEY] === true) tagged++; if (dry.cull.isCulled(o)) hidden++; });
    expect(tagged).toBeGreaterThan(5);
    expect(tagged).toBe(dry.cull.stats.floodCulled);
    const dryFlood = dry.cull.stats.floodCulled;
    dry.cull.release();
    const real = run(7, {}, 'on');
    expect(dryFlood).toBe(real.cull.stats.floodCulled);
    expect(hidden).toBe(real.cull.stats.culled + real.cull.stats.furnitureCulled + real.cull.stats.objectPartsCulled - real.cull.stats.floodCulled);
    real.cull.release();
  });
});

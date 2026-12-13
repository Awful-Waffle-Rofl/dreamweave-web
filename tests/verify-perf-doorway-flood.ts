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
  DOORWAY_FLOOD_OFF, DOORWAY_OCCLUSION_OFF, DOORWAY_PLANES_OFF, DOORWAY_WOULD_CULL_CASTER_KEPT_KEY, DOORWAY_WOULD_CULL_KEY, DoorwayRectCull, doorwayFloodMode, markWallDrawn, runDoorwayRectCull, type DoorwayCullBlock, type DoorwayFloodInputs, type DoorwayCullGate,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import {
  DoorwayFlood, FLOOD_NEAR_PLANE, floodGateCells, outsideFacesCamera, polygonNdcRect, portalOpenFrom, rectMeetsAny, roomRectsFor, type FloodRect, type FloodRules, type FloodView,
} from '../packages/renderer/src/dreamweave/world/doorwayFlood.js';
import { cellPortalGraph, portalClipRect, type CellPortalData, type CellPortalView, type PortalGraph } from '../packages/renderer/src/scene/IndoorView.js';
import { portalPunchMarkMaterial, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { furnitureClipped, syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { cullHiddenCasters, sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';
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

  /** A through-hall: the front door (OUT, z -4) opens into A; B beyond has a REAR door (OUT, z -12, the camera on its room's side); X is a wing of the same building no cell portal in view reaches. */
  const hall = (): { graph: Map<number, CellPortalView[]>; cells: Set<number> } => ({
    graph: new Map<number, CellPortalView[]>([
      [0x100, [portal(OUT, -4, -1, 1, -1.5, 1.5, false), portal(0x101, -8, -1, 1, -1, 1, true)]],
      [0x101, [portal(0x100, -8, -1, 1, -1, 1, false), portal(OUT, -12, -1, 1, -1, 1, true)]],
      [0x107, []],
    ]),
    cells: new Set([0x100, 0x101, 0x107]),
  });

  it('F1 through-hall: a cell no portal in view reaches takes the rectangle of the rear door a reached room looks out of; with the rule off it is unreached', () => {
    const { graph, cells } = hall();
    const out = new Map<number, FloodRect>();
    expect(floodGateCells(graph, cells, SEED, view, out)).toBe(1);
    expect(reached(out)).toEqual([0x100, 0x101, 0x107]);
    const x = out.get(0x107)!;
    expect(x.x0).toBeCloseTo(-1 / 12, 6); expect(x.x1).toBeCloseTo(1 / 12, 6); // the rear door at 12 m, 2 m wide
    expect(x.y0).toBeCloseTo(-1 / 12, 6); expect(x.y1).toBeCloseTo(1 / 12, 6);
    expect(x.x0).toBeGreaterThanOrEqual(SEED.x0); expect(x.x1).toBeLessThanOrEqual(SEED.x1); // never outside the seed
    const off = new Map<number, FloodRect>();
    floodGateCells(graph, cells, SEED, view, off, { throughHalls: false });
    expect(reached(off)).toEqual([0x100, 0x101]);
  });

  it('F1 through-hall: a rear door the camera cannot look out of (the closed side) leaks nothing, and one outside the seed leaks nothing', () => {
    const closed = hall();
    closed.graph.set(0x101, [portal(0x100, -8, -1, 1, -1, 1, false), portal(OUT, -12, -1, 1, -1, 1, false)]); // the camera is on its OUTSIDE
    const out = new Map<number, FloodRect>();
    floodGateCells(closed.graph, closed.cells, SEED, view, out);
    expect(reached(out)).toEqual([0x100, 0x101]);
    const wide = hall();
    wide.graph.set(0x101, [portal(0x100, -8, -1, 1, -1, 1, false), portal(OUT, -12, 40, 42, -1, 1, true)]); // off to the side of everything in view
    floodGateCells(wide.graph, wide.cells, SEED, view, out);
    expect(reached(out)).toEqual([0x100, 0x101]);
  });

  it('F1 through-hall: the extension goes on from the cells it gives a rectangle to (their own portals are crossed with the normal rules)', () => {
    const { graph, cells } = hall();
    graph.set(0x107, [portal(0x108, -9, -1, 1, -1, 1, true)]);
    graph.set(0x108, []);
    cells.add(0x108);
    const out = new Map<number, FloodRect>();
    floodGateCells(graph, cells, SEED, view, out);
    expect(reached(out)).toEqual([0x100, 0x101, 0x107, 0x108]);
  });

  it('F1 facade-hugging: a camera within FLOOD_NEAR_PLANE of an outside portal plane of the gate walks nothing (the gate falls back); with the guard off it walks', () => {
    const near = new Map<number, CellPortalView[]>([[0x100, [portal(OUT, -0.3, -1, 1, -1, 1, false), portal(0x101, -8, -1, 1, -1, 1, true)]], [0x101, []]]);
    const out = new Map<number, FloodRect>();
    expect(floodGateCells(near, new Set([0x100, 0x101]), SEED, view, out)).toBe(0);
    expect(out.size).toBe(0);
    expect(floodGateCells(near, new Set([0x100, 0x101]), SEED, view, out, { nearGuard: false })).toBe(1);
    expect(out.has(0x101)).toBe(true);
    // Just outside the band: walked.
    const far = new Map<number, CellPortalView[]>([[0x100, [portal(OUT, -(FLOOD_NEAR_PLANE + 0.05), -1, 1, -1, 1, false)]]]);
    expect(floodGateCells(far, new Set([0x100]), SEED, view, out)).toBe(1);
  });

  it('F5 doorway reveal: a camera between the cell portal plane and the doorway (a cell whose own outside plane it is behind) cannot leave that cell unseeded while a second cell seeds', () => {
    // P's outside plane is 0.2 m behind the camera (the camera is on its closed side, so P would not seed); Q's door at 4 m seeds.
    const g = new Map<number, CellPortalView[]>([[0x100, [portal(OUT, 0.2, -1, 1, -1, 1, false)]], [0x108, [portal(OUT, -4, -1, 1, -1, 1, false)]]]);
    const out = new Map<number, FloodRect>();
    expect(floodGateCells(g, new Set([0x100, 0x108]), SEED, view, out, { nearGuard: false })).toBe(1);
    expect(out.has(0x100)).toBe(false); // the reviewer's scenario: the doorway's own cell is hidden
    expect(floodGateCells(g, new Set([0x100, 0x108]), SEED, view, out)).toBe(0); // with the guard the gate falls back to the union: nothing of it is hidden
  });

  it('F3 a walk that hits its iteration bound falls back (0 seeded, nothing reached) instead of leaving the unvisited cells unreached', () => {
    const { graph, cells } = building();
    const out = new Map<number, FloodRect>();
    expect(floodGateCells(graph, cells, SEED, view, out, { maxSteps: 1 })).toBe(0);
    expect(out.size).toBe(0);
    expect(floodGateCells(graph, cells, SEED, view, out, { maxSteps: 100 })).toBe(1);
    expect(out.size).toBe(3);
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

  it('flood on: a wall is tested against its own room only; furniture against its room and its neighbours; an object part against every room its gate reaches', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    // Reached: A (seeded) and B (portal in view). C is behind a portal off to the right, D behind B (portal far off), H behind C.
    expect(r.cull.flood.result(LB)!.rooms.has(0x100)).toBe(true);
    expect([...r.cull.flood.result(LB)!.rooms.keys()].sort()).toEqual([0x100, 0x101]);
    expect(visibleRooms(r, (x) => x.wall)).toEqual([0x100, 0x101]);
    // Neighbours of a reached room keep theirs: C (next to A), D (next to B); H (next to the unreached C) goes.
    expect(visibleRooms(r, (x) => x.furniture)).toEqual([0x100, 0x101, 0x102, 0x103]);
    // An object part is bounded by the rooms of its whole gate (its recorded cell can lag the mesh): every part over the reached rooms stays, wherever it is recorded (F2).
    expect([...r.parts].filter(([, p]) => p.visible).map(([i]) => i)).toEqual([0x100, 0x101, 0x102, 0x103, 0x105]);
    expect(r.cull.stats).toMatchObject({ culled: 3, furnitureCulled: 1, objectPartsCulled: 0, floodCulled: 4, floodGates: 1, floodFallbackGates: 0, floodRooms: 2 });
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
    expect(r.cull.stats.floodCulled).toBe(3); // C and D walls, H furniture: the H wall was the union's
  });

  it('dry run: nothing is hidden, every mesh the flood would hide is tagged for the census, and afterRender clears the tags', () => {
    const r = rig();
    r.cull.floodMode = 'dry';
    r.cull.update(r.reg, cam());
    expect(r.cull.stats).toMatchObject({ culled: 0, furnitureCulled: 0, objectPartsCulled: 0, floodCulled: 4, floodDry: true });
    const tagged = [...r.rooms.values()].flatMap((x) => [x.wall, x.furniture]).concat([...r.parts.values()]).filter((m) => m.userData[DOORWAY_WOULD_CULL_KEY] === true);
    expect(tagged.length).toBe(4);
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

  it('F4 the portal graph is cached per block: another block\'s surface-cell generation bump rebuilds nothing; the block\'s own gate list (identity or cell count) does', () => {
    const r = rig();
    for (let i = 0; i < 5; i++) { r.cull.update(r.reg, cam()); r.cull.afterRender(); }
    expect(r.cull.flood.builds).toBe(1);
    // The generation is global (every block streaming in or out, every demand cell mesh bumps it): it must not rebuild this block.
    for (let g = 2; g < 8; g++) { r.cull.floodGeneration = g; r.cull.update(r.reg, cam()); r.cull.afterRender(); }
    expect(r.cull.flood.builds).toBe(1);
    // The block's own gate list: a new array (a landblock that unloaded and loaded again)...
    r.reg.get(LB)!.gates = [...r.reg.get(LB)!.gates!];
    r.cull.update(r.reg, cam());
    expect(r.cull.flood.builds).toBe(2);
    // ...or one that names more cells.
    r.graph.set(0x106, []);
    r.gate.cells.push(0x106);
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

  it('F2 object parts: bounded by every room their gate reaches, so a part whose recorded cell lags the mesh stays; one over ANOTHER gate\'s doorway only is hidden', () => {
    const r = rig();
    // A second building: its own doorway at NDC x 0.45..0.65, one cell with an outside door.
    r.graph.set(0x106, [portal(OUT, -10, 4.5, 6.5, -2, 2, false)]);
    const room2 = room(0x106);
    const door2 = door(); door2.position.x = 5.5; door2.updateMatrixWorld(true);
    const block = r.reg.get(LB)!;
    r.reg.set(LB, { meshes: new Map([...block.meshes, [0x106, room2.group]]), gates: [...block.gates!, { punch: door2, cells: [0x106], punchComplete: true }] });
    // The part recorded in room A moves over the second doorway (a recorded cell that lags, or a part that left its building): over the union, not over A's gate.
    const stray = r.parts.get(0x100)!;
    stray.parent!.position.set(8, 0, -14); stray.parent!.updateMatrixWorld(true);
    r.cull.floodMode = 'off';
    r.cull.update(r.reg, cam());
    expect(stray.visible).toBe(true); // the union keeps it (it overlaps the second punch)
    r.cull.afterRender();
    r.cull.floodMode = 'on';
    r.cull.update(r.reg, cam());
    expect(r.cull.stats.floodGates).toBe(2);
    expect(stray.visible).toBe(false);
    // A part recorded in an UNREACHED room of the gate but standing over a reached room is kept (the recorded cell lags the mesh).
    expect(r.parts.get(0x105)!.visible).toBe(true);
    expect(r.parts.get(0x103)!.visible).toBe(true);
    r.cull.afterRender();
  });

  it('F2 roomRectsFor "gate": every room rectangle of every gate holding the cell; null for a fallback cell; empty for a cell no walk reached in a gate with no reached room', () => {
    const r = rig();
    r.cull.update(r.reg, cam());
    const res = r.cull.flood.result(LB)!;
    const scratch: FloodRect[] = [];
    expect(roomRectsFor(res, 0x105, 'gate', scratch)!.length).toBe(2); // rooms 0x100 and 0x101, though 0x105 itself is unreached
    expect(roomRectsFor(res, 0x105, false, scratch)).toEqual([]);
    expect(roomRectsFor(res, 0x999, 'gate', scratch)).toBeNull();
    res.fallback.add(0x105);
    expect(roomRectsFor(res, 0x105, 'gate', scratch)).toBeNull();
  });

  it('F6 a caster only the flood hides is listed in cullHiddenCasters for the shadow pass, and the list is emptied after the draw', () => {
    const r = rig();
    const caster = r.rooms.get(0x105)!.furniture; // room H is two portals away: neither reached nor next to a reached room
    const keeper = r.rooms.get(0x101)!.furniture; // reached room: not hidden
    caster.castShadow = true; keeper.castShadow = true;
    sunShadowsLive.on = true;
    try {
      r.cull.cullCasters = true;
      r.cull.update(r.reg, cam());
      expect(caster.visible).toBe(false); // hidden by the flood only: room H is out of reach, its furniture overlaps the union
      expect(keeper.visible).toBe(true);
      expect(cullHiddenCasters).toContain(caster);
      expect(cullHiddenCasters).not.toContain(keeper);
      r.cull.afterRender();
      expect(cullHiddenCasters.length).toBe(0);
      expect(caster.visible).toBe(true);
      // The old rule (casters kept while the pass can draw): the flood does not hide it either.
      r.cull.cullCasters = false;
      r.cull.update(r.reg, cam());
      expect(caster.visible).toBe(true);
      expect(cullHiddenCasters.length).toBe(0);
    } finally { sunShadowsLive.on = false; cullHiddenCasters.length = 0; }
  });

  it('dry run tags a caster it would hide with the caster-kept key too (the census ignores its shadow-pass samples), a non-caster only with the cull key, and lists nothing', () => {
    const r = rig();
    const caster = r.rooms.get(0x105)!.furniture, plain = r.rooms.get(0x102)!.wall;
    caster.castShadow = true;
    sunShadowsLive.on = true;
    try {
      r.cull.floodMode = 'dry';
      r.cull.update(r.reg, cam());
      expect(caster.visible).toBe(true);
      expect(caster.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
      expect(caster.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBe(true);
      expect(plain.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
      expect(plain.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBeUndefined();
      expect(cullHiddenCasters.length).toBe(0);
      r.cull.afterRender();
      expect(caster.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBeUndefined();
      expect(caster.userData[DOORWAY_WOULD_CULL_KEY]).toBeUndefined();
    } finally { sunShadowsLive.on = false; cullHiddenCasters.length = 0; }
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
    const base = { pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer, cullCastersPage: true, cullCastersDebug: true, occlusion: DOORWAY_OCCLUSION_OFF, planes: DOORWAY_PLANES_OFF };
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
      // The far-interior rule (#390) is OFF here: the park spot is 130-150 m from the town buildings, past their level-0 range, so with it on it
      // closes doorway gates (floodGates fell to 3 at heading 7, 4 in the per-gate walk) and the walk counts below fail. The rule has its own tests (verify-far-building-interior.ts).
      frameStep(world, { playerX: PARK.x, playerZ: PARK.z, feetY, surfaceCellId: 0, objects: null, doorwayCull: false, farInterior: false });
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

  /** Seeded generator (mulberry32): the probe's poses are the same on every run. */
  const rng = (seed: number): (() => number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };

  interface ProbeResult { poses: number; skipped: number; rays: number; nearest: number; crossBuilding: number; violations: string[]; violationsOff: string[] }
  const probes = new Map<boolean, ProbeResult>();

  /**
   * F1 (#278 review): the ray-cast probe. For POSES_PER_GATE seeded camera poses on a ring around every open doorway of the census world
   * (1.2 to 35 m out, 0.3 to 5 m up, aimed at the doorway with a jitter), sample points of each open punch's on-screen triangles, cast a ray from
   * the eye through each, and take the NEAREST interior mesh beyond the punch: what the union renderer shows there. If the dry run tagged that mesh
   * and it stands in the SAME gate's stab list as the punch the ray passed through, the flood would hide a pixel the union renderer shows (a ray that
   * left by a rear door and met a wing of the same building, or a camera hugging the facade). Rays that land in ANOTHER building's rooms are the design
   * note's known divergence and only counted. The same rays judge the flood with the F1 rules off (`throughHalls`, `nearGuard`), which must find some: a zero
   * from a probe that cannot find anything would prove nothing.
   */
  const POSES_PER_GATE = 40;
  /**
   * `occlusionOn`: the door rule (rule 1) and the hidden-doorway rule (rule 2) are switched on as well, as the page runs by default. The census world holds no
   * door objects and no GL query manager, so both rules are inert here: the variant pins that switching them on adds no tag to what the flood alone tags (a rule that
   * leaked into the walk with nothing to act on would show here). Their effect on a real door or a real query is the live census oracle's.
   */
  const runProbe = async (occlusionOn = false): Promise<ProbeResult> => {
    const cached = probes.get(occlusionOn);
    if (cached) return cached;
    const { frameStep, terrainHeightAt } = await import('../tools/lib/draw-census/frame.js');
    const { punchWorldTriangles } = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
    last?.release(); last = null;
    const registry = world.landblockObjects.surfaceCellRegistry;
    const camera = world.sceneManager.camera as THREE.PerspectiveCamera;
    const groups = new Map<THREE.Object3D, { block: number; idx: number }>();
    for (const [block, b] of registry) for (const [idx, g] of b.meshes) groups.set(g, { block, idx });
    const gates: { block: number; gate: DoorwayCullGate; center: THREE.Vector3 }[] = [];
    for (const [block, b] of registry) {
      for (const gate of b.gates ?? []) {
        const tris = gate.punch ? punchWorldTriangles(gate.punch) : null;
        if (!tris || !gate.cells || !gate.punchComplete) continue;
        const c = new THREE.Vector3();
        for (let i = 0; i < tris.length; i += 3) c.add(new THREE.Vector3(tris[i], tris[i + 1], tris[i + 2]));
        c.multiplyScalar(3 / tris.length);
        gates.push({ block, gate, center: c });
      }
    }
    const make = (rules: FloodRules): DoorwayRectCull => {
      const c = new DoorwayRectCull();
      c.flood.rules = rules; c.floodMode = 'dry';
      c.floodData = (id) => world.envCellRenderer.getCellCollisionData(id);
      if (occlusionOn) { c.doorMode = 'on'; c.doorSource = (out) => { out.length = 0; }; c.queryMode = 'on'; }
      return c;
    };
    const on = make({}), off = make({ throughHalls: false, nearGuard: false });
    const rnd = rng(0x278);
    const ray = new THREE.Raycaster();
    const vp = new THREE.Matrix4();
    const res: ProbeResult = { poses: 0, skipped: 0, rays: 0, nearest: 0, crossBuilding: 0, violations: [], violationsOff: [] };
    const pt = new THREE.Vector3(), dir = new THREE.Vector3(), a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3();
    for (const g of gates) {
      for (let k = 0; k < POSES_PER_GATE; k++) {
        const ang = rnd() * Math.PI * 2, dist = 1.2 + rnd() * 33.8;
        const ex = g.center.x + Math.cos(ang) * dist, ez = g.center.z + Math.sin(ang) * dist;
        let gy: number;
        try { gy = terrainHeightAt(world, ex, ez); } catch { res.skipped++; continue; }
        const ey = gy + 0.3 + rnd() * 4.7;
        camera.position.set(ex, ey, ez);
        const j = Math.max(1, dist * 0.35);
        camera.lookAt(g.center.x + (rnd() - 0.5) * 2 * j, g.center.y + (rnd() - 0.5) * j, g.center.z + (rnd() - 0.5) * 2 * j);
        camera.updateMatrixWorld(true);
        try { frameStep(world, { playerX: ex, playerZ: ez, feetY: gy, surfaceCellId: 0, objects: null, doorwayCull: false }); } catch { res.skipped++; continue; }
        const list: THREE.Mesh[] = [];
        for (const grp of groups.keys()) if (grp.visible) grp.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { list.push(m); markWallDrawn(m); } });
        on.update(registry, camera);
        const tagOn = new Set<THREE.Object3D>(list.filter((m) => m.userData[DOORWAY_WOULD_CULL_KEY] === true));
        on.afterRender();
        off.update(registry, camera);
        const tagOff = new Set<THREE.Object3D>(list.filter((m) => m.userData[DOORWAY_WOULD_CULL_KEY] === true));
        off.afterRender();
        res.poses++;
        const visible = list.filter((m) => { for (let o: THREE.Object3D | null = m; o; o = o.parent) if (!o.visible) return false; return true; });
        vp.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
        const eye = camera.position;
        for (const open of gates) {
          const punch = open.gate.punch;
          if (!punch || !punch.visible) continue;
          const tris = punchWorldTriangles(punch)!;
          for (let t = 0; t < tris.length; t += 9) {
            a.set(tris[t], tris[t + 1], tris[t + 2]); b.set(tris[t + 3], tris[t + 4], tris[t + 5]); c.set(tris[t + 6], tris[t + 7], tris[t + 8]);
            for (let u = 0; u < 4; u++) for (let v = 0; v < 4 - u; v++) {
              const wa = (u + 0.5) / 4, wb = (v + 0.5) / 4;
              if (wa + wb >= 1) continue;
              pt.copy(a).multiplyScalar(1 - wa - wb).addScaledVector(b, wa).addScaledVector(c, wb);
              const ndc = pt.clone().applyMatrix4(vp);
              const w = vp.elements[3] * pt.x + vp.elements[7] * pt.y + vp.elements[11] * pt.z + vp.elements[15];
              if (w <= 0 || Math.abs(ndc.x) > 1 || Math.abs(ndc.y) > 1) continue;
              dir.copy(pt).sub(eye);
              const tPunch = dir.length();
              ray.set(eye, dir.normalize());
              ray.near = tPunch + 1e-3;
              const hit = ray.intersectObjects(visible, false)[0];
              res.rays++;
              if (!hit) continue;
              res.nearest++;
              let cell: { block: number; idx: number } | undefined;
              for (let o: THREE.Object3D | null = hit.object; o && !cell; o = o.parent) cell = groups.get(o);
              if (!cell) continue;
              const sameGate = cell.block === open.block && open.gate.cells!.includes(cell.idx);
              if (!sameGate) { if (tagOn.has(hit.object)) res.crossBuilding++; continue; }
              const label = `pose ${res.poses} gate ${open.block.toString(16)}:${open.gate.cells![0].toString(16)} cell ${cell.idx.toString(16)} ${hit.object.name || hit.object.parent?.name || ''} t=${hit.distance.toFixed(1)}`;
              if (tagOn.has(hit.object)) res.violations.push(label);
              if (tagOff.has(hit.object)) res.violationsOff.push(label);
            }
          }
        }
      }
    }
    on.release(); off.release();
    probes.set(occlusionOn, res);
    return res;
  };

  it('F1 ray probe: no ray through an open doorway meets a flood-tagged mesh of its own gate as the nearest interior surface (through-halls, facade-hugging)', async () => {
    const r = await runProbe();
    // Not vacuous: poses ran, many rays reached an interior surface.
    expect(r.poses).toBeGreaterThan(500);
    expect(r.nearest).toBeGreaterThan(2000);
    expect(r.violations.slice(0, 8)).toEqual([]);
  }, 1_800_000);

  it('F1 ray probe with the door rule and the hidden-doorway rule switched on: still no same-gate tagged hit, and the same tags as the flood alone', async () => {
    const r = await runProbe(true), base = await runProbe(false);
    expect(r.poses).toBeGreaterThan(500);
    expect(r.nearest).toBeGreaterThan(2000);
    expect(r.violations.slice(0, 8)).toEqual([]);
    expect(r.violationsOff).toEqual(base.violationsOff);
    expect(r.crossBuilding).toBe(base.crossBuilding);
  }, 1_800_000);

  it('F1 ray probe control: the same rays with the through-hall extension and the facade guard OFF do find same-gate tagged hits (the probe can see what the rules fix)', async () => {
    const r = await runProbe();
    expect(r.violationsOff.length).toBeGreaterThan(0);
  }, 1_800_000);
});

/**
 * DreamWeave perf - the two doorway occlusion rules inside the cull (packages/renderer/src/dreamweave/world/doorwayRectCull.ts):
 * rule 1 (a closed, opaque door blocks its doorway: walls, furniture and other object parts behind it lose their rectangle, the door's own
 * parts and the punch stay) and rule 2 (a doorway whose mark draw answers zero twice opens nothing: its erase draw goes too), each with a dry
 * mode that tags what it would hide and hides nothing. The fixtures drive the real cull with the real punch builder (createPortalPunch).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import {
  DOORWAY_OCCLUSION_OFF, DOORWAY_FLOOD_OFF, DOORWAY_PLANES_OFF, DOORWAY_WOULD_CULL_CASTER_KEPT_KEY, DOORWAY_WOULD_CULL_KEY, DoorwayRectCull, markWallDrawn, runDoorwayRectCull, type DoorwayCullBlock, type DoorwayCullGate,
  type DoorwayOcclusionInputs, type RunDoorwayCullInputs,
} from '../packages/renderer/src/dreamweave/world/doorwayRectCull.js';
import { MOTION_OFF_LOW, MOTION_ON_LOW, type DoorProbe } from '../packages/renderer/src/dreamweave/world/doorwayDoors.js';
import { DoorwayQueries } from '../packages/renderer/src/dreamweave/world/doorwayQuery.js';
import { FakeQueryGL } from './_harness/fakeQueryGl.js';
import { cellPortalGraph, type CellPortalData, type CellPortalView } from '../packages/renderer/src/scene/IndoorView.js';
import { createPortalPunch, setCellStencilClip } from '../packages/renderer/src/world/PortalPunch.js';
import { syncFurnitureClip } from '../packages/renderer/src/dreamweave/world/furnitureClip.js';
import { syncObjectClip } from '../packages/renderer/src/dreamweave/world/objectClip.js';
import { createStubRenderer } from './_harness/stubGl.js';
import { sunShadowsLive } from '../packages/renderer/src/dreamweave/gfx/shadows/live.js';

void cellPortalGraph;
const LB = 0xa9b4;
const OX = 0xa9 * 192, OY = 0xb4 * 192;
const shared = new THREE.MeshLambertMaterial();
const box = (s: number): THREE.BufferGeometry => new THREE.BoxGeometry(s, s, s);

/** Camera at the origin looking down -Z, 90 degree fov, aspect 1. */
function cam(x = 0): THREE.PerspectiveCamera { const c = new THREE.PerspectiveCamera(90, 1, 0.1, 1000); c.position.set(x, 0, 0); c.updateMatrixWorld(); return c; }

/** A doorway polygon in the three plane z = `z`, x -1..1, y 0..2.2, as AC world coordinates (AC (x, y, z) = three (x, z, y)). */
const doorwayPoly = (z: number): { x: number; y: number; z: number }[] => [{ x: -1, y: z, z: 0 }, { x: 1, y: z, z: 0 }, { x: 1, y: z, z: 2.2 }, { x: -1, y: z, z: 2.2 }];

interface Room { idx: number; group: THREE.Group; wall: THREE.Mesh; furniture: THREE.Mesh; part: THREE.Mesh; root: THREE.Group }

/** A room: a clipped cell group with a wall and a furniture mesh at depth 14 over the doorway on screen, and a server object part in it. */
function room(idx: number): Room {
  const group = new THREE.Group();
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -1, -14, 0.5, -1, -14, 0.5, 1, -14, -0.5, -1, -14, 0.5, 1, -14, -0.5, 1, -14], 3));
  const wall = new THREE.Mesh(geo, [new THREE.MeshLambertMaterial()]);
  wall.userData.cellGeometry = true;
  const furniture = new THREE.Mesh(box(0.2), shared);
  furniture.position.set(0, 0, -14);
  group.add(wall, furniture);
  group.updateMatrixWorld(true);
  setCellStencilClip(group, true);
  const root = new THREE.Group();
  const part = new THREE.Mesh(box(0.2), shared);
  root.add(part); root.position.set(0, 0, -14);
  root.userData.objCellId = ((LB << 16) | idx) >>> 0;
  root.updateMatrixWorld(true);
  markWallDrawn(wall); markWallDrawn(furniture); markWallDrawn(part);
  return { idx, group, wall, furniture, part, root };
}

/** The door: a 2 x 2.2 m leaf in the doorway plane, a server object standing in cell 0x100 (so it is held to the punch like the rest). */
function doorObject(z = -10, material: THREE.Material = new THREE.MeshLambertMaterial()): { root: THREE.Group; part: THREE.Mesh } {
  const root = new THREE.Group();
  const geo = new THREE.BoxGeometry(2, 2.2, 0.1);
  geo.translate(0, 1.1, 0);
  const part = new THREE.Mesh(geo, material);
  root.add(part);
  root.position.set(0, 0, z);
  root.userData.objCellId = ((LB << 16) | 0x100) >>> 0;
  root.updateMatrixWorld(true);
  markWallDrawn(part);
  return { root, part };
}

interface Rig {
  rooms: Map<number, Room>;
  reg: Map<number, DoorwayCullBlock>;
  gate: DoorwayCullGate & { cells: number[]; punch: THREE.Group };
  cull: DoorwayRectCull;
  door: ReturnType<typeof doorObject>;
  probe: DoorProbe;
  mark: THREE.Mesh;
  erase: THREE.Mesh;
  /** The second gate, when asked for (a doorway of its own over the same screen area, in front of the first). */
  gate2?: DoorwayCullGate;
  /** What the door source reports; a test edits it between frames. */
  probes: DoorProbe[];
  roomsList: Room[];
}

const CLOSED_STATE = { ethereal: false, motionKnown: true, pending: false, moving: false, substate: MOTION_OFF_LOW };

function rig(opts: { second?: boolean; doorMaterial?: THREE.Material } = {}): Rig {
  const rooms = new Map<number, Room>();
  for (const idx of [0x100, 0x101]) rooms.set(idx, room(idx));
  const punch = createPortalPunch([doorwayPoly(-10)])!;
  punch.visible = true;
  const gate = { punch, cells: [...rooms.keys()], punchComplete: true } as Rig['gate'];
  const gates: DoorwayCullGate[] = [gate];
  let gate2: DoorwayCullGate | undefined;
  if (opts.second) {
    const punch2 = createPortalPunch([doorwayPoly(-9)])!;
    punch2.visible = true;
    gate2 = { punch: punch2, cells: [0x100, 0x101], punchComplete: true };
    gates.push(gate2);
  }
  const reg = new Map<number, DoorwayCullBlock>([[LB, { meshes: new Map([...rooms].map(([i, r]) => [i, r.group])), gates }]]);
  const door = doorObject(-10, opts.doorMaterial);
  const objects = [...rooms.values()].map((r, i) => ({ guid: i + 1, mesh: r.root }));
  objects.push({ guid: 99, mesh: door.root });
  syncFurnitureClip(true, reg);
  syncObjectClip(true, objects, reg, []);
  const cull = new DoorwayRectCull();
  const probe: DoorProbe = { guid: 99, root: door.root, setupId: 0x02000001, ...CLOSED_STATE };
  const probes = [probe];
  cull.doorSource = (out) => { out.length = 0; for (const p of probes) out.push(p); };
  cull.floodGeneration = 1;
  const [mark, erase] = punch.children as THREE.Mesh[];
  return { rooms, reg, gate, cull, door, probe, mark, erase, gate2, probes, roomsList: [...rooms.values()] };
}

const walls = (r: Rig): boolean[] => r.roomsList.map((x) => x.wall.visible);
const furn = (r: Rig): boolean[] => r.roomsList.map((x) => x.furniture.visible);
const parts = (r: Rig): boolean[] => r.roomsList.map((x) => x.part.visible);
const allVisible = (r: Rig): boolean => [...walls(r), ...furn(r), ...parts(r), r.door.part.visible, r.mark.visible, r.erase.visible].every(Boolean);

/** One cull update, as main.ts runs it (update, then the draw happens, then afterRender is called by the caller). */
function update(r: Rig, camera: THREE.Camera = cam()): void { r.cull.update(r.reg, camera); }

/** Rule 1 acts through the flood: the cells that open onto the doorway keep what they show, the rooms beyond them are unreached. */
function floodRig(opts: Parameters<typeof rig>[0] = {}): Rig {
  const r = rig(opts);
  r.cull.floodMode = 'on';
  r.cull.floodData = cellData();
  return r;
}

describe('rule 1: a closed door blocks its doorway (through the flood)', () => {
  it('rules off, flood on: both rooms are reached (the control)', () => {
    const r = floodRig();
    for (let i = 0; i < 4; i++) { update(r); r.cull.afterRender(); }
    expect(allVisible(r)).toBe(true);
  });

  it('a door at rest in Off for two updates: the wall of the room beyond the doorway\'s own cell is culled; the entry cell, the neighbour-tested furniture and parts, the door part, the mark and the erase stay', () => {
    const r = floodRig();
    r.cull.doorMode = 'on';
    update(r);
    expect(walls(r)).toEqual([true, true]); // first read: hysteresis, still open
    r.cull.afterRender();
    update(r);
    expect(walls(r)).toEqual([true, false]);
    // Furniture and object parts are also tested against the rectangles of the rooms they share a portal with (they can straddle two rooms): the entry cell's reaches them.
    expect(furn(r)).toEqual([true, true]);
    expect(parts(r)).toEqual([true, true]);
    expect(r.door.part.visible).toBe(true);
    expect(r.mark.visible && r.erase.visible && r.gate.punch.visible).toBe(true);
    expect(r.cull.stats).toMatchObject({ doors: 1, doorsClosed: 1, doorsPaired: 1, doorBlockedGates: 1, deadGatesActual: 1 });
    r.cull.afterRender();
    expect(furn(r)).toEqual([true, true]);
  });

  it('without the door rule the same flood reaches the second room (the control for the cull above)', () => {
    const r = floodRig();
    update(r); r.cull.afterRender(); update(r);
    expect(walls(r)).toEqual([true, true]);
    expect(r.cull.flood.result(LB)!.rooms.has(0x101)).toBe(true);
  });

  it('a swing across several frames: the second room comes back the first frame of the On motion and goes again only after the swing and the hold', () => {
    const r = floodRig();
    r.cull.doorMode = 'on';
    const states: Array<[Partial<DoorProbe>, boolean]> = [
      [{}, false], [{}, true],
      [{ substate: MOTION_ON_LOW, moving: true }, false],
      [{ substate: MOTION_ON_LOW, moving: true, ethereal: true }, false],
      [{ substate: MOTION_ON_LOW, moving: false, ethereal: true }, false],
      [{ substate: MOTION_OFF_LOW, moving: true, ethereal: true }, false],
      [{ substate: MOTION_OFF_LOW, moving: true }, false],
      [{ substate: MOTION_OFF_LOW }, false],
      [{ substate: MOTION_OFF_LOW }, true],
    ];
    states.forEach(([over, culled], i) => {
      Object.assign(r.probe, { ...CLOSED_STATE, ...over });
      update(r);
      expect(r.rooms.get(0x101)!.wall.visible, `frame ${i}`).toBe(!culled);
      expect(r.rooms.get(0x100)!.wall.visible, `frame ${i} entry`).toBe(true);
      r.cull.afterRender();
    });
  });

  it('a see-through door (transparent material) never blocks', () => {
    const r = floodRig({ doorMaterial: new THREE.MeshLambertMaterial({ transparent: true, opacity: 0.5 }) });
    r.cull.doorMode = 'on';
    for (let i = 0; i < 4; i++) { update(r); r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, true]);
    expect(r.cull.stats.doorsSeeThrough).toBe(1);
  });

  it('a door that is not in the doorway (unpaired) leaves the gate as it is', () => {
    const r = floodRig();
    r.door.root.position.set(0, 0, -30);
    r.door.root.updateMatrixWorld(true);
    r.cull.doorMode = 'on';
    for (let i = 0; i < 4; i++) { update(r); r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, true]);
  });

  it('another open gate that reaches the same cells keeps them: the closed door\'s gate reaches the entry cell only, the open one walks on', () => {
    const r = floodRig({ second: true });
    r.cull.doorMode = 'on';
    for (let i = 0; i < 3; i++) { update(r); r.cull.afterRender(); }
    expect(r.cull.stats.doorBlockedGates).toBe(1);
    expect(walls(r)).toEqual([true, true]);
  });

  it('with the flood off the rule is inert (it acts through the flood)', () => {
    const r = rig();
    r.cull.doorMode = 'on';
    for (let i = 0; i < 4; i++) { update(r); r.cull.afterRender(); }
    expect(allVisible(r)).toBe(true);
    expect(r.cull.stats.deadGatesActual).toBe(0);
  });

  it('dry mode: nothing is hidden, the second room\'s wall is tagged, the entry cell, the neighbour-tested furniture and parts and the door are not, and afterRender clears the tags', () => {
    const r = floodRig();
    r.cull.doorMode = 'dry';
    update(r); r.cull.afterRender();
    update(r);
    expect(allVisible(r)).toBe(true);
    const tagged = (m: THREE.Object3D): boolean => m.userData[DOORWAY_WOULD_CULL_KEY] === true;
    const [entry, beyond] = r.roomsList;
    expect(tagged(beyond.wall)).toBe(true);
    expect(tagged(entry.wall) || tagged(entry.furniture) || tagged(entry.part) || tagged(beyond.furniture) || tagged(beyond.part) || tagged(r.door.part)).toBe(false);
    expect(r.cull.stats.tagged).toBe(1);
    expect(r.cull.stats.deadGatesWould).toBe(1);
    expect(r.cull.stats.deadGatesActual).toBe(0);
    r.cull.afterRender();
    expect(r.roomsList.some((x) => tagged(x.wall) || tagged(x.furniture) || tagged(x.part))).toBe(false);
  });

  it('dry mode tags nothing while the door is open', () => {
    const r = floodRig();
    r.cull.doorMode = 'dry';
    Object.assign(r.probe, { substate: MOTION_ON_LOW });
    for (let i = 0; i < 3; i++) { update(r); r.cull.afterRender(); }
    expect(r.cull.stats.tagged).toBe(0);
  });

  it('release puts everything back', () => {
    const r = floodRig();
    r.cull.doorMode = 'on';
    update(r); r.cull.afterRender(); update(r);
    expect(walls(r)).toEqual([true, false]);
    r.cull.release();
    expect(allVisible(r)).toBe(true);
  });
});

// ---- rule 2 ----

interface QRig extends Rig { gl: FakeQueryGL; queries: DoorwayQueries; camera: THREE.PerspectiveCamera }

function qrig(opts: Parameters<typeof rig>[0] = {}): QRig {
  const r = rig(opts);
  const gl = new FakeQueryGL();
  const camera = cam();
  const queries = new DoorwayQueries(gl, () => camera);
  r.cull.queries = queries;
  r.cull.doorSource = null;
  return Object.assign(r, { gl, queries, camera });
}

/** One frame of main.ts: the cull's update, the draw (the mark pass runs its hooks, and the query answers `samples` before the next update), then afterRender. */
function qframe(r: QRig, samples: number, camera: THREE.PerspectiveCamera = r.camera): void {
  r.cull.update(r.reg, camera);
  if (r.mark.visible) {
    const hooks = r.mark as unknown as { onBeforeRender: (...a: unknown[]) => void; onAfterRender: (...a: unknown[]) => void };
    hooks.onBeforeRender({}, {}, camera, {}, {}, {});
    hooks.onAfterRender({}, {}, camera, {}, {}, {});
  }
  r.gl.finishAll(samples);
}

describe('rule 2: a doorway whose mark draw reads zero twice opens nothing', () => {
  it('two zero answers hide the erase draw and cull every wall, furniture mesh and part behind the doorway; the mark stays, and afterRender brings the erase back', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    const seen: boolean[] = [];
    for (let i = 0; i < 5; i++) { qframe(r, 0); seen.push(r.erase.visible); expect(r.mark.visible).toBe(true); if (i < 4) r.cull.afterRender(); }
    // update 1 issues the first query, 2 reads one zero, 3 reads two: from the third update the doorway is hidden.
    expect(seen).toEqual([true, true, false, false, false]);
    expect(walls(r)).toEqual([false, false]);
    expect(furn(r)).toEqual([false, false]);
    expect(parts(r)).toEqual([false, false]);
    expect(r.cull.stats).toMatchObject({ queryGates: 1, queryHiddenGates: 1, erasesHidden: 1, deadGatesActual: 1 });
    r.cull.afterRender();
    expect(r.erase.visible).toBe(true);
  });

  it('the first nonzero answer reopens the doorway at the next update', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    for (let i = 0; i < 4; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
    qframe(r, 1); // reads a zero; its own query answers nonzero
    r.cull.afterRender();
    qframe(r, 1);
    expect(r.erase.visible).toBe(true);
    expect(walls(r)).toEqual([true, true]);
  });

  it('a camera cut forgets the hidden state (no doorway stays hidden across a jump)', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    for (let i = 0; i < 4; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
    qframe(r, 0, cam(3.2)); // 3.2 m sideways between two updates
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(false);
    expect(r.erase.visible).toBe(true);
    expect(walls(r)).toEqual([true, true]);
    expect(r.queries.stats.resets).toBeGreaterThan(0);
  });

  it('dry mode tags a shadow caster the real cull would hand to the shadow pass with the caster-kept key too (the census excuses its shadow-pass samples), and afterRender clears both', () => {
    const r = qrig();
    const caster = r.rooms.get(0x101)!.furniture;
    caster.castShadow = true;
    const was = sunShadowsLive.on;
    sunShadowsLive.on = true;
    try {
      r.cull.queryMode = 'dry';
      for (let i = 0; i < 5; i++) { qframe(r, 0); if (i < 4) r.cull.afterRender(); }
      expect(caster.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
      expect(caster.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBe(true);
      const plain = r.rooms.get(0x101)!.part;
      expect(plain.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
      expect(plain.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBeUndefined();
      r.cull.afterRender();
      expect(caster.userData[DOORWAY_WOULD_CULL_KEY]).toBeUndefined();
      expect(caster.userData[DOORWAY_WOULD_CULL_CASTER_KEPT_KEY]).toBeUndefined();
    } finally { sunShadowsLive.on = was; }
  });

  it('dry mode: queries run, nothing is hidden, and what the rule would hide is tagged', () => {
    const r = qrig();
    r.cull.queryMode = 'dry';
    for (let i = 0; i < 5; i++) { qframe(r, 0); if (i < 4) r.cull.afterRender(); }
    expect(r.erase.visible).toBe(true);
    expect(walls(r)).toEqual([true, true]);
    expect(r.roomsList.every((x) => x.wall.userData[DOORWAY_WOULD_CULL_KEY] === true)).toBe(true);
    expect(r.cull.stats).toMatchObject({ queryHiddenGates: 1, erasesHidden: 0, deadGatesActual: 0, deadGatesWould: 1 });
  });

  it('a gate with an incomplete punch is never hidden by it', () => {
    const r = qrig();
    r.gate.punchComplete = false;
    r.cull.queryMode = 'on';
    for (let i = 0; i < 5; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.cull.stats.queryGates).toBe(0);
    expect(r.erase.visible).toBe(true);
  });

  it('with the rule off the queries are off and nothing is issued', () => {
    const r = qrig();
    for (let i = 0; i < 4; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stats.issued).toBe(0);
    expect(walls(r)).toEqual([true, true]);
  });

  it('a doorway hidden by the query hides the door standing in it too (the door is not exempt there)', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    r.cull.doorMode = 'on';
    r.cull.doorSource = (out) => { out.length = 0; out.push(r.probe); };
    for (let i = 0; i < 5; i++) { qframe(r, 0); if (i < 4) r.cull.afterRender(); }
    expect(r.door.part.visible).toBe(false);
  });

  it('rule 1 and rule 2 together: a closed door whose doorway is still seen keeps its door part and its entry cell, and the proxy is off by default', () => {
    const r = qrig();
    r.cull.floodMode = 'on'; r.cull.floodData = cellData();
    r.cull.queryMode = 'on';
    r.cull.doorMode = 'on';
    r.cull.doorSource = (out) => { out.length = 0; out.push(r.probe); };
    for (let i = 0; i < 5; i++) { qframe(r, 1); if (i < 4) r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, false]);
    expect(r.door.part.visible).toBe(true);
    expect(r.gate.punch.children.length).toBe(2);
  });

  it('the proxy rule adds one late draw per eligible doorway and hides the doorway when its own answer reads zero', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    r.cull.proxyOn = true;
    for (let i = 0; i < 5; i++) {
      r.cull.update(r.reg, r.camera);
      const proxy = r.gate.punch.children[2] as THREE.Mesh;
      // The mark draws and answers nonzero; the late proxy draws and answers zero (something is in front of the doorway).
      for (const [m, samples] of [[r.mark, 1], [proxy, 0]] as const) {
        const hooks = m as unknown as { onBeforeRender: (...a: unknown[]) => void; onAfterRender: (...a: unknown[]) => void };
        hooks.onBeforeRender({}, {}, r.camera, {}, {}, {}); hooks.onAfterRender({}, {}, r.camera, {}, {}, {});
        void samples;
      }
      // finish: the mark's queries nonzero, the proxy's zero (queries are made in draw order: mark, proxy, mark, proxy ...)
      r.gl.made.forEach((q, k) => { if (!q.available) { q.available = true; q.result = k % 2 === 0 ? 1 : 0; } });
      if (i < 4) r.cull.afterRender();
    }
    expect(r.gate.punch.children.length).toBe(3);
    expect(r.cull.stats.queryProxyHiddenGates).toBe(1);
    expect(walls(r)).toEqual([false, false]);
    // Turning the proxy off hides the proxy draw.
    r.cull.proxyOn = false;
    r.cull.afterRender();
    r.cull.update(r.reg, r.camera);
    expect((r.gate.punch.children[2] as THREE.Mesh).visible).toBe(false);
  });
});

// ---- the flood and the rules together ----

const OUT = 0xffff;
function cellData(): (cellId: number) => CellPortalData | null {
  // 0x100 has the doorway (an outside portal at z -10, the viewer outside) and a portal to 0x101 at z -12; 0x101 looks back.
  const portal = (other: number, z: number, requirePositive: boolean, x0 = -1, x1 = 1): CellPortalView => ({
    other, plane: { nx: 0, ny: 1, nz: 0, d: -z }, requirePositive,
    verts: [new THREE.Vector3(x0, -1, z), new THREE.Vector3(x0, 2, z), new THREE.Vector3(x1, 2, z), new THREE.Vector3(x1, -1, z)],
  });
  const graph = new Map<number, CellPortalView[]>([
    [0x100, [portal(OUT, -10, false), portal(0x101, -12, true)]],
    [0x101, [portal(0x100, -12, false)]],
  ]);
  return (cellId) => {
    const portals = graph.get(cellId & 0xffff);
    if (!portals) return null;
    const vertices = new Map<number, { origin: { x: number; y: number; z: number } }>();
    const polygons = new Map<number, { vertexIndices: number[] }>();
    const cellPortals: { flags: number; polygonId: number; otherCellId: number }[] = [];
    let vi = 0;
    portals.forEach((p, i) => {
      const idx: number[] = [];
      for (const v of p.verts) { vertices.set(vi, { origin: { x: v.x, y: v.z, z: v.y } }); idx.push(vi++); }
      polygons.set(i, { vertexIndices: idx });
      cellPortals.push({ flags: (p.requirePositive ? 2 : 0) | (p.other === OUT ? 4 : 0), polygonId: i, otherCellId: p.other });
    });
    return { cellStruct: { vertexArray: { vertices }, polygons }, position: { origin: { x: -OX, y: -OY, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }, outsidePortalPolygonIds: [], cellPortals } as CellPortalData;
  };
}

describe('the rules with the flood', () => {
  it('a closed door\'s gate is walked entry-only: the doorway\'s own cell is reached, nothing beyond it', () => {
    const r = rig();
    r.cull.floodMode = 'on';
    r.cull.floodData = cellData();
    r.cull.doorMode = 'on';
    update(r); r.cull.afterRender(); update(r);
    const rooms = r.cull.flood.result(LB)!.rooms;
    expect(rooms.has(0x100)).toBe(true);
    expect(rooms.has(0x101)).toBe(false);
    expect(r.door.part.visible).toBe(true);
  });

  it('a closed door with the camera hugging its facade falls back to the union (#278\'s near-plane guard applies to the entry-only walk); a step back outside the band culls the room beyond (review M6d)', () => {
    const at = (z: number): THREE.PerspectiveCamera => { const c = cam(); c.position.set(0, 0, z); c.updateMatrixWorld(); return c; };
    // the door plane is z = -10; FLOOD_NEAR_PLANE (0.5 m) is the band in which the portal plane cannot be trusted to bound what the camera sees
    const hugging = rig();
    hugging.cull.floodMode = 'on'; hugging.cull.floodData = cellData(); hugging.cull.doorMode = 'on';
    update(hugging, at(-9.8)); hugging.cull.afterRender(); update(hugging, at(-9.8));
    expect(hugging.cull.stats.doorsClosed).toBe(1);   // the door IS read closed, so the entry-only walk is the path under test
    expect(walls(hugging)).toEqual([true, true]);
    expect(hugging.cull.flood.result(LB)!.fallbackGates).toBe(1);
    expect(hugging.cull.flood.result(LB)!.rooms.size).toBe(0);
    expect(allVisible(hugging)).toBe(true);
    // the control: the same closed door seen from outside the band does cull the room beyond, with no fallback
    const clear = rig();
    clear.cull.floodMode = 'on'; clear.cull.floodData = cellData(); clear.cull.doorMode = 'on';
    update(clear, at(-9.2)); clear.cull.afterRender(); update(clear, at(-9.2));
    expect(walls(clear)).toEqual([true, false]);
    expect(clear.cull.flood.result(LB)!.fallbackGates).toBe(0);
  });

  it('flood on and the door open: the doorway is walked as before', () => {
    const r = rig();
    r.cull.floodMode = 'on';
    r.cull.floodData = cellData();
    r.cull.doorMode = 'on';
    Object.assign(r.probe, { substate: MOTION_ON_LOW });
    update(r);
    expect(r.cull.flood.result(LB)!.rooms.has(0x101)).toBe(true);
  });

  it('flood dry and door on: the door rule acts through a flood that hides nothing, so it hides nothing; the would-be culls are tagged', () => {
    const r = rig();
    r.cull.floodMode = 'dry';
    r.cull.floodData = cellData();
    r.cull.doorMode = 'on';
    update(r); r.cull.afterRender(); update(r);
    expect(allVisible(r)).toBe(true);
    expect(r.cull.stats.deadGatesActual).toBe(0);
    expect(r.roomsList[1].wall.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
  });

  it('door dry and flood on: the flood hides what it hides (nothing here), the door only tags the room beyond', () => {
    const r = rig();
    r.cull.floodMode = 'on';
    r.cull.floodData = cellData();
    r.cull.doorMode = 'dry';
    update(r); r.cull.afterRender(); update(r);
    expect(allVisible(r)).toBe(true);
    expect(r.roomsList[1].wall.userData[DOORWAY_WOULD_CULL_KEY]).toBe(true);
    expect(r.roomsList[0].wall.userData[DOORWAY_WOULD_CULL_KEY]).not.toBe(true);
  });
});

describe('runDoorwayRectCull carries the occlusion inputs', () => {
  const { renderer } = createStubRenderer();
  const base = { pageSwitch: true, debugOn: true, clipEnabled: true, landscapeVisible: true, indoorView: null, renderer, cullCastersPage: true, cullCastersDebug: true, flood: DOORWAY_FLOOD_OFF, planes: DOORWAY_PLANES_OFF };
  const occ = (o: Partial<DoorwayOcclusionInputs>): DoorwayOcclusionInputs => ({ ...DOORWAY_OCCLUSION_OFF, ...o });

  it('the page switch off with no override is the old cull; an override on runs the rule; a dry input hides nothing', () => {
    const r = rig();
    const doors = (out: DoorProbe[]): void => { out.length = 0; out.push(r.probe); };
    const flood = { pageSwitch: false, debugOverride: true, dry: false, cellData: cellData(), generation: 1 };
    const run = (o: DoorwayOcclusionInputs): void => runDoorwayRectCull(r.cull, { ...base, flood, occlusion: o } as RunDoorwayCullInputs, r.reg, cam());
    for (let i = 0; i < 3; i++) { run(occ({ doors })); r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, true]);
    for (let i = 0; i < 3; i++) { run(occ({ doors, close: { pageSwitch: false, debugOverride: true, dry: false } })); if (i < 2) r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, false]);
    r.cull.afterRender();
    run(occ({ doors, close: { pageSwitch: true, debugOverride: false, dry: false } }));
    expect(walls(r)).toEqual([true, true]);
    r.cull.afterRender();
    run(occ({ doors, close: { pageSwitch: true, debugOverride: null, dry: true } }));
    expect(allVisible(r)).toBe(true);
    expect(r.cull.stats.tagged).toBeGreaterThan(0);
  });

  it('the master switch (doorwaycull=0 / config doorwayCull:false, as doorwayCullOn() answers it) takes the flood and both rules down: nothing is hidden or tagged whatever their own switches and overrides say (review F5)', () => {
    const r = rig();
    const doors = (out: DoorProbe[]): void => { out.length = 0; out.push(r.probe); };
    const flood = { pageSwitch: true, debugOverride: true, dry: false, cellData: cellData(), generation: 1 };
    const close = { pageSwitch: true, debugOverride: true, dry: false };
    const run = (master: boolean): void => runDoorwayRectCull(r.cull, { ...base, pageSwitch: master, flood, occlusion: occ({ doors, close, query: { pageSwitch: true, debugOverride: true, dry: false } }) } as RunDoorwayCullInputs, r.reg, cam());
    // control: the master on, the same inputs hide the room behind the closed door (the wall of the second room)
    for (let i = 0; i < 3; i++) { run(true); if (i < 2) r.cull.afterRender(); }
    expect(walls(r)).toEqual([true, false]);
    r.cull.afterRender();
    // the master off: everything shown, no rule engaged
    for (let i = 0; i < 3; i++) { run(false); r.cull.afterRender(); }
    expect(allVisible(r)).toBe(true);
    expect([r.cull.stats.culled, r.cull.stats.floodCulled, r.cull.stats.doorBlockedGates, r.cull.stats.tagged]).toEqual([0, 0, 0, 0]);
  });

  it('with no door source the door rule is off, and with no query manager the query rule is off', () => {
    const r = rig();
    runDoorwayRectCull(r.cull, { ...base, occlusion: occ({ close: { pageSwitch: true, debugOverride: true, dry: false }, query: { pageSwitch: true, debugOverride: true, dry: false } }) } as RunDoorwayCullInputs, r.reg, cam());
    expect(allVisible(r)).toBe(true);
  });
});

// ---- the review of rule 2 (F2, F4, F5 at the cull) ----

describe('rule 2 at the cull: unknown means open', () => {
  /** Move the manager's main camera (the hooks only count draws by it). */
  const moveTo = (r: QRig, x: number): void => { r.camera.position.set(x, 0, 0); r.camera.updateMatrixWorld(); };
  const hide = (r: QRig): void => {
    r.cull.queryMode = 'on';
    for (let i = 0; i < 5; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
  };

  it('F2: a camera step of 0.6 m (under the cut, over the evidence radius) opens a hidden doorway at once, with the walls, furniture and parts it hid', () => {
    const r = qrig();
    hide(r);
    moveTo(r, 0.6);
    qframe(r, 0);
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(false);
    expect(r.erase.visible).toBe(true);
    expect(walls(r)).toEqual([true, true]);
    expect(furn(r)).toEqual([true, true]);
    expect(parts(r)).toEqual([true, true]);
  });

  it('F2: a camera that keeps moving 0.4 m per update never hides a doorway that its zero answers would hide at rest', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    for (let i = 0; i < 8; i++) { moveTo(r, i * 0.4); qframe(r, 0); r.cull.afterRender(); }
    // Each zero is read one update after its draw, 0.4 m on: inside the radius, so they count; a faster walk does not
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
    const fast = qrig();
    fast.cull.queryMode = 'on';
    for (let i = 0; i < 8; i++) { moveTo(fast, i * 0.9); qframe(fast, 0); fast.cull.afterRender(); }
    expect(fast.queries.stateOf(fast.gate)!.hidden).toBe(false);
    expect(fast.erase.visible).toBe(true);
  });

  it('F4: the cull standing down turns the queries OFF: nothing is issued while it is off, and the first update after it starts from nothing', () => {
    const r = qrig();
    hide(r);
    r.cull.release();
    const issued = r.queries.stats.issued;
    const hooks = r.mark as unknown as { onBeforeRender: (...a: unknown[]) => void; onAfterRender: (...a: unknown[]) => void };
    for (let i = 0; i < 2; i++) { hooks.onBeforeRender({}, {}, r.camera, {}, {}, {}); hooks.onAfterRender({}, {}, r.camera, {}, {}, {}); r.gl.finishAll(0); }
    expect(r.queries.stats.issued).toBe(issued);
    moveTo(r, 500);
    r.cull.update(r.reg, r.camera);
    expect(r.queries.stateOf(r.gate)).toMatchObject({ zeros: 0, hidden: false });
    expect(r.erase.visible).toBe(true);
  });

  it('F5: a gate that left the registry has its query slot, its GL queries and its proxy mesh freed', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    r.cull.proxyOn = true;
    for (let i = 0; i < 4; i++) { qframe(r, 0); r.cull.afterRender(); }
    const proxy = r.gate.punch.children[2] as THREE.Mesh;
    expect(r.queries.keyCount).toBe(2); // the gate and its proxy
    expect(proxy.parent).toBe(r.gate.punch);
    r.reg.clear();
    r.cull.update(r.reg, r.camera);
    expect(r.queries.keyCount).toBe(0);
    expect(r.gl.deleted.length).toBe(r.gl.made.length);
    expect(proxy.parent).toBeNull();
  });
});

// ---- the re-review (N2, N3 at the cull) ----

describe('rule 2 at the cull: dry freeze, the live flip, and the projection wiring', () => {
  const dryHide = (r: QRig): void => {
    r.cull.queryMode = 'dry';
    for (let i = 0; i < 5; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
  };

  it('N3: a DRY cull keeps its states through a suspension (the census\'s tags survive its run), and hides nothing', () => {
    const r = qrig();
    dryHide(r);
    r.queries.setSuspended(true); // the census wraps the renderer
    r.cull.update(r.reg, r.camera);
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
    expect(r.cull.stats.tagged).toBeGreaterThan(0);
    expect(walls(r)).toEqual([true, true]);
    expect(r.erase.visible).toBe(true);
  });

  it('N2: a dry rule frozen through a suspension and then switched ON hides nothing from the frozen state (nothing polls while suspended, so a hide would never be revised)', () => {
    const r = qrig();
    dryHide(r);
    r.queries.setSuspended(true);
    r.cull.update(r.reg, r.camera);
    r.cull.afterRender();
    r.cull.queryMode = 'on';
    r.cull.update(r.reg, r.camera);
    expect(r.queries.stateOf(r.gate)).toMatchObject({ zeros: 0, hidden: false });
    expect(r.erase.visible).toBe(true);
    expect(walls(r)).toEqual([true, true]);
  });

  it('N3: a field-of-view change between two updates resets the states through the cull\'s noteProjection call', () => {
    const r = qrig();
    r.cull.queryMode = 'on';
    for (let i = 0; i < 5; i++) { qframe(r, 0); r.cull.afterRender(); }
    expect(r.queries.stateOf(r.gate)!.hidden).toBe(true);
    r.camera.fov = 60; r.camera.updateProjectionMatrix();
    r.cull.update(r.reg, r.camera);
    expect(r.queries.stateOf(r.gate)).toMatchObject({ zeros: 0, hidden: false });
  });
});

// Owner ruling 2026-12-06: the doorway flood and both occlusion rules are ON by default in the DreamWeave edition. The pins below read the page switches the way main.ts does
// (a fresh module per case: pagePerfSwitch caches its first answer), so they fail if a default is flipped back, a switch is renamed, or `=0` stops being a kill switch.
describe('the doorway flood and both occlusion rules default ON in the DreamWeave edition, and `=0` turns each off on every build', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); vi.resetModules(); });
  async function switches(search: string, edition: string, urlOverrides = false): Promise<{ flood: boolean; close: boolean; query: boolean; proxy: boolean; floodDry: boolean; closeDry: boolean; queryDry: boolean }> {
    vi.resetModules();
    vi.stubEnv('VITE_ACJS_EDITION', edition);
    vi.stubEnv('DEV', false); // vitest runs as a dev build, which honours URL overrides: switch that off to read the page as the deployed image does
    vi.stubEnv('VITE_ACJS_URL_OVERRIDES', urlOverrides ? '1' : '');
    vi.stubGlobal('location', { search });
    const m = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
    return { flood: m.doorwayFloodOn(), close: m.doorCloseOn(), query: m.doorwayQueryOn(), proxy: m.doorwayQueryProxyOn(), floodDry: m.doorwayFloodDryOn(), closeDry: m.doorCloseDryOn(), queryDry: m.doorwayQueryDryOn() };
  }
  it('no URL switches: all three rules on, the dry modes and the late proxy off', async () => {
    expect(await switches('', 'dreamweave')).toEqual({ flood: true, close: true, query: true, proxy: false, floodDry: false, closeDry: false, queryDry: false });
  });
  it('an explicit =0 turns each rule off by itself, on a build without URL overrides (the deployed image) as on a tooling build', async () => {
    for (const urlOverrides of [false, true]) {
      expect(await switches('?doorwayflood=0', 'dreamweave', urlOverrides), `flood off, overrides ${urlOverrides}`).toMatchObject({ flood: false, close: true, query: true });
      expect(await switches('?doorclose=0', 'dreamweave', urlOverrides), `close off, overrides ${urlOverrides}`).toMatchObject({ flood: true, close: false, query: true });
      expect(await switches('?doorwayquery=0', 'dreamweave', urlOverrides), `query off, overrides ${urlOverrides}`).toMatchObject({ flood: true, close: true, query: false });
    }
  });
  it('`?doorwaycull=0` is the master kill switch: it turns the flood and both rules off with the cull, on a build without URL overrides as on a tooling build, and each rule stays off by itself (review F5)', async () => {
    for (const urlOverrides of [false, true]) {
      expect(await switches('?doorwaycull=0', 'dreamweave', urlOverrides), `overrides ${urlOverrides}`).toMatchObject({ flood: false, close: false, query: false });
      // with the individual rules ASKED for on (a tooling build honours =1): the master still wins
      expect(await switches('?doorwaycull=0&doorwayflood=1&doorclose=1&doorwayquery=1', 'dreamweave', urlOverrides), `overrides ${urlOverrides}`).toMatchObject({ flood: false, close: false, query: false });
    }
    // the master reads the same on its own accessor, and a different value leaves everything as it was
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '?doorwaycull=0' });
    expect((await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js')).doorwayCullOn()).toBe(false);
    expect(await switches('?doorwaycull=1', 'dreamweave')).toMatchObject({ flood: true, close: true, query: true });
  });
  it('the runtime-config key (config.json "doorwayCull": false) does the same, handed over by setEdition (the call main.ts already makes), and a config without it changes nothing', async () => {
    vi.resetModules(); vi.stubEnv('VITE_ACJS_EDITION', 'dreamweave'); vi.stubEnv('DEV', false); vi.stubEnv('VITE_ACJS_URL_OVERRIDES', ''); vi.stubGlobal('location', { search: '' });
    const m = await import('../packages/renderer/src/dreamweave/world/doorwayRectCull.js');
    const ed = await import('../packages/renderer/src/dreamweave/edition.js');
    const cfg = await import('../packages/renderer/src/config/RuntimeConfig.js');
    const read = () => ({ cull: m.doorwayCullOn(), flood: m.doorwayFloodOn(), close: m.doorCloseOn(), query: m.doorwayQueryOn() });
    const ON = { cull: true, flood: true, close: true, query: true };
    const OFF = { cull: false, flood: false, close: false, query: false };
    expect(read()).toEqual(ON);   // before setEdition runs
    // the real chain: config.json -> resolveRuntimeConfig -> setEdition(runtimeConfig), exactly what main.ts does
    ed.setEdition(cfg.resolveRuntimeConfig({ edition: 'dreamweave', doorwayCull: false }, '', false));
    expect(read()).toEqual(OFF);
    ed.setEdition(cfg.resolveRuntimeConfig({ edition: 'dreamweave' }, '', false));   // a config without the key
    expect(read()).toEqual(ON);
    ed.setEdition(cfg.resolveRuntimeConfig({ edition: 'dreamweave', doorwayCull: false }, '', false));
    ed.resetEdition();
    expect(read()).toEqual(ON);
    // only exactly false counts: a hand-built state carrying anything else leaves the cull on
    ed.setEdition({ edition: 'dreamweave', features: { automation: false }, doorwayCull: true });
    expect(read().cull).toBe(true);
    ed.setEdition({ edition: 'dreamweave', features: { automation: false }, doorwayCull: false });
    expect(read()).toEqual(OFF);
    ed.resetEdition();
  });
  it('the upstream edition keeps all three off (and =1 does not turn them on there without URL overrides)', async () => {
    expect(await switches('', 'webac')).toMatchObject({ flood: false, close: false, query: false });
    expect(await switches('?doorwayflood=1&doorclose=1&doorwayquery=1', 'webac')).toMatchObject({ flood: false, close: false, query: false });
  });
});

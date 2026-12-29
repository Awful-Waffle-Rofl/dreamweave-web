/**
 * DreamWeave perf (W3, 2026-12-19): the closed-door gate rule. When every door standing in a building doorway is closed and opaque, the rooms behind that doorway are not drawn from
 * outside; the doorway's punch, the door's parts and the entry cell(s) stay.
 *
 * What these pin is what the gate pass RECEIVES and DOES: the door tracker's blocked set (state, hysteresis, pairing, coverage, see-through) fed to the real
 * applySurfaceCellVisibility over gates built by the real buildBuildingGates, and the host's door read (ServerObjectManager.collectDoors) over a real manager. The clock is the
 * update count (a simulated frame), never a real delay. Expected values are hand-derived from the geometry below, not from the module under test.
 *
 * Geometry. One doorway, AC coords (x east, y north, z up): a rectangle in the plane x = 5, y 0..2 (2 m wide), z 0..3. makeGatePunch turns it into the renderer's Y-up frame
 * (x, y, z) -> (x, z, y): the plane stays x = 5, the width runs along renderer Z (0..2) and the height along renderer Y (0..3). A door's origin is its hinge at (5, 0, 0).
 */
import { describe, expect, it } from 'vitest';
import vm from 'node:vm';
import {
  applySurfaceCellVisibility, buildBuildingGates, closedDoorStats, interiorLodStats, makeGatePortalPoly,
  type BuildingGate, type SurfaceCellBlock, type SurfaceView, type Vec3,
} from '../packages/renderer/src/world/buildingCells.js';
import { makeGatePunch } from '@ac/world-geom/doorwayCull.js';
import {
  DOOR_CLOSE_AFTER_FRAMES, DoorTracker, MOTION_OFF_LOW, MOTION_ON_LOW, doorBoxGap, doorRawClosed, gateFootprint, surfaceSeeThrough,
  type DoorGeometry, type DoorProbe,
} from '@ac/world-geom/closedDoorGates.js';
import { resolveDoorGeometry, type DoorGeometrySource } from '@ac/world-geom/doorGeometry.js';
import { ClosedDoorGates, gateFootprintOf } from '../packages/renderer/src/dreamweave/world/closedDoorGate.js';
import type { ServerObjectManager } from '../packages/renderer/src/world/ServerObjectManager.js';
import { poseMatches } from '../packages/renderer/src/world/PartFrameWriter.js';
import { ObjectDescriptionFlag, PhysicsState } from '@ac/shared';
import { makeSom } from './_harness/somFixture.js';
import { judgeHeading, sampleDoorcloseTask, type DcSample } from '../tools/acgl2-doorclose-twin.ts';
import { AnimatedEntity } from '../packages/renderer/src/animation/AnimatedEntity.js';
import type { DatDatabase } from '@ac/dat-parser/DatDatabase.js';
import type { CreateObjectData } from '@ac/network';

const OPEN_FRUSTUM = Array.from({ length: 6 }, () => ({ nx: 0, ny: 0, nz: 1, d: 1e9 }));
/** The doorway's enterable side is +x (flags 0x2 = POSITIVE), the camera stands east of it. */
const VIEW: SurfaceView = { viewpoints: [{ x: 20, y: 1, z: 1 }], frustum: OPEN_FRUSTUM };

/** The doorway rectangle in the plane x = `x`, AC coords, wound so the Newell normal is +x. */
function doorwayAt(x: number, y0 = 0): Vec3[] {
  return [{ x, y: y0, z: 0 }, { x, y: y0 + 2, z: 0 }, { x, y: y0 + 2, z: 3 }, { x, y: y0, z: 3 }];
}

interface Building { gates: BuildingGate[] }

/** One real gate through buildBuildingGates (so entryCells and the punch are the shipped ones): portal `otherCellId` plus its stab list. */
function gateFor(poly: Vec3[], otherCellId: number, stabList: number[], complete = true): BuildingGate {
  const polysByPortal = new Map<number, Vec3[][]>([[0, [poly]]]);
  const gates = buildBuildingGates(
    [{ flags: 0x2, otherCellId, stabList }], polysByPortal, 16,
    () => makeGatePunch([poly]) ?? null,
    () => (complete ? 1 : -1),
  );
  expect(gates).toHaveLength(1);
  return gates[0];
}

/** A door at (5, 0, 0) (the doorway's hinge) with a box that fills the doorway: thin along x, 2 m along renderer Z, 3 m up. */
const FULL_BOX: DoorGeometry = { box: [-0.1, 0, 0, 0.1, 3, 2], seeThrough: false };

let nextGuid = 1;
/** A probe at rest closed unless `over` says otherwise. */
function probe(over: Partial<DoorProbe> = {}): DoorProbe {
  return {
    guid: nextGuid++, ethereal: false, motionKnown: true, pending: false, moving: false, substate: MOTION_OFF_LOW,
    pos: [5, 0, 0], quat: [0, 0, 0, 1], scale: 1, geometry: FULL_BOX, liveSeeThrough: false, ...over,
  };
}

/** A tracker over `gates`, updated once per call (one simulated frame). */
function run(gates: BuildingGate[], probes: DoorProbe[], tracker = new DoorTracker<BuildingGate>(), generation = 1) {
  tracker.update(probes, () => gates, generation, gateFootprintOf);
  return tracker;
}

/** Frames until `blocked` has the gate, at most `n`; the update count at the first block, or -1. */
function framesToBlock(gate: BuildingGate, probes: DoorProbe[], n = 6): number {
  const t = new DoorTracker<BuildingGate>();
  for (let f = 1; f <= n; f++) { run([gate], probes, t); if (t.blocked.has(gate)) return f; }
  return -1;
}

describe('door state (raw)', () => {
  const rest = { ethereal: false, motionKnown: true, pending: false, moving: false, substate: MOTION_OFF_LOW };
  it('closed only on positive evidence: Off, at rest, not ethereal, motion table loaded, nothing pending', () => {
    expect(doorRawClosed(rest)).toBe(true);
  });
  it.each([
    ['an On door', { substate: MOTION_ON_LOW }],
    ['a swing in progress', { moving: true }],
    ['an ethereal door (a swing, or a player holding it open)', { ethereal: true }],
    ['a door whose animation has not streamed in', { motionKnown: false }],
    ['a state still waiting for the animation', { pending: true }],
    ['a substate that is neither On nor Off', { substate: 0 }],
  ])('%s is open', (_n, over) => {
    expect(doorRawClosed({ ...rest, ...over })).toBe(false);
  });
});

describe('hysteresis: open at once, closed after DOOR_CLOSE_AFTER_FRAMES updates', () => {
  const gate = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
  it('blocks on the update the state has held DOOR_CLOSE_AFTER_FRAMES times, not before', () => {
    expect(DOOR_CLOSE_AFTER_FRAMES).toBe(2);
    expect(framesToBlock(gate, [probe()])).toBe(DOOR_CLOSE_AFTER_FRAMES);
  });
  it('opens on the first frame of an On motion or of a swing', () => {
    const d = probe();
    const t = new DoorTracker<BuildingGate>();
    run([gate], [d], t); run([gate], [d], t);
    expect(t.blocked.has(gate)).toBe(true);
    d.moving = true; // the first frame of a swing
    run([gate], [d], t);
    expect(t.blocked.has(gate)).toBe(false);
    d.moving = false; d.substate = MOTION_ON_LOW;
    run([gate], [d], t);
    expect(t.blocked.has(gate)).toBe(false);
  });
  it('a door that comes back to rest must hold closed again for the full count before it blocks', () => {
    const d = probe({ moving: true });
    const t = new DoorTracker<BuildingGate>();
    run([gate], [d], t);
    d.moving = false;
    run([gate], [d], t); // 1 closed update
    expect(t.blocked.has(gate)).toBe(false);
    run([gate], [d], t); // 2
    expect(t.blocked.has(gate)).toBe(true);
    d.ethereal = true; // a single ethereal frame resets the count
    run([gate], [d], t);
    d.ethereal = false;
    run([gate], [d], t);
    expect(t.blocked.has(gate)).toBe(false);
  });
  it('a door that leaves the world takes its block with it', () => {
    const d = probe();
    const t = new DoorTracker<BuildingGate>();
    run([gate], [d], t); run([gate], [d], t);
    expect(t.blocked.has(gate)).toBe(true);
    run([gate], [], t);
    expect(t.blocked.has(gate)).toBe(false);
  });
});

describe('pairing: a door pairs with the doorway it stands in', () => {
  const gate = gateFor(doorwayAt(5), 0x0100, [0x0101]);
  it('a gate with no door at all is never blocked (unpaired)', () => {
    expect(framesToBlock(gate, [])).toBe(-1);
  });
  it('a door far from the plane is not paired', () => {
    // 0.75 m is the plane tolerance: 3 m off the plane pairs with nothing
    const t = run([gate], [probe({ pos: [8, 0, 0] })]);
    expect(t.stats.pairedDoors).toBe(0);
    expect(framesToBlock(gate, [probe({ pos: [8, 0, 0] })])).toBe(-1);
  });
  it('a door outside the doorway bounds (beyond the 1 m margin) is not paired', () => {
    expect(run([gate], [probe({ pos: [5, 0, 6] })]).stats.pairedDoors).toBe(0); // renderer Z 6 > 2 + 1
    expect(run([gate], [probe({ pos: [5, 0, 2.9] })]).stats.pairedDoors).toBe(1); // inside the margin: paired
  });
  it('a gate whose punch is incomplete (a doorway polygon unresolved or skipped) is never paired, so never blocked', () => {
    const incomplete = gateFor(doorwayAt(5), 0x0100, [0x0101], false);
    expect(incomplete.punchComplete).toBe(false);
    expect(framesToBlock(incomplete, [probe()])).toBe(-1);
  });
  it('a gate whose doorway polygons do not share one plane is never paired', () => {
    const a = doorwayAt(5); const b = [{ x: 5, y: 0, z: 0 }, { x: 8, y: 0, z: 0 }, { x: 8, y: 0, z: 3 }]; // a second polygon in another plane
    const g = buildBuildingGates([{ flags: 0x2, otherCellId: 0x0100, stabList: [] }], new Map([[0, [a, b]]]), 16, () => makePunchOf([a, b]), () => 2)[0];
    expect(g.punchComplete).toBe(true);
    expect(gateFootprint({}, g.punch?.tris)).toBeNull();
    expect(framesToBlock(g, [probe()])).toBe(-1);
  });
});
function makePunchOf(polys: Vec3[][]) { return makeGatePunch(polys)!; }

describe('coverage: the closed doors must fill every vertex of the doorway', () => {
  const gate = gateFor(doorwayAt(5), 0x0100, [0x0101]);
  const half = (z0: number): DoorGeometry => ({ box: [-0.1, 0, z0, 0.1, 3, z0 + 1], seeThrough: false });
  it('one door narrower than the doorway does not block it', () => {
    expect(framesToBlock(gate, [probe({ geometry: half(0) })])).toBe(-1);
  });
  it('a door shorter than the doorway does not block it', () => {
    expect(framesToBlock(gate, [probe({ geometry: { box: [-0.1, 0, 0, 0.1, 2, 2], seeThrough: false } })])).toBe(-1);
  });
  it('two leaves that together cover the doorway block it', () => {
    expect(framesToBlock(gate, [probe({ geometry: half(0) }), probe({ pos: [5, 0, 1], geometry: half(0) })])).toBe(DOOR_CLOSE_AFTER_FRAMES);
  });
  it('a closed leaf plus an OPEN leaf does not block it, even when the closed leaf alone would cover the doorway', () => {
    expect(framesToBlock(gate, [probe(), probe({ pos: [5, 0, 1], substate: MOTION_ON_LOW })])).toBe(-1);
  });
  it('an open door that has never been seen closed still holds its gate open', () => {
    const t = new DoorTracker<BuildingGate>();
    const open = probe({ substate: MOTION_ON_LOW });
    for (let f = 0; f < 5; f++) run([gate], [probe({ guid: 900 }), open], t);
    expect(t.blocked.has(gate)).toBe(false);
  });
  it('the cover margin is 0.3 m: a door 0.25 m short of the top covers, 0.35 m short does not', () => {
    expect(framesToBlock(gate, [probe({ geometry: { box: [-0.1, 0, 0, 0.1, 2.75, 2], seeThrough: false } })])).toBe(DOOR_CLOSE_AFTER_FRAMES);
    expect(framesToBlock(gate, [probe({ geometry: { box: [-0.1, 0, 0, 0.1, 2.65, 2], seeThrough: false } })])).toBe(-1);
  });
  it('the root pose carries the box: a door turned a quarter about the vertical covers a doorway in the z = 5 plane, and scale stretches it', () => {
    // A doorway in the plane z = 5 (AC y = 5): AC polygon (0..2, 5, 0..3) -> renderer x 0..2, y 0..3, z 5.
    const side = [{ x: 0, y: 5, z: 0 }, { x: 2, y: 5, z: 0 }, { x: 2, y: 5, z: 3 }, { x: 0, y: 5, z: 3 }];
    const g = gateFor(side, 0x0100, [0x0101]);
    const s = Math.SQRT1_2;
    // FULL_BOX is thin along x and 2 m along z; turned 90 deg about +Y (q = (0, sin45, 0, cos45)) it is thin along z and 2 m along x (z -> x).
    const turned = probe({ pos: [0, 0, 5], quat: [0, s, 0, s] });
    expect(framesToBlock(g, [turned])).toBe(DOOR_CLOSE_AFTER_FRAMES);
    // not turned: its 2 m run along z leaves x uncovered
    expect(framesToBlock(g, [probe({ pos: [0, 0, 5] })])).toBe(-1);
    // half-size box at scale 2 covers; at scale 1 it does not
    const halfBox: DoorGeometry = { box: [-0.05, 0, 0, 0.05, 3, 1], seeThrough: false }; // turned: the z run 0..1 becomes x 0..1 at scale 1, 0..2 at scale 2
    expect(doorBoxGap(halfBox.box, [0, 0, 5], [0, s, 0, s], 1, 2, 3, 5)).toBeGreaterThan(0.3);
    expect(doorBoxGap(halfBox.box, [0, 0, 5], [0, s, 0, s], 2, 2, 3, 5)).toBeCloseTo(0, 6);
    expect(framesToBlock(g, [probe({ pos: [0, 0, 5], quat: [0, s, 0, s], scale: 2, geometry: halfBox })])).toBe(DOOR_CLOSE_AFTER_FRAMES);
    expect(framesToBlock(g, [probe({ pos: [0, 0, 5], quat: [0, s, 0, s], scale: 1, geometry: halfBox })])).toBe(-1);
  });
});

describe('see-through doors never block', () => {
  const gate = gateFor(doorwayAt(5), 0x0100, [0x0101]);
  it('a door whose surfaces are see-through (grate, portcullis: clip, alpha, translucent, additive) never blocks', () => {
    expect(framesToBlock(gate, [probe({ geometry: { ...FULL_BOX, seeThrough: true } })])).toBe(-1);
  });
  it('a door the server made translucent (live look) never blocks', () => {
    expect(framesToBlock(gate, [probe({ liveSeeThrough: true })])).toBe(-1);
  });
  it('a door whose Setup is not resident (geometry null) never blocks: unknown = open', () => {
    expect(framesToBlock(gate, [probe({ geometry: null })])).toBe(-1);
  });
  it('one see-through leaf among closed leaves keeps the gate open', () => {
    const t = new DoorTracker<BuildingGate>();
    const seeThru = probe({ pos: [5, 0, 1], geometry: { box: [-0.1, 0, 0, 0.1, 3, 1], seeThrough: true } });
    for (let f = 0; f < 4; f++) run([gate], [probe({ geometry: { box: [-0.1, 0, 0, 0.1, 3, 1], seeThrough: false } }), seeThru], t);
    expect(t.blocked.has(gate)).toBe(false);
  });
  it('SurfaceType bits: clip-map, translucent, alpha, inv-alpha and additive see through; solid, image and diffuse do not', () => {
    expect(surfaceSeeThrough(0x4)).toBe(true);
    expect(surfaceSeeThrough(0x10)).toBe(true);
    expect(surfaceSeeThrough(0x100)).toBe(true);
    expect(surfaceSeeThrough(0x200)).toBe(true);
    expect(surfaceSeeThrough(0x10000)).toBe(true);
    expect(surfaceSeeThrough(0x1)).toBe(false);
    expect(surfaceSeeThrough(0x2 | 0x20 | 0x10000000)).toBe(false);
  });
});

describe('resolveDoorGeometry reads a door Setup from the dat lookups', () => {
  /** One part, placed at (1, 2, 3) AC, with a GfxObj box (renderer axes) -0.1..0.1 x 0..3 x 0..2. */
  const setup = {
    parts: [0x01000001], defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
    placementFrames: new Map([[0x65, { frames: [{ origin: { x: 1, y: 2, z: 3 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]),
  } as never;
  const src = (over: Partial<DoorGeometrySource> = {}): DoorGeometrySource => ({
    setupOf: () => setup,
    gfxBox: (_id, out) => { out[0] = -0.1; out[1] = 0; out[2] = 0; out[3] = 0.1; out[4] = 3; out[5] = 2; return true; },
    gfxSurfaces: () => [0x08000001],
    surfaceType: () => 0x2,
    ...over,
  });
  it('the box is the part box carried by the placement frame (AC (1, 2, 3) is renderer (1, 3, 2))', () => {
    const g = resolveDoorGeometry(0x02000001, src())!;
    [0.9, 3, 2, 1.1, 6, 4].forEach((v, i) => expect(g.box[i]).toBeCloseTo(v, 5));
    expect(g.seeThrough).toBe(false);
  });
  it('a clip-mapped surface makes the door see-through', () => {
    expect(resolveDoorGeometry(0x02000001, src({ surfaceType: () => 0x4 | 0x2 }))!.seeThrough).toBe(true);
  });
  it('anything unreadable answers null (asked again later); a Setup with no drawn part answers null', () => {
    expect(resolveDoorGeometry(1, src({ setupOf: () => null }))).toBeNull();
    expect(resolveDoorGeometry(1, src({ gfxBox: () => null }))).toBeNull();
    expect(resolveDoorGeometry(1, src({ gfxSurfaces: () => null }))).toBeNull();
    expect(resolveDoorGeometry(1, src({ surfaceType: () => null }))).toBeNull();
    expect(resolveDoorGeometry(1, src({ gfxBox: () => false }))).toBeNull();
  });
});

describe('the leaf\'s `cover` rectangle: where drawn faces looking both ways fill the door\'s face (the indoor view\'s backdrop clip)', () => {
  const setup = {
    parts: [0x01000001], defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
    placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]),
  } as never;
  /** A flat face at x = `x` over y 0..h(z), z z0..z1 (renderer axes), two triangles; `flip` reverses the winding. */
  function face(x: number, z0: number, z1: number, y0: number, y1: number, flip: boolean, topAtZ1 = y1): number[][] {
    const a = [x, y0, z0], b = [x, y0, z1], c = [x, topAtZ1, z1], d = [x, y1, z0];
    return flip ? [[...a, ...c, ...b], [...a, ...d, ...c]] : [[...a, ...b, ...c], [...a, ...c, ...d]];
  }
  function coverOf(tris: number[][], doubleSided = false): number[] | null {
    const positions = tris.flat(), indices = tris.flatMap((_t, i) => [i * 3, i * 3 + 1, i * 3 + 2]);
    const xs = positions.filter((_v, i) => i % 3 === 0), ys = positions.filter((_v, i) => i % 3 === 1), zs = positions.filter((_v, i) => i % 3 === 2);
    const g = resolveDoorGeometry(1, {
      setupOf: () => setup,
      gfxBox: (_id, out) => { [Math.min(...xs), Math.min(...ys), Math.min(...zs), Math.max(...xs), Math.max(...ys), Math.max(...zs)].forEach((v, i) => { out[i] = v; }); return true; },
      gfxSurfaces: () => [0x08000001], surfaceType: () => 0x2,
      gfxMesh: () => ({ positions, indices, doubleSided: tris.map(() => doubleSided) }),
    })!;
    return g.cover ? Array.from(g.cover, (v) => Math.round(v * 1000) / 1000) : null;
  }
  it('a leaf with both faces filled: the whole face, thickness axis x', () => {
    expect(coverOf([...face(-0.05, 0, 2, 0, 3, false), ...face(0.05, 0, 2, 0, 3, true)])).toEqual([0, 0, 2, 0, 3, -0.05, 0.05]);
  });
  it('a knob in front of the leaf does not widen the depth range', () => {
    expect(coverOf([...face(-0.05, 0, 2, 0, 3, false), ...face(0.05, 0, 2, 0, 3, true), ...face(0.3, 0.8, 1, 1, 1.2, true)])!.slice(5)).toEqual([-0.05, 0.05]);
  });
  it('a face drawn from one side only hides nothing from the other: no rectangle', () => {
    expect(coverOf(face(0, 0, 2, 0, 3, false))).toBeNull();
    expect(coverOf(face(0, 0, 2, 0, 3, false), true)).toEqual([0, 0, 2, 0, 3, 0, 0]); // unless it draws from both sides
  });
  it('a gap in the middle of the leaf is left out of the rectangle', () => {
    const parts = [[0, 0.8], [1.2, 2]].flatMap(([z0, z1]) => [...face(-0.05, z0, z1, 0, 3, false), ...face(0.05, z0, z1, 0, 3, true)]);
    const c = coverOf(parts)!;
    expect(c[2] - c[1]).toBeLessThanOrEqual(0.8);
    expect(c[2] - c[1]).toBeGreaterThan(0.7);
  });
  it('a slanted top: the rectangle stops under the low corner side, never reaching outside the leaf', () => {
    const c = coverOf([...face(-0.05, 0, 2, 0, 3, false, 2), ...face(0.05, 0, 2, 0, 3, true, 2)])!;
    const [, , a1, , b1] = c;
    expect(c).toHaveLength(7);
    expect(b1).toBeLessThanOrEqual(3 - a1 / 2 + 1e-6);
    expect(b1).toBeGreaterThan(1.9);
  });
  it('a see-through leaf, or a source without triangles, has none', () => {
    expect(resolveDoorGeometry(1, { setupOf: () => setup, gfxBox: (_i, o) => { [0, 0, 0, 0.1, 3, 2].forEach((v, k) => { o[k] = v; }); return true; }, gfxSurfaces: () => [1], surfaceType: () => 0x2 })!.cover).toBeNull();
  });
});

describe('the tracker lists the doors of blocked gates for the indoor view', () => {
  it('a shut door of a blocked gate is listed once; an open one is not', () => {
    const gate = gateFor(doorwayAt(5), 0x0100, [0x0101]);
    const t = new DoorTracker<BuildingGate>();
    const door = probe();
    run([gate], [door], t); run([gate], [door], t);
    expect(t.blockedDoors.slice(0, t.blockedDoorCount)).toEqual([door]);
    door.moving = true;
    run([gate], [door], t);
    expect(t.blockedDoorCount).toBe(0);
  });
  it('poseMatches: the resting frames, or none, match; a swung part does not', () => {
    const at = (x: number, w = 1) => ({ origin: { x, y: 0, z: 0 }, orientation: { w, x: 0, y: 0, z: Math.sqrt(1 - w * w) } });
    expect(poseMatches(null, [at(0)])).toBe(true);
    expect(poseMatches([at(0.005)], [at(0)])).toBe(true);
    expect(poseMatches([at(0.1)], [at(0)])).toBe(false);
    expect(poseMatches([at(0, 0.9)], [at(0)])).toBe(false);
    expect(poseMatches([at(0)], [])).toBe(false);
  });
});

describe('the gate pass: a blocked gate keeps the doorway and its entry cell, drops the rooms behind it', () => {
  function block(gates: BuildingGate[], cells: number[]): { block: SurfaceCellBlock; reg: Map<number, SurfaceCellBlock> } {
    const meshes = new Map(cells.map((c) => [c, { visible: false }] as const));
    const b: SurfaceCellBlock = { meshes, stabSet: new Set(cells), gates };
    return { block: b, reg: new Map([[1, b]]) };
  }
  const visibleOf = (b: SurfaceCellBlock) => [...b.meshes].filter(([, m]) => m.visible).map(([c]) => c).sort((a, c) => a - c);

  it('buildBuildingGates records the entry cell: the portal\'s otherCellId, not its stab list', () => {
    const g = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    expect(g.cells.sort()).toEqual([0x0100, 0x0101, 0x0102]);
    expect(g.entryCells).toEqual([0x0100]);
  });
  it('not blocked: every cell of the gate draws (the rule is inert)', () => {
    const g = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    const { block: b, reg } = block([g], [0x0100, 0x0101, 0x0102, 0x0103]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set() });
    expect(visibleOf(b)).toEqual([0x0100, 0x0101, 0x0102]);
    expect(closedDoorStats.narrowedGates).toBe(0);
  });
  it('blocked: the entry cell and the punch stay, the rooms reached only through the gate are dropped', () => {
    const g = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    const { block: b, reg } = block([g], [0x0100, 0x0101, 0x0102, 0x0103]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set([g]) });
    expect(visibleOf(b)).toEqual([0x0100]);
    expect(g.punch!.visible).toBe(true);
    expect(closedDoorStats.narrowedGates).toBe(1);
    expect(closedDoorStats.droppedCells).toBe(2);
  });
  it('a building with another open doorway that reaches the same cells keeps them', () => {
    const closed = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    const other = gateFor(doorwayAt(-5), 0x0103, [0x0101]); // the second doorway also reaches room 0x0101
    const { block: b, reg } = block([closed, other], [0x0100, 0x0101, 0x0102, 0x0103]);
    const view: SurfaceView = { viewpoints: [{ x: 20, y: 1, z: 1 }, { x: -20, y: 1, z: 1 }], frustum: OPEN_FRUSTUM, closedDoorGates: new Set([closed]) };
    // the viewer is east, so only the east doorway is enterable: `other` faces +x too (flags 0x2) at x = -5, so it is enterable from x = 20 as well
    applySurfaceCellVisibility(reg, -1, new Set(), view);
    expect(visibleOf(b)).toEqual([0x0100, 0x0101, 0x0103]);
    expect(closed.punch!.visible).toBe(true);
    // the rule narrowed one gate; of the two cells it would have shut (0x0101, 0x0102) the other doorway holds 0x0101 open, so only 0x0102 stayed shut
    expect(closedDoorStats.narrowedGates).toBe(1);
    expect(closedDoorStats.droppedCells).toBe(1);
  });
  it('a closed doorway fully backed by an open one shuts nothing: narrowed 1, dropped 0 (a zero-effect pose reads vacuous, not a saving)', () => {
    const closed = gateFor(doorwayAt(5), 0x0100, [0x0101]);
    const other = gateFor(doorwayAt(-5), 0x0103, [0x0101, 0x0100]); // reaches both cells of the closed one
    const { block: b, reg } = block([closed, other], [0x0100, 0x0101, 0x0103]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set([closed]) });
    expect(visibleOf(b)).toEqual([0x0100, 0x0101, 0x0103]);
    expect(closedDoorStats.narrowedGates).toBe(1);
    expect(closedDoorStats.droppedCells).toBe(0);
  });
  it('the shared-cell union does not depend on gate order: the open doorway listed BEFORE the closed one still keeps the shared room', () => {
    const closed = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    const other = gateFor(doorwayAt(-5), 0x0103, [0x0101]);
    const { block: b, reg } = block([other, closed], [0x0100, 0x0101, 0x0102, 0x0103]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set([closed]) });
    expect(visibleOf(b)).toEqual([0x0100, 0x0101, 0x0103]);
  });
  it('a blocked gate that is closed by side or frustum stays closed: the rule never opens anything', () => {
    const closed = gateFor(doorwayAt(5), 0x0100, [0x0101]);
    const { block: b, reg } = block([closed], [0x0100, 0x0101]);
    applySurfaceCellVisibility(reg, -1, new Set(), { viewpoints: [{ x: -20, y: 1, z: 1 }], frustum: OPEN_FRUSTUM, closedDoorGates: new Set([closed]) });
    expect(visibleOf(b)).toEqual([]);
    expect(closed.punch!.visible).toBe(false);
    expect(closedDoorStats.narrowedGates).toBe(0);
  });
  it('the player\'s own cell and PVS still draw (the indoor rule is not narrowed)', () => {
    const closed = gateFor(doorwayAt(5), 0x0100, [0x0101, 0x0102]);
    const { block: b, reg } = block([closed], [0x0100, 0x0101, 0x0102]);
    applySurfaceCellVisibility(reg, 1, new Set([0x0102]), { ...VIEW, closedDoorGates: new Set([closed]) });
    expect(visibleOf(b)).toEqual([0x0100, 0x0102]);
  });
  it('a gate with no entry record (built by hand) is never narrowed', () => {
    const bare: BuildingGate = { cells: [0x0100, 0x0101], polys: [makeGatePortalPoly(doorwayAt(5), 0x2)!] };
    const { block: b, reg } = block([bare], [0x0100, 0x0101]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set([bare]) });
    expect(visibleOf(b)).toEqual([0x0100, 0x0101]);
  });
  it('a gate whose entryCells is empty (portal otherCellId not an interior index, stab list has interior cells) is never narrowed: it keeps every cell', () => {
    const noEntry: BuildingGate = { cells: [0x0100, 0x0101], entryCells: [], polys: [makeGatePortalPoly(doorwayAt(5), 0x2)!] };
    const { block: b, reg } = block([noEntry], [0x0100, 0x0101]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, closedDoorGates: new Set([noEntry]) });
    expect(visibleOf(b)).toEqual([0x0100, 0x0101]);
    expect(closedDoorStats.narrowedGates).toBe(0);
  });
  it('the far-interior rule still runs first: a gate it closes draws nothing, and is not counted as narrowed', () => {
    const g0 = gateFor(doorwayAt(5), 0x0100, [0x0101]);
    g0.interiorLod = { cx: 0, cy: 0, cz: 0, invScale: 1, levelHasPortals: [true, false], chain: {} as never };
    const { block: b, reg } = block([g0], [0x0100, 0x0101]);
    applySurfaceCellVisibility(reg, -1, new Set(), { ...VIEW, interiorLevel: () => 1, closedDoorGates: new Set([g0]) });
    expect(visibleOf(b)).toEqual([]);
    expect(interiorLodStats.closedGates).toBe(1);
    expect(closedDoorStats.narrowedGates).toBe(0);
  });
});

describe('the host: ClosedDoorGates over the real gate pass', () => {
  it('doors in, blocked set out: closed doors block the gate once the count holds, and the pairing is read per generation', () => {
    const gate = gateFor(doorwayAt(5), 0x0100, [0x0101]);
    const blocks = new Map<number, SurfaceCellBlock>([[1, { meshes: new Map(), stabSet: new Set(), gates: [gate] }]]);
    const door = probe();
    let reads = 0;
    const host = new ClosedDoorGates({
      collectDoors: (out, geometryOf) => { reads++; out.length = 0; out.push({ ...door, geometry: geometryOf(0x020000aa) }); },
      source: {
        setupOf: () => ({
          parts: [1], defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(),
          placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]),
        }) as never,
        gfxBox: (_id, out) => { out[0] = -0.1; out[1] = 0; out[2] = 0; out[3] = 0.1; out[4] = 3; out[5] = 2; return true; },
        gfxSurfaces: () => [0x08000001],
        surfaceType: () => 0x2,
      },
    });
    expect(host.update(blocks, 1).has(gate)).toBe(false);
    expect(host.update(blocks, 1).has(gate)).toBe(true);
    expect(host.stats.blockedGates).toBe(1);
    expect(host.stats.pairedDoors).toBe(1);
    expect(reads).toBe(2);
    // the rule off: the host forgets the door, so a return to ON needs the count again
    host.clear();
    expect(host.stats).toEqual({ doors: 0, closedDoors: 0, pairedDoors: 0, seeThroughDoors: 0, blockedGates: 0 });
    expect(host.update(blocks, 1).has(gate)).toBe(false);
    expect(host.update(blocks, 1).has(gate)).toBe(true);
  });
});

describe('the host read of the doors: ServerObjectManager.collectDoors', () => {
  const LB = 0xa9b40001;
  function create(som: ServerObjectManager, guid: number, flags: number, setupId = 0x02000abc): void {
    som.createObject({
      guid, name: 'Door', weenieClassId: 1, itemType: 0, setupId, motionTableId: 0, objectDescFlags: flags,
      position: { landblock: LB, x: 50, y: 45, z: 10, rw: 1, rx: 0, ry: 0, rz: 0 },
      physicsState: PhysicsState.Gravity, timestamps: [1, 1, 1, 1, 1, 1, 1, 1, 1],
      subPalettes: [], textureChanges: [], animPartChanges: [], objScale: 2, useRadius: 0.6,
    } as unknown as CreateObjectData);
  }
  /** An entity whose motion manager is the few fields the door read takes. */
  function entity(mm: { stance: number; motionsPending?: boolean; isHoldingForAnimation?: boolean; animationMissed?: boolean; activeMotionTable?: object | null }): AnimatedEntity {
    const e = new AnimatedEntity({} as DatDatabase);
    Object.defineProperty(e, 'motionManager', { value: { motionsPending: false, isHoldingForAnimation: false, animationMissed: false, activeMotionTable: {}, getPartTransforms: () => [], ...mm } });
    return e;
  }
  const geom: DoorGeometry = { box: [0, 0, 0, 1, 1, 1], seeThrough: false };

  it('reads only doors, with their raw motion state and the record\'s own pose arrays', () => {
    const { som } = makeSom({ numParts: 1 });
    create(som, 10, ObjectDescriptionFlag.Door);
    create(som, 11, 0); // not a door
    som.registerAnimatedEntity(10, entity({ stance: 0x4000000c }));
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    expect(out.map((p) => p.guid)).toEqual([10]);
    const p = out[0];
    expect(p.substate).toBe(MOTION_OFF_LOW);
    expect(p.motionKnown).toBe(true);
    expect(p.moving).toBe(false);
    expect(p.ethereal).toBe(false);
    expect(p.pending).toBe(false);
    expect(p.scale).toBe(2);
    expect(p.pos).toBe(som.getObject(10)!.record!.pos);
    expect(p.geometry).toBe(geom);
    expect(doorRawClosed(p)).toBe(true);
    expect(p.setupId).toBe(0x02000abc);
    expect(p.pose).toEqual([]); // the pose a door at rest is drawn with; a door that reads open hands none
  });
  it('an On door, a moving door, an ethereal door and a door with no animation read open', () => {
    const { som } = makeSom({ numParts: 1 });
    for (const g of [20, 21, 22, 23]) create(som, g, ObjectDescriptionFlag.Door);
    som.registerAnimatedEntity(20, entity({ stance: 0x4000000b }));
    som.registerAnimatedEntity(21, entity({ stance: 0x4000000c, motionsPending: true }));
    som.registerAnimatedEntity(22, entity({ stance: 0x4000000c }));
    som.getObject(22)!.physicsState |= PhysicsState.Ethereal;
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    const by = new Map(out.map((p) => [p.guid, p]));
    expect(doorRawClosed(by.get(20)!)).toBe(false);
    expect(doorRawClosed(by.get(21)!)).toBe(false);
    expect(doorRawClosed(by.get(22)!)).toBe(false);
    expect(doorRawClosed(by.get(23)!)).toBe(false); // no animated entity: unknown = open
  });
  it('a collision check holding the door open (CHECK_ETHEREAL, no Ethereal bit yet) reads open', () => {
    const { som } = makeSom({ numParts: 1 });
    create(som, 50, ObjectDescriptionFlag.Door);
    som.registerAnimatedEntity(50, entity({ stance: 0x4000000c }));
    som.getObject(50)!.checkEthereal = true;
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    expect(out[0].ethereal).toBe(true);
    expect(doorRawClosed(out[0])).toBe(false);
  });
  it('a guid that held a door and is reused by a non-door is not read as a door', () => {
    const { som } = makeSom({ numParts: 1 });
    create(som, 60, ObjectDescriptionFlag.Door);
    som.deleteObject(60);
    create(som, 60, 0);
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    expect(out).toHaveLength(0);
  });
  it('a door that is deleted is gone from the next read, and probes are reused', () => {
    const { som } = makeSom({ numParts: 1 });
    create(som, 30, ObjectDescriptionFlag.Door);
    create(som, 31, ObjectDescriptionFlag.Door);
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    expect(out).toHaveLength(2);
    const first = out[0];
    som.deleteObject(30);
    som.collectDoors(out, () => geom);
    expect(out.map((p) => p.guid)).toEqual([31]);
    expect(out[0]).toBe(first);
  });
  it('a record with a translucency or a hidden part reads see-through', () => {
    const { som } = makeSom({ numParts: 1 });
    create(som, 40, ObjectDescriptionFlag.Door);
    create(som, 41, ObjectDescriptionFlag.Door);
    som.getObject(41)!.record!.liveTranslucency = 0.5;
    const out: DoorProbe[] = [];
    som.collectDoors(out, () => geom);
    const by = new Map(out.map((p) => [p.guid, p]));
    expect(by.get(40)!.liveSeeThrough).toBe(false);
    expect(by.get(41)!.liveSeeThrough).toBe(true);
  });
});

describe('the pixel twin tool (tools/acgl2-doorclose-twin.ts)', () => {
  const pd = (n: number) => ({ n, maxD: 0, bbox: null });
  const sample = (over: Partial<DcSample> = {}): DcSample => ({
    ok: true, w: 4, h: 4, draws: { OFF: 100, ON: 80 }, renders: { OFF: 1, ON: 1, OFF2: 1, ON2: 1 },
    cmp: { onVsOff: pd(0), on2VsOff2: pd(0), offFloor: pd(0), onFloor: pd(0) }, camPinDelta: 0,
    stats: { OFF: { on: false, narrowedGates: 0, droppedCells: 0, doors: 3, closedDoors: 2, pairedDoors: 2, seeThroughDoors: 0, blockedGates: 0 }, ON: { on: true, narrowedGates: 2, droppedCells: 7, doors: 3, closedDoors: 2, pairedDoors: 2, seeThroughDoors: 0, blockedGates: 2 } },
    ...over,
  });
  it('a heading where ON equals OFF is the same and reports how many cells the rule kept shut (0 = vacuous there)', () => {
    expect(judgeHeading(sample())).toMatchObject({ trusted: true, differs: false, dropped: 7 });
    expect(judgeHeading(sample({ stats: { OFF: sample().stats.OFF, ON: { ...sample().stats.ON!, narrowedGates: 0, droppedCells: 0 } } }))).toMatchObject({ trusted: true, differs: false, dropped: 0 });
  });
  it('ON differing from OFF by more than the floor is a DIFFERS; within the floor it is not', () => {
    expect(judgeHeading(sample({ cmp: { onVsOff: pd(500), on2VsOff2: pd(500), offFloor: pd(0), onFloor: pd(0) } })).differs).toBe(true);
    expect(judgeHeading(sample({ cmp: { onVsOff: pd(30), on2VsOff2: pd(30), offFloor: pd(0), onFloor: pd(0) } })).differs).toBe(false);
  });
  it('a noisy repeat, a double world render, or a switch that did not take makes the heading untrusted', () => {
    expect(judgeHeading(sample({ cmp: { onVsOff: pd(0), on2VsOff2: pd(0), offFloor: pd(900), onFloor: pd(0) } })).trusted).toBe(false);
    expect(judgeHeading(sample({ renders: { OFF: 2, ON: 1, OFF2: 1, ON2: 1 } })).trusted).toBe(false);
    expect(judgeHeading(sample({ stats: { OFF: { ...sample().stats.OFF!, narrowedGates: 1 }, ON: sample().stats.ON } })).trusted).toBe(false);
  });
  /** The page task run in a vm over a fake game: the rule's and the cull's overrides as each arm sees them, and what is left behind. */
  function runTask(task: string, cull: boolean | null) {
    const seen: { arm: number; rule: boolean | null | undefined; cull: boolean | null | undefined }[] = [];
    const ov: { rule: boolean | null; cull: boolean | null } = { rule: null, cull };
    let renderCalls = 0;
    const limits: number[] = [];
    const gl = { drawingBufferWidth: 2, drawingBufferHeight: 2, RGBA: 1, UNSIGNED_BYTE: 2, readPixels: (_x: number, _y: number, _w: number, _h: number, _f: number, _t: number, buf: Uint8Array) => { buf.fill(ov.rule ? 7 : 9); } };
    const sm: Record<string, unknown> = { renderer: { getContext: () => gl }, cameraRecord: { pos: [0, 0, 0], quat: [0, 0, 0, 1] }, publishCameraPose: () => {}, render: () => { renderCalls++; } };
    const ctx: Record<string, unknown> = {};
    ctx.window = ctx; ctx.performance = { now: () => 0 }; ctx.Date = { now: () => 0 }; ctx.Math = Object.create(Math); ctx.requestAnimationFrame = () => 0;
    ctx.__twin = { loop: () => { (sm.render as () => void)(); seen.push({ arm: seen.length, rule: ov.rule, cull: ov.cull }); } };
    ctx.__ac = { sceneManager: sm, acgl2: { stats: { draws: 5 } } };
    ctx.acDebug = {
      setClosedDoorGate: (v?: boolean | null, limit?: number) => { if (v !== undefined) ov.rule = v; if (limit !== undefined) limits.push(limit); return { on: ov.rule ?? true, override: ov.rule, narrowedGates: ov.rule === false ? 0 : 2, droppedCells: 4, doors: 1, closedDoors: 1, pairedDoors: 1, seeThroughDoors: 0, blockedGates: 2, blocked: [{ index: 0, centre: [1, 2, 3], cells: 3, entryCells: 1, gap: 0.1 }, { index: 1, centre: [4, 5, 6], cells: 2, entryCells: 1, gap: 0 }] }; },
      setDoorwayCull: (v?: boolean | null) => { if (v !== undefined) ov.cull = v; return { override: ov.cull }; },
    };
    vm.createContext(ctx);
    const out = vm.runInContext(task, ctx) as DcSample;
    return { out, seen, ov, renderCalls, limits };
  }
  it('the page task renders OFF, ON, OFF2, ON2 with the rule flipped per arm and the doorway cull forced off, reads the counters, and restores both overrides', () => {
    const r = runTask(sampleDoorcloseTask(1, 'false'), null);
    expect(r.out.ok).toBe(true);
    // 1 warm frame + 1 captured frame per arm, in order OFF, ON, OFF2, ON2
    expect(r.seen.map((x) => x.rule)).toEqual([false, false, true, true, false, false, true, true]);
    expect(r.seen.every((x) => x.cull === false)).toBe(true);
    expect(r.out.stats.OFF!.narrowedGates).toBe(0);
    expect(r.out.stats.ON!.narrowedGates).toBe(2);
    expect(r.out.renders).toEqual({ OFF: 1, ON: 1, OFF2: 1, ON2: 1 });
    expect(r.out.cmp.onVsOff!.n).toBeGreaterThan(0); // the fake paints ON and OFF differently
    expect(r.out.cmp.offFloor!.n).toBe(0);
    expect(r.ov).toEqual({ rule: null, cull: null });
  });
  it('--bisect renders with only the first k blocked gates acting, k = 1..n, compares each with OFF, and hands the limit back', () => {
    const r = runTask(sampleDoorcloseTask(0, 'false', true), null);
    expect(r.out.bisect!.map((b) => b.limit)).toEqual([1, 2]);
    expect(r.out.blocked!.map((g) => g.gap)).toEqual([0.1, 0]);
    expect(r.limits).toEqual([-1, 1, 2, -1, -1]); // the report call, k = 1, k = 2, the reset, the finally
    const none = runTask(sampleDoorcloseTask(0, 'false', false), null);
    expect(none.out.bisect).toBeUndefined();
  });
  it('with --doorwaycull default the cull override is handed back (null) in every arm', () => {
    const r = runTask(sampleDoorcloseTask(0, 'null'), true);
    expect(r.seen.every((x) => x.cull === null)).toBe(true);
    expect(r.ov).toEqual({ rule: null, cull: true });
  });
});

describe('the live reports: the worst door gap of a blocked gate, and the limit the twin bisects with', () => {
  const gateA = gateFor(doorwayAt(5), 0x0100, [0x0101]);
  const gateB = gateFor(doorwayAt(5, 10), 0x0108, [0x0109]);
  it('a blocked gate reports the worst doorway vertex distance outside the closed doors (0.25 m short of the top reads 0.25)', () => {
    const t = new DoorTracker<BuildingGate>();
    const d = probe({ geometry: { box: [-0.1, 0, 0, 0.1, 2.75, 2], seeThrough: false } });
    run([gateA], [d], t); run([gateA], [d], t);
    expect(t.blocked.has(gateA)).toBe(true);
    expect(t.gaps.get(gateA)).toBeCloseTo(0.25, 6);
    const exact = new DoorTracker<BuildingGate>();
    const e = probe();
    run([gateA], [e], exact); run([gateA], [e], exact);
    expect(exact.gaps.get(gateA)).toBe(0);
  });
  it('ClosedDoorGates.limit lets only the first N blocked gates act, and describeBlocked names them in that order', () => {
    const blocks = new Map<number, SurfaceCellBlock>([[1, { meshes: new Map(), stabSet: new Set(), gates: [gateA, gateB] }]]);
    const doors = [probe({ pos: [5, 0, 0] }), probe({ pos: [5, 0, 10] })];
    const host = new ClosedDoorGates({
      collectDoors: (out, geometryOf) => { out.length = 0; for (const d of doors) out.push({ ...d, geometry: geometryOf(1) }); },
      source: {
        setupOf: () => ({ parts: [1], defaultScale: [], parentIndex: [], holdingLocations: new Map(), connectionPoints: new Map(), placementFrames: new Map([[0x65, { frames: [{ origin: { x: 0, y: 0, z: 0 }, orientation: { w: 1, x: 0, y: 0, z: 0 } }] }]]) }) as never,
        gfxBox: (_id, out) => { out[0] = -0.1; out[1] = 0; out[2] = 0; out[3] = 0.1; out[4] = 3; out[5] = 2; return true; },
        gfxSurfaces: () => [], surfaceType: () => 0,
      },
    });
    host.update(blocks, 1);
    expect([...host.update(blocks, 1)]).toEqual([gateA, gateB]);
    const desc = host.describeBlocked();
    expect(desc.map((g) => g.index)).toEqual([0, 1]);
    expect(desc[0]).toMatchObject({ cells: 2, entryCells: 1, gap: 0 });
    // the punch centre is the polygon's mean in the renderer frame: AC (5, 0..2, 0..3) -> x 5, y 0..3, z 0..2; the fan repeats vertices, so check the plane and range only
    expect(desc[0].centre[0]).toBeCloseTo(5, 2);
    host.limit = 1;
    expect([...host.update(blocks, 1)]).toEqual([gateA]);
    host.limit = 0;
    expect(host.update(blocks, 1).size).toBe(0);
    host.limit = Infinity;
    expect(host.update(blocks, 1).size).toBe(2);
  });
});

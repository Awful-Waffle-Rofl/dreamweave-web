/**
 * The production feed of the indoor backdrop clip's openings (dat-free): a REAL cell goes through CellLib / CellLoader (the dat reads stubbed), and the window and hole boxes
 * the clip uses are the ones CellLoader registered, not ones a test injected. What it pins is the consumer: a landscape part that shows only through the cell's window (a
 * see-through surface) or its hole (an untextured non-portal polygon) stays listed by World.cull, and a part the opening does not show is not. Deleting the registration
 * in CellLoader.loadCell, or CellLib's see-through selection, must turn these red (the golden tests inject boxes themselves and would stay green).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, BLOCK_SIZE, CellLib, CellLoader, ModelLib, WorldLoader, type CellData } from '../packages/acgl2/src/index.js';
import type { CellStruct } from '../packages/dat-parser/src/file-types/Environment.js';
import type { DatFileSource } from '../packages/dat-parser/src/RangedDat.js';
import { CellIdSet, CellRects, IndoorViewRecord } from '@ac/world-geom/records/cellVisibility.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame } from './_harness/acgl2WorldRig.ts';
import { sceneCamera } from './_harness/backdropClipScene.ts';

const NO_DAT: DatFileSource = { getFileData: () => null, hasFile: () => false };
const CELL = 0xa9b40101;
const BLOCK_KEY = 0xa9b4;
const FLOOR = 0x08000001, WINDOW = 0x0800000a, HOLE = 0x08000009;
const Q_ID = { w: 1, x: 0, y: 0, z: 0 };

type V = { origin: { x: number; y: number; z: number }; normal: { x: number; y: number; z: number }; uvs: Array<{ u: number; v: number }> };
const vtx = (x: number, y: number, z: number): V => ({ origin: { x, y, z }, normal: { x: 0, y: 0, z: 1 }, uvs: [{ u: x, v: y }] });
const poly = (vertexIndices: number[], posSurface: number) =>
  ({ stippling: 0, sidesType: 0, posSurface, negSurface: 0, vertexIndices, posUVIndices: vertexIndices.map(() => 0), negUVIndices: [] as number[] });

/** A 4 x 4 x 3 room: a floor, a window (polygon 31, surface index 2, on the y = 4 wall, x 1..3, z 0.5..2.5), a hole (polygon 30, the untextured surface index 1, on the x = 4 wall, y 1..3) and a door (polygon 24, a portal). */
function windowRoom(): CellData {
  const vertices = new Map<number, V>([
    [0, vtx(0, 0, 0)], [1, vtx(4, 0, 0)], [2, vtx(4, 4, 0)], [3, vtx(0, 4, 0)],
    [20, vtx(1, 4, 0.5)], [21, vtx(3, 4, 0.5)], [22, vtx(3, 4, 2.5)], [23, vtx(1, 4, 2.5)],
    [30, vtx(4, 1, 0.5)], [31, vtx(4, 3, 0.5)], [32, vtx(4, 3, 2.5)], [33, vtx(4, 1, 2.5)],
    [40, vtx(0, 1, 0.5)], [41, vtx(0, 3, 0.5)], [42, vtx(0, 3, 2.5)], [43, vtx(0, 1, 2.5)],
  ]);
  const polygons = new Map<number, ReturnType<typeof poly>>([
    [1, poly([0, 1, 2, 3], 0)], [31, poly([20, 21, 22, 23], 2)], [30, poly([30, 31, 32, 33], 1)], [24, poly([40, 41, 42, 43], 0)],
  ]);
  return {
    cellStruct: { vertexArray: { vertices }, polygons } as unknown as CellStruct,
    source: { surfaces: [FLOOR, HOLE, WINDOW], position: { origin: { x: 10, y: 10, z: 0 }, orientation: Q_ID }, cellPortals: [{ polygonId: 24, otherCellId: 0x0102 }], staticObjects: [] },
  } as CellData;
}

/** A ModelLib with its dat reads replaced: the hole surface is untextured; the window surface blends (its binding reports the alpha list). */
class StubLib extends ModelLib {
  override surfaceIsTexturedId(surfaceId: number): boolean { return surfaceId !== HOLE; }
  override surfaceBinding(surfaceId: number, clamp: boolean): ReturnType<ModelLib['surfaceBinding']> {
    const b = super.surfaceBinding(surfaceId, clamp);
    return surfaceId === WINDOW ? { ...b, list: 'alpha' } : b;
  }
}

function rig() {
  const fake = createFakeGl();
  const a = new Acgl2({ gl: fake.gl });
  expect(a.finishPrograms()).toBeNull();
  const lib = new StubLib({ portal: NO_DAT }, a.arena!, a.textures!, a.surfaces!);
  const w = a.world!;
  w.store = lib;
  const cellLib = new CellLib(lib, { cell: NO_DAT, portal: NO_DAT }, w);
  const loader = new WorldLoader(w, lib, { cell: NO_DAT, portal: NO_DAT, region: null as never }, a.arena!);
  const cl = new CellLoader(w, lib, cellLib, { read: (id) => (id === CELL ? windowRoom() : null) }, loader);
  return { a, w, lib, cl };
}

type Vec = [number, number, number];
const apply = (m: ArrayLike<number>, p: Vec): Vec => [m[0] * p[0] + m[4] * p[1] + m[8] * p[2] + m[12], m[1] * p[0] + m[5] * p[1] + m[9] * p[2] + m[13], m[2] * p[0] + m[6] * p[1] + m[10] * p[2] + m[14]];
const centre = (b: ArrayLike<number>): Vec => [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, (b[2] + b[5]) / 2];
const norm = (v: Vec): Vec => { const l = Math.hypot(v[0], v[1], v[2]); return [v[0] / l, v[1] / l, v[2] / l]; };

/** A loaded cell, its window and hole centres in world, the eye in the room's middle (world), and one landscape part per probe position. */
function scene() {
  const r = rig();
  expect(r.cl.loadCell(CELL)).toBe(true);
  const boxes = r.w.backdrop.cellBoxes(CELL);
  expect(boxes).not.toBeNull();
  const world = boxes!.world;
  const eye = apply(world, [2, 1.5, 2]); // the room's middle at eye height (cell-local render axes: x, up, y)
  const window = apply(world, centre(boxes!.seeThrough!));
  const hole = apply(world, centre(boxes!.holes!));
  return { r, boxes: boxes!, eye, window, hole };
}

/** A pose looking from `eye` at `target`, in the three (render) coordinates the cull uses. */
function lookAt(eye: Vec, target: Vec) {
  const d = norm([target[0] - eye[0], target[1] - eye[1], target[2] - eye[2]]);
  // sceneCamera takes AC axes: (x, y) = render (x, z), height = render y; its direction is (cos yaw cos pit, sin pit, sin yaw cos pit) in render axes.
  return sceneCamera({ name: 'probe', ex: eye[0], ey: eye[2], ez: eye[1], yawDeg: Math.atan2(d[2], d[0]) * 180 / Math.PI, pitchDeg: Math.asin(d[1]) * 180 / Math.PI });
}

/** One fresh cull of the loaded cell from `eye` towards `target`, with a landscape part at `at` for each entry of `parts`; answers whether each part is listed. */
function listed(s: ReturnType<typeof scene>, target: Vec, parts: Vec[], on = true): boolean[] {
  const { r } = s;
  const slot = r.w.slotOf(CELL);
  expect(slot).toBeGreaterThanOrEqual(0);
  const geom = { positions: new Float32Array([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1]), normals: new Float32Array([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0]), uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]), indices: Uint32Array.from([0, 1, 2, 0, 2, 3]), surfaceIndices: [0, 0], doubleSided: [false, false] };
  const rows = parts.map((p) => {
    const { chain } = r.lib.addCellObject(geom, [FLOOR]);
    return r.w.addPart(slot, chain, new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, p[0], p[1], p[2], 1]), p[0], p[1], p[2]);
  });
  const rec = new IndoorViewRecord();
  const cellAt = (): number => CELL; // every point is in the one room
  rec.set(BLOCK_KEY, new Set([0x101]), 0x101, new Map([[0x101, []]]), [], cellAt);
  const drawn = new CellIdSet(); drawn.add(CELL);
  const rects = new CellRects(); rects.set(CELL, -1, -1, 1, 1);
  r.a.setCellFrame({ mode: 1, frameNo: 1, landscape: true, drawn, rects, openGate: new CellIdSet(), pool: new CellIdSet(), indoor: rec });
  r.a.setBackdropClip(on);
  const cam = lookAt(s.eye, target);
  const f = frame([s.eye[0], s.eye[1], s.eye[2]]);
  f.view = cam.view; f.proj = cam.proj; f.cameraPos = cam.cameraPos;
  r.w.cull(f);
  const fill = (r.w as unknown as { fill: { visible(i: number): boolean } }).fill;
  return rows.map((i) => fill.visible(i));
}

const along = (eye: Vec, to: Vec, dist: number): Vec => { const d = norm([to[0] - eye[0], to[1] - eye[1], to[2] - eye[2]]); return [eye[0] + d[0] * dist, eye[1] + d[1] * dist, eye[2] + d[2] * dist]; };
const behind = (eye: Vec, to: Vec, dist: number): Vec => along(eye, to, -dist);

describe('the clip reads the openings CellLoader registered', () => {
  it('a loaded cell registers its window (a see-through surface) and its hole (an untextured non-portal polygon) as cell-local boxes, and unloading drops them', () => {
    const { r, boxes } = scene();
    // Cell-local render axes (x, up, y): the window is the y = 4 wall, x 1..3, z 0.5..2.5; the hole the x = 4 wall, y 1..3, z 0.5..2.5.
    expect(Array.from(boxes.seeThrough!)).toEqual([1, 0.5, 4, 3, 2.5, 4]);
    expect(Array.from(boxes.holes!)).toEqual([4, 0.5, 1, 4, 2.5, 3]);
    expect(r.w.backdrop.cellCount).toBe(1);
    r.cl.unloadCell(CELL);
    expect(r.w.backdrop.cellBoxes(CELL)).toBeNull();
    expect(r.w.backdrop.cellCount).toBe(0);
  });

  it('a landscape part visible only through the window stays listed; the same distance behind the camera is not listed', () => {
    const s = scene();
    const ahead = along(s.eye, s.window, 15), back = behind(s.eye, s.window, 15);
    const [through, decoy] = listed(s, s.window, [ahead, back]);
    expect(s.r.w.backdrop.active).toBe(true);
    expect(s.r.w.backdrop.stats.openings).toBeGreaterThanOrEqual(1);
    expect(through).toBe(true);
    expect(decoy).toBe(false);
  });

  it('a landscape part visible only through the hole stays listed too', () => {
    const s = scene();
    const [through, decoy] = listed(s, s.hole, [along(s.eye, s.hole, 15), behind(s.eye, s.hole, 15)]);
    expect(s.r.w.backdrop.active).toBe(true);
    expect(through).toBe(true);
    expect(decoy).toBe(false);
  });

  it('control: with the switch off the same part is listed', () => {
    const s = scene();
    const [through] = listed(s, s.window, [along(s.eye, s.window, 15)], false);
    expect(through).toBe(true);
  });
});

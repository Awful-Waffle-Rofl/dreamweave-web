/**
 * acgl2 per-part object lights through the cell cull (A3.4 x A4.1 list fill), dat-free: what `World.cullCells` hands the shader for a stab of a drawn env cell.
 *
 * The cull is the list fill's (`ListFill`, the fresh-stamp and claimed branches of `cullCells`): the per-part pick has to run in the branch that sets the light set,
 * and a part the LANDSCAPE walk claimed is drawn by the landscape pass (sun only, retail's useSunlightSet(1)) and keeps no set. The scene is the list-fill rig; the
 * lights are real (the viewer light is the one dynamic light, Acgl2's own picker reads it), and the assertion decodes the Lights block the way the shader will.
 */
import { describe, expect, it } from 'vitest';
import { DYNAMIC_LIGHT_BUDGET, PART_CELL_MESH, PIPE_MESH_OPAQUE, REC_INTS, REC_PART, type CellFrameInput } from '../packages/acgl2/src/index.js';
import { LIGHTS_OFFSET, LIGHT_BYTES, LIGHT_SETS_OFFSET, LIGHT_SET_BYTES, LIGHT_SET_OBJECT_BASE, LIGHT_SET_SIZE } from '../packages/acgl2/src/gl/Lights.js';
import { PIPE_OF, addChain, addMesh, frame, listRig, matrix, type ListRig } from './_harness/acgl2ListRig.ts';

const BX = 0x0a, BY = 0x0b;
const BLOCK = (BX << 24 | BY << 16) >>> 0;
const OX = BX * 192, OZ = BY * 192;
const CAM: [number, number, number] = [OX + 12, 2, OZ + 1];
const o = PIPE_OF.o;

function cellFrameOf(ids: number[], landscape: boolean): CellFrameInput {
  const set = (v: number[]): { ids: Uint32Array; count: number; has: (id: number) => boolean } => {
    const a = new Uint32Array(64);
    v.forEach((x, i) => { a[i] = x; });
    return { ids: a, count: v.length, has: (id: number) => v.includes(id) };
  };
  return { mode: 1, frameNo: 1, landscape, drawn: set(ids), rects: { ids: new Uint32Array(0), vals: new Float64Array(0), count: 0 }, openGate: { ids: new Uint32Array(0), count: 0 }, pool: set(ids) };
}

/** The dynamic lights (world positions) of the light set channel a part row carries, and the channel itself. */
function channelOf(r: ListRig, row: number): { ch: number; lights: Array<[number, number, number]>; isStatic: boolean[] } {
  const ch = r.a.parts!.tex.shadow[row * 16 + 13];
  const set = ch >= LIGHT_SET_OBJECT_BASE - 1 ? ch - LIGHT_SET_OBJECT_BASE : ch;
  const lights: Array<[number, number, number]> = [], isStatic: boolean[] = [];
  if (set < 0) return { ch, lights, isStatic };
  const t = r.a.lightTable;
  const f32 = new Float32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
  const i32 = new Int32Array(t.bytes.buffer, t.bytes.byteOffset, t.bytes.byteLength >> 2);
  const base = (LIGHT_SETS_OFFSET + set * LIGHT_SET_BYTES) >> 2;
  for (let k = 0; k < LIGHT_SET_SIZE; k++) {
    const li = i32[base + k];
    if (li < 0) continue;
    const p = (LIGHTS_OFFSET + li * LIGHT_BYTES) >> 2;
    lights.push([f32[p] + CAM[0], f32[p + 1] + CAM[1], f32[p + 2] + CAM[2]]);
    isStatic.push(f32[p + 7] === 1);
  }
  return { ch, lights, isStatic };
}

/**
 * What the SHADER reads for a part: its set decoded from the Lights block as last uploaded to the GL buffer (`bufferSubData`), not from the CPU table. The cell program
 * ignores a set index at or past the uploaded set count (`set < u_lightCount.y`), so a set the CPU table holds but the buffer does not reads as no lights.
 */
function uploadedChannelOf(r: ListRig, row: number): { ch: number; setCount: number; lights: Array<[number, number, number]> } {
  const ch = r.a.parts!.tex.shadow[row * 16 + 13];
  const set = ch >= LIGHT_SET_OBJECT_BASE - 1 ? ch - LIGHT_SET_OBJECT_BASE : ch;
  const ubo = (r.a as unknown as { lights: { buffer: unknown } }).lights.buffer;
  const bytes = r.fake.bufferBytes(ubo)!;
  const f32 = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
  const i32 = new Int32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength >> 2);
  const lightCount = i32[0], setCount = i32[1];
  const lights: Array<[number, number, number]> = [];
  if (set < 0 || set >= setCount) return { ch, setCount, lights };
  const base = (LIGHT_SETS_OFFSET + set * LIGHT_SET_BYTES) >> 2;
  for (let k = 0; k < LIGHT_SET_SIZE; k++) {
    const li = i32[base + k];
    if (li < 0 || li >= lightCount) break;
    const p = (LIGHTS_OFFSET + li * LIGHT_BYTES) >> 2;
    lights.push([f32[p] + CAM[0], f32[p + 1] + CAM[1], f32[p + 2] + CAM[2]]);
  }
  return { ch, setCount, lights };
}

describe('per-part object lights through the cell cull', () => {
  const VIEWER: [number, number, number] = [OX + 12, 4, OZ + 5];
  const place = (r: ListRig, cell: number, z: number, flags: number, extra: number[] | null = null): number =>
    r.w.addCellPart(cell, addChain(r, [addMesh(r, [o], { radius: 0.5 })]), matrix(OX + 12, 2, z), OX + 12, 2, z, flags, -1, extra);

  it('a stab near the viewer light gets the set with that light, a far stab (out of its reach) the no-set channel, the cell mesh the dynamic-light set', () => {
    const r = listRig();
    const CELL = (BLOCK | 0x100 | 1) >>> 0;
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    const mesh = place(r, CELL, CAM[2] + 4, PART_CELL_MESH);
    const near = place(r, CELL, OZ + 5.5, 0);
    const far = place(r, CELL, OZ + 5 + 60, 0);
    r.a.setCellFrame(cellFrameOf([CELL], false));
    r.a.setViewerLight(true, VIEWER[0], VIEWER[1], VIEWER[2], 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frame(CAM));
    const n = channelOf(r, near), f = channelOf(r, far), m = channelOf(r, mesh);
    expect(n.ch, 'the stab near the light picked a set of its own').toBeGreaterThanOrEqual(LIGHT_SET_OBJECT_BASE);
    expect(n.lights.length).toBe(1);
    expect(Math.hypot(n.lights[0][0] - VIEWER[0], n.lights[0][1] - VIEWER[1], n.lights[0][2] - VIEWER[2])).toBeLessThan(0.01);
    expect(n.isStatic).toEqual([false]);
    expect(f.ch, 'the far stab: no light reaches it').toBe(LIGHT_SET_OBJECT_BASE - 1);
    expect(f.lights.length).toBe(0);
    expect(m.ch, 'the cell mesh is not picked per part: it takes the dynamic-light set (a cell-mesh channel, < the object base)').toBeLessThan(LIGHT_SET_OBJECT_BASE - 1);
    expect(m.lights.length).toBe(1);
  });

  it('a stab filed in two drawn cells (found twice) keeps its per-part pick, not the cell fallback set', () => {
    const r = listRig();
    const A = (BLOCK | 0x100 | 1) >>> 0, B = (BLOCK | 0x100 | 2) >>> 0;
    const slot = r.w.ensureCellBlock(BLOCK);
    expect(r.w.openCell(A, slot)).toBe(true);
    expect(r.w.openCell(B, slot)).toBe(true);
    // Out of the viewer light's reach: the per-part pick is the no-set channel, while a cell's FALLBACK set still holds the viewer light (dynamic lights are always in it).
    // A second visit that overwrote the part with the cell set would read channel >= the object base with one light; only the per-part pick reads 255.
    const stab = place(r, A, OZ + 5 + 60, 0, [B]);
    r.a.setCellFrame(cellFrameOf([A, B], false));
    r.a.setViewerLight(true, VIEWER[0], VIEWER[1], VIEWER[2], 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frame(CAM));
    const s = channelOf(r, stab);
    expect(s.ch, 'the stab found in two cells keeps the per-part pick (no light reaches it), not the cell fallback set').toBe(LIGHT_SET_OBJECT_BASE - 1);
    expect(s.lights.length).toBe(0);
  });

  it('a part the LANDSCAPE walk claimed is drawn once, by the landscape pass (the mesh program: sun only) and takes no light set', () => {
    const r = listRig();
    const slot = r.w.addBlock(BLOCK);
    const CELL = (BLOCK | 0x100 | 1) >>> 0;
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    const i = r.w.addPart(slot, addChain(r, [addMesh(r, [o], { radius: 0.5 })]), matrix(OX + 12, 2, OZ + 5.5), OX + 12, 2, OZ + 5.5);
    r.w.addCellPart(CELL, addChain(r, [addMesh(r, [o])]), matrix(OX + 12, 2, CAM[2] + 4), OX + 12, 2, CAM[2] + 4, PART_CELL_MESH);
    r.w.dynLinkCell(CELL, i); // the part is in the grid AND in the env cell's list
    r.a.setCellFrame(cellFrameOf([CELL], true));
    r.a.setViewerLight(true, VIEWER[0], VIEWER[1], VIEWER[2], 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frame(CAM));
    const mine: number[] = [];
    for (let k = 0; k < r.w.opaqueCount; k++) if (r.w.opaqueList[k * REC_INTS + REC_PART] === i) mine.push(k);
    expect(mine.length, 'drawn once').toBe(1);
    expect(r.w.opaqueList[mine[0] * REC_INTS]).toBe(PIPE_MESH_OPAQUE);
    expect(channelOf(r, i).lights.length, 'the landscape pass reads no light set').toBe(0);
  });
  it('a set the cull picks for a stab reaches the GL buffer: the Lights block is uploaded after the cull, not before it (2026-12-13 dark hub objects)', () => {
    const r = listRig();
    const CELL = (BLOCK | 0x100 | 1) >>> 0;
    expect(r.w.openCell(CELL, r.w.ensureCellBlock(BLOCK))).toBe(true);
    place(r, CELL, CAM[2] + 4, PART_CELL_MESH);
    // Two dynamic lights: the viewer light, and an object's light 40 m away. The cell mesh set and every drawn cell's fallback set hold both (made before the cull);
    // a stab beside the far light picks ONLY that light, a set of its own that only the cull makes.
    const FAR: [number, number, number] = [OX + 12, 2, OZ + 45];
    (r.a as unknown as { serverObjects: unknown }).serverObjects = {
      collectLights: (_pool: unknown, _os: unknown, od: { add(x: number, y: number, z: number, cr: number, cg: number, cb: number, i: number, f: number, rx: number, ry: number, rz: number): void }) => {
        od.add(FAR[0], FAR[1], FAR[2], 1, 0.5, 0.25, 1, 4, FAR[0], FAR[1], FAR[2]);
      },
    };
    const stab = place(r, CELL, FAR[2] + 1, 0);
    r.a.setCellFrame(cellFrameOf([CELL], false));
    r.a.setViewerLight(true, VIEWER[0], VIEWER[1], VIEWER[2], 1, 1, 1, 2.25, 10);
    r.a.beginFrame(frame(CAM));
    const cpu = channelOf(r, stab);
    expect(cpu.lights.length, 'the CPU table: the stab picked the far light alone').toBe(1);
    const gpu = uploadedChannelOf(r, stab);
    expect(gpu.ch - LIGHT_SET_OBJECT_BASE, 'the stab set index is inside the uploaded set count').toBeLessThan(gpu.setCount);
    expect(gpu.lights.length, 'the uploaded block holds the stab set').toBe(1);
    expect(Math.hypot(gpu.lights[0][0] - FAR[0], gpu.lights[0][1] - FAR[1], gpu.lights[0][2] - FAR[2])).toBeLessThan(0.01);
  });
});

describe('a hall of dynamic lights (the Drift network): the list budget and the per-cell geometry sets', () => {
  const SPACING = 12, FALLOFF = 4; // range 6 m: a cell box 5 m either side of its light sees its own light and not the neighbour's (7 m off the box edge)
  const LX = OX + 12;
  const zOf = (i: number): number => OZ + 5 + SPACING * i;
  type OdList = { add(x: number, y: number, z: number, cr: number, cg: number, cb: number, i: number, f: number, rx: number, ry: number, rz: number): void };
  /** A hall of `n` cells in a line along +z, a light of the server objects at each cell's centre; the mesh gets a 10 x 4 x 10 m box unless `noBoxFrom` says otherwise. */
  function hall(n: number, lit: number = n, noBoxFrom = n): { r: ListRig; meshes: number[] } {
    const r = listRig();
    const slot = r.w.ensureCellBlock(BLOCK);
    const cells: number[] = [], meshes: number[] = [];
    for (let i = 0; i < n; i++) {
      const cell = (BLOCK | 0x100 | (i + 1)) >>> 0;
      expect(r.w.openCell(cell, slot)).toBe(true);
      const m = addMesh(r, [o], { radius: 6 });
      if (i < noBoxFrom) Object.assign(r.meshes[m] as unknown as Record<string, number>, { bx0: -5, bx1: 5, by0: -2, by1: 2, bz0: -5, bz1: 5 });
      meshes.push(r.w.addCellPart(cell, addChain(r, [m]), matrix(LX, 2, zOf(i)), LX, 2, zOf(i), PART_CELL_MESH));
      cells.push(cell);
    }
    (r.a as unknown as { serverObjects: unknown }).serverObjects = {
      collectLights: (_pool: unknown, _os: unknown, od: OdList) => { for (let i = 0; i < lit; i++) od.add(LX, 2, zOf(i), 1, 0.5, 0.25, 1, FALLOFF, LX, 2, zOf(i)); },
    };
    r.a.setCellFrame(cellFrameOf(cells, false));
    return { r, meshes };
  }
  const near = (p: [number, number, number], x: number, y: number, z: number): boolean => Math.hypot(p[0] - x, p[1] - y, p[2] - z) < 0.01;

  it('keeps 12 dynamic lights in a hall (retail kept the nearest 7) and every cell\'s geometry is lit by the light inside it, the far ones included', () => {
    const { r, meshes } = hall(12);
    r.a.beginFrame(frame(CAM));
    expect(r.a.objectLightStats.dynamicLights, 'retail\'s cap at deg_mul 0 is 7').toBe(12);
    meshes.forEach((row, i) => {
      const c = channelOf(r, row);
      expect(c.lights.length, `cell ${i}: only its own light reaches its box`).toBe(1);
      expect(near(c.lights[0], LX, 2, zOf(i)), `cell ${i}: the light is the one at its centre`).toBe(true);
    });
  });

  it('the budget is DYNAMIC_LIGHT_BUDGET: 40 lights offered, the nearest 32 kept', () => {
    const { r } = hall(40);
    r.a.beginFrame(frame(CAM));
    expect(r.a.objectLightStats.dynamicLights).toBe(DYNAMIC_LIGHT_BUDGET);
  });

  it('under the 1999 light rule the list keeps retail\'s own cap (7 at deg_mul 0), and the cell geometry is still given its own set', () => {
    const { r, meshes } = hall(12);
    r.a.beginFrame({ ...frame(CAM), ac1999LightCaps: true });
    expect(r.a.objectLightStats.dynamicLights).toBe(7);
    expect(channelOf(r, meshes[0]).lights.length).toBe(1);
    expect(channelOf(r, meshes[11]).lights.length, 'cell 11\'s light was not among the 7 nearest').toBe(0);
  });

  it('a cell no light reaches draws its geometry with no set (-1); a cell whose mesh has no box keeps the shared set (the nearest eight)', () => {
    const { r, meshes } = hall(3, 2, 2); // cells 0, 1 boxed and lit; cell 2 has no box and no light of its own
    r.a.beginFrame(frame(CAM));
    expect(channelOf(r, meshes[0]).lights.length).toBe(1);
    const shared = channelOf(r, meshes[2]);
    expect(shared.lights.length, 'the shared set holds both lights').toBe(2);
    const bare = hall(2, 1); // cell 1 is boxed, and its light (index 1) is not offered
    bare.r.a.beginFrame(frame(CAM));
    expect(channelOf(bare.r, bare.meshes[1]).ch, 'no light reaches cell 1: the no-set channel').toBe(-1);
  });

  it('the Lights block holds the same sets the CPU table does (the cull adds the cell sets before the upload)', () => {
    const { r, meshes } = hall(12);
    r.a.beginFrame(frame(CAM));
    for (const i of [0, 7, 11]) {
      const g = uploadedChannelOf(r, meshes[i]);
      expect(g.lights.length, `cell ${i}`).toBe(1);
      expect(near(g.lights[0], LX, 2, zOf(i)), `cell ${i}`).toBe(true);
    }
  });
});

/**
 * @ac/acgl2 instanced-part runs (H9, `?acgl2instparts=1`): opaque records of dynamic parts that share (segment, bucket, firstIndex, count) become ONE run record
 * that the executor draws as one instanced call. Pins (1) the list the fill builds against the plain list it replaces (the same multiset of (part, slot) pairs,
 * nothing lost, nothing added, nothing merged across buckets, mesh pieces or into static parts), (2) the run cap, (3) the executor's exact GL calls for a run and
 * its fallback without the instanced program, (4) that the knob defaults to the old list. No dats: hand-built models on the fake GL.
 */
import { describe, expect, it } from 'vitest';
import { PART_BUILDING, PIPE_MESH_CLIP, PIPE_MESH_OPAQUE, REC_INTS, SurfaceRemap } from '../packages/acgl2/src/index.js';
import { INST_MAX_RUN } from '../packages/acgl2/src/shaders/common.js';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import type { LinkedProgram } from '../packages/acgl2/src/gl/ProgramSet.js';
import { Executor, type ExecContext, type ExecPipeline } from '../packages/acgl2/src/draw/Executor.js';
import { addChain, addMesh, blockId, frame, makeRec, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

interface Rec { pipeline: number; bucket: number; part: number; slot: number; first: number; count: number }

/** The opaque list as plain records, with every run record expanded through the instance table (so a run and its plain equivalent compare equal as multisets). */
function expanded(r: Rig): Rec[] {
  const out: Rec[] = [];
  const l = r.w.opaqueList, inst = r.w.instList;
  for (let k = 0; k < r.w.opaqueCount; k++) {
    const o = k * REC_INTS;
    const base = { pipeline: l[o], bucket: l[o + 1], first: l[o + 4], count: l[o + 5] };
    if (l[o + 2] >= 0) { out.push({ ...base, part: l[o + 2], slot: l[o + 3] }); continue; }
    const at = -l[o + 2] - 1, n = inst[at];
    for (let m = 0; m < n; m++) out.push({ ...base, part: inst[at + 1 + 2 * m], slot: inst[at + 2 + 2 * m] });
  }
  return out;
}
const key = (x: Rec): string => `${x.pipeline}/${x.bucket}/${x.part}/${x.slot}/${x.first}/${x.count}`;
const sortedKeys = (xs: Rec[]): string[] => xs.map(key).sort();

/** `n` dynamic objects of chain `chain` side by side in front of the camera, each with its own handle; returns the handles. */
function crowd(r: Rig, chains: number[], n: number): number[] {
  r.w.addBlock(blockId(0, 0));
  const hs: number[] = [];
  for (let i = 0; i < n; i++) {
    const h = r.w.dyn!.addObject(makeRec(100 + i, chains));
    r.w.dyn!.setObjectPose(h, matrix(40 + (i % 8) * 2, 0, 60 + Math.floor(i / 8) * 2));
    hs.push(h);
  }
  return hs;
}
const cam = (): ReturnType<typeof frame> => frame([48, 6, 20]);

describe('instanced parts: the list fill', () => {
  it('defaults off: the list is the plain one and carries no run record', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]);
    crowd(r, [c], 6);
    r.w.cull(cam());
    expect(r.w.opaqueCount).toBe(12);
    for (let k = 0; k < r.w.opaqueCount; k++) expect(r.w.opaqueList[k * REC_INTS + 2]).toBeGreaterThanOrEqual(0);
    expect(r.w.listStats.instRuns).toBe(0);
  });

  it('on: records sharing (bucket, mesh piece) of different objects become one run per piece; the expanded list is the plain list', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]);
    crowd(r, [c], 6);
    r.w.cull(cam());
    const plain = expanded(r);
    expect(plain.length).toBe(12);
    r.w.setInstParts(1);
    r.w.cull(cam());
    expect(r.w.opaqueCount).toBe(2); // two mesh pieces (batches), six instances each
    expect(r.w.listStats.instRuns).toBe(2);
    expect(r.w.listStats.instMembers).toBe(12);
    expect(sortedKeys(expanded(r))).toEqual(sortedKeys(plain));
    const l = r.w.opaqueList;
    for (let k = 0; k < 2; k++) expect(l[k * REC_INTS + 2]).toBeLessThan(0);
    expect(r.w.instList[-r.w.opaqueList[2] - 1]).toBe(6);
  });

  it('records of different buckets or different mesh pieces never share a run, and a static part is never a member', () => {
    const r = rig();
    const a = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2, bucket: 1 })]);
    const b = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2, bucket: 2 })]);
    const slot = r.w.addBlock(blockId(0, 0));
    const hs: number[] = [];
    for (const [i, c] of [a, a, b, b, a].entries()) {
      const h = r.w.dyn!.addObject(makeRec(200 + i, [c]));
      r.w.dyn!.setObjectPose(h, matrix(40 + i * 2, 0, 60));
      hs.push(h);
    }
    const st = r.w.addPart(slot, a, matrix(60, 0, 60), 60, 0, 60);
    r.w.cull(cam());
    const plain = expanded(r);
    expect(plain.length).toBe(6);
    r.w.setInstParts(1);
    r.w.cull(cam());
    // chain a x3 (bucket 1) -> one run; chain b x2 (bucket 2) -> one run; the static part stays a plain record
    expect(r.w.opaqueCount).toBe(3);
    expect(r.w.listStats.instRuns).toBe(2);
    const e = expanded(r);
    expect(sortedKeys(e)).toEqual(sortedKeys(plain));
    const plainRecs = [];
    for (let k = 0; k < r.w.opaqueCount; k++) if (r.w.opaqueList[k * REC_INTS + 2] >= 0) plainRecs.push(r.w.opaqueList[k * REC_INTS + 2]);
    expect(plainRecs).toEqual([st]);
    // every run's members are parts whose PLAIN record sat in the run's bucket (the plain list is the independent source of each part's bucket)
    const bucketOfPart = new Map(plain.map((x) => [x.part, x.bucket]));
    for (let k = 0; k < r.w.opaqueCount; k++) {
      const o = k * REC_INTS;
      if (r.w.opaqueList[o + 2] >= 0) continue;
      const at = -r.w.opaqueList[o + 2] - 1;
      for (let m = 0; m < r.w.instList[at]; m++) expect(bucketOfPart.get(r.w.instList[at + 1 + 2 * m])).toBe(r.w.opaqueList[o + 1]);
    }
  });

  it('a remapped look keeps its own surface slot inside the run (members differ in slot, not in bucket)', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2, bucket: 3 })]);
    const hs = crowd(r, [c], 4);
    // objects 1 and 3 wear a different texture: same bucket, other slot
    expect(r.w.dyn!.setRemap(hs[1], new SurfaceRemap([{ from: 0, toSlot: 77, toBucket: 3 }]))).toBe(true);
    expect(r.w.dyn!.setRemap(hs[3], new SurfaceRemap([{ from: 0, toSlot: 78, toBucket: 3 }]))).toBe(true);
    r.w.cull(cam());
    const plain = expanded(r);
    expect(new Set(plain.map((x) => x.slot)).size).toBe(3);
    r.w.setInstParts(1);
    r.w.cull(cam());
    expect(r.w.opaqueCount).toBe(1);
    expect(sortedKeys(expanded(r))).toEqual(sortedKeys(plain));
    // a remap into ANOTHER bucket cannot share the run (one array is bound per draw)
    r.w.dyn!.setRemap(hs[2], new SurfaceRemap([{ from: 0, toSlot: 79, toBucket: 5 }]));
    r.w.cull(cam());
    expect(r.w.opaqueCount).toBe(2);
    expect(r.w.listStats.instMembers).toBe(3);
  });

  it(`a run holds at most INST_MAX_RUN (${INST_MAX_RUN}) members; the next record of the key starts a new run and nothing is lost`, () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    crowd(r, [c], INST_MAX_RUN + 6);
    r.w.setInstParts(1);
    r.w.cull(cam());
    const e = expanded(r);
    expect(e.length).toBe(INST_MAX_RUN + 6);
    expect(new Set(e.map((x) => x.part)).size).toBe(INST_MAX_RUN + 6);
    const sizes: number[] = [];
    for (let k = 0; k < r.w.opaqueCount; k++) { const p = r.w.opaqueList[k * REC_INTS + 2]; sizes.push(p < 0 ? r.w.instList[-p - 1] : 1); }
    expect(sizes.sort((x, y) => x - y)).toEqual([6, INST_MAX_RUN]);
  });

  it('a mesh piece drawn by one object only stays a plain record (no run of one)', () => {
    const r = rig();
    const c = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    crowd(r, [c], 1);
    r.w.setInstParts(1);
    r.w.cull(cam());
    expect(r.w.opaqueCount).toBe(1);
    expect(r.w.opaqueList[2]).toBeGreaterThanOrEqual(0);
    expect(r.w.listStats.instRuns).toBe(0);
  });
});

describe('instanced parts: mode 2 merges across flush segments with no clip entry between them', () => {
  const BX = 0x0a, BY = 0x0b, OX = BX * 192, OZ = BY * 192;
  const camPos: [number, number, number] = [OX + 12, 2, OZ + 1];
  /** Creatures in the near and far cell of one column, a building in a cell between them (the building is a hard flush), optionally a clip part there too. */
  function scene(withClip: boolean): Rig {
    const r = rig();
    const slot = r.w.addBlock(blockId(BX, BY));
    const dyn = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2, bucket: 3 })]);
    const bld = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2, bucket: 5 })]);
    r.w.addPart(slot, bld, matrix(OX + 12, 2, OZ + 3 * 24 + 12), OX + 12, 2, OZ + 3 * 24 + 12, PART_BUILDING);
    if (withClip) {
      const clip = addChain(r, [addMesh(r, [PIPE_MESH_CLIP], { radius: 2, bucket: 6 })]);
      r.w.addPart(slot, clip, matrix(OX + 12, 2, OZ + 3 * 24 + 14), OX + 12, 2, OZ + 3 * 24 + 14);
    }
    for (const [i, cellRow] of [0, 0, 6, 6].entries()) {
      const h = r.w.dyn!.addObject(makeRec(300 + i, [dyn]));
      r.w.dyn!.setObjectPose(h, matrix(OX + 12, 2, OZ + cellRow * 24 + 12 + (i % 2) * 0.5));
    }
    r.w.cull(frame(camPos));
    return r;
  }
  const runSizes = (r: Rig): number[] => {
    const out: number[] = [];
    for (let k = 0; k < r.w.opaqueCount; k++) { const p = r.w.opaqueList[k * REC_INTS + 2]; if (p < 0) out.push(r.w.instList[-p - 1]); }
    return out.sort();
  };

  it('a building flush splits the creature records into two segments; mode 1 keeps two runs, mode 2 makes one, and the expanded list is the plain list', () => {
    const r = scene(false);
    const plain = expanded(r);
    expect(r.w.listStats.segments).toBeGreaterThan(1);
    r.w.setInstParts(1); r.w.cull(frame(camPos));
    expect(runSizes(r)).toEqual([2, 2]);
    r.w.setInstParts(2); r.w.cull(frame(camPos));
    expect(runSizes(r)).toEqual([4]);
    expect(sortedKeys(expanded(r))).toEqual(sortedKeys(plain));
  });

  it('a clip entry between the two segments keeps them apart in mode 2 (an opaque immediate and a clip surface do not commute)', () => {
    const r = scene(true);
    r.w.setInstParts(2); r.w.cull(frame(camPos));
    expect(r.w.listStats.clip).toBeGreaterThan(0);
    expect(runSizes(r)).toEqual([2, 2]);
  });
});

// ---------------------------------------------------------------------------------------------------- the executor
function prog(name: string): LinkedProgram {
  const loc = (u: string): WebGLUniformLocation => ({ n: `${name}.${u}` }) as unknown as WebGLUniformLocation;
  return { name, handle: { name } as unknown as WebGLProgram, uDraw: loc('u_draw'), uMultiPart: loc('u_multiPart'), uPass: loc('u_pass'), uInst: name.endsWith('Inst') ? loc('u_inst') : null };
}

function execRig(withInst: boolean): { fake: ReturnType<typeof createFakeGl>; exec: Executor; ctx: ExecContext } {
  const fake = createFakeGl();
  const gl = fake.gl;
  const cache = new GlStateCache(gl);
  const mesh = prog('mesh'), meshInst = prog('meshInst');
  const base = { depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, blend: null } as const;
  const pipelines: ExecPipeline[] = [{ ...base, program: mesh, programInst: withInst ? meshInst : undefined, pass: 0 }];
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  const ebo = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ebo);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 20, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const buckets = Array.from({ length: 4 }, (_, i) => ({ bucket: i }) as unknown as WebGLTexture);
  // one run of 3 instances (part, slot): table at offset 0; then a plain record after it
  const inst = Int32Array.from([3, 10, 0, 11, 5, 12, 5]);
  const ctx: ExecContext = { vao, pipelines, bucketTexture: (b) => buckets[b], inst };
  fake.log.length = 0;
  return { fake, exec: new Executor(cache, null), ctx };
}
const rows = (...r: number[][]): Int32Array => { const o = new Int32Array(r.length * REC_INTS); r.forEach((x, i) => o.set(x, i * REC_INTS)); return o; };
const calls = (fake: ReturnType<typeof createFakeGl>, name: string): number => fake.log.filter((c) => c.name === name).length;

describe('instanced parts: the executor', () => {
  it('a run record is ONE uniform2iv of its pairs and ONE instanced draw of n instances', () => {
    const { fake, exec, ctx } = execRig(true);
    const sum = exec.execute(rows([0, 1, -1, 0, 30, 60]), 1, ctx);
    expect(calls(fake, 'drawElementsInstanced')).toBe(1);
    expect(calls(fake, 'drawElements')).toBe(0);
    expect(calls(fake, 'uniform2iv')).toBe(1);
    expect(calls(fake, 'uniform2i')).toBe(0);
    const draw = fake.log.find((c) => c.name === 'drawElementsInstanced')!;
    expect(draw.args[1]).toBe(60); // count
    expect(draw.args[4]).toBe(3); // instances
    const u = fake.log.find((c) => c.name === 'uniform2iv')!;
    expect(Array.from(u.args[1] as ArrayLike<number>).slice(Number(u.args[2] ?? 0), Number(u.args[2] ?? 0) + Number(u.args[3] ?? 0))).toEqual([10, 0, 11, 5, 12, 5]);
    expect(sum.instRuns).toBe(1);
    expect(sum.drawCalls).toBe(1);
  });

  it('without the instanced program the members draw one by one as plain records (same members, the old call count)', () => {
    const { fake, exec, ctx } = execRig(false);
    const sum = exec.execute(rows([0, 1, -1, 0, 30, 60]), 1, ctx);
    expect(calls(fake, 'drawElementsInstanced')).toBe(0);
    expect(calls(fake, 'drawElements')).toBe(3);
    expect(sum.instRuns).toBe(0);
    expect(sum.drawCalls).toBe(3);
  });

  it('a plain record after a run still draws with its own program state', () => {
    const { fake, exec, ctx } = execRig(true);
    exec.execute(rows([0, 1, -1, 0, 30, 60], [0, 1, 9, 2, 90, 12]), 2, ctx);
    expect(calls(fake, 'drawElementsInstanced')).toBe(1);
    expect(calls(fake, 'drawElements')).toBe(1);
    const useProgram = fake.log.filter((c) => c.name === 'useProgram').length;
    expect(useProgram).toBeGreaterThanOrEqual(2); // meshInst, then mesh again
  });

  it('multidraw and coalesce never absorb a run record into a neighbouring run, even one with the same pipeline, bucket and slot', () => {
    for (const mode of ['multidraw', 'coalesce'] as const) {
      const { fake, exec, ctx } = execRig(true);
      exec.setOptions({ [mode]: true });
      // plain, RUN (slot field 0 like its neighbours), plain: the run must stay its own instanced draw
      const sum = exec.execute(rows([0, 1, 4, 0, 30, 60], [0, 1, -1, 0, 30, 60], [0, 1, 5, 0, 30, 60]), 3, ctx);
      expect(calls(fake, 'drawElementsInstanced'), mode).toBeGreaterThanOrEqual(1);
      expect(sum.instRuns, mode).toBe(1);
      const inst = fake.log.filter((c) => c.name === 'drawElementsInstanced').find((c) => c.args[4] === 3);
      expect(inst, `${mode}: the 3-member run is still drawn as its own 3-instance draw`).toBeDefined();
    }
  });
});

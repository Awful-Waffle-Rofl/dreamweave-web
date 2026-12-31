/**
 * Far scenery (Enhanced, acgl2 far/FarScenery.ts): what it hands the GL. Off is nothing; blocks become sectors of tree cards; a sector stops drawing where its trees get too small to see; a block with its real
 * objects shown is marked so the cards start where retail stops drawing the model; a file still on its way is asked for again; everything is released.
 * The shaders' pixels are not run here (the real compile is tools/glsl-compile-check.ts, provider acgl2).
 */
import { existsSync } from 'node:fs';
import { beforeAll, describe, expect, it } from 'vitest';
import { Acgl2, FAR_DEFAULTS, PIPE_MESH_CLIP } from '../packages/acgl2/src/index.js';
import { FarScenery, type FarDeps } from '../packages/acgl2/src/far/FarScenery.js';
import { TEX_UNIT_TERRAIN } from '../packages/acgl2/src/gl/Units.js';
import { FAR_MAX_MODELS, farProgramSources } from '../packages/acgl2/src/shaders/far.js';
import { noteDatMiss } from '../packages/dat-parser/src/streaming/DatMiss.js';
import { readStruct } from '../packages/acgl2/src/world/MissGate.js';
import { CellLandblock } from '../packages/dat-parser/src/file-types/CellLandblock.js';
import { BlockDirection, buildLandblockLod } from '../packages/world-geom/src/LandblockMesh.js';
import { DAT_PATHS, openDat } from './_harness/dat.js';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { RegionDesc } from '../packages/dat-parser/src/file-types/RegionDesc.js';
import { DatReader } from '../packages/dat-parser/src/DatReader.js';
import { addChain, addMesh, blockId, frame, makeRec, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const TREE = 0x02000001, BUSH = 0x02000002;
const DEG = [{ gfxObjId: 1, degradeMode: 1, minDist: 10, idealDist: 25, maxDist: 50 }, { gfxObjId: 2, degradeMode: 1, minDist: 50, idealDist: 100, maxDist: 200 }, { gfxObjId: 0, degradeMode: 1, minDist: 3e38, idealDist: 3e38, maxDist: 3e38 }];
const place = (objId: number, x: number, y: number, z = 0, scale = 1) => ({ objId, x, y, z, scale, quat: { w: 1, x: 0, y: 0, z: 0 } });

/** A FarScenery on the fake GL: TREE is 20 m tall, BUSH 2 m (the rig's one metre triangle, scaled by the part's matrix). `blocks` answers `placements`. */
function far(blocks: Record<number, ReturnType<typeof place>[] | null>, more: Array<[number, number]> = [], warm = true) {
  const r = rig();
  const mesh = addMesh(r, [PIPE_MESH_CLIP]);
  (r.meshes[mesh] as unknown as { geom: unknown }).geom = r.geoms[0].geom;
  const chain = addChain(r, [mesh, mesh, -1], DEG as never);
  const recs = new Map([[TREE, 20], [BUSH, 2], ...more].map(([id, h]) => { const rec = makeRec(id, [chain]); (rec.parts[0].local as Float64Array).set([h, 0, 0, 0, 0, h, 0, 0, 0, 0, h, 0, 0, 0, 0, 1]); return [id, rec]; }));
  const a = r.a as unknown as { cache: FarDeps['cache']; executor: FarDeps['executor'] };
  let waiting = false;
  const away = new Set<number>(); // models whose file is still on its way: a read of one counts a streaming miss, as the real library's does
  const src = { getFileData: () => { noteDatMiss(); return null; } };
  const asked: number[] = [], loaded = new Set(Object.keys(blocks).map(Number));
  const lib = { chains: r.chains, meshes: r.meshes, batches: r.batches, objectFor: (id: number) => (away.has(id) ? (readStruct(src, id), null) : recs.get(id) ?? null), retainObject: () => { r.refs.retained++; }, releaseObject: () => { r.refs.released++; }, chainSlots: () => [1], slotsWaiting: () => waiting };
  const progs = (r.a as unknown as { newSet: (s: unknown) => { programs: Map<string, never> } }).newSet(farProgramSources((r.a as unknown as { shaderParams: never }).shaderParams));
  expect((r.a as unknown as { finishSet: (s: unknown) => string | null }).finishSet(progs)).toBeNull();
  let t = 0;
  const f = new FarScenery({
    gl: r.fake.gl, cache: a.cache, executor: a.executor, lib: () => lib as never, program: (n) => progs.programs.get(n) ?? null, bindFrame: () => undefined, prepareBake: () => { r.a.arena!.upload(a.cache); return r.a.arena!.vertexArray; },
    bucketTexture: () => null, surfaceTexture: () => null, hazeCube: () => null, isLoaded: (id) => loaded.has(id),
    placements: (id) => { asked.push(id); const p = blocks[id]; return p ? { placements: p as never, ground: new Float32Array(p.flatMap((q) => [q.z, q.z - 1, q.z - 2, q.z - 3])) } : null; }, now: () => (t += 0.01),
  });
  while (warm && f.setUpOwed > 0) f.setUpStep();
  const step = (cam: [number, number, number], patch: Partial<typeof FAR_DEFAULTS> = {}, degMul = 0, block: [number, number] = [Math.floor(cam[0] / 192), Math.floor(cam[2] / 192)], scheme: 'retail' | 'medium' | 'high' = 'retail') => {
    const fr = frame(cam), from = r.fake.log.length;
    f.beginFrame({ ...FAR_DEFAULTS, ...patch }, fr.view!, fr.proj!, cam, 480, cam, degMul, 50, block[0], block[1], scheme);
    const draws = f.draw(4), calls = r.fake.since(from);
    return { draws, calls, counts: calls.filter((c) => c.name === 'drawArraysInstanced').map((c) => c.args[3] as number), table: Array.from((calls.filter((c) => c.name === 'uniform4fv').map((c) => c.args[1] as Float32Array).find((v) => v.length === FAR_MAX_MODELS * 4) ?? []) as ArrayLike<number>) };
  };
  return { r, f, step, asked, loaded, away, setWaiting: (w: boolean) => { waiting = w; }, skip: (ms: number) => { t += ms; } };
}
const instances = (calls: ReturnType<ReturnType<typeof far>['step']>['calls']) => calls.filter((c) => c.name === 'bufferData').map((c) => c.args[1] as Uint8Array).filter((v) => v instanceof Uint8Array);

describe('acgl2 far scenery', () => {
  it('a frame that does not ask compiles and draws nothing of it', () => {
    const r = rig();
    r.a.beginFrame(frame([30, 5, 20])); r.a.drawOpaque(TARGET);
    r.a.beginFrame({ ...frame([30, 5, 20]), farScenery: null }); r.a.drawOpaque(TARGET);
    expect(r.a.farStats).toBeNull();
    expect(r.fake.shaderSources().some((t) => t.includes('u_farC') || t.includes('u_bakeC'))).toBe(false);
  });

  it('its programs follow the frame\'s colour grade like every other set, whenever the grade is asked for (else far trees are drawn ungraded beside graded ground)', () => {
    const r = rig(), priv = r.a as unknown as { farProgs: { holds: number } | null; programs: { holds: number } };
    const run = (extra: object) => { for (let i = 0; i < 6; i++) { r.a.gradeInlineState(); r.a.beginFrame({ ...frame([30, 5, 20]), farScenery: { ...FAR_DEFAULTS }, ...extra }); r.a.drawOpaque(TARGET); } };
    run({});
    expect(priv.farProgs).not.toBeNull();
    const at = priv.programs.holds;
    r.a.post.gradeParams = new Float32Array(6) as never; // the vivid grade comes on after the set was built
    run({ gradeInline: true });
    expect(priv.programs.holds).toBeGreaterThan(at);
    expect(priv.farProgs!.holds).toBe(priv.programs.holds);
  });

  it('one instanced draw per 4x4 sector, tallest first, and only the trees that are big enough on screen', () => {
    const id = blockId(9, 12);
    const s = far({ [id]: [place(BUSH, 10, 10), place(TREE, 20, 20), place(TREE, 60, 60, 0, 0.5)] });
    s.f.add(id, false);
    const at: [number, number, number] = [9 * 192 + 30, 5, 12 * 192 - 200];
    const a = s.step(at);
    const [buf] = instances(a.calls);
    expect(buf.length).toBe(3 * 20);
    const heights = [0, 1, 2].map((i) => new Float32Array(buf.buffer, i * 20, 4)[3] * (buf[i * 20 + 16] === 1 ? 20 : 2));
    expect(heights).toEqual([20, 10, 2]);
    // Sector origin is block 8, 12: the tree stands one block east of it, on the ground of a block two away from the viewer's (4 cells a side: the rig puts that 1 m lower).
    expect(new Float32Array(buf.buffer, 0, 3)).toEqual(new Float32Array([192 + 20, -1, 20]));
    s.step(at); // the second bake lands
    expect(s.step(at).counts).toEqual([3]);
    expect(s.f.stats.bakes).toBe(2);
    // 480 lines at 60 degrees: 415.7 px at 1 m. The bush (2 m) falls under 3 px past 277 m, the half tree past 1386 m.
    expect(s.step([at[0], 5, 12 * 192 - 700]).counts).toEqual([2]);
    expect(s.step([at[0], 5, 12 * 192 - 1700]).counts).toEqual([1]);
    expect(s.step(at, { maxDist: 0 }).draws).toBe(0);
  });

  it('a block that shows its real objects is flagged, and the model table carries where retail stops drawing the model', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    expect(instances(s.step(at).calls)[0][19]).toBe(8); // place 4 of the sector, real objects not shown
    s.f.setNear(id, true);
    expect(instances(s.step(at).calls)[0][19]).toBe(9);
    // selectDegradeLevel: the last level that draws ends at degrade distance (50) + ideal (100), or + max (200) at the best detail, or + min (50) at the worst.
    expect(s.step(at, {}, 0).table[3]).toBe(150);
    expect(s.step(at, {}, 1).table[3]).toBe(250);
    expect(s.step(at, {}, -1).table[3]).toBe(100);
    s.f.setNear(id, false);
    expect(instances(s.step(at).calls)[0][19]).toBe(8); // place 4 of the sector, real objects not shown
  });

  it('a block whose files are not here yet is asked again; a model whose texture is on its way is not baked yet', () => {
    const id = blockId(9, 12), blocks: Record<number, ReturnType<typeof place>[] | null> = { [id]: null }, s = far(blocks), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    s.setWaiting(true);
    s.step(at);
    expect(s.f.stats.waiting).toBe(1);
    blocks[id] = [place(TREE, 20, 20)];
    for (let i = 0; i < 16; i++) s.step(at); // a late block is asked again every 15 frames, not every frame
    expect(s.asked.length).toBe(2);
    expect([s.f.stats.waiting, s.f.stats.instances, s.f.stats.bakes]).toEqual([0, 1, 0]);
    s.setWaiting(false);
    s.step(at);
    expect(s.f.stats.bakes).toBe(1);
  });

  it('an unloaded block leaves, and dispose gives back every model record and GL object', () => {
    const id = blockId(9, 12), id2 = blockId(20, 12), s = far({ [id]: [place(TREE, 20, 20), place(BUSH, 5, 5)], [id2]: [place(TREE, 1, 1)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false); s.f.add(id2, false);
    s.step(at);
    expect([s.f.stats.sectors, s.f.stats.instances]).toEqual([2, 3]);
    s.f.remove(id2); s.step(at);
    expect([s.f.stats.sectors, s.f.stats.instances]).toEqual([1, 2]);
    expect([s.r.refs.retained, s.r.refs.released]).toEqual([2, 2]); // both baked: their records are back already
    s.f.dispose();
    expect(s.step(at).draws).toBe(0);
  });

  it('a model still waiting for its picture gives its record back: on dispose, and when the context is lost', () => {
    for (const end of ['dispose', 'contextLost'] as const) {
      const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] });
      s.setWaiting(true);
      s.f.add(id, false);
      s.step([9 * 192, 5, 12 * 192 - 100]);
      expect([s.r.refs.retained, s.r.refs.released]).toEqual([1, 0]);
      s.f[end]();
      expect([s.r.refs.retained, s.r.refs.released]).toEqual([1, 1]);
    }
  });

  it('a model whose file is late is asked for again, not written off as empty; an absent one is written off', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20), place(BUSH, 5, 5), place(0x0200dead, 9, 9)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.away.add(TREE);
    s.f.add(id, false);
    s.step(at);
    expect([s.f.stats.waiting, s.f.stats.instances]).toEqual([1, 0]);
    s.away.clear();
    for (let i = 0; i < 16; i++) s.step(at);
    expect([s.f.stats.waiting, s.f.stats.instances]).toEqual([0, 2]);
  });

  it('a model measured before whose file is away again leaves nothing counted: the block waits, then gets all of its trees', () => {
    const a = blockId(9, 12), b = blockId(20, 12), s = far({ [a]: [place(TREE, 1, 1, 0, 0.01), place(BUSH, 5, 5, 0, 0.01)], [b]: [place(BUSH, 5, 5), place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(a, false); s.step(at); // both measured, neither tall enough for a slot
    const uses = () => [...(s.f as unknown as { models: Map<number, { uses: number }> }).models.values()].map((m) => m.uses);
    s.away.add(TREE);
    s.f.add(b, false); s.step(at);
    expect(uses()).toEqual([0, 0]);
    expect(s.f.stats.instances).toBe(0);
    s.away.clear();
    for (let i = 0; i < 16; i++) s.step(at);
    expect(uses()).toEqual([1, 1]);
    expect(s.f.stats.instances).toBe(2);
  });

  it('a block dissolves in over fadeMs once its pictures are baked, alone; a block whose real objects come or go does not start again', () => {
    const one = blockId(9, 12), two = blockId(10, 12), s = far({ [one]: [place(TREE, 20, 20)], [two]: [place(BUSH, 5, 5), place(TREE, 60, 60)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const born = (calls: ReturnType<typeof s.step>['calls']) => calls.filter((c) => c.name === 'uniform4fv').map((c) => Array.from(c.args[1] as Float32Array)).filter((v) => v.length === 16);
    s.f.add(one, false);
    s.step(at, { fadeMs: 0.4 }); // this frame bakes the tree; the clock moves 0.01 ms at each look
    expect(born(s.step(at, { fadeMs: 0.4 }).calls)[0][4]).toBeLessThan(0.3);
    for (let i = 0; i < 40; i++) s.step(at, { fadeMs: 0.4 });
    expect(born(s.step(at, { fadeMs: 0.4 }).calls)).toEqual([new Array(16).fill(1)]);
    s.f.add(two, false); s.setWaiting(true);
    for (let i = 0; i < 40; i++) s.step(at, { fadeMs: 0.4 });
    const held = born(s.step(at, { fadeMs: 0.4 }).calls)[0];
    expect([held[4], held[8]]).toEqual([1, 0]); // the bush waits for a texture: its block holds back, trees and all
    s.setWaiting(false);
    s.step(at, { fadeMs: 0.4 });
    const mid = born(s.step(at, { fadeMs: 0.4 }).calls)[0];
    expect(mid[4]).toBe(1);
    expect(mid[8]).toBeGreaterThan(0);
    expect(mid[8]).toBeLessThan(0.3);
    for (let i = 0; i < 40; i++) s.step(at, { fadeMs: 0.4 });
    s.f.setNear(one, true);
    expect(born(s.step(at, { fadeMs: 0.4 }).calls)).toEqual([new Array(16).fill(1)]);
  });

  it('sets its GPU memory up one piece a frame, each written to at once, and bakes only after the last', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }, [], false), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    const seen = [0, 1, 2, 3].map(() => {
      const { calls } = s.step(at), of = (n: string) => calls.filter((c) => c.name === n).length;
      return [of('texStorage3D'), of('texStorage2D'), of('clearBufferfv'), s.f.stats.bakes, s.f.setUpOwed];
    });
    expect(seen).toEqual([[1, 0, 1, 0, 2], [1, 0, 1, 0, 1], [0, 2, 2, 0, 0], [0, 0, 3, 1, 0]]); // the last three clears are the bake's own
  });

  it('while blocks keep coming, one upload brings several of a sector and shares the frame with them; the last ones go up at once', () => {
    const ids = Array.from({ length: 14 }, (_, i) => blockId(8 + (i & 3), 12 + (i >> 2))), s = far(Object.fromEntries(ids.map((id) => [id, [place(TREE, 20, 20)]]))), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    for (const id of ids) s.f.add(id, false);
    const sizes = Array.from({ length: 20 }, () => instances(s.step(at, { budgetMs: 0.015 }).calls).map((b) => b.length / 20)); // time for one block a frame
    expect(s.f.stats.waiting).toBe(0);
    expect(s.asked.length).toBe(14);
    expect(sizes.flat()).toEqual([12, 14]);
    expect(s.f.stats.instances).toBe(14);
  });

  it('a block that waits for its sector\'s upload does not start to dissolve in unseen', () => {
    const one = blockId(8, 12), two = blockId(9, 12), late = blockId(11, 15), s = far({ [one]: [place(TREE, 20, 20)], [two]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const at4 = () => (s.f as unknown as { sectors: Map<number, { fade: Float32Array }> }).sectors.values().next().value!.fade;
    s.f.add(one, false); s.step(at, { fadeMs: 0.4 });
    s.f.add(two, false); s.f.add(late, false);
    s.step(at, { fadeMs: 0.4, budgetMs: 0.015 }); // block two is built, the third still queues: no upload yet
    for (let i = 0; i < 5; i++) { (s.f as unknown as { queue: number[] }).queue.push(late); s.step(at, { fadeMs: 0.4, budgetMs: 0 }); }
    expect(at4()[4]).toBe(0);
  });

  it('a texture that never comes hides its own model only, after three seconds', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const fade = () => (s.f as unknown as { sectors: Map<number, { fade: Float32Array }> }).sectors.values().next().value!.fade[4];
    s.setWaiting(true); s.f.add(id, false);
    s.step(at, { fadeMs: 0 });
    s.skip(2900); s.step(at, { fadeMs: 0 });
    expect(fade()).toBe(0);
    s.skip(200); s.step(at, { fadeMs: 0 });
    expect(fade()).toBe(1);
  });

  it('each sector draws with its own dissolve: one that has settled never takes the values of the one before it', () => {
    const near = blockId(9, 12), mid = blockId(9, 16), last = blockId(9, 20), s = far({ [near]: [place(TREE, 20, 20)], [mid]: [place(TREE, 20, 20)], [last]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(near, false); s.f.add(last, false);
    for (let i = 0; i < 40; i++) s.step(at, { fadeMs: 0.4 });
    s.f.add(mid, false); s.step(at, { fadeMs: 0.4 });
    let now: number[] = [];
    const drawn: number[][] = [];
    for (const c of s.step(at, { fadeMs: 0.4 }).calls) {
      if (c.name === 'uniform4fv' && (c.args[1] as Float32Array).length === 16) now = Array.from(c.args[1] as Float32Array);
      if (c.name === 'drawArraysInstanced') drawn.push(now);
    }
    const full = new Array(16).fill(1);
    expect(drawn).toHaveLength(3);
    expect([drawn[0], drawn[2]]).toEqual([full, full]);
    expect(drawn[1][4]).toBeLessThan(1);
  });

  it('a canvas made again under the tunnel is still there after the first drawn frame, whatever the old one\'s idle count was', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    for (let i = 0; i < 603; i++) s.step(at);
    expect(s.f.setUpOwed).toBe(1);
    s.f.setUpStep(); s.step(at);
    expect(s.f.setUpOwed).toBe(0);
  });

  it('leaves the canvas opaque where a card covers the sky, whose own alpha is below 1 (a kept alpha let the page show through and turned saved pictures pale)', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    const calls = [...s.step(at).calls, ...s.step(at).calls], i = calls.findIndex((c) => c.name === 'drawArraysInstanced'), blend = calls.slice(0, i).filter((c) => c.name === 'blendFuncSeparate').at(-1);
    expect(i).toBeGreaterThanOrEqual(0);
    expect(blend?.args).toEqual([1, 0, 1, 0x0303]); // colour: replace; alpha: ONE, ONE_MINUS_SRC_ALPHA
  });

  it('dispose deletes every GL object it made', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }, [], false), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const n = (kind: string) => s.r.fake.count(kind), kinds = ['Texture', 'Buffer', 'VertexArray', 'Framebuffer', 'Renderbuffer'];
    s.r.a.arena!.upload((s.r.a as unknown as { cache: FarDeps['cache'] }).cache); // the renderer's own mesh buffers
    const before = kinds.map((k) => n(`create${k}`) - n(`delete${k}`));
    s.f.add(id, false); for (let i = 0; i < 5; i++) s.step(at);
    const during = kinds.map((k) => n(`create${k}`) - n(`delete${k}`));
    expect(during.every((v, i) => v > before[i])).toBe(true);
    s.f.dispose();
    expect(kinds.map((k) => n(`create${k}`) - n(`delete${k}`))).toEqual(before);
  });

  it('only models that are tall enough somewhere take one of the picture slots', () => {
    const low: Array<[number, number]> = Array.from({ length: FAR_MAX_MODELS + 10 }, (_, i) => [0x02001000 + i, 1]);
    const id = blockId(9, 12), s = far({ [id]: [...low.map(([o], i) => place(o, i, 5)), place(low[3][0], 50, 50, 0, 3), place(TREE, 20, 20)] }, low);
    s.f.add(id, false);
    s.step([9 * 192, 5, 12 * 192 - 100]);
    expect([s.f.stats.models, s.f.stats.instances, s.f.stats.refused]).toEqual([2, 2, 0]); // the tree, and the one low model that a scale of 3 makes tall
  });

  it('with every slot taken, a new tree takes the slot of one no loaded block uses, and shows nothing until its own picture is in it', () => {
    const many: Array<[number, number]> = Array.from({ length: FAR_MAX_MODELS }, (_, i) => [0x02001000 + i, 10]);
    const a = blockId(9, 12), b = blockId(20, 12), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const s = far({ [a]: many.map(([o], i) => place(o, i, 5)), [b]: [place(TREE, 1, 1)] }, many);
    s.f.add(a, false);
    for (let i = 0; i <= FAR_MAX_MODELS; i++) s.step(at);
    expect([s.f.stats.models, s.f.stats.bakes]).toEqual([FAR_MAX_MODELS, FAR_MAX_MODELS]);
    s.f.remove(a);
    s.setWaiting(true);
    s.f.add(b, false);
    s.step(at);
    expect([s.f.stats.instances, s.f.stats.refused]).toEqual([1, 0]);
    expect((s.f as unknown as { table: Float32Array }).table[0]).toBe(0);
    s.setWaiting(false); s.step(at);
    expect((s.f as unknown as { table: Float32Array }).table[0]).toBe(20);
  });

  it('trees stand on the ground as it is drawn: the height for the detail of their block, and they move with it', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20, 40)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    const y = (calls: ReturnType<typeof s.step>['calls']) => { const b = instances(calls)[0]; return new Float32Array(b.buffer, 0, 4)[1]; };
    s.f.add(id, false);
    expect(y(s.step(at, {}, 0, [9, 12]).calls)).toBe(40); // 8 cells a side
    expect(y(s.step(at, {}, 0, [11, 12]).calls)).toBe(39); // two blocks off: 4
    expect(y(s.step(at, {}, 0, [12, 12]).calls)).toBe(38); // 2
    expect(y(s.step(at, {}, 0, [9, 20]).calls)).toBe(37); // 1
    expect(y(s.step(at, {}, 0, [9, 20], 'high').calls)).toBe(40); // High draws every block in full
    expect(instances(s.step(at, {}, 0, [9, 21], 'high').calls)).toHaveLength(0); // the same detail: nothing is uploaded again
  });

  it('a block the loader let go of by itself loses its cards when the viewer moves on', () => {
    const id = blockId(9, 12), s = far({ [id]: [place(TREE, 20, 20)] }), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false); s.step(at);
    expect(s.f.stats.instances).toBe(1);
    s.loaded.delete(id);
    s.step(at, {}, 0, [12, 12]);
    expect(s.f.stats.instances).toBe(0);
  });
});

const HAS_DATS = existsSync(DAT_PATHS.portal) && existsSync(DAT_PATHS.cell);
describe.skipIf(!HAS_DATS)('acgl2 far scenery over the real world (needs the client dats)', () => {
  let portal: ReturnType<typeof openDat>, cell: ReturnType<typeof openDat>;
  beforeAll(() => { portal = openDat(DAT_PATHS.portal); cell = openDat(DAT_PATHS.cell); }, 180_000); // the first read of the files takes half a minute on a cold disk
  const world = () => {
    const fake = createFakeGl(), a = new Acgl2({ gl: fake.gl });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats({ cell, portal, region: new RegionDesc(new DatReader(portal.getFileData(0x13000000)!)) } as never);
    return { fake, a };
  };
  const ids = [0xa9b4ffff, 0xa8b5ffff, 0xa6b5ffff].map((v) => v >>> 0);

  it('stands on the triangles the reduced ground is drawn with', () => {
    const { a } = world(), region = new RegionDesc(new DatReader(portal.getFileData(0x13000000)!));
    let checked = 0, lowered = 0;
    for (const id of ids.slice(1)) {
      a.loadBlock(id, false);
      const got = a.loader!.farPlacements(id)!, lb = CellLandblock.read(new DatReader(cell.getFileData(id)!));
      for (let k = 1; k < 4; k++) {
        const g = buildLandblockLod({ landblockId: id, heights: lb.heights, landHeightTable: region.landDefs.landHeightTable } as never, { sideCells: 8 >> k, dir: BlockDirection.IN_VIEWER_BLOCK } as never);
        const { positions: P, indices: I } = g.geometry;
        got.placements.forEach((p, i) => {
          let z = NaN;
          for (let t = 0; t < I.length && Number.isNaN(z); t += 3) {
            const [A, B, C] = [I[t] * 3, I[t + 1] * 3, I[t + 2] * 3];
            const d = (P[B] - P[A]) * (P[C + 2] - P[A + 2]) - (P[C] - P[A]) * (P[B + 2] - P[A + 2]);
            const u = ((p.x - P[A]) * (P[C + 2] - P[A + 2]) - (P[C] - P[A]) * (p.y - P[A + 2])) / d, v = ((P[B] - P[A]) * (p.y - P[A + 2]) - (p.x - P[A]) * (P[B + 2] - P[A + 2])) / d;
            if (u >= -1e-6 && v >= -1e-6 && u + v <= 1 + 1e-6) z = P[A + 1] + u * (P[B + 1] - P[A + 1]) + v * (P[C + 1] - P[A + 1]);
          }
          expect(got.ground[i * 4 + k]).toBeCloseTo(Math.min(p.z, z), 2);
          checked++; if (got.ground[i * 4 + k] < p.z - 0.5) lowered++;
        });
      }
    }
    expect(checked).toBeGreaterThan(100);
    expect(lowered).toBeGreaterThan(0);
  });

  it('has exactly the scenery the real blocks build, seated at or under the true ground', () => {
    const { a } = world();
    let all = 0;
    for (const id of [0xa8b5ffff]) {
      expect(a.loader!.farPlacements(id)).toBeNull(); // not loaded yet
      a.loadBlock(id, true);
      const got = a.loader!.farPlacements(id)!;
      expect(got.placements.length).toBe(a.loader!.blocks.get(id)!.scenery);
      got.placements.forEach((p, i) => {
        const g = got.ground.subarray(i * 4, i * 4 + 4);
        expect(g[0]).toBe(Math.fround(p.z));
        for (let k = 1; k < 4; k++) expect(g[k]).toBeLessThanOrEqual(g[0]);
        all++;
      });
    }
    expect(all).toBeGreaterThan(10);
  });

  it('from inside a building: drawn with the landscape, before the depth clear that puts the room in front; not at all where the landscape is not drawn', () => {
    const { fake, a } = world(), at: [number, number, number] = [0xa9 * 192 + 24, 90, 0xb4 * 192 - 60], CELL = 0xa9b40100;
    a.loadBlock(ids[0], true); a.loadBlock(ids[1], false);
    expect(a.loadCell(CELL)).toBe(true);
    const ids32 = { ids: Uint32Array.of(CELL), count: 1 }, none = { ids: new Uint32Array(0), count: 0 }, rects = { ids: Uint32Array.of(CELL), vals: Float64Array.of(-1, -1, 1, 1), count: 1 };
    const step = (mode: 0 | 1 | 2, landscape: boolean) => {
      const from = fake.log.length;
      a.setCellFrame({ mode, frameNo: 1, landscape, drawn: mode === 0 ? none : ids32, rects: mode === 0 ? { ...none, vals: new Float64Array(0) } : rects, openGate: none, pool: none } as never);
      a.beginFrame({ ...frame(at), farScenery: { ...FAR_DEFAULTS, budgetMs: 1000 } }); a.drawOpaque(TARGET);
      const calls = fake.since(from), index = (hit: (c: (typeof calls)[number]) => boolean) => calls.flatMap((c, i) => (hit(c) ? [i] : []));
      return { far: index((c) => c.name === 'drawArraysInstanced'), clear: index((c) => c.name === 'clear' && c.args[0] === fake.gl.DEPTH_BUFFER_BIT), draws: index((c) => /^draw|MultiDraw/i.test(c.name)) };
    };
    for (let i = 0; i < 80; i++) step(0, true);
    expect(step(0, true).far.length).toBeGreaterThan(0);
    const inside = step(1, true);
    expect(inside.far.length).toBeGreaterThan(0);
    expect(inside.clear).toHaveLength(1);
    expect(inside.far.at(-1)!).toBeLessThan(inside.clear[0]); // with the landscape, before the clear
    expect(inside.draws.at(-1)!).toBeGreaterThan(inside.clear[0]); // the room, after it
    expect(step(1, false).far).toEqual([]); // no opening shows the landscape
    expect(step(2, true).far).toEqual([]); // a dungeon
    expect(step(0, true).far.length).toBeGreaterThan(0); // and back outside
  });

  it('draws past the object ring, gives the terrain array back its unit, and goes away with the knob', () => {
    const { fake, a } = world(), at: [number, number, number] = [0xa9 * 192 + 24, 90, 0xb4 * 192 - 60];
    a.loadBlock(ids[0], true); a.loadBlock(ids[1], false);
    const step = (on: boolean) => { const from = fake.log.length; a.beginFrame({ ...frame(at), farScenery: on ? { ...FAR_DEFAULTS, budgetMs: 1000 } : null }); a.drawOpaque(TARGET); return fake.since(from); };
    for (let i = 0; i < 80; i++) step(true);
    expect(a.farFailure).toBeNull();
    expect(a.farStats!.instances).toBeGreaterThan(0);
    const calls = step(true), draw = calls.findIndex((c) => c.name === 'drawArraysInstanced');
    expect(draw).toBeGreaterThan(-1);
    const cache = (a as unknown as { cache: { texArray: unknown[] }; terrainArrays: { terr: { texture(i: number): unknown } } });
    expect(cache.cache.texArray[TEX_UNIT_TERRAIN]).toBe(cache.terrainArrays.terr.texture(0));
    const off = step(false);
    expect(a.farStats).toBeNull();
    expect(off.some((c) => c.name === 'drawArraysInstanced')).toBe(false);
  });
});

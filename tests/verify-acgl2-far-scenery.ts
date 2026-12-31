/**
 * Far scenery (Enhanced, acgl2 far/FarScenery.ts): what it hands the GL. Off is nothing; blocks become sectors of tree cards; a sector stops drawing where its trees get too small to see; a block with its real
 * objects shown is marked so the cards start where retail stops drawing the model; a file still on its way is asked for again; everything is released.
 * The shaders' pixels are not run here (the real compile is tools/glsl-compile-check.ts, provider acgl2).
 */
import { describe, expect, it } from 'vitest';
import { FAR_DEFAULTS, PIPE_MESH_CLIP } from '../packages/acgl2/src/index.js';
import { FarScenery, type FarDeps } from '../packages/acgl2/src/far/FarScenery.js';
import { FAR_MAX_MODELS, farProgramSources } from '../packages/acgl2/src/shaders/far.js';
import { addChain, addMesh, blockId, frame, makeRec, rig } from './_harness/acgl2WorldRig.ts';

const TARGET = { framebuffer: null, width: 640, height: 480 };
const TREE = 0x02000001, BUSH = 0x02000002;
const DEG = [{ gfxObjId: 1, degradeMode: 1, minDist: 10, idealDist: 25, maxDist: 50 }, { gfxObjId: 2, degradeMode: 1, minDist: 50, idealDist: 100, maxDist: 200 }, { gfxObjId: 0, degradeMode: 1, minDist: 3e38, idealDist: 3e38, maxDist: 3e38 }];
const place = (objId: number, x: number, y: number, z = 0, scale = 1) => ({ objId, x, y, z, scale, quat: { w: 1, x: 0, y: 0, z: 0 } });

/** A FarScenery on the fake GL: TREE is 20 m tall, BUSH 2 m (the rig's one metre triangle, scaled by the part's matrix). `blocks` answers `placements`. */
function far(blocks: Record<number, ReturnType<typeof place>[] | null>) {
  const r = rig();
  const mesh = addMesh(r, [PIPE_MESH_CLIP]);
  (r.meshes[mesh] as unknown as { geom: unknown }).geom = r.geoms[0].geom;
  const chain = addChain(r, [mesh, mesh, -1], DEG as never);
  const recs = new Map([[TREE, 20], [BUSH, 2]].map(([id, h]) => { const rec = makeRec(id, [chain]); (rec.parts[0].local as Float64Array).set([h, 0, 0, 0, 0, h, 0, 0, 0, 0, h, 0, 0, 0, 0, 1]); return [id, rec]; }));
  const a = r.a as unknown as { cache: FarDeps['cache']; executor: FarDeps['executor'] };
  let waiting = false;
  const asked: number[] = [];
  const lib = { chains: r.chains, meshes: r.meshes, batches: r.batches, objectFor: (id: number) => recs.get(id) ?? null, retainObject: () => { r.refs.retained++; }, releaseObject: () => { r.refs.released++; }, chainSlots: () => [1], slotsWaiting: () => waiting };
  const progs = (r.a as unknown as { newSet: (s: unknown) => { programs: Map<string, never> } }).newSet(farProgramSources((r.a as unknown as { shaderParams: never }).shaderParams));
  expect((r.a as unknown as { finishSet: (s: unknown) => string | null }).finishSet(progs)).toBeNull();
  let t = 0;
  const f = new FarScenery({
    gl: r.fake.gl, cache: a.cache, executor: a.executor, lib: () => lib as never, program: (n) => progs.programs.get(n) ?? null, bindFrame: () => undefined, prepareBake: () => { r.a.arena!.upload(a.cache); return r.a.arena!.vertexArray; },
    bucketTexture: () => null, surfaceTexture: () => null, hazeCube: () => null, placements: (id) => { asked.push(id); return blocks[id] as never; }, now: () => (t += 0.01),
  });
  const step = (cam: [number, number, number], patch: Partial<typeof FAR_DEFAULTS> = {}, degMul = 0) => {
    const fr = frame(cam), from = r.fake.log.length;
    f.beginFrame({ ...FAR_DEFAULTS, ...patch }, fr.view!, fr.proj!, cam, 480, cam, degMul, 50);
    const draws = f.draw(4), calls = r.fake.since(from);
    return { draws, calls, counts: calls.filter((c) => c.name === 'drawArraysInstanced').map((c) => c.args[3] as number), table: Array.from((calls.filter((c) => c.name === 'uniform4fv').map((c) => c.args[1] as Float32Array).find((v) => v.length === FAR_MAX_MODELS * 4) ?? []) as ArrayLike<number>) };
  };
  return { r, f, step, asked, setWaiting: (w: boolean) => { waiting = w; } };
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
    // Sector origin is block 8, 12: the tree stands one block east of it.
    expect(new Float32Array(buf.buffer, 0, 3)).toEqual(new Float32Array([192 + 20, 0, 20]));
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
    expect(instances(s.step(at).calls)[0][19]).toBe(0);
    s.f.setNear(id, true);
    expect(instances(s.step(at).calls)[0][19]).toBe(1);
    // selectDegradeLevel: the last level that draws ends at degrade distance (50) + ideal (100), or + max (200) at the best detail, or + min (50) at the worst.
    expect(s.step(at, {}, 0).table[3]).toBe(150);
    expect(s.step(at, {}, 1).table[3]).toBe(250);
    expect(s.step(at, {}, -1).table[3]).toBe(100);
    s.f.setNear(id, false);
    expect(instances(s.step(at).calls)[0][19]).toBe(0);
  });

  it('a block whose files are not here yet is asked again; a model whose texture is on its way is not baked yet', () => {
    const id = blockId(9, 12), blocks: Record<number, ReturnType<typeof place>[] | null> = { [id]: null }, s = far(blocks), at: [number, number, number] = [9 * 192, 5, 12 * 192 - 100];
    s.f.add(id, false);
    s.setWaiting(true);
    s.step(at);
    expect(s.f.stats.waiting).toBe(1);
    blocks[id] = [place(TREE, 20, 20)];
    s.step(at);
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
    s.f.dispose();
    expect(s.r.refs.retained).toBe(2);
    expect(s.r.refs.released).toBe(2);
    expect(s.step(at).draws).toBe(0);
  });
});

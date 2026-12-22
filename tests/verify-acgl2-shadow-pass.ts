/**
 * acgl2 M6 lightweight sun shadow (packages/acgl2/src/draw/ShadowPass.ts, shaders/shadow.ts) on the fake GL: what the caster list holds, what the receiver state does
 * on a frame that sets it and on one that does not (the hand-back), and that nothing else in the core is disturbed. The host half (frame hook, near-cascade record,
 * knob) is in verify-acgl2-shadow-host.ts. acgl2 OWNS the near cascade's depth map (ensureMap): no texture or framebuffer comes from the host.
 */
import { describe, expect, it } from 'vitest';
import {
  PIPE_LAND, PIPE_MESH_ALPHA, PIPE_MESH_OPAQUE, PIPE_SHADOW, PIPE_SHADOW_CLIP, PIPELINE_COUNT, REC_INTS, SURF_CLIP, SURF_NO_CAST, SURF_OPAQUE, TEX_UNIT_SHADOW, partCasterBits,
} from '../packages/acgl2/src/index.js';
import { addChain, addMesh, blockId, frame, matrix, rig, type Rig } from './_harness/acgl2WorldRig.ts';
import type { FrameInput } from '../packages/acgl2/src/index.js';

const CLASS_OF_SLOT = [SURF_OPAQUE, SURF_CLIP, SURF_NO_CAST];

function shadowRig(fakeOpts: Parameters<typeof rig>[1] = {}): Rig {
  const r = rig({}, fakeOpts);
  const st = r.w.store as { casterBits?: (c: number, ch: boolean) => number; batchCaster?: (row: number) => number };
  st.casterBits = (chain, character) => {
    const m = r.meshes[r.chains[chain].levelMesh[0]];
    return partCasterBits(m.batchEnd - m.batchStart, (k: number) => CLASS_OF_SLOT[r.batches.slot[m.batchStart + k]] ?? SURF_NO_CAST, m.radius, character);
  };
  st.batchCaster = (row) => CLASS_OF_SLOT[r.batches.slot[row]] ?? SURF_NO_CAST;
  return r;
}

/** World -> [0,1]^3 over the cube [0,100]^3 (column-major). */
const MAP = new Float64Array([0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 0.01, 0, 0, 0, 0, 1]);
const CAM = [0, 0, 0];

describe('shadow caster list', () => {
  it('the pipeline table carries the two shadow pipelines', () => {
    expect(PIPE_SHADOW).toBe(17);
    expect(PIPE_SHADOW_CLIP).toBe(18);
    expect(PIPELINE_COUNT).toBe(19);
  });

  it('opaque batches first, clip batches after them; parts outside the light box and parts that never cast are left out', () => {
    const r = shadowRig();
    const slot = r.w.addBlock(blockId(0, 0));
    const solid = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]);
    const mixed = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE, PIPE_MESH_OPAQUE], { radius: 2 })]); // slots 0 (opaque), 1 (clip)
    const glass = addChain(r, [addMesh(r, [PIPE_MESH_ALPHA], { radius: 2, slotBase: 2 })]); // slot 2: never casts
    const tiny = addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 0.1 })]);
    const pClipFirst = r.w.addPart(slot, mixed, matrix(20, 10, 10), 20, 10, 10);
    const pSolid = r.w.addPart(slot, solid, matrix(10, 10, 10), 10, 10, 10);
    r.w.addPart(slot, glass, matrix(30, 10, 10), 30, 10, 10);
    r.w.addPart(slot, tiny, matrix(40, 10, 10), 40, 10, 10);
    r.w.addPart(slot, solid, matrix(5000, 10, 10), 5000, 10, 10); // far outside the box
    r.a.beginFrame(frame([50, 50, -30]));
    const sp = (r.a as unknown as { shadowPass: { build(w: unknown, m: ArrayLike<number>, c: ArrayLike<number>): number; list: Int32Array; stats: { casters: number; inBox: number; clipRecords: number } } }).shadowPass;
    const n = sp.build(r.w, MAP, CAM);
    const recs: number[][] = [];
    for (let k = 0; k < n; k++) recs.push(Array.from(sp.list.subarray(k * REC_INTS, (k + 1) * REC_INTS)));
    expect(recs.map((x) => [x[0], x[2]])).toEqual([[PIPE_SHADOW, pClipFirst], [PIPE_SHADOW, pSolid], [PIPE_SHADOW_CLIP, pClipFirst]]);
    expect(recs[0][1]).toBe(-1); // depth-only: no bucket
    expect(recs[2][1]).toBe(0); // the clip record carries its surface bucket for the alpha test
    expect(sp.stats.clipRecords).toBe(1);
    expect(sp.stats.inBox).toBe(2);
  });

  it('a store without batchCaster lists nothing', () => {
    const r = shadowRig();
    (r.w.store as { batchCaster?: unknown }).batchCaster = undefined;
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(10, 10, 10), 10, 10, 10);
    r.a.beginFrame(frame([50, 50, -30]));
    const from = r.fake.log.length;
    expect(r.a.drawShadowCasters(1024, MAP)).toBe(0);
    // The map is still cleared: on a frame acgl2 owns the near cascade nothing else clears it, so a stale shadow would stay.
    const clears = r.fake.since(from).filter((c) => c.name === 'clear');
    expect(clears.length).toBe(1);
  });
});

describe('Acgl2 shadow draw and receiver on the fake GL', () => {
  function drawn(): { r: Rig; draws: number } {
    const r = shadowRig();
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(10, 10, 10), 10, 10, 10);
    r.a.beginFrame(frame([50, 50, -30]));
    const before = r.a.cache.stats.draws;
    const n = r.a.drawShadowCasters(1024, MAP);
    expect(n).toBe(1);
    return { r, draws: r.a.cache.stats.draws - before };
  }

  it('drawShadowCasters issues the caster draw into its own depth-only framebuffer at the map size, colour off, and does not touch the sampler binding', () => {
    const { r, draws } = drawn();
    expect(draws).toBe(1);
    const names = r.fake.names();
    expect(names).toContain('colorMask');
    const vp = r.fake.log.filter((c) => c.name === 'viewport').pop()!;
    expect(vp.args.slice(2)).toEqual([1024, 1024]);
    const cm = r.fake.log.filter((c) => c.name === 'colorMask');
    expect(cm.some((c) => c.args.every((v) => v === false))).toBe(true);
  });

  it('the world stats carry the caster draws of the frame (shadowCasters): the count drawShadowCasters answered, 0 on a frame that draws none, never carried over from the frame before', () => {
    const r = shadowRig();
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(10, 10, 10), 10, 10, 10);
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(20, 20, 20), 20, 20, 20);
    expect(r.w.stats.shadowCasters).toBe(0);
    r.a.beginFrame(frame([50, 50, -30]));
    expect(r.w.stats.shadowCasters).toBe(0); // before the caster step runs, a frame has drawn none
    const n = r.a.drawShadowCasters(1024, MAP);
    expect(n).toBe(2);
    expect(r.w.stats.shadowCasters).toBe(2);
    r.a.beginFrame(frame([50, 50, -30])); // the next frame never calls the caster step: the count does not carry over
    expect(r.w.stats.shadowCasters).toBe(0);
  });

  it('drawShadowCasters before beginFrame answers -1 and touches nothing (the part rows are not uploaded yet; the host then sets no receiver)', () => {
    const r = shadowRig();
    const from = r.fake.log.length;
    expect(r.a.drawShadowCasters(1024, MAP)).toBe(-1);
    expect(r.fake.since(from).filter((c) => c.name === 'clear' || c.name === 'drawElementsInstanced')).toEqual([]);
  });

  it('a frame that never sets a receiver draws its world with the receiver off, and the compare sampler is unbound afterwards (hand-back)', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    const from = r.fake.log.length;
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never);
    const log = r.fake.since(from);
    const shA = log.filter((c) => c.name === 'uniform4fv');
    expect(shA.length).toBeGreaterThan(0);
    for (const c of shA) expect(Array.from(c.args[1] as ArrayLike<number>)[0]).toBe(0); // u_shA.x = 0 on every program that has it
    const samplers = log.filter((c) => c.name === 'bindSampler' && c.args[0] === TEX_UNIT_SHADOW);
    expect(samplers.length).toBeGreaterThanOrEqual(2);
    expect(samplers[samplers.length - 1].args[1]).toBeNull(); // released: a three texture on unit 10 samples normally
  });

  it('a receiver set for the frame is written to the programs once, the frame after it is off again', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 });
    let from = r.fake.log.length;
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never);
    let a4 = r.fake.since(from).filter((c) => c.name === 'uniform4fv').map((c) => Array.from(c.args[1] as ArrayLike<number>));
    expect(a4.length).toBeGreaterThan(0);
    for (const v of a4) { expect(v[0]).toBe(1); expect(v[1]).toBeCloseTo(0.7, 5); expect(v[2]).toBeCloseTo(0.1, 5); expect(v[3]).toBeCloseTo(0.002, 5); }
    r.a.beginFrame(frame([50, 50, -30]));
    from = r.fake.log.length;
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never);
    a4 = r.fake.since(from).filter((c) => c.name === 'uniform4fv').map((c) => Array.from(c.args[1] as ArrayLike<number>));
    expect(a4.length).toBeGreaterThan(0);
    for (const v of a4) expect(v[0]).toBe(0);
  });

  it('the receiver matrix is the map matrix times the camera translation (positions in the shaders are camera-relative)', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 20, -30]));
    r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 1, offset: 0, bias: 0 });
    const from = r.fake.log.length;
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never);
    const m = r.fake.since(from).filter((c) => c.name === 'uniformMatrix4fv').map((c) => Array.from(c.args[2] as ArrayLike<number>))[0];
    expect(m).toBeDefined();
    expect(m[12]).toBeCloseTo(0.5, 6); // 50 * 0.01
    expect(m[13]).toBeCloseTo(0.2, 6);
    expect(m[14]).toBeCloseTo(-0.3, 6);
    expect(m[0]).toBeCloseTo(0.01, 9);
  });

  it('a caller-built list (drawList) is never shadowed even when the frame set a receiver', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    r.a.setShadowReceiver({ map: MAP, sun: [0, 1, 0], strength: 1, offset: 0, bias: 0 });
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never); // programs now hold on = 1
    const from = r.fake.log.length;
    r.a.drawList(new Int32Array(0), 0);
    const a4 = r.fake.since(from).filter((c) => c.name === 'uniform4fv').map((c) => Array.from(c.args[1] as ArrayLike<number>));
    expect(a4.length).toBeGreaterThan(0);
    for (const v of a4) expect(v[0]).toBe(0);
  });
});

describe('acgl2 owns the near cascade map', () => {
  const creates = (r: Rig, from: number, name: string): number => r.fake.since(from).filter((c) => c.name === name).length;
  const storages = (r: Rig, from: number): number[][] => r.fake.since(from).filter((c) => c.name === 'texStorage2D').map((c) => c.args.slice(3) as number[]);
  /** The depth maps allocated since `from` (square storage of 2048 or more; the fake has no DEPTH_COMPONENT24 constant): the part and surface tables a caster draw flushes are other, narrower textures. */
  const depthMaps = (r: Rig, from: number): number[][] => r.fake.since(from).filter((c) => c.name === 'texStorage2D' && c.args[3] === c.args[4] && (c.args[3] as number) >= 2048).map((c) => c.args.slice(3) as number[]);

  it('the first caster draw allocates a depth texture of the given size and a depth-only framebuffer; the next frames and a repeat of the same size allocate nothing', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    const sp = (r.a as unknown as { shadowPass: { mapSize: number; mapFramebuffer: unknown; mapTexture: unknown } }).shadowPass;
    expect([sp.mapSize, sp.mapFramebuffer, sp.mapTexture]).toEqual([0, null, null]);
    let from = r.fake.log.length;
    expect(r.a.drawShadowCasters(1024, MAP)).toBe(0);
    expect(storages(r, from)).toContainEqual([1024, 1024]);
    expect(creates(r, from, 'createFramebuffer')).toBe(1);
    expect(r.fake.since(from).some((c) => c.name === 'framebufferTexture2D')).toBe(true);
    expect([sp.mapSize, sp.mapFramebuffer !== null, sp.mapTexture !== null]).toEqual([1024, true, true]);
    r.a.beginFrame(frame([50, 50, -30]));
    from = r.fake.log.length;
    r.a.drawShadowCasters(1024, MAP);
    expect(creates(r, from, 'createFramebuffer') + creates(r, from, 'createTexture') + storages(r, from).length).toBe(0);
  });

  it('readBuffer(NONE) is issued only while the map framebuffer is the READ binding, and the read binding is back at the default after (the default framebuffer keeps its colour read buffer, so readPixels still works)', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    const from = r.fake.log.length;
    r.a.drawShadowCasters(512, MAP);
    const sp = (r.a as unknown as { shadowPass: { mapFramebuffer: unknown } }).shadowPass;
    const calls = r.fake.since(from).filter((c) => c.name === 'bindFramebuffer' || c.name === 'readBuffer');
    const reads = calls.map((c, i) => ({ c, i })).filter((x) => x.c.name === 'readBuffer');
    expect(reads.length).toBe(1);
    const prev = calls.slice(0, reads[0].i).filter((c) => c.name === 'bindFramebuffer' && c.args[0] === (r.fake.gl as unknown as { READ_FRAMEBUFFER: number }).READ_FRAMEBUFFER);
    expect(prev.length).toBeGreaterThan(0);
    expect(prev[prev.length - 1].args[1]).toBe(sp.mapFramebuffer);
    const after = calls.slice(reads[0].i + 1).filter((c) => c.name === 'bindFramebuffer' && c.args[0] === (r.fake.gl as unknown as { READ_FRAMEBUFFER: number }).READ_FRAMEBUFFER);
    expect(after.length).toBeGreaterThan(0);
    expect(after[after.length - 1].args[1]).toBe(null);
  });

  it('releaseShadowMap deletes the depth texture and the framebuffer (nothing held, size 0); a second release is a no-op; the next caster draw allocates them again', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    expect(r.a.drawShadowCasters(512, MAP)).toBe(0);
    const sp = (r.a as unknown as { shadowPass: { mapSize: number; mapFramebuffer: unknown; mapTexture: unknown } }).shadowPass;
    expect(sp.mapSize).toBe(512);
    const dels = (from: number, name: string): number => r.fake.since(from).filter((c) => c.name === name).length;
    let from = r.fake.log.length;
    r.a.releaseShadowMap();
    expect([dels(from, 'deleteFramebuffer'), dels(from, 'deleteTexture')]).toEqual([1, 1]);
    expect([sp.mapSize, sp.mapFramebuffer, sp.mapTexture]).toEqual([0, null, null]);
    from = r.fake.log.length;
    r.a.releaseShadowMap();
    expect([dels(from, 'deleteFramebuffer'), dels(from, 'deleteTexture')]).toEqual([0, 0]);
    r.a.beginFrame(frame([50, 50, -30]));
    from = r.fake.log.length;
    expect(r.a.drawShadowCasters(512, MAP)).toBe(0);
    expect([creates(r, from, 'createFramebuffer'), storages(r, from)]).toEqual([1, [[512, 512]]]);
    expect(sp.mapSize).toBe(512);
  });

  it('a different size reallocates the map and frees the old one; the receiver samples the new map', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    r.a.drawShadowCasters(512, MAP);
    const from = r.fake.log.length;
    r.a.drawShadowCasters(1024, MAP);
    expect(storages(r, from)).toContainEqual([1024, 1024]);
    expect(creates(r, from, 'deleteFramebuffer')).toBe(1);
    expect(creates(r, from, 'deleteTexture')).toBe(1);
    const sp = (r.a as unknown as { shadowPass: { mapSize: number } }).shadowPass;
    expect(sp.mapSize).toBe(1024);
  });

  it('an unusable size, or a framebuffer the GL calls incomplete, draws nothing and answers -1 (the host sets no receiver); the half-made objects are deleted', () => {
    const r = shadowRig();
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(10, 10, 10), 10, 10, 10);
    r.a.beginFrame(frame([50, 50, -30]));
    for (const bad of [0, -5, NaN, Infinity]) expect(r.a.drawShadowCasters(bad, MAP), `size ${bad}`).toBe(-1);
    r.fake.setOptions({ incompleteFramebuffer: true });
    const from = r.fake.log.length;
    expect(r.a.drawShadowCasters(1024, MAP)).toBe(-1);
    expect(r.fake.since(from).filter((c) => c.name === 'clear' || c.name === 'drawElementsInstanced')).toEqual([]);
    expect(creates(r, from, 'deleteFramebuffer')).toBe(1);
    expect(creates(r, from, 'deleteTexture')).toBe(1);
    // The failure is LATCHED (F5): a map that cannot be had is not allocated and deleted again every frame, even once the GL would say complete.
    r.fake.setOptions({ incompleteFramebuffer: false });
    const later = r.fake.log.length;
    expect(r.a.drawShadowCasters(1024, MAP)).toBe(-1);
    expect(creates(r, later, 'createTexture') + creates(r, later, 'createFramebuffer')).toBe(0);
  });

  it('F5: a side the GPU cannot give falls back to 2048, reports the cap to the host, and never asks for the larger one again', () => {
    const r = shadowRig({ limits: { maxTextureSize: 2048 } });
    const slot = r.w.addBlock(blockId(0, 0));
    r.w.addPart(slot, addChain(r, [addMesh(r, [PIPE_MESH_OPAQUE], { radius: 2 })]), matrix(10, 10, 10), 10, 10, 10);
    r.a.beginFrame(frame([50, 50, -30]));
    expect(r.a.shadowMapCap).toBe(0);
    const from = r.fake.log.length;
    expect(r.a.drawShadowCasters(4096, MAP)).toBeGreaterThanOrEqual(0);
    expect(depthMaps(r, from)).toEqual([[2048, 2048]]);
    expect(r.a.shadowMapCap).toBe(2048);
    const again = r.fake.log.length;
    expect(r.a.drawShadowCasters(4096, MAP)).toBeGreaterThanOrEqual(0);
    expect(creates(r, again, 'createTexture') + creates(r, again, 'createFramebuffer') + creates(r, again, 'deleteTexture')).toBe(0); // no per-frame recreate
  });

  it('F5: a 4096 framebuffer the driver calls incomplete falls back to 2048 once and latches it', () => {
    let armed = false, calls = 0; // the rig's own set-up checks framebuffers too: only the map's allocations count
    const r = shadowRig({ limits: { maxTextureSize: 16384 }, framebufferStatus: () => (armed && ++calls === 1 ? 0 : 0x8cd5) }); // a GPU that CAN make 4096, so the fallback is the framebuffer's, not the limit's
    armed = true;
    r.a.beginFrame(frame([50, 50, -30]));
    const from = r.fake.log.length;
    expect(r.a.drawShadowCasters(4096, MAP)).toBeGreaterThanOrEqual(0);
    expect(depthMaps(r, from)).toEqual([[4096, 4096], [2048, 2048]]);
    expect(r.a.shadowMapCap).toBe(2048);
    const again = r.fake.log.length;
    r.a.drawShadowCasters(4096, MAP);
    expect(depthMaps(r, again)).toEqual([]);
  });

  it('a texture handed in with the receiver overrides the map (the GL smoke draws into a map of its own)', () => {
    const r = shadowRig();
    r.a.beginFrame(frame([50, 50, -30]));
    r.a.drawShadowCasters(256, MAP);
    const own = { kind: 'smoke texture' } as unknown as WebGLTexture;
    r.a.setShadowReceiver({ texture: own, map: MAP, sun: [0, 1, 0], strength: 1, offset: 0, bias: 0 });
    const from = r.fake.log.length;
    r.a.drawOpaque({ framebuffer: null, width: 64, height: 64 } as never);
    expect(r.fake.since(from).some((c) => c.name === 'bindTexture' && c.args[1] === own)).toBe(true);
  });
});

describe('the water land programs receive the sun shadow (High draws the whole terrain with landWater / landWater2)', () => {
  // With the water effect on (High) `landWater` or `landWater2` draws every terrain block in place of `land` (Acgl2.waterSwapIn). The receiver uniforms went only to `land`, so the High ground had no
  // shadow at all while objects, drawn by `mesh`, kept theirs. These tests read the program the terrain draw ACTUALLY binds (the PIPE_LAND slot the executor is handed) and what that program received.
  type Loc = { name?: string; program?: unknown } | null;
  const target = { framebuffer: null, width: 64, height: 64 };
  const water = (level: number): NonNullable<FrameInput['water']> => ({ level, time: 3, loadRadius: 5, skyH: [0.7, 0.8, 0.9], skyZ: [0.1, 0.2, 0.9], skyOk: true });
  const fr = (level: number): FrameInput => ({ ...frame([50, 50, -30]), water: water(level) });
  const RECV = { map: MAP, sun: [0, 1, 0], strength: 0.7, offset: 0.1, bias: 0.002 };
  type Priv = { waterProgs: { get(n: string): { handle: unknown } } | null; water2Progs: { get(n: string): { handle: unknown } } | null; programs: { programs: Map<string, { handle: unknown }> } };
  const locOf = (c: { args: unknown[] }): Loc => c.args[0] as Loc;
  /** Draw one frame at water `level` (receiver set or not) and report the terrain program the draw bound, with the `u_shA` / `u_shMat` writes it received before that draw. */
  function terrainFrame(r: Rig, level: number, receiver: boolean): { handle: unknown; shA: number[] | null; mat: boolean } {
    r.a.beginFrame(fr(level));
    if (receiver) r.a.setShadowReceiver(RECV);
    let handle: unknown = null, at = -1;
    const exec = r.a.executor.execute.bind(r.a.executor);
    r.a.executor.execute = ((list: Int32Array, count: number, ctx: { pipelines: readonly { program: { handle: unknown } }[] }, ...rest: unknown[]) => {
      if (handle === null) { handle = ctx.pipelines[PIPE_LAND].program.handle; at = r.fake.log.length; }
      return (exec as (...a: unknown[]) => unknown)(list, count, ctx, ...rest);
    }) as typeof r.a.executor.execute;
    r.fake.log.length = 0;
    try { r.a.drawOpaque(target as never); } finally { r.a.executor.execute = exec as typeof r.a.executor.execute; }
    const before = r.fake.log.slice(0, Math.min(at, r.fake.log.length));
    const writes = before.filter((c) => c.name === 'uniform4fv' && locOf(c)?.name === 'u_shA' && locOf(c)?.program === handle);
    return { handle, shA: writes.length > 0 ? Array.from(writes[writes.length - 1].args[1] as ArrayLike<number>) : null, mat: before.some((c) => c.name === 'uniformMatrix4fv' && locOf(c)?.name === 'u_shMat' && locOf(c)?.program === handle) };
  }
  /** A rig past the link of the water programs at `level` (two frames compile and link them; level 2 also its own set). */
  function linked(level: number): Rig {
    const r = shadowRig();
    for (let i = 0; i < 3; i++) { r.a.beginFrame(fr(level)); r.a.drawOpaque(target as never); }
    return r;
  }
  const plainLand = (r: Rig): unknown => (r.a as unknown as Priv).programs.programs.get('land')!.handle;

  for (const level of [1, 2]) {
    it(`water level ${level}: the program the terrain draw binds is a water program, and it received the receiver on with the strength, offset and bias, and the map matrix`, () => {
      const r = linked(level);
      const got = terrainFrame(r, level, true);
      expect(got.handle).not.toBeNull();
      expect(got.handle).not.toBe(plainLand(r)); // the water variant draws the terrain at High
      const priv = r.a as unknown as Priv;
      expect(got.handle).toBe(level === 2 ? priv.water2Progs!.get('landWater2').handle : priv.waterProgs!.get('landWater').handle);
      expect(got.shA).not.toBeNull();
      expect(got.shA![0]).toBe(1);
      expect(got.shA![1]).toBeCloseTo(0.7, 5);
      expect(got.shA![2]).toBeCloseTo(0.1, 5);
      expect(got.shA![3]).toBeCloseTo(0.002, 5);
      expect(got.mat).toBe(true);
    });
  }

  it('a frame with no receiver turns the program the terrain binds back off', () => {
    const r = linked(1);
    terrainFrame(r, 1, true);
    const got = terrainFrame(r, 1, false);
    expect(got.shA).not.toBeNull();
    expect(got.shA![0]).toBe(0);
  });

  it('a level 1 -> 2 -> 1 switch: at every step the program the terrain binds got the receiver on, and the handles are the level programs', () => {
    const r = linked(1);
    const l1 = terrainFrame(r, 1, true);
    expect(l1.shA?.[0]).toBe(1);
    let l2: ReturnType<typeof terrainFrame> = l1;
    for (let i = 0; i < 3; i++) { l2 = terrainFrame(r, 2, true); } // the level 2 set compiles and links over the first frames
    expect(l2.handle).not.toBe(l1.handle);
    expect(l2.shA?.[0]).toBe(1);
    expect(l2.mat).toBe(true);
    const back = terrainFrame(r, 1, true);
    expect(back.handle).toBe(l1.handle);
    expect(back.shA?.[0]).toBe(1);
    expect(back.mat).toBe(true);
  });

  it('High to Classic: the released water program is no longer a receiver (no useProgram, no uniform write to it), and the plain land program receives', () => {
    const r = linked(1);
    const water1 = (r.a as unknown as Priv).waterProgs!.get('landWater').handle;
    terrainFrame(r, 1, true);
    // Classic: water level 0 releases the field but leaves the level 1 program linked
    const got = terrainFrame(r, 0, true);
    expect(got.handle).toBe(plainLand(r));
    expect(got.shA?.[0]).toBe(1);
    // across the on and off changes of a few Classic frames nothing touches the unused water program
    r.fake.log.length = 0;
    for (const on of [true, false, true, false]) terrainFrame(r, 0, on);
    const touched = r.fake.log.filter((c) => (c.name === 'useProgram' && c.args[0] === water1) || (c.name.startsWith('uniform') && locOf(c)?.program === water1));
    expect(touched).toEqual([]);
  });

  it('Classic and Low draw no water (level 0): no water program exists, and the receiver is written to the plain land and mesh programs exactly as before', () => {
    const r = shadowRig();
    for (let i = 0; i < 3; i++) { r.a.beginFrame(fr(0)); r.a.drawOpaque(target as never); }
    r.a.beginFrame(fr(0));
    r.a.setShadowReceiver(RECV);
    r.fake.log.length = 0;
    r.a.drawOpaque(target as never);
    const priv = r.a as unknown as Priv;
    expect(priv.waterProgs).toBeNull();
    expect(priv.water2Progs).toBeNull();
    const plain = new Set<unknown>(['land', 'mesh', 'meshMulti'].map((n) => priv.programs.programs.get(n)?.handle).filter((h) => h !== undefined));
    const writers = r.fake.log.filter((c) => c.name === 'uniform4fv' && locOf(c)?.name === 'u_shA').map((c) => locOf(c)?.program);
    expect(writers.length).toBeGreaterThan(0);
    for (const w of writers) expect(plain.has(w)).toBe(true);
  });
});

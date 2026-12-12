/**
 * @ac/acgl2 Capabilities (limits, extension detection, the startup self-check) and the Acgl2 constructor wiring (program
 * compile at init, health, invalidateGlState, stats).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, programSources } from '../packages/acgl2/src/index.js';
import {
  BLOCKS_UBO_BYTES, COMPLETION_STATUS_KHR, WEBGL2_MINIMUMS, assertLimitsUsable, maxParts, maxSurfaces, partsPerRow, readCapabilities, readLimits,
  runSelfCheck, surfacesPerRow,
} from '../packages/acgl2/src/gl/Capabilities.js';
import { FAKE_DESKTOP, FAKE_MINIMUMS, createFakeGl } from './_harness/acgl2FakeGl.ts';

describe('acgl2 Capabilities', () => {
  it('the exported WebGL2 minimums are the spec numbers the task names', () => {
    expect(WEBGL2_MINIMUMS.maxTextureSize).toBe(2048);
    expect(WEBGL2_MINIMUMS.maxArrayTextureLayers).toBe(256);
    expect(WEBGL2_MINIMUMS.maxUniformBlockSize).toBe(16384);
    expect(WEBGL2_MINIMUMS.maxUniformBufferBindings).toBe(24);
    expect(WEBGL2_MINIMUMS).toEqual(FAKE_MINIMUMS);
  });

  it('reads each limit once from getParameter and detects the optional extensions', () => {
    const fake = createFakeGl({ limits: FAKE_DESKTOP, extensions: ['WEBGL_multi_draw', 'KHR_parallel_shader_compile'] });
    const caps = readCapabilities(fake.gl);
    expect(readLimits(fake.gl)).toEqual(FAKE_DESKTOP);
    expect(caps.maxTextureSize).toBe(16384);
    expect(caps.multiDraw).not.toBeNull();
    expect(caps.parallelShaderCompile).toBe(true);
    const none = readCapabilities(createFakeGl().gl);
    expect(none.multiDraw).toBeNull();
    expect(none.parallelShaderCompile).toBe(false);
  });

  it('everything sized from the limits stays within the WebGL2 minimums', () => {
    const l = FAKE_MINIMUMS;
    assertLimitsUsable(l);
    expect(partsPerRow(l) * 4).toBeLessThanOrEqual(l.maxTextureSize);
    expect(surfacesPerRow(l) * 2).toBeLessThanOrEqual(l.maxTextureSize);
    expect(maxParts(l) / partsPerRow(l)).toBeLessThanOrEqual(l.maxTextureSize); // rows
    expect(maxSurfaces(l) / surfacesPerRow(l)).toBeLessThanOrEqual(l.maxTextureSize);
    expect(BLOCKS_UBO_BYTES).toBeLessThanOrEqual(l.maxUniformBlockSize);
    // a device with a narrower texture limit gets narrower rows, never wider than it can hold
    const narrow = { ...l, maxTextureSize: 64 };
    expect(partsPerRow(narrow) * 4).toBeLessThanOrEqual(64);
    expect(surfacesPerRow(narrow) * 2).toBeLessThanOrEqual(64);
  });

  it('a device below what the package needs is refused with the limit named', () => {
    expect(() => assertLimitsUsable({ ...FAKE_MINIMUMS, maxUniformBlockSize: 512 })).toThrow(/MAX_UNIFORM_BLOCK_SIZE/);
    expect(() => assertLimitsUsable({ ...FAKE_MINIMUMS, maxUniformBufferBindings: 1 })).toThrow(/uniform buffer bindings/);
    expect(() => assertLimitsUsable({ ...FAKE_MINIMUMS, maxTextureImageUnits: 2 })).toThrow(/texture units/);
  });
});

describe('acgl2 startup self-check', () => {
  it('passes when all three probes read back 255 and leaves nothing allocated', () => {
    const fake = createFakeGl();
    const res = runSelfCheck(fake.gl);
    expect(res).toEqual({ ok: true });
    // every object it made was deleted
    for (const kind of ['buffer', 'texture', 'shader', 'program', 'framebuffer', 'vao']) {
      expect(fake.deleted(kind).length, kind).toBe(fake.created(kind).length);
    }
    // it probed an RGBA32F and an RGBA32UI texel and drew once
    const formats = fake.log.filter((c) => c.name === 'texStorage2D').map((c) => c.args[2]);
    expect(formats).toContain(fake.gl.RGBA32F);
    expect(formats).toContain(fake.gl.RGBA32UI);
    expect(fake.count('drawArrays')).toBe(1);
  });

  it('names each failing probe from the pixel it read back', () => {
    for (const [bytes, expected] of [[[0, 255, 255, 255], 'uniform block'], [[255, 0, 255, 255], 'RGBA32F'], [[255, 255, 0, 255], 'RGBA32UI']] as const) {
      const fake = createFakeGl({ readPixelsBytes: [...bytes] });
      const res = runSelfCheck(fake.gl);
      expect(res.ok).toBe(false);
      expect(res.reason).toContain(expected);
    }
  });

  it('reports a compile failure, an incomplete target and a thrown error as ok:false with a reason, restoring state', () => {
    const compile = createFakeGl({ failCompileContaining: 'texelFetch' });
    const c = runSelfCheck(compile.gl);
    expect(c.ok).toBe(false);
    expect(c.reason).toMatch(/compile failed/);
    const inc = createFakeGl({ incompleteFramebuffer: true });
    const i = runSelfCheck(inc.gl);
    expect(i.ok).toBe(false);
    expect(i.reason).toMatch(/incomplete/);
    const thr = createFakeGl({ throwOnDrawArrays: true });
    const t = runSelfCheck(thr.gl);
    expect(t.ok).toBe(false);
    expect(t.reason).toMatch(/threw/);
    // after a throw it still restored the framebuffer binding and freed what it made
    const binds = thr.log.filter((c2) => c2.name === 'bindFramebuffer');
    expect(binds.length).toBeGreaterThan(0);
    expect(thr.deleted('texture').length).toBe(thr.created('texture').length);
  });
});

describe('acgl2 Acgl2 constructor', () => {
  it('compiles the whole program family at init, before any link status is read, and never relinks', () => {
    const fake = createFakeGl({ extensions: ['KHR_parallel_shader_compile'] });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.health).toEqual({ ok: true });
    expect(a.finishPrograms()).toBeNull();
    const expected = programSources({ partsPerRow: 256, surfacesPerRow: 512 }).length;
    expect(expected).toBe(3);
    // the self-check owns one program; the family adds `expected`
    const links = fake.log.map((c, i) => [c.name, i] as const).filter(([n]) => n === 'linkProgram').map(([, i]) => i);
    expect(links.length).toBe(1 + expected);
    const familyLinks = links.slice(1);
    // every family link is issued before the first family link-status query (they compile in parallel)
    const familyStatus = fake.log.findIndex((c, i) => c.name === 'getProgramParameter' && i > familyLinks[0] && c.args[1] === fake.gl.LINK_STATUS);
    expect(familyStatus).toBeGreaterThan(familyLinks[familyLinks.length - 1]);
    expect(a.programsReady()).toBe(true);
    expect(fake.count('linkProgram')).toBe(links.length);
    expect(a.programs!.programs.size).toBe(expected);
  });

  it('programsReady() follows COMPLETION_STATUS_KHR and is true without the extension', () => {
    let done = false;
    const fake = createFakeGl({ extensions: ['KHR_parallel_shader_compile'], completion: () => done });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.programsReady()).toBe(false);
    done = true;
    expect(a.programsReady()).toBe(true);
    expect(fake.log.some((c) => c.name === 'getProgramParameter' && c.args[1] === COMPLETION_STATUS_KHR)).toBe(true);
    const plain = new Acgl2({ gl: createFakeGl().gl });
    expect(plain.programsReady()).toBe(true);
  });

  it('adds the gl_DrawID variants only when WEBGL_multi_draw exists', () => {
    const withExt = new Acgl2({ gl: createFakeGl({ extensions: ['WEBGL_multi_draw'] }).gl });
    expect(withExt.finishPrograms()).toBeNull();
    expect(Array.from(withExt.programs!.programs.keys()).sort()).toEqual(['land', 'mesh', 'meshMulti', 'punch', 'punchMulti']);
    const without = new Acgl2({ gl: createFakeGl().gl });
    without.finishPrograms();
    expect(Array.from(without.programs!.programs.keys()).sort()).toEqual(['land', 'mesh', 'punch']);
  });

  it('a failed self-check leaves the core unusable with the reason, and builds nothing else', () => {
    const fake = createFakeGl({ readPixelsBytes: [255, 0, 255, 255] });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.health.ok).toBe(false);
    expect(a.health.reason).toMatch(/RGBA32F/);
    expect(a.arena).toBeNull();
    expect(a.programs).toBeNull();
    expect(() => a.drawList(new Int32Array(0), 0)).toThrow(/unusable/);
  });

  it('a device below the minimums is unhealthy without touching GL beyond the limit reads', () => {
    const fake = createFakeGl({ limits: { maxUniformBlockSize: 512 } });
    const a = new Acgl2({ gl: fake.gl });
    expect(a.health.ok).toBe(false);
    expect(fake.count('createProgram')).toBe(0);
  });

  it('selfCheck:false skips the probe', () => {
    const fake = createFakeGl({ readPixelsBytes: [0, 0, 0, 0] });
    const a = new Acgl2({ gl: fake.gl, selfCheck: false });
    expect(a.health.ok).toBe(true);
    expect(fake.count('drawArrays')).toBe(0);
  });

  it('a program link failure turns the core unhealthy with the program named', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl, selfCheck: false });
    fake.setOptions({ failLink: true });
    const reason = a.finishPrograms();
    expect(reason).toMatch(/failed to link/);
    expect(a.health.ok).toBe(false);
    expect(a.standardPipelines()).toBeNull();
  });

  it('invalidateGlState() makes the cache re-issue; stats mirror the cache counters', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    a.finishPrograms();
    const p = fake.gl.createProgram()!;
    a.cache.useProgram(p);
    const calls = fake.count('useProgram');
    a.cache.useProgram(p);
    expect(fake.count('useProgram')).toBe(calls);
    a.invalidateGlState();
    a.cache.useProgram(p);
    expect(fake.count('useProgram')).toBe(calls + 1);
    expect(a.stats.programSwitches).toBe(a.cache.stats.programSwitches);
    expect(a.stats.glCalls).toBe(a.cache.stats.glCalls);
  });

  it('beginFrame/drawOpaque/drawAlpha stay M1-5 and say so', () => {
    const a = new Acgl2({ gl: createFakeGl().gl });
    expect(() => a.beginFrame({} as never)).toThrow(/M1-5/);
    expect(() => a.drawOpaque({} as never)).toThrow(/M1-5/);
  });

  it('drawList(): uploads, binds the data textures and UBOs through the cache, and runs the list', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    const arena = a.arena!;
    const mesh = arena.add({
      positions: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]), normals: new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]),
      uvs: new Float32Array([0, 0, 1, 0, 0, 1]), indices: new Uint16Array([0, 1, 2]), surfaceIndices: [5],
    }, () => ({ slot: 2, list: 'opaque' }));
    a.parts!.set(0, [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1], [0, 0, 0], 0);
    a.surfaces!.set(2, { bucket: 0, layer: 0, alphaRef: 0, luminosity: 0, translucency: 0, uvScrollU: 0, uvScrollV: 0, flags: 0 });
    const h = a.textures!.acquire('t', { width: 4, height: 4 }, new Uint8Array(64).fill(200))!;
    const b = mesh.batches[0];
    const list = new Int32Array([0, h.bucket, 0, b.surfaceSlot, b.firstIndex, b.count]);
    const pipelines = a.standardPipelines()!;
    a.cache.resetFrame();
    const from = fake.log.length;
    const sum = a.drawList(list, 1, pipelines);
    expect(sum.drawCalls).toBe(1);
    expect(fake.count('drawElements', from)).toBe(1);
    expect(fake.count('bufferSubData', from)).toBeGreaterThanOrEqual(2);
    expect(fake.count('texSubImage2D', from)).toBe(2); // parts + surfaces
    expect(a.stats.draws).toBe(1);
    expect(a.stats.triangles).toBe(1);
    // Everything the draw path issued went through the cache's counter or was noted by an upload path.
    expect(a.stats.glCalls).toBe(fake.log.length - from);
  });
});

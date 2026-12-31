/**
 * @ac/acgl2 Capabilities (limits, extension detection, the startup self-check) and the Acgl2 constructor wiring (program
 * compile at init, health, invalidateGlState, stats).
 */
import { describe, expect, it } from 'vitest';
import { Acgl2, PIPELINE_COUNT, PIPE_CELL, PIPE_CELL_INVALPHA_ADD, PIPE_MESH_OPAQUE, PIPE_SHADOW_CLIP, programSources } from '../packages/acgl2/src/index.js';
import {
  BLOCK_TEX_WIDTH, CELL_BLOCKS_PER_ROW, COMPLETION_STATUS_KHR, MAX_BLOCKS, WEBGL2_MINIMUMS, assertLimitsUsable, maxParts, maxSurfaces, partsPerRow, readCapabilities, readLimits,
  runSelfCheck, surfacesPerRow,
} from '../packages/acgl2/src/gl/Capabilities.js';
import { FRAME_BYTES } from '../packages/acgl2/src/gl/Ubo.js';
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
    expect(FRAME_BYTES).toBeLessThanOrEqual(l.maxUniformBlockSize);
    expect(MAX_BLOCKS / BLOCK_TEX_WIDTH).toBeLessThanOrEqual(l.maxTextureSize); // block-offset texture rows
    expect(MAX_BLOCKS / CELL_BLOCKS_PER_ROW).toBeLessThanOrEqual(l.maxTextureSize); // cell-layer texture rows
    // a device with a narrower texture limit gets narrower rows, never wider than it can hold
    const narrow = { ...l, maxTextureSize: 64 };
    expect(partsPerRow(narrow) * 4).toBeLessThanOrEqual(64);
    expect(surfacesPerRow(narrow) * 2).toBeLessThanOrEqual(64);
  });

  it('a device below what the package needs is refused with the limit named', () => {
    expect(() => assertLimitsUsable({ ...FAKE_MINIMUMS, maxUniformBlockSize: 128 })).toThrow(/MAX_UNIFORM_BLOCK_SIZE/);
    expect(() => assertLimitsUsable({ ...FAKE_MINIMUMS, maxVertexTextureImageUnits: 2 })).toThrow(/3 vertex texture units/);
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

  it('restores everything it touches: enables, colour mask, pixel store, bindings of units 0-2, UBO point 0, COPY_WRITE, unit', () => {
    const fake = createFakeGl();
    const g = fake.gl;
    g.enable(g.BLEND); g.enable(g.SCISSOR_TEST); // DEPTH_TEST and CULL_FACE stay off
    g.colorMask(true, false, true, false);
    g.pixelStorei(g.UNPACK_FLIP_Y_WEBGL, true); g.pixelStorei(g.UNPACK_ALIGNMENT, 1); g.pixelStorei(g.UNPACK_ROW_LENGTH, 7);
    const t0 = g.createTexture(), t2 = g.createTexture();
    g.activeTexture(g.TEXTURE0); g.bindTexture(g.TEXTURE_2D, t0);
    g.activeTexture(g.TEXTURE0 + 2); g.bindTexture(g.TEXTURE_2D, t2);
    g.activeTexture(g.TEXTURE0 + 3);
    const ub = g.createBuffer(); g.bindBufferRange(g.UNIFORM_BUFFER, 0, ub, 256, 64);
    const cw = g.createBuffer(); g.bindBuffer(g.COPY_WRITE_BUFFER, cw);
    const prog = g.createProgram(); g.useProgram(prog);
    const vao = g.createVertexArray(); g.bindVertexArray(vao);
    const from = fake.log.length;
    expect(runSelfCheck(g)).toEqual({ ok: true });
    expect([g.isEnabled(g.BLEND), g.isEnabled(g.DEPTH_TEST), g.isEnabled(g.SCISSOR_TEST), g.isEnabled(g.CULL_FACE)]).toEqual([true, false, true, false]);
    expect(g.getParameter(g.COLOR_WRITEMASK)).toEqual([true, false, true, false]);
    expect([g.getParameter(g.UNPACK_FLIP_Y_WEBGL), g.getParameter(g.UNPACK_ALIGNMENT), g.getParameter(g.UNPACK_ROW_LENGTH)]).toEqual([true, 1, 7]);
    expect(g.getParameter(g.ACTIVE_TEXTURE)).toBe(g.TEXTURE0 + 3);
    g.activeTexture(g.TEXTURE0); expect(g.getParameter(g.TEXTURE_BINDING_2D)).toBe(t0);
    g.activeTexture(g.TEXTURE0 + 1); expect(g.getParameter(g.TEXTURE_BINDING_2D)).toBeNull();
    g.activeTexture(g.TEXTURE0 + 2); expect(g.getParameter(g.TEXTURE_BINDING_2D)).toBe(t2);
    expect(g.getIndexedParameter(g.UNIFORM_BUFFER_BINDING, 0)).toBe(ub);
    expect([g.getIndexedParameter(g.UNIFORM_BUFFER_START, 0), g.getIndexedParameter(g.UNIFORM_BUFFER_SIZE, 0)]).toEqual([256, 64]);
    expect(g.getParameter(g.COPY_WRITE_BUFFER_BINDING)).toBe(cw);
    expect(g.getParameter(g.CURRENT_PROGRAM)).toBe(prog);
    expect(g.getParameter(g.VERTEX_ARRAY_BINDING)).toBe(vao);
    // its own uploads ran with the pixel store at the defaults (the RGBA32UI one is INVALID_OPERATION with FLIP_Y set on a real context)
    const during = fake.since(from);
    const flipOff = during.findIndex((c) => c.name === 'pixelStorei' && c.args[0] === g.UNPACK_FLIP_Y_WEBGL && c.args[1] === false);
    const firstUpload = during.findIndex((c) => c.name === 'texSubImage2D');
    expect(flipOff).toBeGreaterThanOrEqual(0);
    expect(flipOff).toBeLessThan(firstUpload);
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
    expect(expected).toBe(13); // land, mesh, punch, shadow, cell, particle, sky, horizon, marker, contact, skygrad, veil, veilstars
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

  it('the gl_DrawID variants compile only when multidraw is on AND the extension exists (lazily, once)', () => {
    const off = new Acgl2({ gl: createFakeGl({ extensions: ['WEBGL_multi_draw'] }).gl });
    expect(off.finishPrograms()).toBeNull();
    expect(Array.from(off.programs!.programs.keys()).sort()).toEqual(['cell', 'contact', 'horizon', 'land', 'marker', 'mesh', 'particle', 'punch', 'shadow', 'sky', 'skygrad', 'veil', 'veilstars']); // extension present, switch off: no extra compile
    const on = new Acgl2({ gl: createFakeGl({ extensions: ['WEBGL_multi_draw'] }).gl, executor: { multidraw: true } });
    expect(on.finishPrograms()).toBeNull();
    expect(Array.from(on.programs!.programs.keys()).sort()).toEqual(['cell', 'cellMulti', 'contact', 'horizon', 'land', 'marker', 'mesh', 'meshMulti', 'particle', 'punch', 'punchMulti', 'shadow', 'sky', 'skygrad', 'veil', 'veilstars']);
    // switching it on later compiles them then, rebuilds the table, and a second switch compiles nothing more
    const fake = createFakeGl({ extensions: ['WEBGL_multi_draw'] });
    const late = new Acgl2({ gl: fake.gl });
    late.finishPrograms();
    const links = fake.count('linkProgram');
    late.setExecutorOptions({ multidraw: true });
    expect(late.finishPrograms()).toBeNull();
    expect(fake.count('linkProgram')).toBe(links + 3);
    expect(Array.from(late.programs!.programs.keys()).sort()).toEqual(['cell', 'cellMulti', 'contact', 'horizon', 'land', 'marker', 'mesh', 'meshMulti', 'particle', 'punch', 'punchMulti', 'shadow', 'sky', 'skygrad', 'veil', 'veilstars']);
    expect(late.standardPipelines()![0].programMulti?.name).toBe('meshMulti');
    late.setExecutorOptions({ multidraw: false }); late.setExecutorOptions({ multidraw: true });
    expect(fake.count('linkProgram')).toBe(links + 3);
    // without the extension the switch builds nothing
    const none = createFakeGl();
    const n = new Acgl2({ gl: none.gl, executor: { multidraw: true } });
    n.finishPrograms();
    expect(Array.from(n.programs!.programs.keys()).sort()).toEqual(['cell', 'contact', 'horizon', 'land', 'marker', 'mesh', 'particle', 'punch', 'shadow', 'sky', 'skygrad', 'veil', 'veilstars']);
  });

  it('PIPE_CELL is the cell program in the opaque pass with the standard opaque state (LESS, depth write, cull back, no blend); its multi variant follows multidraw', () => {
    const a = new Acgl2({ gl: createFakeGl({ extensions: ['WEBGL_multi_draw'] }).gl, executor: { multidraw: true } });
    const table = a.standardPipelines()!;
    expect(table.length).toBe(PIPELINE_COUNT);
    expect(PIPELINE_COUNT).toBe(PIPE_SHADOW_CLIP + 1); // the two shadow pipelines follow the cell family
    const cell = table[PIPE_CELL];
    expect(cell.program.name).toBe('cell');
    expect(cell.programMulti?.name).toBe('cellMulti');
    const opaque = table[PIPE_MESH_OPAQUE];
    const { program, programMulti, ...state } = cell;
    const { program: _p, programMulti: _m, ...opaqueState } = opaque;
    expect(program).not.toBe(opaque.program);
    expect(programMulti).not.toBe(opaque.programMulti);
    expect(state).toEqual(opaqueState);
    expect(cell.pass).toBe(0);
    expect(cell.cullBack).toBe(true);
    expect(cell.blend).toBeNull();
    const plain = new Acgl2({ gl: createFakeGl().gl });
    expect(plain.standardPipelines()![PIPE_CELL].programMulti).toBeUndefined();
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
    const fake = createFakeGl({ limits: { maxUniformBlockSize: 128 } });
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
    // every later call answers the same, not null (a polling host must not read the second call as success)
    expect(a.finishPrograms()).toBe(reason);
    expect(a.health.ok).toBe(false);
    expect(a.standardPipelines()).toBeNull();
  });

  it('dispose() leaves none of its programs current, so a second core on the same context restores a live program (no INVALID_OPERATION)', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    a.finishPrograms();
    const mine = a.programs!.programs.get('mesh')!.handle;
    fake.gl.useProgram(mine); // a draw left the core's program current
    const other = fake.gl.createProgram()!;
    a.dispose();
    expect(fake.deleted('program')).toContain(mine);
    expect(fake.gl.getParameter(fake.gl.CURRENT_PROGRAM)).toBeNull();
    // a host program that is current at dispose is not the core's to unbind
    const b = new Acgl2({ gl: fake.gl });
    b.finishPrograms();
    fake.gl.useProgram(other);
    b.dispose();
    expect(fake.gl.getParameter(fake.gl.CURRENT_PROGRAM)).toBe(other);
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

  it('beginFrame hands the frame input\'s landscapeTexScale to the Frame block and its anisotropy to the texture arrays (and 1 / 1 when omitted)', () => {
    const fake = createFakeGl({ extensions: ['EXT_texture_filter_anisotropic'], maxAnisotropy: 8 });
    const a = new Acgl2({ gl: fake.gl });
    a.finishPrograms();
    const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -1, 0]);
    const base = {
      view, proj, cameraPos: new Float64Array(3),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    const sunW = (): number => {
      const bytes = fake.bufferBytes(a.ubos!.frameBuffer)!;
      return new Float32Array(bytes.buffer, bytes.byteOffset, FRAME_BYTES / 4)[19];
    };
    a.beginFrame({ ...base, landscapeTexScale: 2, anisotropy: 64 });
    expect(sunW()).toBe(2);
    expect(a.textures!.anisotropy).toBe(8); // clamped to the device cap
    a.beginFrame({ ...base, frameNo: 2 });
    expect(sunW()).toBe(1);
    // negative = the ground's texture goes by distance: only the schemes that keep full cells far out
    for (const [farLodScheme, want] of [['high', 2], ['ultra', -2], ['full', -2], ['retail', 2]] as const) { a.beginFrame({ ...base, landscapeTexScale: 2, farLodScheme, frameNo: 3 }); expect(sunW(), farLodScheme).toBe(want); }
    a.beginFrame({ ...base, frameNo: 4 });
    expect(a.textures!.anisotropy).toBe(1);
  });

  it('beginFrame/drawOpaque/drawAlpha run an empty world without drawing anything', () => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl });
    a.finishPrograms();
    const view = new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const proj = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, -1, -1, 0, 0, -1, 0]);
    const f = {
      view, proj, cameraPos: new Float64Array(3),
      env: { sunDir: new Float32Array([0, 1, 0]), sunColor: new Float32Array([1, 1, 1]), ambient: new Float32Array([0.3, 0.3, 0.3]), objectAmbientScale: 1, fog: null },
      degMul: 0, outputSrgb: true, frameNo: 1,
    };
    a.beginFrame(f);
    const t = { framebuffer: null, width: 64, height: 64 };
    a.invalidateGlState(); // beginFrame already bound the Frame block through the cache: forget it so each pass has to bind both itself
    const from = fake.log.length;
    a.drawOpaque(t);
    expect(fake.since(from).filter((c) => c.name === 'bindBufferBase').map((c) => c.args[1])).toEqual([0, 1, 4]); // Frame, Lights and the hover highlight's block (binding 4), all through the cache
    a.invalidateGlState();
    const again = fake.log.length;
    a.drawAlpha(t);
    expect(fake.since(again).filter((c) => c.name === 'bindBufferBase').map((c) => c.args[1])).toEqual([0, 1, 4]);
    expect(a.stats.draws).toBe(0);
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
    expect(fake.count('texSubImage2D', from)).toBe(3); // parts + parts' scroll velocities + surfaces
    // the pixel store is set before any upload, whatever three.js left (uploads record the values in force)
    expect(fake.textures.flatMap((t) => t.uploads).every((u) => !u.flipY && !u.premultiply)).toBe(true);
    expect(a.stats.draws).toBe(1);
    expect(a.stats.triangles).toBe(1);
    // Everything the draw path issued went through the cache's counter or was noted by an upload path.
    expect(a.stats.glCalls).toBe(fake.log.length - from);
  });
});

describe('acgl2 filtering space reaches every consumer (a measurement mode: textures.filterSpace = linear)', () => {
  // attachDats on a region without a TexMerge still builds the terrain arrays; no dat is read.
  const STUB_DATS = { cell: { getFileData: () => null }, portal: { getFileData: () => null, hasFile: () => false }, region: { terrainInfo: { landSurfaces: { texMerge: null } } } } as never;
  const build = (init: { textures?: { filterSpace: 'gamma' | 'linear' } }) => {
    const fake = createFakeGl();
    const a = new Acgl2({ gl: fake.gl, ...init });
    expect(a.finishPrograms()).toBeNull();
    a.attachDats(STUB_DATS);
    const terrain = (a as unknown as { terrainArrays: { terr: { filterSpace: string }; alpha: { filterSpace: string } } }).terrainArrays;
    return { fake, a, terrain };
  };

  it('linear: the shader family re-encodes every colour sample (mesh, land, cell), and the model and terrain colour arrays are linear while the alpha-map array stays gamma', () => {
    const { fake, a, terrain } = build({ textures: { filterSpace: 'linear' } });
    const src = fake.shaderSources();
    const encodes = src.filter((s) => s.includes('acLinearToSRGB(')).length;
    expect(encodes).toBeGreaterThanOrEqual(3); // land, mesh and cell fragment shaders
    expect(a.textures!.filterSpace).toBe('linear');
    expect(terrain.terr.filterSpace).toBe('linear');
    expect(terrain.alpha.filterSpace).toBe('gamma');
  });

  it('default: no encode anywhere and every array is gamma', () => {
    const { fake, a, terrain } = build({});
    // The horizon ring is the one exception, by construction: its vertex colours are the LINEAR mean texture colours (ringGeometry colorOf), not samples of a gamma array,
    // so its fragment shader sRGB-encodes them once before the gamma-space light multiply, as three's ring material does. It is the only source that binds the haze cube. The marker program is the other: its tints are LINEAR THREE.Color values, encoded once at the end of its fragment shader.
    expect(fake.shaderSources().filter((s) => !s.includes('u_hazeCube') && !s.includes('u_marker')).some((s) => s.includes('acLinearToSRGB'))).toBe(false);
    expect([a.textures!.filterSpace, terrain.terr.filterSpace, terrain.alpha.filterSpace]).toEqual(['gamma', 'gamma', 'gamma']);
  });
});

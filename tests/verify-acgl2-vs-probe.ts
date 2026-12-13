/**
 * H11 vertex probe (`?acgl2vsprobe`): the token parser, the generated mesh vertex shaders, the executor's probe half, and the host knob. The default (no probe)
 * must leave the production programs and the executor's call stream exactly as they were.
 */
import { describe, expect, it } from 'vitest';
import { GlStateCache } from '../packages/acgl2/src/gl/GlStateCache.js';
import type { LinkedProgram } from '../packages/acgl2/src/gl/ProgramSet.js';
import { Executor, REC_INTS, type ExecContext, type ExecPipeline } from '../packages/acgl2/src/draw/Executor.js';
import { meshProbeName, meshProbeSource, parseVsProbe, programSources, VSP_FAKEFETCH, VSP_FAKEPLACE, VSP_NOALU, VSP_NOATTR, VSP_NODRAW, VSP_NOEXEC, VSP_NOSURF, VSP_NOUNIFORM, VSP_SCISSOR, VSP_SHADER_MASK } from '../packages/acgl2/src/shaders/index.js';
import { meshVertex } from '../packages/acgl2/src/shaders/mesh.js';
import { createAcgl2Handle } from '../packages/renderer/src/dreamweave/acgl2/switch.js';
import { ARM_SPECS, armSpec, chunkTaskJs } from '../tools/lib/acgl2-ab-lib.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';

const P = { partsPerRow: 256, surfacesPerRow: 128 };

describe('parseVsProbe', () => {
  it('names each token, ignores case and unknown words, and leaves none / empty at 0', () => {
    expect(parseVsProbe(null)).toBe(0);
    expect(parseVsProbe('')).toBe(0);
    expect(parseVsProbe('none')).toBe(0);
    expect(parseVsProbe('bogus')).toBe(0);
    expect(parseVsProbe('scissor')).toBe(VSP_SCISSOR);
    expect(parseVsProbe('Scissor+NoSurf,noattr|noalu')).toBe(VSP_SCISSOR | VSP_NOSURF | VSP_NOATTR | VSP_NOALU);
    expect(parseVsProbe('nouniform')).toBe(VSP_NOUNIFORM);
  });
  it('fakefetch wins over fakeplace (they place identically; fakefetch adds the fetches), and all names every deletion', () => {
    expect(parseVsProbe('fakeplace+fakefetch')).toBe(VSP_FAKEFETCH);
    expect(parseVsProbe('all')).toBe(VSP_SCISSOR | VSP_FAKEPLACE | VSP_NOSURF | VSP_NOATTR | VSP_NOALU | VSP_NOUNIFORM);
  });
  it('only the shader tokens change the mesh program; scissor and nouniform keep the production one', () => {
    expect(meshProbeName(0)).toBe('mesh');
    expect(meshProbeName(VSP_SCISSOR | VSP_NOUNIFORM)).toBe('mesh');
    expect(meshProbeName(VSP_NOSURF)).toBe(`meshVp${VSP_NOSURF}`);
    expect(meshProbeName(VSP_SCISSOR | VSP_NOSURF | VSP_NOUNIFORM)).toBe(`meshVp${VSP_NOSURF}`);
    expect(VSP_SHADER_MASK & (VSP_SCISSOR | VSP_NOUNIFORM)).toBe(0);
  });
});

describe('probe shaders', () => {
  it('the production programs are unchanged by the probe code: params with vsProbe 0 or absent give the same sources, and no probe program is in the family', () => {
    expect(meshVertex({ ...P, vsProbe: 0 })).toBe(meshVertex(P));
    expect(programSources(P).map((s) => s.name)).toEqual(['land', 'mesh', 'punch', 'cell', 'particle', 'sky']);
    expect(meshVertex(P)).not.toContain('3.0e38');
  });
  it('fakeplace has no part or block-offset fetch; fakefetch has all five of them behind a branch real data cannot take', () => {
    const fp = meshProbeSource(P, VSP_FAKEPLACE).vertex;
    const ff = meshProbeSource(P, VSP_FAKEFETCH).vertex;
    const count = (s: string, w: string): number => s.split(w).length - 1;
    expect(count(fp, 'texelFetch(u_parts')).toBe(0);
    expect(fp).not.toContain('blockOffset(int(');
    expect(count(ff, 'texelFetch(u_parts')).toBe(4);
    expect(ff).toContain('blockOffset(int(meta.x');
    expect(ff).toContain('> 3.0e38');
    expect(meshProbeSource(P, VSP_FAKEFETCH).name).toBe(`meshVp${VSP_FAKEFETCH}`);
  });
  it('nosurf drops the vertex surface fetch, noattr the normal and uv reads, noalu the fog, light and detail tiling', () => {
    expect(meshVertex(P)).toContain('texelFetch(u_surfaces');
    expect(meshProbeSource(P, VSP_NOSURF).vertex).not.toContain('texelFetch(u_surfaces');
    const na = meshProbeSource(P, VSP_NOATTR).vertex;
    expect(na).not.toContain('a_normal,');
    expect(na).toContain('vec2 uv = vec2(0.5)');
    const nl = meshProbeSource(P, VSP_NOALU).vertex;
    expect(nl).not.toContain('vertexFog(gl_Position.w)');
    expect(nl).not.toContain('vertexLightD(n, partDiffuse())');
    expect(nl).not.toContain('detailTiling();');
    // the fragment stage is the production one in every variant
    expect(meshProbeSource(P, VSP_NOSURF).fragment).toBe(programSources(P).find((s) => s.name === 'mesh')!.fragment);
  });
});

function prog(name: string): LinkedProgram {
  return { name, handle: { name } as unknown as WebGLProgram, uDraw: { n: `${name}.u_draw` } as unknown as WebGLUniformLocation, uMultiPart: null, uPass: { n: `${name}.u_pass` } as unknown as WebGLUniformLocation };
}
function rig(): { fake: ReturnType<typeof createFakeGl>; exec: Executor; ctx: ExecContext } {
  const fake = createFakeGl({ extensions: [] });
  const gl = fake.gl;
  const cache = new GlStateCache(gl);
  const pl: ExecPipeline = { depthTest: true, depthWrite: true, depthFunc: gl.LESS, cullBack: true, colorWrite: true, blend: null, program: prog('mesh'), pass: 0 };
  const cellPl: ExecPipeline = { ...pl, program: prog('cell') };
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, 1 << 20, gl.STATIC_DRAW);
  gl.bindVertexArray(null);
  const exec = new Executor(cache, null);
  fake.log.length = 0;
  return { fake, exec, ctx: { vao, pipelines: [pl, cellPl], bucketTexture: () => ({}) as WebGLTexture } };
}
function list(rows: number[][]): Int32Array {
  const out = new Int32Array(rows.length * REC_INTS);
  rows.forEach((r, i) => out.set(r, i * REC_INTS));
  return out;
}
const L = list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0, 0, 30], [0, 0, 3, 1, 30, 60]]);

describe('the executor probe half', () => {
  it('probe 0 is the production call stream: a uniform per changed (part, slot)', () => {
    const r = rig();
    r.exec.setProbe(0);
    r.exec.execute(L, 3, r.ctx);
    expect(r.fake.count('uniform2i')).toBe(3);
    expect(r.fake.count('scissor')).toBe(0);
  });
  it('nouniform sets u_draw only for the first draw of the program, whatever the later parts are', () => {
    const r = rig();
    r.exec.setProbe(VSP_NOUNIFORM);
    r.exec.execute(L, 3, r.ctx);
    r.exec.execute(L, 3, r.ctx);
    expect(r.fake.count('uniform2i')).toBe(1);
    expect(r.fake.count('drawElements')).toBe(6);
  });
  it('scissor wraps the run in a 1x1 box at the viewport centre and gives the test and box back', () => {
    const r = rig();
    r.exec.setProbe(VSP_SCISSOR);
    r.exec.execute(L, 3, r.ctx);
    const sc = r.fake.log.filter((c) => c.name === 'scissor').map((c) => c.args);
    expect(sc[0]).toEqual([150, 75, 1, 1]);
    expect(sc[sc.length - 1]).toEqual([0, 0, 300, 150]);
    const toggles = r.fake.log.filter((c) => c.name === 'enable' || c.name === 'disable').map((c) => `${c.name}:${String(c.args[0])}`);
    expect(toggles.filter((t) => t.endsWith(String(r.fake.gl.SCISSOR_TEST)))).toEqual([`enable:${r.fake.gl.SCISSOR_TEST}`, `disable:${r.fake.gl.SCISSOR_TEST}`]);
    expect(r.fake.count('drawElements')).toBe(3);
  });
  it('nodraw keeps the state calls and uniforms and drops every drawElements; noexec issues no GL call at all', () => {
    const r = rig();
    r.exec.setProbe(VSP_NODRAW);
    const sum = r.exec.execute(L, 3, r.ctx);
    expect(r.fake.count('drawElements')).toBe(0);
    expect(r.fake.count('uniform2i')).toBe(3);
    expect(r.fake.count('useProgram')).toBe(1);
    expect(sum.drawCalls).toBe(3);
    r.fake.log.length = 0;
    r.exec.setProbe(VSP_NOEXEC);
    expect(r.exec.execute(L, 3, r.ctx)).toMatchObject({ records: 0, drawCalls: 0 });
    expect(r.fake.log.length).toBe(0);
    expect(parseVsProbe('nodraw+noexec')).toBe(VSP_NODRAW | VSP_NOEXEC);
    expect(parseVsProbe('all') & (VSP_NODRAW | VSP_NOEXEC)).toBe(0);
  });
});

describe('H11 vsfix: vertex attribute 3 is off for programs that do not read it', () => {
  const attrCalls = (r: ReturnType<typeof rig>): string[] => r.fake.log.filter((c) => c.name === 'enableVertexAttribArray' || c.name === 'disableVertexAttribArray').map((c) => `${c.name === 'enableVertexAttribArray' ? 'on' : 'off'}${String(c.args[0])}`);
  it('off (the default): the executor makes no attribute call at all', () => {
    const r = rig();
    r.exec.execute(list([[0, 0, 1, 0, 0, 30], [1, 0, 2, 0, 0, 30], [0, 0, 3, 0, 0, 30]]), 3, r.ctx);
    expect(attrCalls(r)).toEqual([]);
  });
  it('on: disabled for mesh draws, enabled for the cell program, and enabled again when the run ends', () => {
    const r = rig();
    r.exec.setLeanAttribs(true);
    r.exec.execute(list([[0, 0, 1, 0, 0, 30], [0, 0, 2, 0, 0, 30], [1, 0, 3, 0, 0, 30], [0, 0, 4, 0, 0, 30]]), 4, r.ctx);
    expect(attrCalls(r)).toEqual(['off3', 'on3', 'off3', 'on3']);
    expect(r.fake.count('drawElements')).toBe(4);
  });
  it('on: a run of cell draws alone changes nothing (the attribute is already on), and every run starts from the on state', () => {
    const r = rig();
    r.exec.setLeanAttribs(true);
    r.exec.execute(list([[1, 0, 1, 0, 0, 30], [1, 0, 2, 0, 0, 30]]), 2, r.ctx);
    expect(attrCalls(r)).toEqual([]);
    r.exec.execute(list([[0, 0, 1, 0, 0, 30]]), 1, r.ctx);
    r.exec.execute(list([[0, 0, 1, 0, 0, 30]]), 1, r.ctx);
    expect(attrCalls(r)).toEqual(['off3', 'on3', 'off3', 'on3']);
  });
  it('the host knob: ?acgl2vsfix=1 turns it on, absent or 0 leaves it off', () => {
    expect(createAcgl2Handle('').knobs.vsFix).toBe(false);
    expect(createAcgl2Handle('?acgl2vsfix=0').knobs.vsFix).toBe(false);
    expect(createAcgl2Handle('?acgl2vsfix=1').knobs.vsFix).toBe(true);
  });
});

describe('the host knob and the A/B arms', () => {
  it('?acgl2vsprobe is knobs.vsProbe (lower-cased, trimmed), empty when absent', () => {
    expect(createAcgl2Handle('').knobs.vsProbe).toBe('');
    expect(createAcgl2Handle('?acgl2=1&acgl2vsprobe=Scissor%2BNoSurf').knobs.vsProbe).toBe('scissor+nosurf');
    // a literal `+` in a URL query decodes to a space: the parser reads that as a separator too
    expect(createAcgl2Handle('?acgl2vsprobe=scissor+nosurf').knobs.vsProbe).toBe('scissor nosurf');
    expect(parseVsProbe('scissor nosurf')).toBe(VSP_SCISSOR | VSP_NOSURF);
  });
  it('only the vp-* arms carry a probe spec; they stop after the opaque pass; every other arm sets the knob back to empty', () => {
    const vp = ARM_SPECS.filter((a) => a.vsProbe !== undefined);
    expect(vp.map((a) => a.name)).toEqual(['vp-base', 'vp-fakeplace', 'vp-fakefetch', 'vp-nosurf', 'vp-noattr', 'vp-noalu', 'vp-nouniform', 'vp-nodraw', 'vp-noexec', 'vp-all']);
    for (const a of vp) { expect(a).toMatchObject({ on: true, stopAfter: 'opaque', noPorted: false, legacy: false }); expect(parseVsProbe(a.vsProbe)).toBeGreaterThanOrEqual(VSP_SCISSOR); }
    expect(armSpec('vp-fakefetch').vsProbe).toBe('scissor+fakefetch');
    expect(chunkTaskJs('vp-nosurf', 2, 3)).toContain('vsProbe = "scissor+nosurf"');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('vsProbe = ""');
    expect(chunkTaskJs('acgl2', 2, 3)).toContain('knobs.vsProbe = vsProbe');
  });
});

/**
 * Soft glow edges (the `softGlow` effect): what a glow does where it sinks into the opaque world.
 *
 * Three layers, none of them a scan of source text:
 *  1. The shipped GLSL functions (shaders/softDepth.ts) evaluated numerically on known depths, against hand-worked values and the TS twins.
 *  2. The depth the shader recovers from the stored value, through the REAL projection the frame hands acgl2 (a stored depth of a known view distance comes back as that distance).
 *  3. The frame path on the fake GL: what `Acgl2.drawAlpha` / `drawMarkers` do with `FrameInput.softGlow` (one depth blit, the live vector written to the programs that read it, the OFF vector after),
 *     the marker pass's decal pipeline (depth test off while the snapshot is live, the hard depth-tested edge otherwise), the refused-blit latch, and the host (the record, the presets, the frame input).
 * The pixels are the live gallery's job (tools/acgl2-soft-glow-live.ts).
 */
import { describe, expect, it } from 'vitest';
import { GLSL_SOFT_CROSSING, GLSL_SOFT_DECAL, GLSL_SOFT_FADE, GLSL_SOFT_SCENE_DEPTH, SOFT_BASES, SOFT_FADE_M, softCrossing, softDecal, softFade, softFragment, softProgramSources, softProjConstants, softSceneDepth } from '../packages/acgl2/src/shaders/softDepth.ts';
import { SOFT_ALPHA, SOFT_COLOUR, SOFT_DECAL, particleSoftMode, PIPE_MESH_ADD_ONE, PIPE_MESH_ALPHA, PIPE_MESH_ALPHA_ADD, PIPE_MESH_CLIP, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD, PIPE_MESH_OPAQUE, PIPE_CELL_ALPHA_ADD, PIPE_CELL_ADD_ONE, PIPE_CELL_ALPHA } from '../packages/acgl2/src/draw/Pipelines.ts';
import { MARKER_BLEND_ADDITIVE, MARKER_QUAD, MARKER_SHADE_COLOR } from '../packages/acgl2/src/world/Markers.ts';
import { SoftGlowHost, SOFT_GLOW_FADE_M } from '../packages/renderer/src/dreamweave/acgl2/softGlowHost.ts';
import { createSoftGlowRecord } from '../packages/world-geom/src/records/softGlow.ts';
import { SOFT_DECAL as REC_SOFT_DECAL } from '../packages/world-geom/src/records/markers.ts';
import { NO_EFFECTS } from '../packages/renderer/src/dreamweave/gfx/contract.ts';
import { presetEffects } from '../packages/renderer/src/dreamweave/gfx/GfxSettings.ts';
import { ADDITIVE_LINE, gradeTwinFragment, gradeTwinVivid, hasGradeTwin } from '../packages/acgl2/src/shaders/gradeInline.ts';
import { programSources, multiProgramSources, swayProgramSources } from '../packages/acgl2/src/shaders/index.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';

const sceneDepthGlsl = glslFunction(GLSL_SOFT_SCENE_DEPTH);
const fadeGlsl = glslFunction(GLSL_SOFT_FADE);
const decalGlsl = glslFunction(GLSL_SOFT_DECAL);
const crossingGlsl = glslFunction(GLSL_SOFT_CROSSING);

/** The stored depth (0..1) a perspective (near, far) writes for a point `d` metres along the view axis. */
const stored = (d: number, n: number, f: number): number => ((f + n) / (f - n) - (2 * f * n) / ((f - n) * d)) / 2 + 0.5;

describe('the fade function on known depths', () => {
  it('a glow ON the surface is gone, a glow one fade distance in front is whole, halfway is half (the smoothstep midpoint)', () => {
    const inv = 1 / 0.6;
    expect(fadeGlsl(10, 10, inv)).toBe(0);
    expect(fadeGlsl(10.6, 10, inv)).toBeCloseTo(1, 12);
    expect(fadeGlsl(10.3, 10, inv)).toBeCloseTo(0.5, 12);
    expect(fadeGlsl(10.15, 10, inv)).toBeCloseTo(0.15625, 12); // t = 0.25: 0.0625 * (3 - 0.5)
  });
  it('a surface BEHIND the fragment (never reaches the shader: the depth test drops it) and far surfaces clamp to 0 and 1', () => {
    expect(fadeGlsl(9, 10, 1 / 0.6)).toBe(0);
    expect(fadeGlsl(2000, 10, 1 / 0.6)).toBe(1); // open air or sky: nothing near
  });
  it('is monotone in the gap and matches its TS twin to 1e-12 over a sweep', () => {
    let last = -1;
    for (let g = -0.2; g < 1.0; g += 0.013) {
      const v = fadeGlsl(20 + g, 20, 1 / SOFT_FADE_M) as number;
      expect(v).toBeGreaterThanOrEqual(last - 1e-12);
      expect(Math.abs(v - softFade(20 + g, 20, 1 / SOFT_FADE_M))).toBeLessThan(1e-12);
      last = v;
    }
  });
  it('the fade distance scales the gradient: a glow 0.3 m off a surface is whole at 0.3 m and a third at 0.9 m', () => {
    expect(fadeGlsl(5.3, 5, 1 / 0.3)).toBeCloseTo(1, 12);
    expect(fadeGlsl(5.3, 5, 1 / 0.9)).toBeCloseTo(softFade(5.3, 5, 1 / 0.9), 12);
    expect(fadeGlsl(5.3, 5, 1 / 0.9) as number).toBeLessThan(0.3);
  });
});

describe('the decal window on known gaps', () => {
  it('whole while the decal is on the surface or up to NEAR0 above it, none once the surface is well in front or the decal floats high', () => {
    expect(decalGlsl(10, 10)).toBe(1);
    expect(decalGlsl(10.4, 10)).toBe(1); // 0.4 m above the surface along the view
    expect(decalGlsl(10.5, 10)).toBe(1);
    expect(decalGlsl(11.2, 10) as number).toBeCloseTo(0, 12); // floating 1.2 m over a drop
    expect(decalGlsl(9.8, 10) as number).toBeCloseTo(0, 12); // the surface 0.2 m in front of the decal (a wall, the character's boots)
    expect(decalGlsl(8, 10) as number).toBeCloseTo(0, 12);
  });
  it('a decal a little UNDER the terrain thins out instead of being cut: monotone from 0 at -0.2 m to 1 at 0, half at -0.1 m', () => {
    expect(decalGlsl(9.9, 10)).toBeCloseTo(0.5, 12);
    let last = -1;
    for (let g = -0.3; g <= 0.01; g += 0.005) {
      const v = decalGlsl(10 + g, 10) as number;
      expect(v).toBeGreaterThanOrEqual(last - 1e-12);
      expect(Math.abs(v - softDecal(g))).toBeLessThan(1e-12);
      last = v;
    }
  });
  it('falls monotonically from 1 at NEAR0 to 0 at NEAR1', () => {
    let last = 2;
    for (let g = 0.5; g <= 1.2; g += 0.01) { const v = softDecal(g); expect(v).toBeLessThanOrEqual(last + 1e-12); last = v; }
    expect(softDecal(0.85)).toBeCloseTo(0.5, 12);
  });
});

describe('the coplanar exemption (a glow that lies ON a surface is not erased)', () => {
  it('a gap that is constant over the screen (parallel surfaces) is 0, one that changes at the size of a pixel step is 1, the middle is half', () => {
    const ppa = 0.001, z = 10; // a pixel is 0.01 m across at 10 m
    expect(crossingGlsl(0, z, ppa)).toBe(0); // the glow lies on the ground: no fade
    expect(crossingGlsl(0.0015, z, ppa)).toBe(0); // 0.15 of a pixel step per pixel: still coplanar (noise of a lifted decal)
    expect(crossingGlsl(0.01, z, ppa)).toBe(1); // a billboard crossing the ground at 45 degrees changes its gap by one step per pixel
    expect(crossingGlsl(0.00275, z, ppa) as number).toBeCloseTo(0.5, 12);
    for (const g of [0, 0.001, 0.002, 0.004, 0.02]) expect(Math.abs((crossingGlsl(g, z, ppa) as number) - softCrossing(g, z, ppa))).toBeLessThan(1e-12);
  });
  it('the fade a crossing glow takes is whole, a coplanar glow keeps its brightness whatever the gap: mix(1, fade, crossing)', () => {
    const fade = softFade(10.02, 10, 1 / 0.6); // a glow 2 cm in front of the surface: the plain fade nearly erases it
    expect(fade).toBeLessThan(0.01);
    expect(1 + (fade - 1) * softCrossing(0, 10, 0.001)).toBe(1);
    expect(1 + (fade - 1) * softCrossing(0.01, 10, 0.001)).toBeCloseTo(fade, 12);
  });
});

describe('the soft variants are sources of their own; the base programs carry nothing of the effect', () => {
  const P = { partsPerRow: 64, surfacesPerRow: 64 };
  const all = [...programSources({ ...P, multiDraw: true }), ...swayProgramSources(P, { single: true, multi: true, fadeSingle: false, fadeMulti: false })];
  it('no base program (single, gl_DrawID, sway) mentions the depth snapshot, the mode or softGlow', () => {
    for (const s of all) expect(s.vertex + s.fragment, s.name).not.toMatch(/u_softDepth|u_softP|u_softMode|softGlow|acSoftBase/);
  });
  it('a soft variant exists for exactly the programs in SOFT_BASES, its vertex shader is the base one, its fragment ends in a main that calls the base main and then softGlow', () => {
    const soft = softProgramSources(all);
    expect(soft.map((x) => x.name).sort()).toEqual(SOFT_BASES.map((n) => `${n}Soft`).sort());
    for (const v of soft) {
      const base = all.find((b) => `${b.name}Soft` === v.name)!;
      expect(v.vertex).toBe(base.vertex);
      expect(v.fragment, v.name).toContain('u_softDepth');
      expect(v.fragment, v.name).toMatch(/void main\(\)\s*\{\s*acSoftBase\(\);\s*o_color = softGlow\( o_color \);\s*\}/);
      expect(v.fragment.split('void main()').length - 1, v.name).toBe(1);
    }
  });
  it('a soft variant still has a grade twin (the fade first, then the grade), and the twin generator accepts every one', () => {
    for (const v of softProgramSources(all)) {
      if (v.name === 'markerSoft') continue; // markers draw after the post chain and are not graded
      expect(hasGradeTwin(v.name), v.name).toBe(true);
      expect(() => gradeTwinFragment(v.fragment), v.name).not.toThrow();
    }
    expect(() => softFragment('void main() {}\nvoid main() {}')).toThrow();
  });
  it('the VIVID twin of every soft variant declares g_acAdd and u_gradeAdd before the first use (the additive line lives in acSoftBase, which comes before the wrapper main)', () => {
    let additive = 0;
    for (const v of softProgramSources(all)) {
      if (v.name === 'markerSoft') continue;
      const t = gradeTwinVivid(v).fragment;
      const use = t.search(/\bg_acAdd\s*=\s*max\(/);
      if (!v.fragment.includes(ADDITIVE_LINE)) { expect(use, `${v.name}: no additive line, no use`).toBe(-1); continue; }
      additive++;
      const decl = t.indexOf('float g_acAdd = 0.0;');
      expect(decl, `${v.name}: declared`).toBeGreaterThanOrEqual(0);
      expect(t.split('float g_acAdd').length - 1, `${v.name}: declared once`).toBe(1);
      expect(use, `${v.name}: used`).toBeGreaterThan(decl);
      expect(t.indexOf('uniform float u_gradeAdd;'), `${v.name}: uniform ahead of its use`).toBeLessThan(use);
      expect(t.indexOf('uniform float u_gradeAdd;'), `${v.name}: uniform declared`).toBeGreaterThanOrEqual(0);
    }
    expect(additive, 'the additive soft variants (mesh, cell and particle forms)').toBeGreaterThan(3);
  });
  it('multiProgramSources is untouched by the effect (the gl_DrawID forms are base text too)', () => {
    for (const s of multiProgramSources(P)) expect(s.fragment, s.name).not.toContain('softGlow');
  });
});

describe('the scene depth recovered from the stored value through the real projection', () => {
  const f = frame([0, 0, 0]);
  const pc = new Float32Array(2);
  it('the rig frame is a perspective the constants can be read from', () => {
    expect(softProjConstants(f.proj, pc)).toBe(true);
  });
  it('a stored depth of d view metres comes back as d, near and far, and the far plane (stored 1) is the far distance', () => {
    softProjConstants(f.proj, pc);
    for (const d of [0.6, 1, 3, 10, 50, 300, 1500]) {
      const s = stored(d, 0.5, 2000);
      const back = sceneDepthGlsl(s, pc[0], pc[1]) as number;
      expect(Math.abs(back - d) / d, `d=${d}`).toBeLessThan(2e-5 + d * 1e-7); // the projection constants are float32: the error grows with the distance
      expect(Math.abs(softSceneDepth(s, pc[0], pc[1]) - back)).toBeLessThan(1e-9);
    }
    expect(Math.abs(softSceneDepth(1, pc[0], pc[1]) - 2000) / 2000).toBeLessThan(2e-4); // float32 projection constants
  });
  it('a projection that is not a perspective gives no constants (the fade stays off), and the mirrored one reads the same depth', () => {
    const ortho = new Float32Array(16); ortho[0] = 1; ortho[5] = 1; ortho[10] = -0.001; ortho[14] = -1; ortho[15] = 1;
    expect(softProjConstants(ortho, pc)).toBe(false);
    expect([pc[0], pc[1]]).toEqual([0, 0]);
    const mirrored = Float32Array.from(f.proj); mirrored[10] = -mirrored[10]; mirrored[11] = 1; // w = +z_eye: the view axis the other way
    expect(softProjConstants(mirrored, pc)).toBe(true);
    const s = stored(25, 0.5, 2000);
    expect(Math.abs((sceneDepthGlsl(s, pc[0], pc[1]) as number) - 25) / 25).toBeLessThan(2e-5);
  });
});

describe('which pipelines fade', () => {
  it('a particle fades on the SRC_ALPHA blends and the ONE / ONE blend, never on opaque, clip or the INV_SRC_ALPHA blends', () => {
    expect(particleSoftMode(PIPE_MESH_ALPHA)).toBe(SOFT_ALPHA);
    expect(particleSoftMode(PIPE_MESH_ALPHA_ADD)).toBe(SOFT_ALPHA);
    expect(particleSoftMode(PIPE_MESH_ADD_ONE)).toBe(SOFT_COLOUR);
    for (const p of [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD]) expect(particleSoftMode(p), `pipeline ${p}`).toBe(0);
  });
  it('a dat surface fades only when it is ADDITIVE and the soft variants are bound (alpha for SRC_ALPHA / ONE, colour for ONE / ONE), in the mesh and the cell table alike: glass and water keep their edges', () => {
    const r = okRig();
    const before = r.a.standardPipelines()!;
    for (const p of [PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_CELL_ALPHA_ADD, PIPE_CELL_ADD_ONE]) { expect(before[p].soft ?? 0, `before ${p}`).toBe(0); expect(before[p].program.name).not.toMatch(/Soft$/); }
    prime(r);
    const t = r.a.standardPipelines()!;
    expect(t[PIPE_MESH_ALPHA_ADD].soft).toBe(SOFT_ALPHA);
    expect(t[PIPE_MESH_ADD_ONE].soft).toBe(SOFT_COLOUR);
    expect(t[PIPE_CELL_ALPHA_ADD].soft).toBe(SOFT_ALPHA);
    expect(t[PIPE_CELL_ADD_ONE].soft).toBe(SOFT_COLOUR);
    expect(t[PIPE_MESH_ALPHA_ADD].program.name).toBe('meshSoft');
    expect(t[PIPE_CELL_ADD_ONE].program.name).toBe('cellSoft');
    for (const p of [PIPE_MESH_OPAQUE, PIPE_MESH_CLIP, PIPE_MESH_ALPHA, PIPE_CELL_ALPHA, PIPE_MESH_INVALPHA, PIPE_MESH_INVALPHA_ADD]) { expect(t[p].soft ?? 0, `pipeline ${p}`).toBe(0); expect(t[p].program.name, `pipeline ${p}`).not.toMatch(/Soft$/); }
    // the effect goes off: the plain programs are back
    r.a.beginFrame(frame([0, 0, 0]));
    const off = r.a.standardPipelines()!;
    for (const p of [PIPE_MESH_ALPHA_ADD, PIPE_MESH_ADD_ONE, PIPE_CELL_ALPHA_ADD, PIPE_CELL_ADD_ONE]) { expect(off[p].soft ?? 0, `off ${p}`).toBe(0); expect(off[p].program.name).not.toMatch(/Soft$/); }
  });
  it('the particle host hands the particle system the soft particle program only while the effect is bound (the system reads it off the Acgl2 instance itself)', () => {
    const r = okRig();
    expect(r.a.softParticle()).toBeNull();
    prime(r);
    const p = r.a.softParticle();
    expect(p, 'bound while the effect is on').not.toBeNull();
    expect(p!.name).toBe('particleSoft');
    r.a.beginFrame(frame([0, 0, 0]));
    expect(r.a.softParticle(), 'plain again once the effect is off').toBeNull();
  });
  it('with the effect never on, no soft source is ever compiled; the first frame that asks compiles them, and every compiled source carries the effect', () => {
    const r = okRig();
    const sources = (): string[] => r.fake.log.filter((c) => c.name === 'shaderSource').map((c) => String(c.args[1]));
    for (let i = 0; i < 3; i++) r.a.beginFrame(frame([0, 0, 0]));
    expect(sources().filter((x) => x.includes('softGlow'))).toEqual([]);
    const n = sources().length;
    prime(r);
    const added = sources().slice(n);
    expect(added.length).toBeGreaterThan(0);
    const fragments = added.filter((x) => x.includes('o_color'));
    expect(fragments.length).toBeGreaterThan(0);
    expect(fragments.every((x) => x.includes('softGlow')), 'every fragment shader compiled for the effect carries it').toBe(true);
  });
});

const TARGET = { framebuffer: null, width: 640, height: 480 };
/** Frames that ask for the effect until the soft variants have compiled and linked (the first compiles, a later one binds; the fake GL links at once). */
function prime(r: ReturnType<typeof rig>): void {
  for (let i = 0; i < 4; i++) r.a.beginFrame({ ...frame([0, 0, 0]), softGlow: SOFT_FADE_M });
}
/** A rig whose GL reports no error: the fake's getError is a no-op returning undefined, which is not NO_ERROR (a number), so the first-blit check would read it as a refusal. */
function okRig(): ReturnType<typeof rig> {
  const r = rig();
  (r.fake.gl as unknown as { getError: () => number }).getError = () => r.fake.gl.NO_ERROR;
  return r;
}
const BLIT_DEPTH = 0x100;

/** A rig with one ground decal marker item queued (a flat triangle, additive), the marker pass active. */
function decalFrame(extra: Record<string, unknown>, opts: { soft?: number; r?: ReturnType<typeof rig> } = {}) {
  const r = opts.r ?? okRig();
  const m = r.a.markers!;
  m.defineMesh(1, [0, 0, 5, 1, 0, 5, 0, 0, 6], [0, 1, 2]);
  if (typeof extra.softGlow === 'number' && extra.softGlow > 0) prime(r);
  r.a.beginFrame({ ...frame([0, 0, 0]), ...extra });
  m.begin();
  Object.assign(m.next(), { mesh: 1, blend: MARKER_BLEND_ADDITIVE, shade: MARKER_SHADE_COLOR, soft: opts.soft ?? SOFT_DECAL });
  m.active = true;
  const from = r.fake.log.length;
  r.a.drawOpaque(TARGET);
  r.a.drawAlpha(TARGET);
  return { r, calls: r.fake.since(from) };
}
const softP = (calls: Array<{ name: string; args: unknown[] }>): number[][] => calls.filter((c) => c.name === 'uniform4fv' && (c.args[0] as { name?: string } | null)?.name === 'u_softP').map((c) => Array.from(c.args[1] as Float32Array));
const softMode = (calls: Array<{ name: string; args: unknown[] }>): number[] => calls.filter((c) => c.name === 'uniform1i' && (c.args[0] as { name?: string } | null)?.name === 'u_softMode').map((c) => c.args[1] as number);
/** Whether the depth test is enabled at the LAST draw of the calls (tracked through every enable / disable of DEPTH_TEST; the state cache only issues a switch when the state changes). null = never switched. */
function depthTestAtLastDraw(calls: Array<{ name: string; args: unknown[] }>): boolean | null {
  let st: boolean | null = null;
  const last = calls.map((c) => c.name).lastIndexOf('drawElements');
  for (let i = 0; i < last; i++) { const c = calls[i]; if ((c.name === 'enable' || c.name === 'disable') && c.args[0] === 0x0b71) st = c.name === 'enable'; }
  return st;
}
const blits = (calls: Array<{ name: string; args: unknown[] }>) => calls.filter((c) => c.name === 'blitFramebuffer');

describe('the frame path on the fake GL', () => {
  it('a frame that asks takes ONE depth blit (depth bit only, nearest, same rectangle) into a DEPTH24_STENCIL8 texture and hands the programs the live vector', () => {
    const { r, calls } = decalFrame({ softGlow: SOFT_FADE_M });
    const b = blits(calls);
    expect(b).toHaveLength(1);
    expect(b[0].args).toEqual([0, 0, 640, 480, 0, 0, 640, 480, BLIT_DEPTH, 0x2600]);
    const store = r.fake.textures.find((t) => Array.isArray(t.storage) && t.storage[2] === 0x88f0 && t.storage[3] === 640 && t.storage[4] === 480);
    expect(store, 'the snapshot texture').toBeTruthy();
    const live = softP(calls).filter((v) => v[2] > 0);
    expect(live.length).toBeGreaterThan(0);
    expect(live[0][2]).toBeCloseTo(1 / SOFT_FADE_M, 5);
    expect(live[0][0]).toBeCloseTo(f0().pa, 4);
    expect(live[0][1]).toBeCloseTo(f0().pb, 3);
    expect(r.a.softGlowStats.captures).toBe(1);
  });
  it('the decal draws with the depth test OFF and u_softMode 3 while the snapshot is live', () => {
    const { r, calls } = decalFrame({ softGlow: SOFT_FADE_M });
    expect(softMode(calls)).toContain(SOFT_DECAL);
    expect(depthTestAtLastDraw(calls), 'the depth test at the decal draw').toBe(false);
    void r;
  });
  it('a frame that does not ask takes no blit, writes no live vector, and the same decal draws depth-tested with mode 0 (today)', () => {
    for (const extra of [{}, { softGlow: 0 }]) {
      const { calls } = decalFrame(extra);
      expect(blits(calls)).toHaveLength(0);
      expect(softP(calls).filter((v) => v[2] > 0)).toEqual([]);
      expect(softMode(calls).filter((v) => v !== 0)).toEqual([]);
      expect(depthTestAtLastDraw(calls), 'the depth test at the decal draw').toBe(true);
    }
  });
  it('a frame that asks but has nothing that can fade (no alpha entries, no particles, no soft marker) takes no blit', () => {
    const r = okRig();
    r.a.beginFrame({ ...frame([0, 0, 0]), softGlow: SOFT_FADE_M });
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect(blits(r.fake.since(from))).toHaveLength(0);
    // a marker with soft 0 does not count either
    expect(blits(decalFrame({ softGlow: SOFT_FADE_M }, { soft: 0 }).calls)).toHaveLength(0);
  });
  it('after the pass the next program bind is written the OFF vector (z = 0): a program bound outside the span never fades', () => {
    const r = okRig();
    const on = decalFrame({ softGlow: SOFT_FADE_M }, { r });
    expect(softP(on.calls).some((v) => v[2] > 0)).toBe(true);
    const off = decalFrame({ softGlow: SOFT_FADE_M }, { r, soft: 0 }); // the variants stay bound, nothing in the frame can fade: no snapshot
    expect(blits(off.calls)).toHaveLength(0);
    const writes = softP(off.calls);
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.every((v) => v[2] === 0)).toBe(true);
  });
  it('a refused blit (a GL error) turns the effect off for the context: the decal draws hard-edged, depth-tested, and no further blit is tried', () => {
    const r = rig();
    const gl = r.fake.gl as unknown as { getError: () => number };
    gl.getError = () => 0x0502;
    const first = decalFrame({ softGlow: SOFT_FADE_M }, { r });
    expect(blits(first.calls)).toHaveLength(1);
    expect(r.a.softGlowStats.failures).toBe(1);
    expect(depthTestAtLastDraw(first.calls), 'the fallback is the depth-tested edge, never an undepthed decal').toBe(true);
    expect(softMode(first.calls).filter((v) => v !== 0)).toEqual([]);
    const again = decalFrame({ softGlow: SOFT_FADE_M }, { r });
    expect(blits(again.calls)).toHaveLength(0);
  });
  it('a frame with no perspective projection takes no snapshot', () => {
    const r = okRig();
    const f = frame([0, 0, 0]);
    f.proj = new Float32Array(16);
    const m = r.a.markers!;
    m.defineMesh(1, [0, 0, 5, 1, 0, 5, 0, 0, 6], [0, 1, 2]);
    r.a.beginFrame({ ...f, softGlow: SOFT_FADE_M });
    m.begin(); Object.assign(m.next(), { mesh: 1, soft: SOFT_DECAL }); m.active = true;
    const from = r.fake.log.length;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET);
    expect(blits(r.fake.since(from))).toHaveLength(0);
  });
  it('the deferred markers (the post chain case) snapshot the canvas depth themselves, once, for the soft items only', () => {
    const r = okRig();
    const m = r.a.markers!;
    m.defineMesh(1, [0, 0, 5, 1, 0, 5, 0, 0, 6], [0, 1, 2]);
    prime(r);
    r.a.beginFrame({ ...frame([0, 0, 0]), softGlow: SOFT_FADE_M });
    m.begin(); Object.assign(m.next(), { mesh: 1, blend: MARKER_BLEND_ADDITIVE, soft: SOFT_DECAL }); m.active = true;
    r.a.drawOpaque(TARGET); r.a.drawAlpha(TARGET, true);
    const from = r.fake.log.length;
    r.a.drawMarkers(TARGET);
    expect(blits(r.fake.since(from))).toHaveLength(1);
    expect(r.a.softGlowStats.captures).toBe(1);
  });
  it('the draw framebuffer is the TARGET again after the snapshot: every marker and alpha draw goes to the target, never into the snapshot framebuffer (feedback loop), in the alpha pass and in the deferred-marker pass', () => {
    const r = okRig();
    const gl = r.fake.gl as unknown as Record<string, (...a: unknown[]) => unknown>;
    const target = { framebuffer: r.fake.gl.createFramebuffer(), width: 640, height: 480 };
    const DRAW = r.fake.gl.DRAW_FRAMEBUFFER, FB = r.fake.gl.FRAMEBUFFER;
    let cur: unknown = null;
    const draws: unknown[] = [];
    const bind = gl.bindFramebuffer, drawEl = gl.drawElements;
    gl.bindFramebuffer = (t: unknown, fb: unknown) => { if (t === DRAW || t === FB) cur = fb; return bind.call(gl, t, fb); };
    gl.drawElements = (...a: unknown[]) => { draws.push(cur); return drawEl.apply(gl, a); };
    const m = r.a.markers!;
    m.defineMesh(1, [0, 0, 5, 1, 0, 5, 0, 0, 6], [0, 1, 2]);
    prime(r);
    for (const deferred of [false, true]) {
      draws.length = 0;
      r.a.beginFrame({ ...frame([0, 0, 0]), softGlow: SOFT_FADE_M });
      m.begin(); Object.assign(m.next(), { mesh: 1, blend: MARKER_BLEND_ADDITIVE, soft: SOFT_DECAL }); m.active = true;
      cur = target.framebuffer; // the world draws into the target
      r.a.drawOpaque(target);
      cur = target.framebuffer;
      r.a.drawAlpha(target, deferred);
      if (deferred) { cur = target.framebuffer; r.a.drawMarkers(target); }
      expect(draws.length, `draws (deferred ${deferred})`).toBeGreaterThan(0);
      expect(draws.every((d) => d === target.framebuffer), `every draw goes to the target (deferred ${deferred})`).toBe(true);
    }
    expect(r.a.softGlowStats.captures).toBeGreaterThan(1);
  });
});

/** The projection constants of the rig's frame, read through the same function the core uses. */
function f0(): { pa: number; pb: number } {
  const c = new Float32Array(2);
  softProjConstants(frame([0, 0, 0]).proj, c);
  return { pa: c[0], pb: c[1] };
}

describe('the host', () => {
  it('writes the fade distance while the effect is on and 0 otherwise, and clears it when the frame ends', () => {
    const rec = createSoftGlowRecord();
    const h = new SoftGlowHost({ record: rec });
    h.frame({ effects: { ...NO_EFFECTS, softGlow: true } });
    expect(rec.fadeM).toBe(SOFT_GLOW_FADE_M);
    expect(SOFT_GLOW_FADE_M).toBe(SOFT_FADE_M); // the two copies of the constant agree
    h.endFrame();
    expect(rec.fadeM).toBe(0);
    h.frame({ effects: { ...NO_EFFECTS } });
    expect(rec.fadeM).toBe(0);
  });
  it('is on in Medium and High and off in Classic and Low', () => {
    expect(presetEffects('classic').softGlow).toBe(false);
    expect(presetEffects('low').softGlow).toBe(false);
    expect(presetEffects('medium').softGlow).toBe(true);
    expect(presetEffects('high').softGlow).toBe(true);
    expect(NO_EFFECTS.softGlow).toBe(false);
  });
  it('the record layer and the pass agree on the decal value', () => {
    expect(REC_SOFT_DECAL).toBe(SOFT_DECAL);
    expect(MARKER_QUAD).toBe(-1);
  });
});

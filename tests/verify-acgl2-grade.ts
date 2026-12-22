/**
 * acgl2 colour grade (E3) and HDR light ceiling (E5), docs/acgl2-dropped-enhanced.md sections 3 and 5. Each link of the path is pinned, so a link that goes missing fails here and
 * not only in a screenshot:
 *   1. the numbers carried over from the pre-acgl2 build (look/grade.ts:14-15, uniforms.ts:14 and :21 at 95ea11c5) and the ramp that keeps a lit surface from being read as a light source;
 *   2. the CONSUMERS of the ceiling: land and mesh (vertex clamp, fragment colour path, the detail path) read Frame.look.y; the cell program, particles and the horizon ring never do;
 *   3. the vertex light with the ceiling at 1.0 is the pre-ceiling formula bit for bit (golden, hand-written here), and at 1.3 a lit sum survives above 1;
 *   4. the Frame block carries the ceiling (float 41), 1.0 when omitted, and the real `Acgl2.beginFrame` writes it (1 for a sealed interior);
 *   5. the grade stage on the real post chain: built in, off by default, asks for HDR, runs last, sets its uniforms once;
 *   6. OFF = TODAY on the real frame path (`drawAcgl2Frame` with the instance's own chain): grade off is the canvas frame, call for call; the ceiling reaches `beginFrame` only on a float target;
 *   7. the host: the switch rule, the frame input and the install carry the record.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_BYTES, FRAME_FLOATS, FRAME_OFFSET, packFrame } from '../packages/acgl2/src/gl/Ubo.js';
import { GLSL_COLOR_PATH, GLSL_DETAIL_FRAGMENT, vertexLight } from '../packages/acgl2/src/shaders/common.js';
import { GRADE_EXPOSURE, GRADE_FRAGMENT, GRADE_SATURATION, GRADE_SOURCE_RAMP, HDR_LIGHT_CEILING } from '../packages/acgl2/src/shaders/grade.js';
import { programSources } from '../packages/acgl2/src/shaders/index.js';
import { GRADE_STAGE_ID, GRADE_STAGE_ORDER, createGradeStage } from '../packages/acgl2/src/post/GradeStage.js';
import { Acgl2, PostChain, type PostStage } from '../packages/acgl2/src/index.js';
import { GRADE_HDR_CEILING, createGradeRecord, gradeRecord } from '../packages/world-geom/src/records/grade.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { FrameInputBuilder } from '../packages/renderer/src/dreamweave/acgl2/frameInput.ts';
import { GradeHost, installGrade } from '../packages/renderer/src/dreamweave/acgl2/gradeHost.ts';
import { drawAcgl2Frame, type Acgl2FrameApi, type Acgl2FrameDeps } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { cameraRecordOf } from './_harness/cameraRecordOf.ts';
import { glslFunction } from './_harness/glslEval.ts';
import { createFakeGl } from './_harness/acgl2FakeGl.ts';
import { frame, rig } from './_harness/acgl2WorldRig.ts';
import { allocPerFrame, describeAlloc } from './_harness/allocProbe.ts';

const programs = programSources({ partsPerRow: 256, surfacesPerRow: 512 });
const multi = programSources({ partsPerRow: 256, surfacesPerRow: 512, multiDraw: true });
const byName = (n: string) => programs.find((p) => p.name === n)!;
const norm = (s: string): string => s.replace(/\s+/g, ' ');
const withoutBlock = (s: string): string => s;

describe('the numbers carried over from the pre-acgl2 build', () => {
  it('exposure 1.0 and saturation 1.15 (look/grade.ts:14-15), the ceiling 1.3 (uniforms.ts:14), the light-source ramp 1.32..1.6 (uniforms.ts:21)', () => {
    expect([GRADE_EXPOSURE, GRADE_SATURATION, HDR_LIGHT_CEILING]).toEqual([1.0, 1.15, 1.3]);
    expect([...GRADE_SOURCE_RAMP]).toEqual([1.32, 1.6]);
  });
  it('the host\'s ceiling constant (the record file) is acgl2\'s, and the ramp starts above it, so a lit surface is never restored as a light source', () => {
    expect(GRADE_HDR_CEILING).toBe(HDR_LIGHT_CEILING);
    expect(GRADE_SOURCE_RAMP[0]).toBeGreaterThan(HDR_LIGHT_CEILING);
  });
  it('the grade fragment is the old body: shoulder knee 0.75, S-curve 0.22, warm/cool tints, vignette 0.22, the source ramp, restore to min(s0, 1)', () => {
    const f = norm(GRADE_FRAGMENT);
    expect(f).toContain('const float k = 0.75;');
    expect(f).toContain('k + ( 1.0 - k ) * ( 1.0 - exp( - ( x - k ) / ( 1.0 - k ) ) )');
    expect(f).toContain('c = mix( c, c * c * ( 3.0 - 2.0 * c ), 0.22 );');
    expect(f).toContain('mix( vec3( 0.97, 0.99, 1.04 ), vec3( 1.025, 1.01, 0.98 ), smoothstep( 0.15, 0.75, lw ) )');
    expect(f).toContain('c *= 1.0 - 0.22 * dot( q, q );');
    expect(f).toContain('smoothstep( 1.32, 1.6, max( max( s0.r, s0.g ), s0.b ) )');
    expect(f).toContain('c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );');
  });
});

describe('consumers: which programs read the ceiling (Frame.look.y)', () => {
  it('land and mesh (and its gl_DrawID twin) clamp the per-vertex light to it and pass it to the fragment colour path', () => {
    for (const name of ['land', 'mesh', 'meshMulti']) {
      const p = multi.find((q) => q.name === name)!;
      expect(norm(p.vertex), `${name} vertex`).toContain('return clamp(sum, 0.0, u_look.y);');
      expect(norm(p.fragment), `${name} fragment`).toContain(name === 'land' ? 'u_look.y)' : 'hlCeil(u_look.y, float(v_hl), u_fogParams.w))'); // the hover highlight lifts a hovered fragment's ceiling (mesh): hlCeil returns u_look.y exactly when not hovered
    }
    expect(norm(byName('land').fragment)).toContain('retailColorCeil(texel0.rgb, shadedLight(v_light) + glow, s0.w, fragFog(v_fog, v_fogRel), false, u_look.y)');
    expect(norm(byName('land').fragment)).toContain('retailColorCeil(texel.rgb, shadedLight(v_light) + glow, 0.0, fragFog(v_fog, v_fogRel), false, u_look.y)');
    const m = norm(byName('mesh').fragment);
    expect(m).toContain('retailColorCeil(texel.rgb, lit, emissive, fragFog(v_fog, v_fogRel), additive, hlCeil(u_look.y, float(v_hl), u_fogParams.w))');
    expect(m).toContain('s0.z, u_pass, hlCeil(u_look.y, float(v_hl), u_fogParams.w))'); // the building detail path takes it too
  });
  it('the cell program, particles, the horizon ring, the shadow caster, the punch and the sky never read look.y', () => {
    for (const p of multi) {
      if (p.name === 'land' || p.name === 'mesh' || p.name === 'meshMulti') continue;
      expect(withoutBlock(p.vertex).includes('u_look.y'), `${p.name} vertex`).toBe(false);
      expect(withoutBlock(p.fragment).includes('u_look.y'), `${p.name} fragment`).toBe(false);
    }
  });
  it('a luminous surface (emissive above 0.001) keeps retail\'s 1.0 whatever the ceiling is: the old `dwCeilE` (shaderRegistry.ts:284), in both colour paths', () => {
    expect(norm(GLSL_COLOR_PATH)).toContain('clamp( light + vec3(emissive), 0.0, emissive > 0.001 ? 1.0 : lightMax )');
    expect(norm(GLSL_DETAIL_FRAGMENT)).toContain('float cl = emissive > 0.001 ? 1.0 : lightMax;');
    // and the plain wrappers (cell, particles) ARE ceiling 1.0
    expect(norm(GLSL_COLOR_PATH)).toContain('vec3 retailColor(vec3 texel, vec3 light, float emissive, vec2 vfog, bool additive) { return retailColorCeil(texel, light, emissive, vfog, additive, 1.0); }');
    expect(norm(GLSL_DETAIL_FRAGMENT)).toContain('pass, 1.0); }');
  });
});

describe('the vertex light: ceiling 1.0 is the pre-ceiling formula, 1.3 lets a lit sum through', () => {
  // The pre-ceiling `vertexLightD`: clamp(ambient * scale + sun * clamp(N.L, 0, 1) * diffuse, 0, 1). Hand-written, not read from the shipped text.
  const golden = (n: number[], dif: number, amb: number[], scale: number, sun: number[], sd: number[], ceil: number): number[] => {
    const nl = Math.min(1, Math.max(0, n[0] * sd[0] + n[1] * sd[1] + n[2] * sd[2]));
    return [0, 1, 2].map((k) => Math.min(ceil, Math.max(0, amb[k] * scale + sun[k] * nl * dif)));
  };
  const src = vertexLight('u_ambient.w', false, true); // no hemi tint: the ceiling alone
  const fn = src.slice(0, src.indexOf('vec3 vertexLight(vec3 n)'));
  const run = (c: { n: number[]; dif: number; amb: number[]; scale: number; sun: number[]; sd: number[] }, ceil: number): number[] =>
    glslFunction(fn, { names: { u_ambient: [...c.amb, c.scale], u_sunColor: [...c.sun, 0], u_sunDir: [...c.sd, 0], u_look: [0, ceil, 0, 0] } })(c.n, c.dif) as number[];
  const cases = [
    { n: [0, 1, 0], dif: 1, amb: [0.6, 0.6, 0.6], scale: 1, sun: [0.7, 0.5, 0.3], sd: [0, 1, 0] },      // 1.3, 1.1, 0.9
    { n: [0, 1, 0], dif: 1, amb: [0.8, 0.8, 0.8], scale: 1, sun: [0.9, 0.9, 0.9], sd: [0, 1, 0] },      // 1.7 each: past the ceiling
    { n: [0.6, 0, 0.8], dif: 0.6, amb: [0.2, 0.25, 0.3], scale: 1.5, sun: [0.5, 0.4, 0.3], sd: [0.6, 0, 0.8] },
  ];
  it('ceiling 1.0 (the Frame default): equals the golden formula to the last bit, for every case', () => {
    for (const c of cases) expect(run(c, 1)).toEqual(golden(c.n, c.dif, c.amb, c.scale, c.sun, c.sd, 1));
  });
  it('ceiling 1.3: a sum of 1.3 / 1.1 / 0.9 passes whole, a sum of 1.7 stops at 1.3, a sum under 1 is unchanged', () => {
    const a = run(cases[0], 1.3);
    expect(a[0]).toBeCloseTo(1.3, 6); expect(a[1]).toBeCloseTo(1.1, 6); expect(a[2]).toBeCloseTo(0.9, 6);
    expect(run(cases[1], 1.3)).toEqual([1.3, 1.3, 1.3]);
    expect(run(cases[2], 1.3)).toEqual(run(cases[2], 1));
  });
  it('control: the same sums are 1.0 at ceiling 1 (a ceiling that never reached the clamp would pass every line above)', () => {
    expect(run(cases[0], 1)[0]).toBe(1);
    expect(run(cases[1], 1)).toEqual([1, 1, 1]);
  });
  it('the programs that do not take the ceiling keep the literal 1.0 clamp', () => {
    const plain = vertexLight('u_ambient.w', false);
    expect(norm(plain)).toContain('return clamp(sum, 0.0, 1.0);');
    expect(norm(plain)).not.toContain('u_look.y');
  });
});

describe('the Frame block carries the ceiling', () => {
  const base = {
    view: new Float64Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), proj: new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
    sunDir: [0, 1, 0], sunColor: [1, 1, 1], ambient: [0.1, 0.2, 0.3], objectAmbientScale: 1, fog: null, outputSrgb: true, time: 0,
  };
  it('look.y is float 41 and the block is 56 floats (W1 added the two vivid-grade vec4s, the fog origin the vec4 before them); omitted, 1, 0.5 and NaN-free garbage below 1 all write 1.0; 1.3 writes 1.3', () => {
    expect(FRAME_OFFSET.hdrCeiling).toBe(41);
    expect([FRAME_FLOATS, FRAME_BYTES]).toEqual([56, 224]);
    const a = new Float32Array(FRAME_FLOATS), b = new Float32Array(FRAME_FLOATS), c = new Float32Array(FRAME_FLOATS), d = new Float32Array(FRAME_FLOATS);
    packFrame(a, base); packFrame(b, { ...base, hdrCeiling: 1 }); packFrame(c, { ...base, hdrCeiling: 1.3 }); packFrame(d, { ...base, hdrCeiling: 0.5 });
    expect(a[41]).toBe(1); // NOT 0: the block is zero-filled, and a zero ceiling would black out land and mesh
    expect([...a]).toEqual([...b]);
    expect([...a]).toEqual([...d]);
    expect(c[41]).toBeCloseTo(1.3, 6);
    expect([...c].filter((v, i) => v !== a[i]).length).toBe(1); // nothing else moved
  });
  const floats = (r: ReturnType<typeof rig>): Float32Array => { const b = r.fake.bufferBytes(r.a.ubos!.frameBuffer)!; return new Float32Array(b.buffer, b.byteOffset, FRAME_BYTES / 4); };
  it('Acgl2.beginFrame: FrameInput.hdrCeiling reaches the uploaded block; omitted is 1', () => {
    const r = rig();
    r.a.beginFrame({ ...frame([0, 0, 0]), hdrCeiling: 1.3 });
    expect(floats(r)[FRAME_OFFSET.hdrCeiling]).toBeCloseTo(1.3, 6);
    r.a.beginFrame(frame([0, 0, 0]));
    expect(floats(r)[FRAME_OFFSET.hdrCeiling]).toBe(1);
  });
  it('a sealed interior (cell frame mode 2) is 1 whatever the frame says; mode 0 and 1 (the sky is in view) keep it', () => {
    for (const [mode, want] of [[2, 1], [0, 1.3], [1, 1.3]] as const) {
      const r = rig();
      r.a.world!.setCellDraw(mode, mode !== 2, [], 0);
      r.a.beginFrame({ ...frame([0, 0, 0]), hdrCeiling: 1.3 });
      expect(floats(r)[FRAME_OFFSET.hdrCeiling], `cell mode ${mode}`).toBeCloseTo(want, 6);
    }
  });
});

describe('the grade stage on the instance\'s real post chain', () => {
  const make = (extensions: string[] = ['EXT_color_buffer_float']) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions });
    const a = new Acgl2({ gl: fake.gl });
    a.post.inlineAllowed = false; // these tests cover the chain path (the grade as a stage); the inline path is verify-acgl2-grade-inline.ts
    const base = { fb: fake.created('framebuffer').length, tex: fake.created('texture').length, prog: fake.created('program').length };
    const logs: string[] = [];
    const warn = console.warn; console.warn = (m: unknown) => { logs.push(String(m)); };
    return { fake, a, logs, base, done: () => { console.warn = warn; } };
  };
  it('built in after the identity stage, off by default: the chain is not active and nothing is allocated', () => {
    const { fake, a, base, done } = make();
    try {
      expect(a.post.stageIds()).toEqual(['identity', 'godRays', GRADE_STAGE_ID]); // W4 registers the god rays (order 900) between them
      expect(a.post.grade).toBe(false);
      expect(a.post.active()).toBe(false);
      expect(fake.created('framebuffer').length).toBe(base.fb);
      expect(fake.created('texture').length).toBe(base.tex);
    } finally { done(); }
  });
  it('the host switch turns it on: the chain is active with only the grade stage, last in the order, asking for HDR', () => {
    const { fake, a, base, done } = make();
    try {
      a.post.grade = true;
      expect(a.post.active()).toBe(true);
      expect(a.post.info().stages).toEqual([GRADE_STAGE_ID]);
      expect(GRADE_STAGE_ORDER).toBeGreaterThan(0); // after the identity stage (order 0) and any stage an earlier effect adds
      a.post.begin(64, 32, false);
      expect(a.post.info().format).toBe('rgba16f');
      expect(a.post.hdrTarget()).toBe(true);
      expect(fake.created('framebuffer').length).toBeGreaterThan(base.fb);
    } finally { done(); }
  });
  it('without EXT_color_buffer_float the grade runs on RGBA8 (logged once) and the chain says it is not an HDR target', () => {
    const { a, logs, done } = make([]);
    try {
      a.post.grade = true;
      a.post.active(); a.post.begin(64, 32, false);
      a.post.end();
      a.post.active(); a.post.begin(64, 32, false);
      expect(a.post.info().format).toBe('rgba8');
      expect(a.post.hdrTarget()).toBe(false);
      expect(logs.filter((m) => m.includes('EXT_color_buffer_float')).length).toBe(1);
    } finally { done(); }
  });
  it('the stage draws one fullscreen pass with its own program and sets its constants once, never per frame', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      const frameOnce = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      frameOnce();
      const uniforms = fake.log.filter((c) => c.name === 'uniform2f');
      expect(uniforms.length).toBe(1);
      expect(uniforms[0].args.slice(1)).toEqual([GRADE_EXPOSURE, GRADE_SATURATION]);
      const lookups = fake.count('getUniformLocation');
      for (let i = 0; i < 5; i++) frameOnce();
      expect(fake.count('getUniformLocation')).toBe(lookups);
      expect(fake.count('uniform2f')).toBe(1);
      expect(a.post.info().lastPasses).toBe(1); // the grade pass alone: it is a `direct` stage, so it draws onto the canvas and the composite copy is skipped
      expect(fake.count('getUniformLocation')).toBeGreaterThan(0);
    } finally { done(); }
  });
  it('a frame through the grade allocates nothing per frame once warm; the probe sees an allocation when one is added', () => {
    const { fake, a, done } = make(); // the float path players get: the float answer is cached per context, so the fake's quiet mode (which answers no getExtension) cannot flip the format
    try {
      a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      for (let i = 0; i < 4; i++) cycle(); // the targets, the programs and the first binds happen here
      fake.setQuiet(true);
      try {
        const res = allocPerFrame(cycle);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeGreaterThan(-1);
        expect(res.bytesPerFrame, describeAlloc(res)).toBeLessThan(8);
        let keep: Float64Array | null = null;
        const withAlloc = allocPerFrame(() => { cycle(); keep = new Float64Array(4); });
        void keep;
        expect(withAlloc.bytesPerFrame, describeAlloc(withAlloc)).toBeGreaterThan(res.bytesPerFrame + 50);
      } finally { fake.setQuiet(false); }
    } finally { done(); }
  }, 60_000);
  it('float support is asked of the context once, not every frame; a context loss asks again', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      const cycle = (): void => { a.post.active(); a.post.begin(64, 32, false); a.post.end(); };
      cycle();
      const asked = fake.count('getExtension');
      for (let i = 0; i < 10; i++) cycle();
      expect(fake.count('getExtension')).toBe(asked);
      a.post.contextLost();
      cycle();
      expect(fake.count('getExtension')).toBe(asked + 1);
    } finally { done(); }
  });
  it('a direct final stage draws onto the default framebuffer and the composite copy is skipped; with the markers\' depth wanted (keepDepth) the copy runs', () => {
    for (const [keep, passes] of [[false, 1], [true, 2]] as const) {
      const { fake, a, done } = make();
      try {
        a.post.grade = true;
        const from = fake.log.length; // the instance's own construction may draw too: count the frame's draws only
        a.post.active(); a.post.begin(64, 32, keep); a.post.end();
        expect(a.post.info().lastPasses, `keepDepth ${keep}`).toBe(passes);
        // the draw into the canvas (framebuffer null) with the fullscreen triangle happens from the stage itself when direct
        const draws = fake.log.map((c, i) => [c.name, i] as const).filter(([n, i]) => n === 'drawArrays' && i >= from).map(([, i]) => i);
        const lastBindBefore = (i: number) => { for (let k = i; k >= 0; k--) { const c = fake.log[k]; if (c.name === 'bindFramebuffer' && c.args[0] === fake.gl.FRAMEBUFFER) return c.args[1]; } return undefined; };
        expect(draws.length, `keepDepth ${keep}`).toBe(passes);
        if (!keep) expect(lastBindBefore(draws[0])).toBeNull();
        else expect(lastBindBefore(draws[0])).not.toBeNull(); // the stage goes to the ping-pong target, the copy then goes to the canvas
        expect(lastBindBefore(draws[draws.length - 1])).toBeNull(); // whatever the path, the last pass lands on the canvas
      } finally { done(); }
    }
  });
  it('the state a direct stage draws onto the canvas with: after the last bind of framebuffer null and before the draw, scissor, blend and depth test are off, the colour mask is full and depth writes are off', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      const from = fake.log.length;
      a.post.active(); a.post.begin(64, 32, false); a.post.end();
      const gl = fake.gl;
      let draw = -1;
      for (let i = from; i < fake.log.length; i++) if (fake.log[i].name === 'drawArrays') draw = i;
      expect(draw, 'the frame drew').toBeGreaterThan(from);
      let bind = -1;
      for (let k = draw; k >= from; k--) { const c = fake.log[k]; if (c.name === 'bindFramebuffer' && c.args[0] === gl.FRAMEBUFFER) { bind = k; break; } }
      expect(fake.log[bind].args[1], 'the draw is onto the default framebuffer').toBeNull();
      // the last word on each piece of state between the bind and the draw (or, for the depth mask, anywhere before the draw: it is set once at the top of end())
      const last = (name: string, pred: (args: unknown[]) => boolean, lo: number): unknown[] | null => {
        for (let k = draw - 1; k >= lo; k--) { const c = fake.log[k]; if (c.name === name && pred(c.args)) return c.args; }
        return null;
      };
      expect(last('disable', (x) => x[0] === gl.SCISSOR_TEST, bind), 'scissor test disabled before the draw').not.toBeNull();
      expect(last('disable', (x) => x[0] === gl.BLEND, bind), 'blend disabled before the draw').not.toBeNull();
      expect(last('disable', (x) => x[0] === gl.DEPTH_TEST, bind), 'depth test disabled before the draw').not.toBeNull();
      expect(last('enable', (x) => x[0] === gl.SCISSOR_TEST || x[0] === gl.BLEND || x[0] === gl.DEPTH_TEST, bind), 'nothing re-enables them').toBeNull();
      expect(last('colorMask', () => true, bind), 'the colour mask is set after the bind').toEqual([true, true, true, true]);
      expect(last('depthMask', () => true, from), 'depth writes are off for the draw').toEqual([false]);
    } finally { done(); }
  });
  it('`direct` only counts for the LAST enabled stage: a direct stage with another after it draws into the ping-pong target, and the last stage here (not direct) is followed by the copy', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const chain = new PostChain(fake.gl, { log: () => {} });
    const mk = (id: string, order: number, direct: boolean): PostStage => ({ id, order, direct, enabled: () => true, render: (c) => { c.drawFullscreen(); } });
    chain.register(mk('first', 1, true)); chain.register(mk('second', 2, false));
    chain.active(); chain.begin(64, 32, false); chain.end();
    expect(chain.info().lastPasses).toBe(3); // two stages and the copy
    const fbAt = (n: number): unknown => { const idx = fake.log.map((c, i) => [c.name, i] as const).filter(([k]) => k === 'drawArrays').map(([, i]) => i)[n]; for (let k = idx; k >= 0; k--) { const c = fake.log[k]; if (c.name === 'bindFramebuffer' && c.args[0] === fake.gl.FRAMEBUFFER) return c.args[1]; } return undefined; };
    expect(fbAt(0)).not.toBeNull();
    expect(fbAt(2)).toBeNull();
  });
  it('a context loss forgets the program and the next frame rebuilds it; the stage object itself survives', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      a.post.active(); a.post.begin(64, 32, false); a.post.end();
      const n = fake.created('program').length;
      a.post.contextLost();
      a.post.active(); a.post.begin(64, 32, false); a.post.end();
      expect(fake.created('program').length).toBeGreaterThan(n);
      expect(a.post.stageIds()).toContain(GRADE_STAGE_ID);
    } finally { done(); }
  });
  it('a stage made on its own reports its id, order and the hdr ask', () => {
    const s = createGradeStage(() => true);
    expect([s.id, s.order, s.hdr]).toEqual([GRADE_STAGE_ID, GRADE_STAGE_ORDER, true]);
  });
});

describe('OFF = TODAY on the real frame path', () => {
  interface Seen { ceilings: Array<number | undefined> }
  const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  const setup = (extensions: string[], fakeOpts: { failLinkContaining?: string } = {}) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions, ...fakeOpts });
    const a = new Acgl2({ gl: fake.gl });
    a.post.inlineAllowed = false; // these tests cover the chain path (the grade as a stage); the inline path is verify-acgl2-grade-inline.ts
    const seen: Seen = { ceilings: [] };
    const base = { fb: fake.created('framebuffer').length, tex: fake.created('texture').length, prog: fake.created('program').length };
    const push = (name: string, ...args: unknown[]): void => { fake.log.push({ name: `acgl2.${name}`, args }); };
    const api: Acgl2FrameApi = {
      invalidateGlState: () => push('invalidate'),
      beginFrame: (f) => { seen.ceilings.push(f.hdrCeiling); push('beginFrame'); },
      drawSky: (t, pass) => { push('drawSky', pass, t.framebuffer); return 0; },
      drawOpaque: (t) => push('drawOpaque', t.framebuffer),
      drawAlpha: (...args: unknown[]) => push('drawAlpha', args.length),
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const draw = (ceiling: number | undefined, extra: Partial<Acgl2FrameDeps> = {}) => drawAcgl2Frame({
      world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, ...(ceiling === undefined ? {} : { hdrCeiling: ceiling }) }) as never, now: () => 0, fog: fogOff as never, post: a.post, ...extra,
    });
    return { fake, a, seen, base, draw, names: () => fake.log.map((c) => c.name) };
  };
  const warned = (): (() => void) => { const w = console.warn; console.warn = () => {}; return () => { console.warn = w; }; };

  it('grade off: the frame is the canvas frame, call for call, over many frames, and nothing is created', () => {
    const restore = warned();
    try {
      const a = setup(['EXT_color_buffer_float']), b = setup(['EXT_color_buffer_float']);
      for (let i = 0; i < 30; i++) { a.draw(1); b.draw(1, { post: undefined }); }
      expect(a.names()).toEqual(b.names());
      expect(a.fake.created('framebuffer').length).toBe(a.base.fb);
      expect(a.fake.created('texture').length).toBe(a.base.tex);
      expect(a.fake.created('program').length).toBe(a.base.prog); // no grade program is even compiled
    } finally { restore(); }
  });
  it('grade off: a ceiling above 1 never reaches the frame (a canvas frame holds 1.0 at most)', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.draw(1.3);
      expect(r.seen.ceilings).toEqual([1]);
    } finally { restore(); }
  });
  it('grade on with a float target: the world goes through the chain and the ceiling arrives as asked', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.a.post.grade = true;
      r.draw(1.3);
      expect(r.seen.ceilings).toEqual([1.3]);
      expect(r.a.post.info().format).toBe('rgba16f');
      expect(r.fake.created('framebuffer').length).toBeGreaterThan(r.base.fb);
    } finally { restore(); }
  });
  it('grade on, no float render targets (RGBA8): the grade still runs, the ceiling stays 1', () => {
    const restore = warned();
    try {
      const r = setup([]);
      r.a.post.grade = true;
      r.draw(1.3);
      expect(r.seen.ceilings).toEqual([1]);
      expect(r.a.post.info().format).toBe('rgba8');
      expect(r.fake.created('framebuffer').length).toBeGreaterThan(r.base.fb);
    } finally { restore(); }
  });
  describe('a grade program that fails to link turns off the grade alone (the program-variant rule)', () => {
    // The grade fragment is the only shader in the fake context that declares `u_grade`, so this fails exactly that link and no world program.
    const failGrade = { failLinkContaining: 'u_grade' };
    const capture = (): { logs: string[]; restore: () => void } => { const logs: string[] = []; const w = console.warn; console.warn = (m: unknown) => { logs.push(String(m)); }; return { logs, restore: () => { console.warn = w; } }; };
    const frames = (r: ReturnType<typeof setup>, n: number, ceiling: number): string[][] => {
      const per: string[][] = [];
      for (let i = 0; i < n; i++) { const from = r.fake.log.length; r.draw(ceiling); per.push(r.fake.log.slice(from).map((c) => c.name)); }
      return per;
    };
    it('control: the same context without the failure links the grade, runs the chain and keeps the 1.3 ceiling (so the failure below is a real difference)', () => {
      const cap = capture();
      try {
        const r = setup(['EXT_color_buffer_float'], {});
        r.a.post.grade = true;
        r.draw(1.3);
        expect(r.seen.ceilings).toEqual([1.3]);
        expect(r.a.post.info().stages).toEqual([GRADE_STAGE_ID]);
        expect(r.a.post.info().format).toBe('rgba16f');
        expect(cap.logs.filter((m) => m.includes('colour grade'))).toEqual([]);
      } finally { cap.restore(); }
    });
    it('a failed grade link: every frame still renders, as the grade-off canvas frame, with the ceiling at 1; the instance stays healthy; one log line', () => {
      const cap = capture();
      try {
        const r = setup(['EXT_color_buffer_float'], failGrade);
        const ref = setup(['EXT_color_buffer_float'], failGrade); // the reference never turns the grade on: the canvas frame
        r.a.post.grade = true;
        const got = frames(r, 6, 1.3);
        const want = frames(ref, 6, 1.3);
        expect(r.seen.ceilings, 'look.y falls back to the Classic value').toEqual([1, 1, 1, 1, 1, 1]);
        expect(r.a.health).toEqual({ ok: true }); // the healthState is untouched
        expect(r.a.post.info().active).toBe(false);
        expect(r.a.post.info().stages).toEqual([]);
        expect(r.fake.created('framebuffer').length, 'no scene target was made').toBe(r.base.fb);
        expect(r.fake.created('texture').length).toBe(r.base.tex);
        // the grade link was tried (a program was made and deleted) on the first frame and never again
        expect(r.fake.created('program').length).toBe(r.base.prog + 1);
        const grades = cap.logs.filter((m) => m.includes('colour grade'));
        expect(grades.length, `logged once: ${grades.join(' | ')}`).toBe(1);
        expect(grades[0]).toContain('link');
        // from the second frame on, the frame is the grade-off frame call for call (the first one carries the one-off link attempt)
        for (let i = 1; i < 6; i++) expect(got[i], `frame ${i}`).toEqual(want[i]);
        expect(got[0].filter((n) => n === 'linkProgram').length - want[0].filter((n) => n === 'linkProgram').length, 'the first frame tried the grade link once').toBe(1);
      } finally { cap.restore(); }
    });
    it('a failed grade link on RGBA8 (no float) is the same: no chain, no throw', () => {
      const cap = capture();
      try {
        const r = setup([], failGrade);
        r.a.post.grade = true;
        r.draw(1.3); r.draw(1.3);
        expect(r.seen.ceilings).toEqual([1, 1]);
        expect(r.a.post.info().active).toBe(false);
        expect(r.a.health).toEqual({ ok: true });
      } finally { cap.restore(); }
    });
    it('a context restore forgets the verdict: the grade is tried again (and is logged again if it still fails)', () => {
      const cap = capture();
      try {
        const r = setup(['EXT_color_buffer_float'], failGrade);
        r.a.post.grade = true;
        r.draw(1.3); r.draw(1.3);
        expect(cap.logs.filter((m) => m.includes('colour grade')).length).toBe(1);
        r.a.post.contextLost();
        r.draw(1.3);
        expect(cap.logs.filter((m) => m.includes('colour grade')).length).toBe(2);
        expect(r.seen.ceilings).toEqual([1, 1, 1]);
      } finally { cap.restore(); }
    });
    it('the stage on its own: prepare() answers false after a failed link and does not throw; a stage with no failure answers true', () => {
      const bad = createFakeGl({ extensions: [], failLinkContaining: 'u_grade' });
      const lines: string[] = [];
      const s = createGradeStage(() => true);
      expect(s.prepare!(bad.gl, (m) => lines.push(m))).toBe(false);
      expect(s.prepare!(bad.gl, (m) => lines.push(m))).toBe(false);
      expect(lines.length).toBe(1);
      const good = createFakeGl({ extensions: [] });
      const g = createGradeStage(() => true);
      expect(g.prepare!(good.gl, () => { throw new Error('nothing to say'); })).toBe(true);
    });
  });
  it('a frame input with no ceiling stays without one (nothing is invented)', () => {
    const restore = warned();
    try {
      const r = setup(['EXT_color_buffer_float']);
      r.a.post.grade = true;
      r.draw(undefined);
      expect(r.seen.ceilings).toEqual([undefined]);
    } finally { restore(); }
  });
});

describe('the host: the switch rule, the frame input and the install', () => {
  const ctx = (grade: boolean, sealed: boolean) => ({ effects: { grade }, env: { sealedInterior: () => sealed } }) as never;
  it('GradeHost: grade in force outdoors is on with the 1.3 ceiling; a sealed interior keeps the grade and drops the ceiling to 1; the effect off is off and 1; the frame clears it', () => {
    const record = createGradeRecord();
    const h = new GradeHost({ record });
    h.frame(ctx(true, false)); expect([record.on, record.hdrCeiling]).toEqual([true, GRADE_HDR_CEILING]);
    h.frame(ctx(true, true)); expect([record.on, record.hdrCeiling]).toEqual([true, 1]);
    h.frame(ctx(false, false)); expect([record.on, record.hdrCeiling]).toEqual([false, 1]);
    h.frame(ctx(true, false)); h.endFrame(); expect([record.on, record.hdrCeiling]).toEqual([false, 1]);
  });
  it('the frame input carries the record\'s ceiling as FrameInput.hdrCeiling', () => {
    const record = createGradeRecord();
    const b = new FrameInputBuilder({ camera: cameraRecordOf(), grade: record, degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 });
    record.hdrCeiling = 1.3; expect(b.build(true).hdrCeiling).toBe(1.3);
    record.hdrCeiling = 1; expect(b.build(true).hdrCeiling).toBe(1);
  });

  /** Install on a stub controller, run ONE frame through the scene host's frame hook, and read the record inside the draw and after it. */
  const frameWith = (grade: boolean, sealed: boolean): { on: boolean; ceiling: number; input: number | undefined; afterOn: boolean; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, grade };
    const state: GfxState = { chosen: 'low', active: 'low', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV, sealedInterior: () => sealed }, features: [installGrade], debugBag: bag });
    try {
      const builder = new FrameInputBuilder({ camera: cameraRecordOf(), degMul: () => 0, degradeDistance: () => 50, landscapeTexScale: () => 2, anisotropy: () => 1 }); // the SHARED records
      let on = false, ceiling = 0, input: number | undefined;
      expect(host.frameHook, 'a non-classic state attaches the frame hook').not.toBeNull();
      host.frameHook!({} as WorldCanvas, () => { on = gradeRecord.on; ceiling = gradeRecord.hdrCeiling; input = builder.build(true).hdrCeiling; });
      return { on, ceiling, input, afterOn: gradeRecord.on, info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().grade };
    } finally { inst.uninstall(); gradeRecord.on = false; gradeRecord.hdrCeiling = 1; }
  };
  it('GFX_FEATURES contains installGrade (identity, not just the length)', () => { expect(GFX_FEATURES).toContain(installGrade); });
  it('effects.grade on, outdoors: on and 1.3 during the draw, FrameInput.hdrCeiling carries it, and the frame clears it', () => {
    expect(frameWith(true, false)).toEqual({ on: true, ceiling: 1.3, input: 1.3, afterOn: false, info: { on: false, hdrCeiling: 1 } });
  });
  it('effects.grade off: off and 1 during the draw; a sealed interior: on, ceiling 1', () => {
    const off = frameWith(false, false);
    expect([off.on, off.ceiling, off.input]).toEqual([false, 1, 1]);
    const sealed = frameWith(true, true);
    expect([sealed.on, sealed.ceiling, sealed.input]).toEqual([true, 1, 1]);
  });
});

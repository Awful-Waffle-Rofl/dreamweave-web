/**
 * acgl2 bloom (E1), docs/acgl2-dropped-enhanced.md section 1. Each link of the path is pinned, so a link that goes missing fails here and not only in a screenshot:
 *   1. the numbers carried over from the pre-acgl2 build (bloom.ts at 95ea11c5) and from three's UnrealBloomPass (0.186.1) that the old pass ran, against GOLDENS computed in a
 *      separate script from three's `_getSeparableBlurMaterial` source (not from this port's function);
 *   2. the shaders: the sky mask, the luminance cap, the threshold, the composite weights;
 *   3. the stage on the instance's real post chain: built in between the identity stage and the grade, off by default (nothing allocated), HDR and depth asked for, the mip chain
 *      (sizes, format, counts), resize, context loss, the idle release, `release`;
 *   4. the scene the grade reads (`needsScene`): the chain keeps the resolved world out of its ping-pong pair while bloom runs before the grade, and the grade's restore reads it;
 *   5. OFF = E5+E3 on the real frame path: bloom off is the grade-only frame, call for call, no bloom program, no extra target;
 *   6. the host: the switch rule (`bloom` effect, off in a sealed interior), the install.
 * The real-pixel check against a CPU transcription of the old pass is tools/lib/acgl2-host-smoke-page.ts step 7. Per-frame allocation is tests/verify-acgl2-bloom-alloc.ts.
 */
import { describe, expect, it } from 'vitest';
import {
  BLOOM_HIGH_FRAGMENT, BLOOM_INPUT_CAP, BLOOM_KERNEL_SIZES, BLOOM_LEVEL_WEIGHTS, BLOOM_RADIUS, BLOOM_SKY_CEILING, BLOOM_STRENGTH, BLOOM_THRESHOLD,
  bloomBlurFragment, bloomBlurKernel, bloomCompositeFragment, bloomCompositeWeight, bloomLevelCount,
} from '../packages/acgl2/src/shaders/bloom.js';
import { GRADE_FRAGMENT, GRADE_SCENE_FRAGMENT, HDR_LIGHT_CEILING, gradeAddendFragment, gradeFragment } from '../packages/acgl2/src/shaders/grade.js';
import { BLOOM_STAGE_ID, BLOOM_STAGE_ORDER, createBloomStage } from '../packages/acgl2/src/post/BloomStage.js';
import { GRADE_STAGE_ID, GRADE_STAGE_ORDER, createGradeStage } from '../packages/acgl2/src/post/GradeStage.js';
import { Acgl2, PostChain } from '../packages/acgl2/src/index.js';
import { POST_IDLE_FRAMES } from '../packages/acgl2/src/post/PostChain.js';
import type { PostStage } from '../packages/acgl2/src/post/PostStage.js';
import { compilePostProgram } from '../packages/acgl2/src/post/shaders.js';
import { bloomRecord, createBloomRecord } from '../packages/world-geom/src/records/bloom.js';
import { GFX_DEBUG_TOOLS, GFX_FEATURES, installEnhancedGraphics, type GfxDebugTools, type GfxSceneHost } from '../packages/renderer/src/dreamweave/gfx/install.js';
import { NO_EFFECTS, type GfxController, type GfxState } from '../packages/renderer/src/dreamweave/gfx/contract.js';
import { NULL_ENV } from '../packages/renderer/src/dreamweave/gfx/env.js';
import type { WorldCanvas } from '../packages/renderer/src/scene/WorldCanvas.ts';
import { BloomHost, installBloom } from '../packages/renderer/src/dreamweave/acgl2/bloomHost.ts';
import { drawAcgl2Frame, type Acgl2FrameApi, type Acgl2FrameDeps } from '../packages/renderer/src/dreamweave/acgl2/frame.ts';
import { createFakeGl, type FakeGl, type FakeTexture } from './_harness/acgl2FakeGl.ts';

const norm = (s: string): string => s.replace(/\s+/g, ' ');
const RGBA8 = 0x8058, RGBA16F = 0x881a;

describe('the numbers carried over from the pre-acgl2 build and three\'s UnrealBloomPass', () => {
  it('strength 0.22, radius 0, level weights 0.76 / 0.68 / 0.6 / 0 / 0, threshold 0.92, the cap 1.3 (= the HDR ceiling), the sky ceiling 2.1 (bloom.ts:47-105 at 95ea11c5)', () => {
    expect([BLOOM_STRENGTH, BLOOM_RADIUS, BLOOM_THRESHOLD, BLOOM_INPUT_CAP, BLOOM_SKY_CEILING]).toEqual([0.22, 0, 0.92, 1.3, 2.1]);
    expect([...BLOOM_LEVEL_WEIGHTS]).toEqual([0.76, 0.68, 0.6, 0, 0]);
    expect(BLOOM_INPUT_CAP).toBe(HDR_LIGHT_CEILING);
    expect([...BLOOM_KERNEL_SIZES]).toEqual([6, 10, 14, 18, 22]);
  });
  it('only the levels with a weight are drawn: 3 (the two weighted-out levels feed nothing, a level only feeds the one after it)', () => {
    expect(bloomLevelCount()).toBe(3);
    expect(bloomLevelCount([0, 0, 0.5, 0, 0])).toBe(3);
    expect(bloomLevelCount([0, 0, 0, 0, 0])).toBe(0);
  });
  it('the composite weight is 3 x strength x the (radius 0) factor: 0.5016, 0.4488, 0.396', () => {
    expect([0.76, 0.68, 0.6].map((w) => bloomCompositeWeight(w))).toEqual([0.76, 0.68, 0.6].map((w) => 3 * 0.22 * w));
    expect(bloomCompositeWeight(0.76)).toBeCloseTo(0.5016, 10);
    // the radius lerp is three's mix( factor, 1.2 - factor, radius ): at radius 1 the factor is mirrored
    expect(bloomCompositeWeight(0.76, 0.22, 1)).toBeCloseTo(3 * 0.22 * (1.2 - 0.76), 10);
  });
  // Goldens: node, three 0.186.1 `_getSeparableBlurMaterial`, run on its own text (centre weight, merged-tap offsets and weights per kernel size).
  const golden: Record<number, { center: number; offsets: number[]; weights: number[] }> = {
    6: { center: 0.19947, offsets: [1.40733340004593, 3.294214972162989, 5], weights: [0.2970163278514283, 0.09175375661117716, 0.008764100149861079] },
    10: { center: 0.119682, offsets: [1.4663011645670991, 3.421894767115691, 5.378716404808932, 7.337378162829917, 9], weights: [0.21438250006287293, 0.13808060217496526, 0.06253996870210721, 0.019913324055006204, 0.0031262625741366435] },
    14: { center: 0.08548714285714286, offsets: [1.4827874165827566, 3.45990768708058, 5.437195705962934, 7.4147440341828155, 9.392640964546707, 11.370969190043434, 13], weights: [0.16153278215047456, 0.1287340360249976, 0.08555930154584468, 0.04742132242468507, 0.02191797951110977, 0.008447578271836165, 0.001765199910796836] },
  };
  it('the blur kernels are three\'s: centre weight, merged-bilinear offsets and weights for kernels 6, 10 and 14', () => {
    for (const k of [6, 10, 14]) {
      const got = bloomBlurKernel(k);
      expect(got.center, `kernel ${k} centre`).toBeCloseTo(golden[k].center, 12);
      expect(got.offsets.length, `kernel ${k} pairs`).toBe(golden[k].offsets.length);
      got.offsets.forEach((o, i) => expect(o, `kernel ${k} offset ${i}`).toBeCloseTo(golden[k].offsets[i], 12));
      got.weights.forEach((w, i) => expect(w, `kernel ${k} weight ${i}`).toBeCloseTo(golden[k].weights[i], 12));
    }
  });
});

describe('the shaders', () => {
  it('the high pass: the 2x2 average, the sky mask on the RAW luminance at depth 1.0, the infinity clamp, the luminance cap, three\'s smoothstep(threshold, threshold + 0.01)', () => {
    const f = norm(BLOOM_HIGH_FRAGMENT);
    expect(f).toContain('const vec3 L = vec3( 0.2126, 0.7152, 0.0722 );');
    expect(f).toContain('ivec2 p = ivec2( gl_FragCoord.xy ) * 2;');
    expect(f).toContain('* 0.25;'); // four taps averaged
    expect(f).toContain('if ( !( dot( t, L ) > 2.1 ) && d >= 1.0 ) t = vec3( 0.0 );'); // `!( x > max )`, so a NaN at depth 1.0 is masked
    expect(f).toContain('t = min( t, vec3( 65504.0 ) );'); // before the cap: inf * 0 would be a NaN
    expect(f).toContain('t *= min( 1.0, 1.3 / max( dot( t, L ), 0.0001 ) );');
    expect(f).toContain('smoothstep( 0.92, 0.93, dot( t, L ) )');
    expect(f.indexOf('> 2.1')).toBeLessThan(f.indexOf('65504.0')); // the mask reads the raw texel, then the clamp, then the cap
    expect(f.indexOf('65504.0')).toBeLessThan(f.indexOf('1.3 /'));
    expect(f).toContain('o_color = vec4( t * a, 1.0 );'); // mix( 0, texel, alpha )
  });
  it('the blur: one fragment per kernel size, merged taps from constants, the centre weighted by the kernel\'s own centre coefficient', () => {
    const f = norm(bloomBlurFragment(6));
    expect(f).toContain('const float CENTER = 0.19947;');
    expect(f).toContain('for ( int i = 0; i < 3; i++ )');
    expect(f).toContain('uniform vec2 u_step;');
    expect(norm(bloomBlurFragment(14))).toContain('for ( int i = 0; i < 7; i++ )');
  });
  it('the composite adds the weighted levels to the picture and keeps the picture\'s alpha', () => {
    const f = norm(bloomCompositeFragment(3));
    expect(f).toContain('uniform vec3 u_w;');
    expect(f).toContain('u_w[0] * texture( u_b0, v_uv ).rgb + u_w[1] * texture( u_b1, v_uv ).rgb + u_w[2] * texture( u_b2, v_uv ).rgb');
    expect(f).toContain('o_color = vec4( s.rgb + bloom, s.a );');
    expect(() => bloomCompositeFragment(5)).toThrow();
  });
  it('the grade\'s scene variant reads s0 (the restore) from u_scene and the colour from u_color; the plain grade fragment is untouched', () => {
    const v = norm(GRADE_SCENE_FRAGMENT);
    expect(v).toContain('uniform sampler2D u_scene;');
    expect(v).toContain('vec3 s0 = texelFetch( u_scene, ivec2( gl_FragCoord.xy ), 0 ).rgb;');
    expect(v).toContain('vec3 c = s.rgb;');
    expect(v).toContain('c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );');
    expect(norm(GRADE_FRAGMENT)).toContain('vec3 s0 = s.rgb;');
    expect(norm(GRADE_FRAGMENT)).not.toContain('u_scene');
  });
  it('the fused grade: the three weighted levels are sampled at v_uv and added to s0 (the scene, its own input) BEFORE the grade, s0 stays the scene for the restore, no u_scene; zero levels is the plain grade string', () => {
    expect(gradeFragment(false, 0)).toBe(GRADE_FRAGMENT);
    const v = norm(gradeAddendFragment(3));
    expect(v).toContain('uniform sampler2D u_b0;');
    expect(v).toContain('uniform sampler2D u_b2;');
    expect(v).not.toContain('u_b3');
    expect(v).toContain('uniform vec4 u_w;');
    expect(v).toContain('in vec2 v_uv;');
    expect(v).toContain('vec3 s0 = s.rgb;');
    expect(v).toContain('vec3 c = s0 + ( u_w.x * texture( u_b0, v_uv ).rgb + u_w.y * texture( u_b1, v_uv ).rgb + u_w.z * texture( u_b2, v_uv ).rgb );');
    expect(v).toContain('c = mix( c, min( s0, vec3( 1.0 ) ), wSrc );');
    expect(v).not.toContain('u_scene');
  });
});

describe('the stage on the instance\'s real post chain', () => {
  const make = (extensions: string[] = ['EXT_color_buffer_float'], size: { w: number; h: number } = { w: 64, h: 32 }) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions });
    const a = new Acgl2({ gl: fake.gl });
    const base = { fb: fake.created('framebuffer').length, tex: fake.created('texture').length, prog: fake.created('program').length };
    const warn = console.warn; console.warn = () => {};
    const frame = (keepDepth = false): void => { a.post.active(); a.post.begin(size.w, size.h, keepDepth); a.post.end(); };
    return { fake, a, base, frame, done: () => { console.warn = warn; } };
  };
  const draws = (f: FakeGl, from = 0): number => f.log.slice(from).filter((c) => c.name === 'drawArrays').length;
  const live = (f: FakeGl): FakeTexture[] => { const dead = new Set(f.deleted('texture')); return f.textures.filter((t) => !dead.has(t)); };

  it('built in between the identity stage and the grade; off by default: not active, nothing allocated, no program compiled', () => {
    const { fake, a, base, done } = make();
    try {
      expect(a.post.stageIds()).toEqual(['identity', BLOOM_STAGE_ID, GRADE_STAGE_ID]);
      expect(BLOOM_STAGE_ORDER).toBeGreaterThan(0);
      expect(BLOOM_STAGE_ORDER).toBeLessThan(GRADE_STAGE_ORDER);
      expect(a.post.bloom).toBe(false);
      for (let i = 0; i < 50; i++) expect(a.post.active()).toBe(false);
      expect([fake.created('framebuffer').length, fake.created('texture').length, fake.created('program').length]).toEqual([base.fb, base.tex, base.prog]);
    } finally { done(); }
  });
  it('the host switch turns it on alone: active with only the bloom stage, an RGBA16F scene target (it asks for HDR) and a depth texture (the sky mask reads it); the grade is not implied', () => {
    const { a, frame, done } = make();
    try {
      a.post.bloom = true;
      frame();
      expect(a.post.info().stages).toEqual([BLOOM_STAGE_ID]);
      expect(a.post.info().format).toBe('rgba16f');
      expect(a.post.info().depthTexture).toBe(true);
      expect(a.post.info().sceneKept).toBe(false); // the first stage's input IS the scene
      expect(a.post.grade).toBe(false);
    } finally { done(); }
  });
  it('with the grade after it: bloom, then grade, FUSED: the bloom draws 1 bright + 3 x 2 blur passes = 7, the grade (a direct stage: no copy) adds the levels as it grades = 1, so 8 fullscreen draws and no composite pass', () => {
    const { fake, a, frame, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      frame(); // builds
      const from = fake.log.length;
      frame();
      expect(a.post.info().stages).toEqual([BLOOM_STAGE_ID, GRADE_STAGE_ID]);
      expect(draws(fake, from)).toBe(8);
      expect(a.post.info().lastPasses).toBe(2);
      expect(a.post.info().fused).toBe(true);
    } finally { done(); }
  });
  it('the mip chain: a half-resolution bright target and levels at 1/2, 1/4, 1/8 of the frame (rounded, as three sizes them), RGBA16F on a float scene target; 7 textures', () => {
    const { fake, a, frame, done } = make(['EXT_color_buffer_float'], { w: 1920, h: 1080 });
    try {
      a.post.bloom = true;
      const before = fake.created('texture').length;
      frame();
      const mips = fake.created('texture').slice(before).map((t) => (t as FakeTexture).storage as number[] | null).filter((s): s is number[] => s !== null && s[3] !== 1920);
      expect(mips.map((s) => [s[3], s[4]])).toEqual([[960, 540], [960, 540], [960, 540], [480, 270], [480, 270], [240, 135], [240, 135]]);
      expect(mips.every((s) => s[2] === RGBA16F)).toBe(true);
    } finally { done(); }
  });
  it('without EXT_color_buffer_float the scene target is RGBA8 and so are the mips (nothing above 1 exists to bloom with)', () => {
    const { fake, a, frame, done } = make([]);
    try {
      a.post.bloom = true;
      const before = fake.created('texture').length;
      frame();
      expect(a.post.info().format).toBe('rgba8');
      const mips = fake.created('texture').slice(before).map((t) => (t as FakeTexture).storage as number[] | null).filter((s): s is number[] => s !== null && s[3] !== 64);
      expect(mips.length).toBe(7);
      expect(mips.every((s) => s[2] === RGBA8)).toBe(true);
    } finally { done(); }
  });
  it('allocated ONCE: 50 steady frames create no texture, framebuffer or program and make no uniform lookup', () => {
    const { fake, a, frame, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      for (let i = 0; i < 3; i++) frame();
      const n = { tex: fake.created('texture').length, fb: fake.created('framebuffer').length, prog: fake.created('program').length, lookups: fake.count('getUniformLocation') };
      for (let i = 0; i < 50; i++) frame();
      expect([fake.created('texture').length, fake.created('framebuffer').length, fake.created('program').length, fake.count('getUniformLocation')]).toEqual([n.tex, n.fb, n.prog, n.lookups]);
    } finally { done(); }
  });
  it('a resize rebuilds the mips at the new size and frees the old ones (no leak)', () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const warn = console.warn; console.warn = () => {};
    try {
      const a = new Acgl2({ gl: fake.gl });
      a.post.bloom = true;
      const frameAt = (w: number, h: number): void => { a.post.active(); a.post.begin(w, h, false); a.post.end(); };
      frameAt(64, 32);
      const small = live(fake).length;
      frameAt(128, 64);
      expect(live(fake).length).toBe(small); // the same number of live textures: the old set went when the new one came
      const sizes = live(fake).map((t) => (t.storage as number[])[3]);
      expect(sizes).not.toContain(8); // the 64 px set's smallest level (8 wide) is gone: the 128 px set's smallest is 16
      expect(sizes).toContain(64);
    } finally { console.warn = warn; }
  });
  it('the stage on its own: info() reports the targets, release() deletes every GL object it made (textures, framebuffers, programs), contextLost() forgets without deleting', () => {
    const fake = createFakeGl({ canvasSamples: 0, extensions: ['EXT_color_buffer_float'] });
    const chain = new PostChain(fake.gl, { log: () => {} });
    let on = true;
    const bloom = createBloomStage(() => on);
    chain.register(bloom);
    const frame = (): void => { chain.active(); chain.begin(64, 32, false); chain.end(); };
    expect(bloom.info().allocated).toBe(false);
    frame();
    expect(bloom.info()).toMatchObject({ allocated: true, width: 64, height: 32, format: 'rgba16f', textures: 7 });
    expect(bloom.info().levels).toEqual([{ width: 32, height: 16 }, { width: 16, height: 8 }, { width: 8, height: 4 }]);
    const progs = fake.created('program').length;
    chain.contextLost();
    expect(bloom.info().allocated).toBe(false);
    expect(fake.deleted('texture').length).toBe(0); // forgotten, not deleted: the objects are gone with the context
    frame();
    expect(fake.created('program').length).toBeGreaterThan(progs); // recompiled on the new context
    const dead = fake.deleted('texture').length;
    on = false; chain.release();
    expect(bloom.info().allocated).toBe(false);
    expect(fake.deleted('texture').length).toBeGreaterThan(dead);
    expect(fake.deleted('program').length).toBeGreaterThanOrEqual(5); // high pass, 3 blurs, composite
  });
  it('a bloom that cannot be set up (the program will not link) turns itself off with ONE log line instead of throwing every frame; a lost context lets it try again', () => {
    const fake = createFakeGl({ canvasSamples: 0, extensions: ['EXT_color_buffer_float'] });
    const logs: string[] = [];
    const chain = new PostChain(fake.gl, { log: () => {} });
    let on = false;
    chain.debug = 'identity'; // the chain's own programs (identity pass, final copy) compile on the warm-up frames, before the link failure is switched on
    chain.register(createBloomStage(() => on, { log: (m) => logs.push(m) }));
    const frame = (): void => { chain.active(); chain.begin(64, 32, false); chain.end(); };
    frame(); frame();
    fake.setOptions({ failLink: true }); on = true;
    expect(() => { for (let i = 0; i < 10; i++) frame(); }).not.toThrow();
    expect(logs.length).toBe(1);
    expect(logs[0]).toContain('bloom');
    expect(chain.info().stages).toEqual(['identity']); // from the frame after the failure on, the chain runs without it
    fake.setOptions({ failLink: false });
    for (let i = 0; i < 5; i++) frame();
    expect(chain.info().stages).toEqual(['identity']); // still off: it does not retry on its own every frame
    chain.contextLost();
    frame(); frame();
    expect(chain.info().stages).toEqual(['identity', BLOOM_STAGE_ID]); // eligible again on the new context, and it works now
    expect(logs.length).toBe(1);
  });
  it('idle release: the mips stay for the grace after the stage goes off (a sealed doorway does not reallocate), then are freed while the chain stays up for the grade; coming back reallocates once', () => {
    const { fake, a, frame, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      frame(); frame();
      const textures = fake.created('texture').length;
      a.post.bloom = false;
      for (let i = 0; i < POST_IDLE_FRAMES - 2; i++) frame();
      a.post.bloom = true; frame(); // back inside the grace: nothing is made
      expect(fake.created('texture').length).toBe(textures);
      a.post.bloom = false;
      const dead = fake.deleted('texture').length;
      for (let i = 0; i < POST_IDLE_FRAMES + 2; i++) frame();
      expect(fake.deleted('texture').length).toBe(dead + 7); // the 7 mips; a marker-free frame never made the third target
      expect(a.post.info().sceneKept).toBe(false);
      expect(a.post.info().stages).toEqual([GRADE_STAGE_ID]); // the grade still runs
      a.post.bloom = true; frame();
      expect(fake.created('texture').length).toBeGreaterThan(textures);
    } finally { done(); }
  });
});

describe('the scene the grade reads', () => {
  const make = () => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    const warn = console.warn; console.warn = () => {};
    return { fake, a, done: () => { console.warn = warn; } };
  };
  /** For each drawArrays after `from`: the colour texture of the framebuffer bound for it (null = the canvas), replayed from the log. */
  const drawTargets = (f: FakeGl, from: number): unknown[] => {
    const att = new Map<unknown, unknown>();
    let cur: unknown = null;
    const out: unknown[] = [];
    f.log.forEach((c, i) => {
      if (c.name === 'bindFramebuffer' && c.args[0] === f.gl.FRAMEBUFFER) cur = c.args[1];
      else if (c.name === 'framebufferTexture2D' && cur && c.args[1] === f.gl.COLOR_ATTACHMENT0) att.set(cur, c.args[3]);
      else if (c.name === 'drawArrays' && i >= from) out.push(cur === null ? null : att.get(cur) ?? 'renderbuffer');
    });
    return out;
  };
  /** A later stage that reads the scene but cannot take the bloom's addend (so the bloom must draw its own composite): stands in for any such stage. */
  const probeStage = (): PostStage => {
    let prog: WebGLProgram | null = null;
    return {
      id: 'probe', order: 1000, hdr: true, direct: true, needsScene: true, enabled: () => true,
      render(c) {
        const gl = c.gl;
        if (prog === null) {
          prog = compilePostProgram(gl, '#version 300 es\nprecision highp float;\nuniform sampler2D u_color;\nuniform sampler2D u_scene;\nout vec4 o;\nvoid main() { ivec2 p = ivec2( gl_FragCoord.xy ); o = texelFetch( u_color, p, 0 ) + texelFetch( u_scene, p, 0 ); }');
          gl.useProgram(prog); gl.uniform1i(gl.getUniformLocation(prog, 'u_color'), 0); gl.uniform1i(gl.getUniformLocation(prog, 'u_scene'), 1);
        }
        gl.useProgram(prog); gl.bindTexture(gl.TEXTURE_2D, c.color); gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, c.scene); c.drawFullscreen(); gl.activeTexture(gl.TEXTURE0);
      },
    };
  };
  /** The colour texture the resolve blit writes: the scene. */
  const sceneTexture = (fake: FakeGl): unknown => {
    let drawFb: unknown = null, cur: unknown = null; const att = new Map<unknown, unknown>();
    for (const c of fake.log) {
      if (c.name === 'bindFramebuffer') { if (c.args[0] === fake.gl.DRAW_FRAMEBUFFER) drawFb = c.args[1]; if (c.args[0] === fake.gl.FRAMEBUFFER) cur = c.args[1]; }
      if (c.name === 'framebufferTexture2D' && cur && c.args[1] === fake.gl.COLOR_ATTACHMENT0) att.set(cur, c.args[3]);
    }
    return att.get(drawFb);
  };
  it('bloom then grade with the markers\' depth wanted (the grade writes a texture, then the depth copy runs): FUSED, so the scene texture is never drawn into and there is no third target', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      a.post.active(); a.post.begin(64, 32, true); a.post.end(); // builds
      const from = fake.log.length;
      a.post.active(); a.post.begin(64, 32, true); a.post.end();
      expect(a.post.info()).toMatchObject({ fused: true, sceneKept: false });
      const t = drawTargets(fake, from);
      expect(t.length).toBe(7 + 1 + 1); // the bloom's 7, the fused grade 1, the copy that carries the depth
      const scene = sceneTexture(fake);
      expect(scene, 'the resolve target has a colour texture').toBeTruthy();
      expect(t.includes(scene as never), 'no pass draws into the scene texture').toBe(false);
    } finally { done(); }
  });
  it('bloom then a stage that reads the scene but cannot take the addend, with the markers\' depth wanted: NOT fused, the bloom draws its composite, the scene texture is never drawn into after the resolve and a third target takes the last stage\'s output', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.register(probeStage());
      a.post.active(); a.post.begin(64, 32, true); a.post.end(); // builds
      const from = fake.log.length;
      a.post.active(); a.post.begin(64, 32, true); a.post.end();
      expect(a.post.info()).toMatchObject({ fused: false, sceneKept: true });
      const t = drawTargets(fake, from);
      expect(t.length).toBe(8 + 1 + 1); // bloom 8 with its composite, the probe 1, the copy
      const scene = sceneTexture(fake);
      expect(scene).toBeTruthy();
      expect(t.includes(scene as never), 'no pass draws into the scene texture').toBe(false);
    } finally { done(); }
  });
  const liveTextures = (f: FakeGl): number => { const dead = new Set(f.deleted('texture')); return f.textures.filter((t) => !dead.has(t)).length; };
  const run = (flags: { bloom?: boolean; grade?: boolean; identity?: boolean; probe?: boolean }, keepDepth: boolean) => {
    const { fake, a, done } = make();
    if (flags.bloom) a.post.bloom = true;
    if (flags.grade) a.post.grade = true;
    if (flags.identity) a.post.debug = 'identity';
    if (flags.probe) a.post.register(probeStage());
    for (let i = 0; i < 3; i++) { a.post.active(); a.post.begin(64, 32, keepDepth); a.post.end(); }
    return { fake, a, done, textures: liveTextures(fake) };
  };
  it('the bloom with the grade makes no third target on any frame, with or without the markers\' depth: the same live textures as the bloom alone', () => {
    const lone = run({ bloom: true }, false), pair = run({ bloom: true, grade: true }, false), pairM = run({ bloom: true, grade: true }, true);
    try {
      expect(pair.a.post.info().stages).toEqual([BLOOM_STAGE_ID, GRADE_STAGE_ID]);
      expect(pair.a.post.info()).toMatchObject({ fused: true, sceneKept: false });
      expect(pairM.a.post.info()).toMatchObject({ fused: true, sceneKept: false });
      expect(pair.textures).toBe(lone.textures); // A, B, depth, the 7 mips
      expect(pairM.textures).toBe(lone.textures);
    } finally { lone.done(); pair.done(); pairM.done(); }
  });
  it('the third target is made only when something writes the scene: bloom + a scene-reading stage that cannot fuse, two stages ending on the canvas, makes none; with the markers\' depth it makes one', () => {
    const without = run({ bloom: true, probe: true }, false), withDepth = run({ bloom: true, probe: true }, true);
    try {
      expect(without.a.post.info()).toMatchObject({ fused: false, sceneKept: false });
      expect(withDepth.a.post.info()).toMatchObject({ fused: false, sceneKept: true });
      expect(withDepth.textures).toBe(without.textures + 1);
    } finally { without.done(); withDepth.done(); }
  });
  it('three stages (the identity debug stage, bloom, grade) keep the scene even without marker depth (the bloom is not first, so nothing fuses) and the grade takes its scene variant', () => {
    const r = run({ identity: true, bloom: true, grade: true }, false);
    try {
      expect(r.a.post.info().stages).toEqual(['identity', BLOOM_STAGE_ID, GRADE_STAGE_ID]);
      expect(r.a.post.info()).toMatchObject({ fused: false, sceneKept: true });
      expect(r.fake.log.some((c) => c.name === 'shaderSource' && String(c.args[1]).includes('u_scene'))).toBe(true);
    } finally { r.done(); }
  });
  it('a marker frame that goes away: the third target stays for the idle grace, then is freed (the chain and the bloom stay up)', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.register(probeStage());
      const f = (kd: boolean): void => { a.post.active(); a.post.begin(64, 32, kd); a.post.end(); };
      f(true); f(true);
      const created = fake.created('texture').length;
      for (let i = 0; i < 5; i++) f(false);
      expect(fake.created('texture').length).toBe(created);
      f(true); // markers back inside the grace: nothing is made
      expect(fake.created('texture').length).toBe(created);
      const dead = fake.deleted('texture').length;
      for (let i = 0; i < POST_IDLE_FRAMES + 2; i++) f(false);
      expect(fake.deleted('texture').length).toBe(dead + 1);
      expect(a.post.info().sceneKept).toBe(false);
    } finally { done(); }
  });
  it('the same frame WITHOUT the bloom: the grade is the first stage, its program is the original one (no u_scene), and no third target exists', () => {
    const { fake, a, done } = make();
    try {
      a.post.grade = true;
      a.post.active(); a.post.begin(64, 32, true); a.post.end();
      expect(a.post.info().sceneKept).toBe(false);
      expect(fake.log.some((c) => c.name === 'shaderSource' && String(c.args[1]).includes('u_scene'))).toBe(false);
    } finally { done(); }
  });
  it('bloom then grade: the grade\'s FUSED variant is compiled (the level samplers and weights, no u_scene: its input is the scene) and the three levels are bound on units 1..3 for its draw; the bloom\'s composite pass is never drawn', () => {
    const { fake, a, done } = make();
    try {
      a.post.bloom = true; a.post.grade = true;
      a.post.active(); a.post.begin(64, 32, false); a.post.end();
      const src = fake.log.filter((c) => c.name === 'shaderSource').map((c) => String(c.args[1]));
      expect(src.some((x) => x.includes('u_b0') && x.includes('u_b1') && x.includes('u_b2') && x.includes('u_w') && x.includes('u_grade'))).toBe(true);
      expect(src.some((x) => x.includes('u_scene'))).toBe(false);
      // each level is BOUND (a non-null texture) on its own unit 1..3: activeTexture(TEXTURE0 + u) immediately followed by a bindTexture of a real texture (the unbind afterwards binds null)
      for (const u of [1, 2, 3]) {
        expect(fake.log.some((c, k) => c.name === 'activeTexture' && c.args[0] === fake.gl.TEXTURE0 + u && fake.log[k + 1]?.name === 'bindTexture' && fake.log[k + 1].args[1] != null)).toBe(true);
      }
      // the weights reached the grade once, at link: uniform4fv with the three composite weights (0.5016, 0.4488, 0.396) and a zero
      const w = fake.log.filter((c) => c.name === 'uniform4fv').map((c) => Array.from(c.args[1] as Float32Array));
      expect(w.length).toBe(1);
      expect(w[0].slice(0, 3).map((v) => +v.toFixed(4))).toEqual([0.5016, 0.4488, 0.396]);
    } finally { done(); }
  });
  it('the stage\'s composite writes the framebuffer the chain handed it, at the full viewport, and the next stage reads what it wrote', () => {
    const fake = createFakeGl({ canvasSamples: 0, extensions: ['EXT_color_buffer_float'] });
    const chain = new PostChain(fake.gl, { log: () => {} });
    const seen: Array<{ out: unknown; color: unknown }> = [];
    chain.register(createBloomStage(() => true));
    chain.register({ id: 'after', order: 900, enabled: () => true, render(c) { seen.push({ out: c.output, color: c.color }); c.drawFullscreen(); } });
    chain.active(); chain.begin(64, 32, false); chain.end();
    // the 8th draw is the bloom composite: the framebuffer bound for it is the one whose texture the next stage sampled
    const att = new Map<unknown, unknown>(); let cur: unknown = null; let n = 0; let compositeTarget: unknown = null; let vp: unknown[] = [];
    for (const c of fake.log) {
      if (c.name === 'bindFramebuffer' && c.args[0] === fake.gl.FRAMEBUFFER) cur = c.args[1];
      else if (c.name === 'framebufferTexture2D' && cur && c.args[1] === fake.gl.COLOR_ATTACHMENT0) att.set(cur, c.args[3]);
      else if (c.name === 'viewport') vp = c.args;
      else if (c.name === 'drawArrays' && ++n === 8) { compositeTarget = att.get(cur); break; }
    }
    expect(vp).toEqual([0, 0, 64, 32]);
    expect(compositeTarget).toBe(seen[0].color);
    expect(seen[0].out).not.toBeNull();
  });
});

describe('OFF = E5+E3 on the real frame path', () => {
  const fogOff = { on: false, color: new Float32Array(3), near: 0, far: 0 };
  /** One real `drawAcgl2Frame` against a recording fake, with the chain handed in: the instance's own (bloom stage built in, off) or a reference chain made the way E5+E3 made it (the grade stage and nothing else). */
  const setup = (reference: boolean) => {
    const fake = createFakeGl({ canvasSamples: 4, extensions: ['EXT_color_buffer_float'] });
    const a = new Acgl2({ gl: fake.gl });
    let post: PostChain = a.post;
    if (reference) { post = new PostChain(fake.gl, { log: () => {} }); post.register(createGradeStage(() => post.grade)); }
    post.grade = true;
    const push = (name: string, ...args: unknown[]): void => { fake.log.push({ name: `acgl2.${name}`, args }); };
    const api: Acgl2FrameApi = {
      invalidateGlState: () => push('invalidate'), beginFrame: (f) => { push('beginFrame', f.hdrCeiling); },
      drawSky: (t, pass) => { push('drawSky', pass, t.framebuffer); return 0; }, drawOpaque: (t) => push('drawOpaque', t.framebuffer), drawAlpha: (...args: unknown[]) => push('drawAlpha', args.length),
    };
    const world = { getDrawingBufferSize: (v: { x: number; y: number }) => { v.x = 64; v.y = 32; return v; }, getContext: () => fake.gl };
    const from = fake.log.length;
    const draw = (extra: Partial<Acgl2FrameDeps> = {}) => drawAcgl2Frame({ world, background: null, acgl2: api, sky: true, input: () => ({ frame: 1, hdrCeiling: 1.3 }) as never, now: () => 0, fog: fogOff as never, post, ...extra });
    /** The calls with their primitive arguments (GL objects reduced to their kind: handles differ between two contexts). */
    const calls = (): string[] => fake.log.slice(from).map((c) => `${c.name}(${c.args.map((x) => (typeof x === 'object' && x !== null ? ((x as { kind?: string }).kind ?? 'obj') : String(x))).join(',')})`);
    return { fake, a, post, draw, calls, base: { tex: fake.created('texture').length, fb: fake.created('framebuffer').length, prog: fake.created('program').length } };
  };
  it('bloom off, grade on: 30 frames are call for call the grade-only chain of E5+E3, and the bloom stage makes no program, texture or framebuffer', () => {
    const warn = console.warn; console.warn = () => {};
    try {
      const mine = setup(false), ref = setup(true);
      for (let i = 0; i < 30; i++) { mine.draw(); ref.draw(); }
      expect(mine.post.bloom).toBe(false);
      expect(mine.calls()).toEqual(ref.calls());
      expect(mine.fake.created('program').length - mine.base.prog).toBe(ref.fake.created('program').length - ref.base.prog); // the grade's one program, no bloom program
      expect(mine.fake.created('texture').length - mine.base.tex).toBe(ref.fake.created('texture').length - ref.base.tex);
      expect(mine.fake.created('framebuffer').length - mine.base.fb).toBe(ref.fake.created('framebuffer').length - ref.base.fb);
      expect(mine.post.info().sceneKept).toBe(false);
    } finally { console.warn = warn; }
  });
  it('control: bloom ON is not that frame (the comparison above can fail): more fullscreen draws, more programs, a third target', () => {
    const warn = console.warn; console.warn = () => {};
    try {
      const mine = setup(false), ref = setup(true);
      mine.post.bloom = true;
      for (let i = 0; i < 3; i++) { mine.draw(); ref.draw(); }
      expect(mine.calls()).not.toEqual(ref.calls());
      expect(mine.fake.count('drawArrays')).toBeGreaterThan(ref.fake.count('drawArrays'));
      expect(mine.fake.created('program').length).toBeGreaterThan(ref.fake.created('program').length);
    } finally { console.warn = warn; }
  });
  it('grade off and bloom off: the canvas frame, nothing created (the F1 path; the stage list only grew by one disabled entry)', () => {
    const warn = console.warn; console.warn = () => {};
    try {
      const mine = setup(false);
      mine.post.grade = false;
      for (let i = 0; i < 20; i++) mine.draw();
      expect([mine.fake.created('texture').length, mine.fake.created('framebuffer').length, mine.fake.created('program').length]).toEqual([mine.base.tex, mine.base.fb, mine.base.prog]);
    } finally { console.warn = warn; }
  });
});

describe('the host: the switch rule and the install', () => {
  const ctx = (bloom: boolean, sealed: boolean) => ({ effects: { bloom }, env: { sealedInterior: () => sealed } }) as never;
  it('BloomHost: the effect in force outdoors is on; a sealed interior is off; the effect off is off; the frame clears it', () => {
    const record = createBloomRecord();
    const h = new BloomHost({ record });
    h.frame(ctx(true, false)); expect(record.on).toBe(true);
    h.frame(ctx(true, true)); expect(record.on).toBe(false);
    h.frame(ctx(false, false)); expect(record.on).toBe(false);
    h.frame(ctx(true, false)); h.endFrame(); expect(record.on).toBe(false);
  });
  /** Install on a stub controller, run ONE frame through the scene host's frame hook, read the record inside the draw and after it. */
  const frameWith = (bloom: boolean, sealed: boolean): { during: boolean; after: boolean; info: unknown } => {
    const host = { frameHook: null, frameShed: null } as GfxSceneHost;
    const effects = { ...NO_EFFECTS, bloom };
    const state: GfxState = { chosen: 'medium', active: 'medium', effects, chosenEffects: effects };
    const controller: GfxController = { get: () => state, subscribe: () => () => {}, setPreset: () => {}, setEffects: () => {}, shed: () => false, restore: () => false };
    const bag: Record<string, unknown> = {};
    const inst = installEnhancedGraphics({ sceneManager: host, controller, env: { ...NULL_ENV, sealedInterior: () => sealed }, features: [installBloom], debugBag: bag });
    try {
      let during = false;
      expect(host.frameHook, 'a non-classic state attaches the frame hook').not.toBeNull();
      host.frameHook!({} as WorldCanvas, () => { during = bloomRecord.on; });
      return { during, after: bloomRecord.on, info: (bag[GFX_DEBUG_TOOLS] as GfxDebugTools).info().bloom };
    } finally { inst.uninstall(); bloomRecord.on = false; }
  };
  it('GFX_FEATURES contains installBloom (identity, not just the length)', () => { expect(GFX_FEATURES).toContain(installBloom); });
  it('effects.bloom outdoors: on during the draw, cleared after; effects.bloom off: off; a sealed interior with the effect on: off', () => {
    expect(frameWith(true, false)).toEqual({ during: true, after: false, info: { on: false } });
    expect(frameWith(false, false).during).toBe(false);
    expect(frameWith(true, true).during).toBe(false);
  });
});
